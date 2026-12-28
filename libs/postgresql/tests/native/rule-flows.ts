// ADR 0061 Decision 11.4 (PGO-09-4): the rows PostgreSQL writes through rules match the flows of
// the rewrite, in order. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type {
  Condition,
  DataFlow,
  SchemaDiffError,
  StatementFlow,
  ValueExpression,
} from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

type Row = Readonly<Record<string, unknown>>;

const flowsOf = (sql: string): readonly DataFlow[] =>
  (
    Effect.runSync(
      Effect.flatMap(dialect.parse(`${sql};`), (ast) => dialect.toDataFlow!(ast)),
    ) as readonly StatementFlow[]
  ).filter((flow): flow is DataFlow => flow._tag === "DataFlow");

const unconverted = (value: ValueExpression): ValueExpression =>
  value._tag === "Convert" ? unconverted(value.value) : value;

/** A value of a flow on a row of its source; `undefined` when the flow does not say. */
const valueOn = (value: ValueExpression, row: Row): unknown => {
  const plain = unconverted(value);
  return plain._tag === "Literal"
    ? plain.value
    : plain._tag === "Column"
      ? row[plain.column]
      : plain._tag === "Null"
        ? null
        : undefined;
};

/** Whether a flow's condition holds on a row: `undefined` for an opaque one. */
const holds = (condition: Condition, row: Row): boolean | undefined => {
  switch (condition._tag) {
    case "Compare": {
      const [left, right] = [valueOn(condition.left, row), valueOn(condition.right, row)] as [
        number,
        number,
      ];
      if (left === undefined || right === undefined) {
        return undefined;
      }
      if (left === null || right === null) {
        return false;
      }
      return {
        "!=": left !== right,
        "<": left < right,
        "<=": left <= right,
        "=": left === right,
        ">": left > right,
        ">=": left >= right,
      }[condition.op];
    }
    case "Not": {
      const inner = holds(condition.condition, row);
      return inner === undefined ? undefined : !inner;
    }
    case "And":
    case "Or": {
      const found = condition.conditions.map((item) => holds(item, row));
      return found.includes(undefined)
        ? undefined
        : condition._tag === "And"
          ? found.every(Boolean)
          : found.some(Boolean);
    }
    default: {
      return undefined;
    }
  }
};

/** The rows of `before` a flow selects. */
const selected = (flow: DataFlow, before: readonly Row[]): readonly Row[] => {
  const { shape } = flow.rows;
  assert.ok(shape._tag === "Total" || shape._tag === "Filtered", JSON.stringify(shape));
  return before.filter((row) => shape._tag === "Total" || holds(shape.condition, row) === true);
};

const targets = (flows: readonly DataFlow[]) =>
  flows.map((flow) => `${flow.write} ${flow.target?.name}`);

/** PostgreSQL's refusals of the rewrite, with the replay's code and verb. */
const refusedRewrites = [
  {
    code: "IncompatibleChange",
    setup: `CREATE TABLE t (a int); CREATE TABLE u (a int);
      CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO u VALUES (NEW.a);
      CREATE RULE s AS ON INSERT TO u DO ALSO INSERT INTO t VALUES (NEW.a);`,
    sql: "INSERT INTO t VALUES (1)",
    sqlstate: "42P17",
    verb: "INSERT INTO public.t",
  },
  {
    code: "IncompatibleChange",
    setup: `CREATE TABLE t (a int); CREATE VIEW v AS SELECT DISTINCT a FROM t;
      CREATE RULE r AS ON INSERT TO v WHERE NEW.a > 0 DO INSTEAD INSERT INTO t VALUES (NEW.a);`,
    sql: "INSERT INTO v VALUES (1)",
    sqlstate: "55000",
    verb: "INSERT INTO public.v",
  },
] as const;

const tables = `CREATE TABLE t (a int PRIMARY KEY, b text); CREATE TABLE u (a int);
  CREATE TABLE t2 (a int, b text); CREATE TABLE log (ev text, n int);`;
const alsoRule = "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES ('x', 1);";
const insteadRule = "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO u VALUES (NEW.a);";
const insteadReturning =
  "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO t2 VALUES (NEW.a, NEW.b) RETURNING *;";
