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
