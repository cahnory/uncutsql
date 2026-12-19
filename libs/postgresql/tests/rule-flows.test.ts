// ADR 0061 Decisions 11.3, 11.4, 4.1 and 8.2 (PGO-09-4): INSERT, UPDATE and DELETE on relations
// with rules lower to the queries PostgreSQL rewrites them into, in its order, on one snapshot.
// PostgreSQL's side is in native/rule-flows.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DataFlow, SchemaDiffError, StatementFlow, ValueExpression } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const base = `CREATE TABLE t (a int, b text);
CREATE TABLE u (a int);
CREATE TABLE log (ev text, n bigint);
`;

/** The data flows of `sql`, whose last statement is its only data statement, in order. */
const flowsOf = (sql: string): readonly DataFlow[] => {
  const all = Effect.runSync(
    Effect.flatMap(dialect.parse(`${base}${sql};`), (ast) => dialect.toDataFlow!(ast)),
  ) as readonly StatementFlow[];
  const flows = all.filter((flow): flow is DataFlow => flow._tag === "DataFlow");
  // Every flow of the rewrite carries the statement's index.
  assert.equal(new Set(flows.map((flow) => flow.statement)).size, Math.min(flows.length, 1), sql);
  return flows;
};
/** A value without its implicit conversion. */
const unconverted = (value: ValueExpression): ValueExpression =>
  value._tag === "Convert" ? unconverted(value.value) : value;
const written = (flows: readonly DataFlow[]) =>
  flows.map((flow) => [flow.write, flow.target?.name] as const);
const literals = (flow: DataFlow) =>
  Object.fromEntries(
    flow.assignments.map(({ column, value }) => [
      column,
      unconverted(value)._tag === "Literal"
        ? (unconverted(value) as { value: unknown }).value
        : unconverted(value)._tag,
    ]),
  );
const accepts = (script: string) =>
  Result.isSuccess(
    Effect.runSync(Effect.result(Effect.flatMap(dialect.parse(script), dialect.toDatabaseSchema))),
  );
const refusal = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(`${base}${sql};`), dialect.toDatabaseSchema)),
  );
  assert.ok(Result.isFailure(result), sql);
  return (result.failure as SchemaDiffError).diagnostics.map(
    (item) => [item.code, item.message] as const,
  );
};

test("ALSO on INSERT runs after the statement, and an action reading the target is opaque", () => {
  const flows = flowsOf(`CREATE RULE r AS ON INSERT TO t
    DO ALSO INSERT INTO log VALUES ('ins', (SELECT count(*) FROM t));
    INSERT INTO t VALUES (1, 'x')`);
  assert.deepEqual(written(flows), [
    ["insert", "t"],
    ["insert", "log"],
  ]);
  assert.deepEqual(literals(flows[0]!), { a: 1, b: "x" });
  assert.equal(flows[1]!.rows.shape._tag, "Opaque");
  assert.deepEqual(literals(flows[1]!), { ev: "Opaque", n: "Opaque" });
});

test("NEW is the inserted rows: an action that reads only NEW stays exact", () => {
  const flows =
    flowsOf(`CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (NEW.b, NEW.a);
    INSERT INTO t VALUES (1, 'x')`);
  assert.deepEqual(written(flows), [
    ["insert", "t"],
    ["insert", "log"],
  ]);
  assert.deepEqual(literals(flows[1]!), { ev: "x", n: 1 });
  assert.notEqual(flows[1]!.rows.shape._tag, "Opaque");
});

test("ALSO on UPDATE and DELETE runs its actions before the statement", () => {
  const rules = `CREATE RULE ru AS ON UPDATE TO t DO ALSO INSERT INTO log VALUES ('upd', OLD.a);
    CREATE RULE rd AS ON DELETE TO t DO ALSO INSERT INTO log VALUES ('del', OLD.a);`;
  const updated = flowsOf(`${rules} UPDATE t SET a = 2 WHERE a = 1`);
  assert.deepEqual(written(updated), [
    ["insert", "log"],
    ["update", "t"],
  ]);
  // The action reads the rows the statement selects: t's, before the statement writes them.
  assert.deepEqual(updated[0]!.rows.sources, [{ name: "t", schema: "public" }]);
  assert.notEqual(updated[0]!.rows.shape._tag, "Opaque");
  assert.deepEqual(unconverted(updated[0]!.assignments[1]!.value), {
    _tag: "Column",
    column: "a",
    table: { name: "t", schema: "public" },
  });
  assert.deepEqual(written(flowsOf(`${rules} DELETE FROM t WHERE a = 1`)), [
    ["insert", "log"],
    ["delete", "t"],
  ]);
});

test("an unconditional INSTEAD rule replaces the statement, and NOTHING adds nothing", () => {
  assert.deepEqual(
    written(
      flowsOf(`CREATE RULE r AS ON DELETE TO t DO INSTEAD UPDATE u SET a = 0 WHERE u.a = OLD.a;
        DELETE FROM t WHERE b = 'x'`),
    ),
    [["update", "u"]],
  );
  assert.deepEqual(
    written(flowsOf(`CREATE RULE r AS ON DELETE TO t DO INSTEAD NOTHING; DELETE FROM t`)),
    [],
  );
  assert.deepEqual(
    written(flowsOf(`CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING; INSERT INTO t VALUES (1)`)),
    [["insert", "t"]],
  );
});

test("a conditional INSTEAD rule filters its actions by the condition and the statement by its negation", () => {
  const flows = flowsOf(`CREATE RULE r AS ON INSERT TO t WHERE NEW.a < 0
    DO INSTEAD INSERT INTO log VALUES ('neg', NEW.a);
    INSERT INTO t VALUES (-1, 'x')`);
  assert.deepEqual(written(flows), [
    ["insert", "t"],
    ["insert", "log"],
  ]);
  for (const flow of flows) {
    assert.notEqual(flow.rows.shape._tag, "Total", JSON.stringify(flow.rows));
  }
  const deleted = flowsOf(`CREATE RULE r AS ON DELETE TO t WHERE OLD.a < 0
    DO INSTEAD INSERT INTO log VALUES ('del', OLD.a);
    DELETE FROM t`);
  assert.deepEqual(written(deleted), [
    ["insert", "log"],
    ["delete", "t"],
  ]);
  assert.equal(deleted[1]!.rows.shape._tag, "Filtered");
});

test("actions are rewritten again by the rules of the relations they write", () => {
  const flows = flowsOf(`CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO u VALUES (NEW.a);
    CREATE RULE s AS ON INSERT TO u DO ALSO INSERT INTO log VALUES ('u', NEW.a);
    INSERT INTO t VALUES (1, 'x')`);
  assert.deepEqual(written(flows), [
    ["insert", "t"],
    ["insert", "u"],
    ["insert", "log"],
  ]);
});

test("a rule cycle is refused as PostgreSQL refuses it", () => {
  assert.deepEqual(
    refusal(`CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO u VALUES (NEW.a);
      CREATE RULE s AS ON INSERT TO u DO ALSO INSERT INTO t VALUES (NEW.a);
      INSERT INTO t VALUES (1, 'x')`),
    [
      [
        "IncompatibleChange",
        'INSERT INTO public.t: infinite recursion detected in rules for relation "t"',
      ],
    ],
  );
});

test("a disabled or replica rule does not fire", () => {
  const rule = "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES ('x', 1);";
  for (const state of ["DISABLE RULE r", "ENABLE REPLICA RULE r"]) {
    assert.deepEqual(
      written(flowsOf(`${rule} ALTER TABLE t ${state}; INSERT INTO t VALUES (1, 'x')`)),
      [["insert", "t"]],
      state,
    );
  }
  assert.deepEqual(
    written(flowsOf(`${rule} ALTER TABLE t ENABLE ALWAYS RULE r; INSERT INTO t VALUES (1, 'x')`)),
    [["insert", "log"]],
  );
});

test("an INSTEAD rule on a view comes first and makes it writable", () => {
  const view = "CREATE VIEW v AS SELECT DISTINCT a FROM t;";
  const flows =
    flowsOf(`${view} CREATE RULE r AS ON INSERT TO v DO INSTEAD INSERT INTO t (a) VALUES (NEW.a);
    INSERT INTO v VALUES (3)`);
  assert.deepEqual(written(flows), [["insert", "t"]]);
  assert.deepEqual(literals(flows[0]!), { a: 3, b: "Null" });
  assert.deepEqual(
    refusal(`${view} CREATE RULE r AS ON INSERT TO v WHERE NEW.a > 0 DO INSTEAD INSERT INTO t (a) VALUES (NEW.a);
      INSERT INTO v VALUES (3)`),
    [
      [
        "IncompatibleChange",
        'INSERT INTO public.v: cannot insert into view "v". Views with conditional DO INSTEAD rules are not automatically updatable. To enable inserting into the view, provide an INSTEAD OF INSERT trigger or an unconditional ON INSERT DO INSTEAD rule.',
      ],
    ],
  );
});

test("a volatile call in a fired action writes every table", () => {
  const flows = flowsOf(`CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1';
    CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES ('x', f());
    INSERT INTO t VALUES (1, 'x')`);
  assert.equal(flows[1]!.sideWrites, "every table");
});

test("RETURNING, ON CONFLICT, MERGE and data-modifying WITH are refused as PostgreSQL refuses them", () => {
  const also = "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES ('x', 1);";
  const instead = "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO u VALUES (NEW.a);";
  const cases: readonly (readonly [string, string, string])[] = [
    [
      instead,
      "INSERT INTO t VALUES (1, 'x') RETURNING a",
      'INSERT INTO public.t: cannot perform INSERT RETURNING on relation "t". You need an unconditional ON INSERT DO INSTEAD rule with a RETURNING clause.',
    ],
    [
      also,
      "INSERT INTO t VALUES (1, 'x') ON CONFLICT DO NOTHING",
      "INSERT INTO public.t: INSERT with ON CONFLICT clause cannot be used with table that has INSERT or UPDATE rules",
    ],
    [
      also,
      "MERGE INTO t USING u ON t.a = u.a WHEN NOT MATCHED THEN INSERT VALUES (u.a)",
      'MERGE INTO public.t: cannot execute MERGE on relation "t". MERGE is not supported for relations with rules.',
    ],
    [
      also,
      "WITH x AS (INSERT INTO t VALUES (1, 'x')) SELECT 1",
      "SELECT: DO ALSO rules are not supported for data-modifying statements in WITH",
    ],
    [
      also,
      "WITH c AS (SELECT 1 AS a) INSERT INTO t SELECT a, 'z' FROM c",
      "INSERT INTO public.t: WITH cannot be used in a query that is rewritten by rules into multiple queries",
    ],
  ];
  for (const [rule, sql, message] of cases) {
    assert.deepEqual(refusal(`${rule} ${sql}`), [["IncompatibleChange", message]], sql);
  }
});

test("a disabled or replica rule does not refuse RETURNING or MERGE, a disabled UPDATE rule refuses ON CONFLICT", () => {
  const rule = "CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING;";
  for (const state of ["DISABLE RULE r", "ENABLE REPLICA RULE r"]) {
    for (const sql of [
      "INSERT INTO t VALUES (1, 'x') RETURNING a",
      "MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DO NOTHING",
      "WITH x AS (INSERT INTO t VALUES (1, 'x')) SELECT 1",
    ]) {
      assert.ok(accepts(`${base}${rule} ALTER TABLE t ${state}; ${sql};`), `${state} ${sql}`);
    }
  }
  assert.equal(
    refusal(`CREATE RULE r AS ON UPDATE TO t DO ALSO NOTHING; ALTER TABLE t DISABLE RULE r;
      INSERT INTO t VALUES (1, 'x') ON CONFLICT DO NOTHING`).length,
    1,
  );
});

test("a single unconditional INSTEAD action is modelled under a WITH and with a RETURNING", () => {
  const instead = "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO u VALUES (NEW.a);";
  const part = flowsOf(`${instead} WITH x AS (INSERT INTO t VALUES (1, 'x')) SELECT 1`);
  assert.deepEqual(written(part.filter((flow) => flow.write !== "none")), [["insert", "u"]]);
  assert.deepEqual(literals(part.find((flow) => flow.write === "insert")!), { a: 1 });
  const returning = flowsOf(`CREATE TABLE t2 (a int, b text);
    CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO t2 VALUES (NEW.a, NEW.b) RETURNING *;
    INSERT INTO t VALUES (1, 'x') RETURNING a`);
  assert.deepEqual(written(returning), [["insert", "t2"]]);
  const read = flowsOf(`CREATE TABLE t2 (a int, b text);
    CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO t2 VALUES (NEW.a, NEW.b) RETURNING *;
    WITH x AS (INSERT INTO t VALUES (1, 'x') RETURNING a) INSERT INTO u SELECT a FROM x`);
  assert.deepEqual(written(read), [
    ["insert", "t2"],
    ["insert", "u"],
  ]);
  // What the statement does with the rows of the rule's RETURNING is not known.
  assert.equal(read[1]!.rows.shape._tag, "Opaque");
});

test("a rule reached through an automatic view update is not modelled yet", () => {
  const over = "CREATE VIEW v AS SELECT a, b FROM t;";
  const also = "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES ('x', 1);";
  const through = (rule: string, view: string, table: string) =>
    `rule ${rule} on public.${table} applies to it through the automatically updatable view public.${view}, and that rewrite is not modelled yet`;
  const cases: readonly (readonly [string, string])[] = [
    // (a) the base table has a rule.
    [`${over} ${also} INSERT INTO v VALUES (1, 'x')`, through("r", "v", "t")],
    // (b) the same write as a WITH part of a SELECT and of a DML statement.
    [`${over} ${also} WITH x AS (INSERT INTO v VALUES (1, 'x')) SELECT 1`, through("r", "v", "t")],
    [
      `${over} ${also} WITH x AS (INSERT INTO v VALUES (1, 'x')) INSERT INTO u VALUES (2)`,
      through("r", "v", "t"),
    ],
    [
      `${over} ${also} WITH x AS (INSERT INTO v VALUES (1, 'x')) DELETE FROM u`,
      through("r", "v", "t"),
    ],
    // (c) the rule is on a view between the written view and the table.
    [
      `CREATE VIEW v2 AS SELECT a, b FROM t; CREATE VIEW v1 AS SELECT a, b FROM v2;
       CREATE RULE r AS ON INSERT TO v2 DO ALSO INSERT INTO log VALUES ('x', 1);
       INSERT INTO v1 VALUES (1, 'x')`,
      through("r", "v1", "v2"),
    ],
  ];
  for (const [sql, reason] of cases) {
    const found = refusal(sql);
    assert.equal(found.length, 1, sql);
    assert.equal(found[0]![0], "NotModelledYet", sql);
    assert.ok(found[0]![1].endsWith(reason), `${sql}: ${found[0]![1]}`);
  }
  // Without rules the same chains stay modelled.
  const plain = flowsOf(`${over} INSERT INTO v VALUES (1, 'x')`);
  assert.deepEqual(written(plain), [["insert", "t"]]);
  const chain =
    flowsOf(`CREATE VIEW v2 AS SELECT a, b FROM t; CREATE VIEW v1 AS SELECT a, b FROM v2;
    INSERT INTO v1 VALUES (1, 'x')`);
  assert.deepEqual(written(chain), [["insert", "t"]]);
  const part = flowsOf(`${over} WITH x AS (INSERT INTO v VALUES (1, 'x')) SELECT 1`);
  assert.deepEqual(written(part.filter((flow) => flow.write !== "none")), [["insert", "t"]]);
});

test("the data flows of a statement a rule reaches through a view are refused, not lowered", () => {
  const result = Effect.runSync(
    Effect.result(
      Effect.flatMap(
        dialect.parse(`${base}CREATE VIEW v AS SELECT a, b FROM t;
          CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES ('x', 1);
          INSERT INTO v VALUES (1, 'x');`),
        (ast) => dialect.toDataFlow!(ast),
      ),
    ),
  );
  assert.ok(Result.isFailure(result));
});