const inserted = "INSERT INTO t VALUES (1, 'x')";
const withInsert = "WITH x AS (INSERT INTO t VALUES (1, 'x')) SELECT 1";
const noUpdate =
  "INSERT with ON CONFLICT clause cannot be used with table that has INSERT or UPDATE rules";
const returningRefused = (verb: string) =>
  `cannot perform ${verb} RETURNING on relation "t". You need an unconditional ON ${verb} DO INSTEAD rule with a RETURNING clause.`;
const inWith = (rule: string) =>
  `${rule} rules are not supported for data-modifying statements in WITH`;
const mergeSql = "MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DO NOTHING";
const mergeRefused =
  'cannot execute MERGE on relation "t". MERGE is not supported for relations with rules.';

/**
 * PostgreSQL 18.7's refusals of ADR 0061 Decision 11.5, all 0A000, and what it accepts: the
 * replay refuses with the same words, or accepts. `verb` is the replay's name for the statement.
 */
const decision115: readonly {
  readonly reason?: string;
  readonly setup: string;
  readonly sql: string;
  readonly verb: string;
}[] = [
  // RETURNING.
  {
    reason: returningRefused("INSERT"),
    setup: insteadRule,
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: returningRefused("INSERT"),
    setup: "CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING;",
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: returningRefused("INSERT"),
    setup: "CREATE RULE r AS ON INSERT TO t WHERE NEW.a > 5 DO INSTEAD NOTHING;",
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: returningRefused("INSERT"),
    setup: "CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTIFY foo;",
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: returningRefused("UPDATE"),
    setup: "CREATE RULE r AS ON UPDATE TO t DO INSTEAD NOTHING;",
    sql: "UPDATE t SET a = 2 RETURNING a",
    verb: "UPDATE public.t",
  },
  {
    reason: returningRefused("DELETE"),
    setup: "CREATE RULE r AS ON DELETE TO t DO INSTEAD NOTHING;",
    sql: "DELETE FROM t RETURNING a",
    verb: "DELETE FROM public.t",
  },
  { setup: alsoRule, sql: `${inserted} RETURNING a`, verb: "INSERT INTO public.t" },
  { setup: insteadReturning, sql: `${inserted} RETURNING a`, verb: "INSERT INTO public.t" },
  {
    reason: returningRefused("INSERT"),
    setup: `${insteadRule} ${alsoRule.replace("r AS", "r2 AS")}`,
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  {
    setup: `${insteadRule} CREATE RULE r2 AS ON INSERT TO t DO INSTEAD INSERT INTO t2 VALUES (NEW.a, NEW.b) RETURNING *;`,
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  {
    setup: `${alsoRule} ALTER TABLE t DISABLE RULE r;`,
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  {
    setup:
      "CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING; ALTER TABLE t ENABLE REPLICA RULE r;",
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  {
    setup: "CREATE RULE r AS ON DELETE TO t DO INSTEAD NOTHING;",
    sql: `${inserted} RETURNING a`,
    verb: "INSERT INTO public.t",
  },
  // ON CONFLICT: the rules that act and every UPDATE rule, in any state.
  {
    reason: noUpdate,
    setup: alsoRule,
    sql: `${inserted} ON CONFLICT DO NOTHING`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: noUpdate,
    setup: insteadRule,
    sql: `${inserted} ON CONFLICT DO NOTHING`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: noUpdate,
    setup: "CREATE RULE r AS ON INSERT TO t DO ALSO NOTIFY foo;",
    sql: `${inserted} ON CONFLICT DO NOTHING`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: noUpdate,
    setup: "CREATE RULE r AS ON UPDATE TO t DO ALSO NOTHING;",
    sql: `${inserted} ON CONFLICT (a) DO UPDATE SET b = 'y'`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: noUpdate,
    setup: "CREATE RULE r AS ON UPDATE TO t DO ALSO NOTHING; ALTER TABLE t DISABLE RULE r;",
    sql: `${inserted} ON CONFLICT DO NOTHING`,
    verb: "INSERT INTO public.t",
  },
  {
    setup: "CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING;",
    sql: `${inserted} ON CONFLICT DO NOTHING`,
    verb: "INSERT INTO public.t",
  },
  {
    setup: "CREATE RULE r AS ON INSERT TO t WHERE NEW.a > 5 DO INSTEAD NOTHING;",
    sql: `${inserted} ON CONFLICT DO NOTHING`,
    verb: "INSERT INTO public.t",
  },
  {
    setup: `${alsoRule} ALTER TABLE t DISABLE RULE r;`,
    sql: `${inserted} ON CONFLICT DO NOTHING`,
    verb: "INSERT INTO public.t",
  },
  {
    setup: "CREATE RULE r AS ON DELETE TO t DO ALSO NOTHING;",
    sql: `${inserted} ON CONFLICT DO NOTHING`,
    verb: "INSERT INTO public.t",
  },
  {
    reason: noUpdate,
    setup:
      "CREATE RULE r AS ON INSERT TO u DO ALSO INSERT INTO t VALUES (NEW.a, 'x') ON CONFLICT DO NOTHING; CREATE RULE s AS ON INSERT TO t DO ALSO NOTIFY foo;",
    sql: "INSERT INTO u VALUES (1)",
    verb: "INSERT INTO public.u",
  },
  // MERGE: every rule that fires, whatever its event, on a table or a view.
  { reason: mergeRefused, setup: alsoRule, sql: mergeSql, verb: "MERGE INTO public.t" },
  {
    reason: mergeRefused,
    setup: "CREATE RULE r AS ON DELETE TO t DO ALSO NOTHING; ALTER TABLE t ENABLE ALWAYS RULE r;",
    sql: mergeSql,
    verb: "MERGE INTO public.t",
  },
  {
    setup: "CREATE RULE r AS ON DELETE TO t DO ALSO NOTHING; ALTER TABLE t DISABLE RULE r;",
    sql: mergeSql,
    verb: "MERGE INTO public.t",
  },
  {
    setup: "CREATE RULE r AS ON DELETE TO t DO ALSO NOTHING; ALTER TABLE t ENABLE REPLICA RULE r;",
    sql: mergeSql,
    verb: "MERGE INTO public.t",
  },
  {
    setup: "CREATE RULE r AS ON DELETE TO u DO ALSO NOTHING;",
    sql: mergeSql,
    verb: "MERGE INTO public.t",
  },
  {
    reason: mergeRefused,
    setup: "CREATE RULE r AS ON DELETE TO t DO ALSO NOTHING;",
    sql: `WITH m AS (${mergeSql} RETURNING t.a) SELECT * FROM m`,
    verb: "SELECT",
  },
  // Data-modifying WITH parts: exactly one query may remain.
  {
    reason: inWith("DO INSTEAD NOTHING"),
    setup: "CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING;",
    sql: withInsert,
    verb: "SELECT",
  },
  { reason: inWith("DO ALSO"), setup: alsoRule, sql: withInsert, verb: "SELECT" },
  {
    reason: inWith("conditional DO INSTEAD"),
    setup:
      "CREATE RULE r AS ON INSERT TO t WHERE NEW.a > 5 DO INSTEAD INSERT INTO u VALUES (NEW.a);",
    sql: withInsert,
    verb: "SELECT",
  },
  {
    reason: inWith("multi-statement DO INSTEAD"),
    setup:
      "CREATE RULE r AS ON INSERT TO t DO INSTEAD (INSERT INTO log VALUES ('x', 1); INSERT INTO u VALUES (1));",
    sql: withInsert,
    verb: "SELECT",
  },
  {
    reason: inWith("DO INSTEAD NOTIFY"),
    setup: "CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTIFY foo;",
    sql: withInsert,
    verb: "SELECT",
  },
  {
    reason: inWith("conditional DO INSTEAD"),
    setup:
      "CREATE RULE r1 AS ON INSERT TO t WHERE NEW.a > 5 DO INSTEAD INSERT INTO u VALUES (NEW.a); CREATE RULE r2 AS ON INSERT TO t DO ALSO INSERT INTO log VALUES ('x', 1);",
    sql: withInsert,
    verb: "SELECT",
  },
  {
    reason: inWith("DO ALSO"),
    setup:
      "CREATE RULE r1 AS ON INSERT TO t DO ALSO INSERT INTO log VALUES ('x', 1); CREATE RULE r2 AS ON INSERT TO t WHERE NEW.a > 5 DO INSTEAD INSERT INTO u VALUES (NEW.a);",
    sql: withInsert,
    verb: "SELECT",
  },
  {
    reason: inWith("DO ALSO"),
    setup:
      "CREATE RULE r AS ON UPDATE TO t DO ALSO NOTHING; CREATE RULE s AS ON UPDATE TO t DO ALSO INSERT INTO log VALUES ('x', 1);",
    sql: "WITH x AS (UPDATE t SET a = 2) SELECT 1",
    verb: "SELECT",
  },
  {
    reason: inWith("DO ALSO"),
    setup:
      "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO u VALUES (NEW.a); CREATE RULE s AS ON INSERT TO u DO ALSO INSERT INTO log VALUES ('x', 1);",
    sql: withInsert,
    verb: "SELECT",
  },
  {
    reason: inWith("DO INSTEAD NOTHING"),
    setup:
      "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO u VALUES (NEW.a); CREATE RULE s AS ON INSERT TO u DO INSTEAD NOTHING;",
    sql: withInsert,
    verb: "SELECT",
  },
  {
    reason: inWith("DO ALSO"),
    setup: alsoRule,
    sql: "WITH x AS (INSERT INTO t VALUES (1, 'x') RETURNING a) SELECT * FROM x",
    verb: "SELECT",
  },
  {
    reason: returningRefused("INSERT"),
    setup:
      "CREATE RULE r AS ON INSERT TO t WHERE NEW.a > 5 DO INSTEAD INSERT INTO u VALUES (NEW.a);",
    sql: "WITH x AS (INSERT INTO t VALUES (1, 'x') RETURNING a) SELECT * FROM x",
    verb: "SELECT",
  },
  { setup: insteadRule, sql: withInsert, verb: "SELECT" },
  {
    setup: "CREATE RULE r AS ON INSERT TO t DO INSTEAD SELECT 1;",
    sql: withInsert,
    verb: "SELECT",
  },
  {
    setup: insteadReturning,
    sql: "WITH x AS (INSERT INTO t VALUES (1, 'x') RETURNING a) SELECT * FROM x",
    verb: "SELECT",
  },
  {
    setup: "CREATE RULE r AS ON INSERT TO t WHERE NEW.a > 5 DO INSTEAD NOTHING;",
    sql: withInsert,
    verb: "SELECT",
  },
  { setup: "CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING;", sql: withInsert, verb: "SELECT" },
  { setup: `${alsoRule} ALTER TABLE t DISABLE RULE r;`, sql: withInsert, verb: "SELECT" },
  { setup: "CREATE RULE r AS ON DELETE TO t DO ALSO NOTHING;", sql: withInsert, verb: "SELECT" },
  // A WITH on a statement a rule rewrites into several queries.
  {
    reason: "WITH cannot be used in a query that is rewritten by rules into multiple queries",
    setup: alsoRule,
    sql: "WITH c AS (SELECT 1 AS a) INSERT INTO t SELECT a, 'z' FROM c",
    verb: "INSERT INTO public.t",
  },
  {
    setup: alsoRule.replace("ALSO INSERT INTO log VALUES ('x', 1)", "ALSO NOTIFY foo"),
    sql: "WITH c AS (SELECT 1 AS a) INSERT INTO t SELECT a, 'z' FROM c",
    verb: "INSERT INTO public.t",
  },
  {
    setup: insteadRule,
    sql: "WITH c AS (SELECT 1 AS a) INSERT INTO t SELECT a, 'z' FROM c",
    verb: "INSERT INTO public.t",
  },
];

export const ruleFlowTests = (native: Native, server: NativeServer): void => {
  for (const { code, setup, sql, sqlstate, verb } of refusedRewrites) {
    native(`rule flows: PostgreSQL and the replay refuse alike: ${sql} (${sqlstate})`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup);
        const refused = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as { code: string; detail?: string; hint?: string; message: string };
        assert.equal(refused.code, sqlstate);
        const { detail, hint, message } = refused;
        const reason = `${message}${detail ? `. ${detail}` : ""}${hint ? ` ${hint}` : ""}`;
        const error = (await Effect.runPromise(
          Effect.flip(
            Effect.flatMap(dialect.parse(`${setup} ${sql};`), (ast) =>
              dialect.toDatabaseSchema(ast),
            ),
          ),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message]),
          [[code, `${verb}: ${reason}`]],
        );
      }),
    );
  }

  for (const { reason, setup, sql, verb } of decision115) {
    native(`rule flows: Decision 11.5, PostgreSQL and the replay agree: ${setup} ${sql}`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${tables} ${setup}`);
        const refused = (await client.query(sql).then(
          () => undefined,
          (error: unknown) => error,
        )) as { code: string; detail?: string; hint?: string; message: string } | undefined;
        const script = `${tables} ${setup} ${sql};`;
        const result = await Effect.runPromise(
          Effect.result(
            Effect.flatMap(dialect.parse(script), (ast) => dialect.toDatabaseSchema(ast)),
          ),
        );
        if (reason === undefined) {
          assert.equal(refused, undefined, refused?.message);
          assert.equal(result._tag, "Success", JSON.stringify(result));
          return;
        }
        assert.equal(refused?.code, "0A000");
        const { detail, hint, message } = refused!;
        assert.equal(
          detail ? `${message}. ${detail}` : hint ? `${message}. ${hint}` : message,
          reason,
        );
        assert.equal(result._tag, "Failure");
        assert.deepEqual(
          (result as { failure: SchemaDiffError }).failure.diagnostics.map((item) => [
            item.code,
            item.message,
          ]),
          [["IncompatibleChange", `${verb}: ${reason}`]],
        );
      }),
    );
  }

  native("rule flows: a single INSTEAD action under a WITH writes what its flow says", () =>
    server.withDatabase(async (client) => {
      const setup = `${tables} ${insteadRule}`;
      const sql = "WITH x AS (INSERT INTO t VALUES (1, 'x')) SELECT 1";
      await client.query(setup);
      await client.query(sql);
      const flows = flowsOf(`${setup} ${sql}`).filter((flow) => flow.write !== "none");
      assert.deepEqual(targets(flows), ["insert u"]);
      assert.deepEqual((await client.query("SELECT * FROM u")).rows, [{ a: 1 }]);
      assert.deepEqual((await client.query("SELECT * FROM t")).rows, []);
    }),
  );

  native("rule flows: RETURNING through an INSTEAD rule with RETURNING writes its table", () =>
    server.withDatabase(async (client) => {
      const setup = `${tables} ${insteadReturning}`;
      const sql = "INSERT INTO t VALUES (1, 'x') RETURNING a";
      await client.query(setup);
      assert.deepEqual((await client.query(sql)).rows, [{ a: 1 }]);
      const flows = flowsOf(`${setup} ${sql}`);
      assert.deepEqual(targets(flows), ["insert t2"]);
      const [row] = (await client.query("SELECT * FROM t2")).rows as Row[];
      for (const { column, value } of flows[0]!.assignments) {
        assert.equal(valueOn(value, {}), row![column], column);
      }
    }),
  );

  native("rule flows: an ALSO rule on INSERT writes after the statement, seeing its rows", () =>
    server.withDatabase(async (client) => {
      const setup = `CREATE TABLE t (a int, b text); CREATE TABLE log (ev text, n int, c bigint);
        CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (NEW.b, NEW.a, (SELECT count(*) FROM t));`;
      const sql = "INSERT INTO t VALUES (1, 'x')";
      await client.query(setup);
      await client.query(sql);
      const flows = flowsOf(`${setup} ${sql}`);
      assert.deepEqual(targets(flows), ["insert t", "insert log"]);
      const [row] = (await client.query("SELECT * FROM t")).rows as Row[];
      for (const { column, value } of flows[0]!.assignments) {
        assert.equal(valueOn(value, {}), row![column], column);
      }
      // The action counted the row the statement inserted: a value the snapshot before cannot
      // give, which the flow leaves opaque.
      const [logged] = (await client.query("SELECT * FROM log")).rows as Row[];
      assert.deepEqual(logged, { c: "1", ev: "x", n: 1 });
      assert.equal(flows[1]!.rows.shape._tag, "Opaque");
    }),
  );

  native("rule flows: an ALSO rule on DELETE writes before the statement, over its rows", () =>
    server.withDatabase(async (client) => {
      const setup = `CREATE TABLE t (a int, b int); CREATE TABLE log (ev text, n int);
        CREATE RULE r AS ON DELETE TO t DO ALSO INSERT INTO log VALUES ('del', OLD.a);`;
      const sql = "DELETE FROM t WHERE a >= 2";
      await client.query(setup);
      await client.query("INSERT INTO t VALUES (1, 1), (2, 2), (3, 3)");
      const before = (await client.query("SELECT * FROM t")).rows as Row[];
      await client.query(sql);
      const flows = flowsOf(`${setup} ${sql}`);
      assert.deepEqual(targets(flows), ["insert log", "delete t"]);
      const logged = (await client.query("SELECT ev, n FROM log ORDER BY n")).rows as Row[];
      const expected = selected(flows[0]!, before).map((row) =>
        Object.fromEntries(
          flows[0]!.assignments.map(({ column, value }) => [column, valueOn(value, row)]),
        ),
      );
      assert.deepEqual(logged, expected);
      const left = (await client.query("SELECT * FROM t ORDER BY a")).rows as Row[];
      const deleted = selected(flows[1]!, before);
      assert.deepEqual(
        left,
        before.filter((row) => !deleted.includes(row)),
      );
    }),
  );

  native("rule flows: a conditional INSTEAD rule splits the rows by its condition", () =>
    server.withDatabase(async (client) => {
      const setup = `CREATE TABLE t (a int, b int); CREATE TABLE log (ev text, n int);
        CREATE RULE r AS ON DELETE TO t WHERE OLD.b < 0 DO INSTEAD INSERT INTO log VALUES ('kept', OLD.a);`;
      const sql = "DELETE FROM t";
      await client.query(setup);
      await client.query("INSERT INTO t VALUES (1, 1), (2, 2), (3, -5)");
      const before = (await client.query("SELECT * FROM t ORDER BY a")).rows as Row[];
      await client.query(sql);
      const flows = flowsOf(`${setup} ${sql}`);
      assert.deepEqual(targets(flows), ["insert log", "delete t"]);
      const logged = (await client.query("SELECT n FROM log ORDER BY n")).rows as Row[];
      assert.deepEqual(
        logged.map((row) => row["n"]),
        selected(flows[0]!, before).map((row) => row["a"]),
      );
      // The statement keeps the rows where the condition is not true. `IS NOT TRUE` lowers to an
      // opaque condition: every row PostgreSQL deletes is one the flow may select.
      const left = (await client.query("SELECT * FROM t ORDER BY a")).rows as Row[];
      assert.deepEqual(left, [{ a: 3, b: -5 }]);
      const { shape } = flows[1]!.rows;
      assert.equal(shape._tag, "Filtered");
      const may = before.filter(
        (row) => shape._tag !== "Filtered" || holds(shape.condition, row) !== false,
      );
      for (const row of before.filter((item) => !left.some((kept) => kept["a"] === item["a"]))) {
        assert.ok(may.includes(row), JSON.stringify(row));
      }
    }),
  );

  native("rule flows: an INSTEAD rule on a view writes what its flow says", () =>
    server.withDatabase(async (client) => {
      const setup = `CREATE TABLE t (a int, b text DEFAULT 'd'); CREATE VIEW v AS SELECT DISTINCT a FROM t;
        CREATE RULE r AS ON INSERT TO v DO INSTEAD INSERT INTO t (a) VALUES (NEW.a);`;
      const sql = "INSERT INTO v VALUES (7)";
      await client.query(setup);
      await client.query(sql);
      const flows = flowsOf(`${setup} ${sql}`);
      assert.deepEqual(targets(flows), ["insert t"]);
      const [row] = (await client.query("SELECT * FROM t")).rows as Row[];
      for (const { column, value } of flows[0]!.assignments) {
        assert.equal(valueOn(value, {}), row![column], column);
      }
      assert.deepEqual(row, { a: 7, b: "d" });
    }),
  );
};
