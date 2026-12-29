import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { classifyFlows } from "@uncutsql/core";
import type { DatabaseSchema, StatementFlow } from "@uncutsql/core";

import { combineDocuments } from "../src/documents.ts";
import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (source: string) => run(document(schema, trivia).decode(source));
const flowsOf = (source: string, externals?: DatabaseSchema["externals"]) =>
  run(dialect.toDataFlow!(parse(source), externals && { externals }));

const table = (name: string) => ({ name });
const column = (name: string, of = "t") => ({ column: name, table: table(of) });

/** The steps of the last statement of `source`. */
const steps = (source: string) => {
  const flow = flowsOf(source).at(-1)!;
  assert.equal(flow._tag, "StructureFlow", source);
  return flow._tag === "StructureFlow" ? flow.steps : [];
};

const literal = (value: unknown) => ({ _tag: "Literal", value });
const now = { _tag: "Call", args: [], function: "now", mayError: false, volatile: true };
const identity = { _tag: "Call", args: [], function: "identity", mayError: false, volatile: true };
const opaque = (...reads: unknown[]) => ({ _tag: "Opaque", reads });

test("mysql: CREATE TABLE gives the default content and generation mark of each column", () => {
  const [created, skipped] = flowsOf(`
    CREATE TABLE t (
      id INT AUTO_INCREMENT PRIMARY KEY, a INT, b INT DEFAULT 1, c INT DEFAULT -2,
      d VARCHAR(5) DEFAULT 'x', e INT DEFAULT NULL, f DATETIME DEFAULT CURRENT_TIMESTAMP,
      g INT DEFAULT (a + 1), h INT AS (a + b) STORED
    );
    CREATE TABLE IF NOT EXISTS t (
      id INT AUTO_INCREMENT PRIMARY KEY, a INT, b INT DEFAULT 1, c INT DEFAULT -2,
      d VARCHAR(5) DEFAULT 'x', e INT DEFAULT NULL, f DATETIME DEFAULT CURRENT_TIMESTAMP,
      g INT DEFAULT (a + 1), h INT AS (a + b) STORED
    );`);
  assert.deepEqual(created, {
    _tag: "StructureFlow",
    statement: 0,
    steps: [
      {
        _tag: "TableCreated",
        columns: [
          { column: "id", content: identity },
          { column: "a", content: { _tag: "Null" } },
          { column: "b", content: literal(1) },
          { column: "c", content: literal(-2) },
          { column: "d", content: literal("x") },
          { column: "e", content: { _tag: "Null" } },
          { column: "f", content: now },
          { column: "g", content: opaque(column("a")) },
          {
            column: "h",
            content: opaque(column("a"), column("b")),
            generated: { reads: ["a", "b"] },
          },
        ],
        table: table("t"),
      },
    ],
  });
  assert.deepEqual(skipped, { _tag: "StructureFlow", statement: 1, steps: [] });
});

test("mysql: table and database drops and renames", () => {
  const dropped = (name: string, database?: string) => ({
    _tag: "TableDropped",
    table: database ? { name, schema: database } : table(name),
  });
  assert.deepEqual(steps("CREATE TABLE a (x INT); CREATE TABLE b (x INT); DROP TABLE a, b;"), [
    dropped("a"),
    dropped("b"),
  ]);
  assert.deepEqual(
    steps(`CREATE DATABASE d; CREATE TABLE d.a (x INT); CREATE TABLE o (x INT);
      CREATE TABLE d.b (x INT); DROP DATABASE d;`),
    [dropped("a", "d"), dropped("b", "d")],
  );
  const renamed = (from: string, to: string) => ({
    _tag: "TableRenamed",
    from: table(from),
    to: table(to),
  });
  assert.deepEqual(
    steps("CREATE TABLE a (x INT); CREATE TABLE b (y INT); RENAME TABLE a TO c, b TO a, c TO b;"),
    [renamed("a", "c"), renamed("b", "a"), renamed("c", "b")],
  );
});

test("mysql: ALTER TABLE adds, drops and renames columns, also under swapped names", () => {
  const base = "CREATE TABLE t (a INT, b INT, c INT);";
  assert.deepEqual(steps(`${base} ALTER TABLE t ADD COLUMN d INT DEFAULT 3, DROP COLUMN c;`), [
    { _tag: "ColumnDropped", column: "c", table: table("t") },
    { _tag: "ColumnAdded", column: "d", content: literal(3), table: table("t") },
  ]);
  const renamed = (from: string, to: string) => ({
    _tag: "ColumnRenamed",
    from,
    table: table("t"),
    to,
  });
  assert.deepEqual(steps(`${base} ALTER TABLE t RENAME COLUMN a TO b, RENAME COLUMN b TO c2;`), [
    renamed("b", "c2"),
    renamed("a", "b"),
  ]);
  assert.deepEqual(steps(`${base} ALTER TABLE t RENAME COLUMN a TO b, RENAME COLUMN b TO a;`), [
    renamed("a", "a\0"),
    renamed("b", "a"),
    renamed("a\0", "b"),
  ]);
});

test("mysql: MODIFY and CHANGE convert a column whose data type changes", () => {
  const base = "CREATE TABLE t (a INT, b VARCHAR(10), c BOOLEAN);";
  const read = (name: string) => ({ _tag: "Column", ...column(name) });
  const converted = (name: string, value: unknown) => ({
    _tag: "ColumnConverted",
    column: name,
    table: table("t"),
    value,
  });
  assert.deepEqual(steps(`${base} ALTER TABLE t CHANGE COLUMN a d BIGINT;`), [
    { _tag: "ColumnRenamed", from: "a", table: table("t"), to: "d" },
    converted("d", {
      _tag: "Convert",
      failure: "garbage",
      from: "INT",
      kind: "implicit",
      mayError: true,
      to: "BIGINT",
      value: read("d"),
    }),
  ]);
  assert.deepEqual(
    steps(`${base} ALTER TABLE t MODIFY COLUMN b VARCHAR(10) CHARACTER SET latin1;`),
    [converted("b", read("b"))],
  );
  assert.deepEqual(steps(`${base} ALTER TABLE t MODIFY COLUMN c TINYINT;`), [
    converted("c", read("c")),
  ]);
  assert.deepEqual(steps(`${base} ALTER TABLE t MODIFY COLUMN a INT NOT NULL FIRST;`), []);
});

test("mysql: generated columns are recomputed and materialized", () => {
  const base = "CREATE TABLE t (a INT, b INT AS (a + 1) STORED);";
  assert.deepEqual(steps(`${base} ALTER TABLE t MODIFY COLUMN b INT AS (a + 2) STORED;`), [
    { _tag: "ColumnRecomputed", column: "b", reads: ["a"], table: table("t") },
  ]);
  assert.deepEqual(steps(`${base} ALTER TABLE t MODIFY COLUMN b INT;`), [
    { _tag: "ColumnMaterialized", column: "b", table: table("t") },
  ]);
});

test("mysql: structural statements without content effect give one flow without steps", () => {
  const flows = flowsOf(`
    CREATE DATABASE d;
    ALTER DATABASE d CHARACTER SET utf8mb4;
    CREATE TABLE t (a INT);
    CREATE INDEX i ON t (a);
    CREATE VIEW v AS SELECT a FROM t;
    ALTER TABLE t ADD INDEX j (a);
    DECLARE EXTERNAL TABLE e.x (a INT);
    DROP VIEW v;`);
  assert.deepEqual(
    flows.map((flow) => flow.statement),
    [0, 1, 2, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(flows[5], {
    _tag: "StructureFlow",
    statement: 5,
    steps: [],
    touches: [table("t")],
  });
  assert.deepEqual(flows[3], { _tag: "StructureFlow", statement: 3, steps: [] });
});

test("mysql: the flows of combined documents hold their document", () => {
  const flows = run(
    dialect.toDataFlow!(
      combineDocuments([parse("CREATE TABLE t (a INT);"), parse("DELETE FROM t;")]),
    ),
  );
  assert.deepEqual(
    flows.map(({ document, statement }) => [document, statement]),
    [
      [0, 0],
      [1, 0],
    ],
  );
});

test("mysql: the generated guard forms are plumbing, and dropping them has no step", () => {
  const source = `
    CREATE TABLE t (a INT, b INT);
    ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE);
    ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_2 CHECK (a IS NULL);
    ALTER TABLE t DROP CHECK __uncutsql_guard_1;`;
  const flows = flowsOf(source);
  const guard = (statement: number, column?: string) => ({
    _tag: "DataFlow",
    assignments: [],
    guard: { kind: "drop", table: table("t"), ...(column ? { column } : {}) },
    mayAbort: true,
    reads: column ? [{ column, table: table("t") }] : [],
    rows: { shape: { _tag: "Total" }, sources: [] },
    sideWrites: [],
    statement,
    write: "none",
  });
  assert.deepEqual(flows.slice(1, 3), [guard(1), guard(2, "a")]);
  assert.deepEqual(flows[3], {
    _tag: "StructureFlow",
    statement: 3,
    steps: [],
    touches: [table("t")],
  });
  const model = run(toDatabaseSchema(parse("CREATE TABLE t (a INT, b INT);")));
  assert.deepEqual(
    classifyFlows({ after: model, before: model, decisions: [], flows: flows.slice(1, 3) }).map(
      (item) => item.class,
    ),
    ["plumbing", "plumbing"],
  );
});

test("mysql: an authored check is not a guard", () => {
  for (const check of [
    "CONSTRAINT __uncutsql_guard_1 CHECK (a IS NOT NULL)",
    "CONSTRAINT guard_1 CHECK (FALSE)",
  ]) {
    assert.equal(
      flowsOf(`CREATE TABLE t (a INT); ALTER TABLE t ADD ${check};`).at(-1)!._tag,
      "StructureFlow",
      check,
    );
  }
});

const data = (flows: readonly StatementFlow[]) => flows.filter((flow) => flow._tag === "DataFlow");

test("mysql: data statements are coarse flows", () => {
  const [update, insert, filtered, deleted, truncated] = data(
    flowsOf(`
      CREATE TABLE t (a INT, b INT, u TIMESTAMP ON UPDATE CURRENT_TIMESTAMP);
      UPDATE t SET a = b WHERE b > 0;
      INSERT INTO t (a) VALUES (1);
      DELETE FROM t WHERE a = 1;
      DELETE FROM t;
      TRUNCATE t;`),
  );
  assert.deepEqual(update, {
    _tag: "DataFlow",
    assignments: [
      { column: "a", value: opaque(column("b")) },
      { column: "u", value: opaque(column("b")) },
    ],
    mayAbort: true,
    reads: [column("b")],
    rows: { shape: { _tag: "Opaque" }, sources: [] },
    sideWrites: [],
    statement: 1,
    target: table("t"),
    write: "update",
  });
  assert.deepEqual(
    insert!.assignments.map((item) => item.column),
    ["a", "b", "u"],
  );
  assert.deepEqual(
    [filtered, deleted, truncated].map((flow) => [flow!.write, flow!.rows.shape._tag]),
    [
      ["delete", "Opaque"],
      ["delete", "Total"],
      ["truncate", "Total"],
    ],
  );
});

test("mysql: a write to a table with or under a foreign key may write every table", () => {
  const flows = data(
    flowsOf(`
      CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (p INT, FOREIGN KEY (p) REFERENCES p (id) ON DELETE CASCADE);
      DELETE FROM p;
      DELETE FROM c;`),
  );
  assert.deepEqual(
    flows.map((flow) => flow.sideWrites),
    ["every table", "every table"],
  );
});

test("mysql: toDataFlow reads externals and fails as the replay does", () => {
  const externals = run(toDatabaseSchema(parse("DECLARE EXTERNAL TABLE e.x (a INT);"))).externals!;
  assert.equal(data(flowsOf("DELETE FROM e.x;", externals))[0]!.write, "delete");
  assert.ok(
    Result.isFailure(run(Effect.result(dialect.toDataFlow!(parse("DELETE FROM missing;"))))),
  );
});
