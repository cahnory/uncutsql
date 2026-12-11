import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  classifyFlows,
  generatedColumns,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  tableKey,
} from "@uncutsql/core";
import type { DataFlow, MigrationDecision, StatementFlow, StructureFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));
const model = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const answers = {
  column: { action: "drop" },
  type_change_failure: { action: "accept_failure" },
  type_change_loss: { action: "guard" },
} as const;

/**
 * The flows of what `generate` writes from `before` to `after`, over `before`, with those of the
 * migration alone and their classes.
 */
const generated = (before: string, after: string, answer: object = {}) => {
  const pending = prepare(before, after);
  const decisions = pending.decisions.map((decision) => ({
    ...decision,
    resolution:
      (answer as Record<string, object>)["kind" in decision ? decision.kind! : "column"] ??
      answers["kind" in decision ? decision.kind! : "column"],
  })) as MigrationDecision[];
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(
      pending.before,
      pending.after,
      { ...pending, decisions },
      dialect.typeChange,
    ),
  );
  const sql = Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), pending.before, pending.after),
      dialect.encodeMigration,
    ),
  );
  const prefix = Effect.runSync(dialect.parse(before)).length;
  const own = flows(`${before};\n${sql}`).slice(prefix);
  const classes = classifyFlows({
    after: pending.after,
    before: pending.before,
    decisions,
    flows: own,
    typeChange: dialect.typeChange,
  });
  return { classes, own, sql };
};
const prepare = (before: string, after: string) =>
  Effect.runSync(prepareMigrationDecisions(model(before), model(after), dialect.typeChange));

const data = (own: readonly StatementFlow[]) =>
  own.filter((flow): flow is DataFlow => flow._tag === "DataFlow");
const guards = (own: readonly StatementFlow[]) =>
  data(own).flatMap((flow) => (flow.guard ? [flow.guard] : []));
const copyOf = (own: readonly StatementFlow[]) =>
  data(own).find((flow) => flow.target?.name === "__uncutsql_rebuild")!;
const allPlumbing = ({ classes, sql }: ReturnType<typeof generated>) =>
  assert.deepEqual(
    classes.filter((item) => item.class !== "plumbing"),
    [],
    sql,
  );

const identity = {
  _tag: "Call",
  args: [],
  function: "identity",
  mayError: false,
  volatile: true,
} as const;
const id = (name: string) => ({ catalog: "main", name });
const ref = (table: string, column: string) => ({ column, table: id(table) });
const integer = (value: number) => ({
  _tag: "Literal",
  domain: { kind: "integer", maximum: String(value), minimum: String(value) },
  value,
});
const string = (value: string) => ({
  _tag: "Literal",
  domain: { class: "sqlite:non-numeric", kind: "text", values: [value] },
  value,
});

test("a rebuild with type changes, guards and a fallback is plumbing", () => {
  const result = generated(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT, c TEXT, d TEXT DEFAULT 'x')",
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b NUMERIC, c REAL, d TEXT DEFAULT 'x', e INTEGER DEFAULT -2, f)",
    { type_change_failure: { fallback: { literal: 0 } } },
  );
  allPlumbing(result);
  const copy = copyOf(result.own);
  assert.equal(copy.write, "insert");
  assert.equal(copy.mayAbort, true);
  assert.deepEqual(copy.rows, { shape: { _tag: "Total" }, sources: [id("t")] });
  const values = Object.fromEntries(copy.assignments.map((item) => [item.column, item.value]));
  assert.deepEqual(values["id"], { _tag: "Column", ...ref("t", "id") });
  assert.equal(values["a"]?._tag, "Case");
  assert.equal(values["b"]?._tag, "Case");
  assert.deepEqual(values["e"], integer(-2));
  assert.deepEqual(values["f"], { _tag: "Null" });
  assert.deepEqual(
    guards(result.own).filter((guard) => guard.kind === "type_change"),
    ["a", "b", "c"].map((column) => ({ column, kind: "type_change", table: id("t") })),
  );
});

test("failure guards and unguarded conversions carry their column and Convert", () => {
  const result = generated(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)",
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER)",
    { type_change_loss: { action: "accept_loss" } },
  );
  allPlumbing(result);
  assert.deepEqual(
    guards(result.own).filter((guard) => guard.kind === "type_change"),
    [{ column: "a", kind: "type_change", table: id("t") }],
  );
  assert.deepEqual(copyOf(result.own).assignments[1]!.value, {
    _tag: "Convert",
    domain: { kind: "integer" },
    failure: "garbage",
    from: "TEXT",
    kind: "explicit",
    mayError: false,
    to: "INTEGER",
    value: { _tag: "Column", ...ref("t", "a") },
  });
});

test("AUTOINCREMENT sequence statements have no step and the copy is plumbing", () => {
  const result = generated(
    "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)",
    "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)",
  );
  allPlumbing(result);
  const statements = result.sql.split("\n");
  const prefix = result.own[0]!.statement;
  const parsed = Effect.runSync(dialect.parse(result.sql));
  const sequence = result.own.filter((flow) => {
    const statement = parsed[flow.statement - prefix]!;
    return "name" in statement && statement.name === "sqlite_sequence";
  }) as StructureFlow[];
  assert.equal(statements.filter((line) => line.includes("sqlite_sequence")).length, 2);
  assert.deepEqual(
    sequence.map((flow) => [flow._tag, flow.steps]),
    [
      ["StructureFlow", []],
      ["StructureFlow", []],
    ],
  );
});

test("catalog preflights, foreign-key checks and view checks are integrity guards", () => {
  const view = "CREATE VIEW v AS SELECT a FROM t";
  const rest = `CREATE INDEX i ON t (a); ${view}; CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END`;
  const result = generated(
    `CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); ${rest}`,
    `CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT NOT NULL); ${rest}`,
  );
  allPlumbing(result);
  const found = guards(result.own);
  const inserts = result.sql
    .split("\n")
    .filter((line) => line.includes("INTO ") && line.includes("__uncutsql_migration_guard"));
  assert.ok(inserts.some((line) => line.includes("pragma_foreign_key_check")));
  assert.ok(inserts.some((line) => line.includes("abs(count(*)")));
  assert.equal(
    found.filter((guard) => guard.kind === "integrity" && !guard.table).length,
    inserts.length,
  );
  assert.deepEqual(
    found.filter((guard) => "table" in guard),
    [{ kind: "integrity", table: id("v") }],
  );
  const check = data(result.own).find((flow) => flow.guard && flow.write === "none")!;
  assert.deepEqual(check.guard, { kind: "integrity", table: id("v") });
});

test("a generated drop guard carries its table and column", () => {
  const column = generated(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a); CREATE TABLE u (x)",
    "CREATE TABLE t (id INTEGER PRIMARY KEY)",
    { column: { action: "drop_if_empty" } },
  );
  allPlumbing(column);
  assert.deepEqual(
    guards(column.own)
      .filter((guard) => guard.kind === "drop")
      .sort((a, b) => a.table!.name.localeCompare(b.table!.name)),
    [
      { column: "a", kind: "drop", table: id("t") },
      { kind: "drop", table: id("u") },
    ],
  );
});

const structure = `CREATE TABLE t (id INTEGER PRIMARY KEY, a, b, c DEFAULT 3);
  CREATE TABLE u (x, y);
  CREATE TABLE s (id INTEGER PRIMARY KEY AUTOINCREMENT);
  CREATE VIEW v AS SELECT x FROM u;
  CREATE TABLE __uncutsql_migration_guard (violations);`;
const authored = (sql: string) => flows(`${structure}${sql}`).at(-1) as DataFlow;

test("edited forms are ordinary data flows, not guards or bookkeeping", () => {
  for (const sql of [
    "INSERT OR ROLLBACK INTO main.__uncutsql_migration_guard SELECT count(*) FROM main.t;",
    "INSERT INTO main.__uncutsql_migration_guard SELECT count(*) FROM main.sqlite_schema WHERE type = 'view' AND EXISTS (SELECT 1 FROM t);",
    "INSERT INTO main.__uncutsql_migration_guard SELECT count(*) FROM pragma_foreign_key_check(NULL, 'main'), t;",
    "UPDATE main.sqlite_sequence SET seq = 0 WHERE name = 's';",
    "SELECT * FROM main.v LIMIT 1;",
    "SELECT * FROM main.t LIMIT 0;",
  ]) {
    const flow = authored(sql);
    assert.equal(flow._tag, "DataFlow", sql);
    assert.equal(flow.guard, undefined, sql);
  }
  assert.deepEqual(
    authored("UPDATE main.sqlite_sequence SET seq = 0;").target,
    id("sqlite_sequence"),
  );
});

test("an edited rebuild copy is authored", () => {
  const before = "CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER)";
  const after = "CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER UNIQUE)";
  const { sql } = generated(before, after);
  const copy = 'SELECT "id", "a", "b" FROM "main"."t"';
  assert.ok(sql.includes(copy), sql);
  for (const edited of [
    'SELECT "id", "a", "b" FROM "main"."t" WHERE "a" > 0',
    'SELECT "id", "b", "a" FROM "main"."t"',
    'SELECT "id", CAST("a" AS INTEGER), "b" FROM "main"."t"',
    'SELECT "id", CAST("a" AS TEXT), "b" FROM "main"."t"',
  ]) {
    const prefix = Effect.runSync(dialect.parse(before)).length;
    const classes = classifyFlows({
      after: model(after),
      before: model(before),
      decisions: [],
      flows: flows(`${before};\n${sql.replace(copy, edited)}`).slice(prefix),
      typeChange: dialect.typeChange,
    });
    assert.equal(classes.filter((item) => item.class === "authored").length, 1, edited);
  }
});

test("an assignment reads its value only, and the flow reads the condition too", () => {
  const flow = authored("UPDATE t SET a = upper(b) WHERE c IS NULL;");
  assert.deepEqual(flow.assignments, [
    {
      column: "a",
      value: {
        _tag: "Call",
        args: [{ _tag: "Column", ...ref("t", "b") }],
        function: "upper",
        mayError: false,
        volatile: false,
      },
    },
  ]);
  assert.deepEqual(flow.reads, [ref("t", "b"), ref("t", "c")]);
  assert.deepEqual(flow.rows, {
    shape: {
      _tag: "Filtered",
      condition: { _tag: "IsNull", negated: false, value: { _tag: "Column", ...ref("t", "c") } },
    },
    sources: [id("t")],
  });
  assert.deepEqual(flow.sideWrites, []);
  assert.deepEqual([flow.write, flow.target], ["update", id("t")]);
});

test("inserts list every column, with defaults for the omitted ones", () => {
  const values = authored("INSERT INTO t (a, b) VALUES (1, (SELECT x FROM u));");
  assert.deepEqual(Object.fromEntries(values.assignments.map((i) => [i.column, i.value])), {
    a: integer(1),
    b: { _tag: "Opaque", reads: [ref("u", "x")] },
    c: integer(3),
    id: identity,
  });
  assert.deepEqual(values.rows, { shape: { _tag: "Total" }, sources: [] });
  assert.deepEqual(authored("INSERT INTO t DEFAULT VALUES;").assignments[1], {
    column: "a",
    value: { _tag: "Null" },
  });
  const select = authored("INSERT INTO t (b, a) SELECT y, x FROM u WHERE x > 0;");
  assert.deepEqual(select.assignments[0], {
    column: "b",
    value: { _tag: "Column", ...ref("u", "y") },
  });
  assert.equal(select.rows.shape._tag, "Filtered");
  assert.deepEqual(select.rows.sources, [id("u")]);
  const upsert = authored("INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET a = t.b;");
  assert.equal(upsert.rows.shape._tag, "Opaque");
  // The new row's default, or the conflicting row's update.
  assert.deepEqual(upsert.assignments.find((item) => item.column === "a")?.value, {
    _tag: "Case",
    // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
    branches: [{ then: { _tag: "Null" }, when: { _tag: "OpaqueCondition", reads: [] } }],
    else: { _tag: "Opaque", reads: [ref("t", "b")] },
  });
});

test("row shapes: UPDATE FROM and joins multiply, DELETE filters, queries write nothing", () => {
  assert.equal(
    authored("UPDATE t SET a = u.x FROM u WHERE u.y = t.id;").rows.shape._tag,
    "MayMultiply",
  );
  assert.equal(authored("INSERT INTO t (a) SELECT u.x FROM u, s;").rows.shape._tag, "MayMultiply");
  assert.equal(authored("INSERT INTO t (a) SELECT count(*) FROM u;").rows.shape._tag, "Opaque");
  const deleted = authored("DELETE FROM t WHERE a = 1;");
  assert.deepEqual([deleted.write, deleted.rows.shape._tag], ["delete", "Filtered"]);
  const query = authored("SELECT x FROM u;");
  assert.deepEqual([query.write, query.target, query.assignments], ["none", undefined, []]);
});

test("a read the resolver cannot enumerate is every table with opaque rows", () => {
  const flow = authored("INSERT INTO t (a) SELECT value FROM json_each('[1]');");
  assert.equal(flow.reads, "every table");
  assert.equal(flow.rows.shape._tag, "Opaque");
});

test("structural statements give their content steps, one flow per statement and document", () => {
  const first = Effect.runSync(dialect.parse("CREATE TABLE t (a DEFAULT 'x', b);"));
  const second = Effect.runSync(
    dialect.parse(
      `CREATE TABLE IF NOT EXISTS t (a DEFAULT 'x', b); CREATE INDEX i ON t (a);
       ALTER TABLE t ADD COLUMN c INTEGER DEFAULT 1; ALTER TABLE t RENAME TO u;
       DROP TABLE u; DROP TABLE IF EXISTS u;`,
    ),
  );
  const found = Effect.runSync(dialect.toDataFlow!(dialect.combineSchemas!([first, second])));
  assert.deepEqual(
    found.map((flow) => [flow.document, flow.statement]),
    [[0, 0], ...[0, 1, 2, 3, 4, 5].map((statement) => [1, statement])],
  );
  assert.deepEqual(
    found.map((flow) => (flow as StructureFlow).steps),
    [
      [
        {
          _tag: "TableCreated",
          columns: [
            { column: "a", content: string("x") },
            { column: "b", content: { _tag: "Null" } },
          ],
          table: id("t"),
        },
      ],
      [],
      [],
      [
        {
          _tag: "ColumnAdded",
          column: "c",
          content: integer(1),
          table: id("t"),
        },
      ],
      [{ _tag: "TableRenamed", from: id("t"), to: id("u") }],
      [{ _tag: "TableDropped", table: id("u") }],
      [],
    ],
  );
});

test("RENAME COLUMN is a ColumnRenamed step with folded names", () => {
  const found = Effect.runSync(
    dialect.toDataFlow!(
      Effect.runSync(dialect.parse("CREATE TABLE t (a); ALTER TABLE T RENAME COLUMN A TO B;")),
    ),
  );
  assert.deepEqual((found[1] as StructureFlow).steps, [
    { _tag: "ColumnRenamed", from: "a", table: id("t"), to: "b" },
  ]);
});

test("a script that does not replay fails as in toDatabaseSchema", () => {
  const ast = Effect.runSync(dialect.parse("UPDATE missing SET a = 1;"));
  assert.deepEqual(
    Effect.runSync(Effect.flip(dialect.toDataFlow!(ast))),
    Effect.runSync(Effect.flip(dialect.toDatabaseSchema(ast))),
  );
});

test("rebuilds that carry the rowid are plumbing", () => {
  const keyed = "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)";
  for (const [before, after, source, assigned] of [
    // rowid to rowid
    ["CREATE TABLE t (a TEXT)", "CREATE TABLE t (a INTEGER)", "rowid", ["a"]],
    // to a new INTEGER PRIMARY KEY
    ["CREATE TABLE t (a TEXT)", keyed, "rowid", ["id", "a"]],
    // from a removed INTEGER PRIMARY KEY
    [keyed, "CREATE TABLE t (a TEXT)", "rowid", ["a"]],
    // from an INTEGER PRIMARY KEY that stays an ordinary column
    [keyed, "CREATE TABLE t (id INTEGER, a TEXT)", "rowid", ["id", "a"]],
    // from a dropped INTEGER PRIMARY KEY to a new one
    [keyed, "CREATE TABLE t (key INTEGER PRIMARY KEY, a TEXT)", "rowid", ["key", "a"]],
  ] as const) {
    const result = generated(before, after);
    allPlumbing(result);
    const copy = copyOf(result.own);
    assert.deepEqual(
      copy.assignments.map((item) => item.column),
      assigned,
      result.sql,
    );
    assert.ok(copy.reads !== "every table", result.sql);
    assert.ok(
      copy.reads.some((item) => item.column === source),
      JSON.stringify(copy.reads),
    );
  }
});

test("a renamed INTEGER PRIMARY KEY is copied as a column", () => {
  const result = generated(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)",
    "CREATE TABLE t (key INTEGER PRIMARY KEY, a INTEGER)",
    { column: { action: "rename", target: "key" } },
  );
  allPlumbing(result);
  assert.ok(result.sql.includes('SELECT "id", '), result.sql);
  assert.deepEqual(copyOf(result.own).assignments[0], {
    column: "key",
    value: { _tag: "Column", ...ref("t", "id") },
  });
});

test("a dropped INTEGER PRIMARY KEY replaced by a new one carries the rowid, not the column", () => {
  const result = generated(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)",
    "CREATE TABLE t (key INTEGER PRIMARY KEY, a TEXT)",
  );
  allPlumbing(result);
  assert.ok(result.sql.includes('("key", "a") SELECT "rowid", "a"'), result.sql);
  assert.deepEqual(copyOf(result.own).assignments[0], { column: "key", value: identity });
});

test("a WITHOUT ROWID table keeps its key as an ordinary column", () => {
  const before = "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT) WITHOUT ROWID";
  const result = generated(
    before,
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER) WITHOUT ROWID",
  );
  allPlumbing(result);
  assert.deepEqual(copyOf(result.own).assignments[0]!.value, {
    _tag: "Column",
    ...ref("t", "id"),
  });
  const [created] = flows(before) as StructureFlow[];
  assert.deepEqual(created!.steps, [
    {
      _tag: "TableCreated",
      columns: ["id", "a"].map((column) => ({ column, content: { _tag: "Null" } })),
      table: id("t"),
    },
  ]);
  const inserted = flows(`${before}; INSERT INTO t (a) VALUES (1)`).at(-1) as DataFlow;
  assert.deepEqual(inserted.assignments.find((item) => item.column === "id")?.value, {
    _tag: "Opaque",
    reads: [],
  });
});

test("the INTEGER PRIMARY KEY of a rowid table holds the identity call", () => {
  const [created] = flows("CREATE TABLE t (id INTEGER PRIMARY KEY)") as StructureFlow[];
  assert.deepEqual(created!.steps, [
    { _tag: "TableCreated", columns: [{ column: "id", content: identity }], table: id("t") },
  ]);
  const inserted = authored("INSERT INTO t (a) VALUES (1);");
  assert.deepEqual(inserted.assignments.find((item) => item.column === "id")?.value, identity);
});

test("an edited rowid assignment is authored", () => {
  const before = "CREATE TABLE t (a TEXT, b INTEGER)";
  const after = "CREATE TABLE t (a INTEGER, b INTEGER)";
  const { sql } = generated(before, after);
  const columns = '("rowid", "a", "b") SELECT "rowid", ';
  assert.ok(sql.includes(columns), sql);
  const prefix = Effect.runSync(dialect.parse(before)).length;
  for (const edited of [
    '("rowid", "a", "b") SELECT "rowid" + 1, ',
    '("rowid", "a", "b") SELECT "b", ',
  ]) {
    const classes = classifyFlows({
      after: model(after),
      before: model(before),
      decisions: [],
      flows: flows(`${before};\n${sql.replace(columns, edited)}`).slice(prefix),
      typeChange: dialect.typeChange,
    });
    assert.equal(classes.filter((item) => item.class === "authored").length, 1, edited);
  }
});

test("a draft with a migrate answer lowers to renames and rebuild copies", () => {
  const { own, sql } = generated(
    "CREATE TABLE t (age TEXT, kept TEXT)",
    "CREATE TABLE t (age INTEGER, name TEXT); CREATE TABLE n (id INTEGER PRIMARY KEY)",
    {
      column: { action: "rename", target: "name" },
      type_change_failure: { action: "migrate" },
      type_change_loss: { action: "migrate" },
    },
  );
  const renamed = own.flatMap((flow) =>
    flow._tag === "StructureFlow"
      ? flow.steps.flatMap((step) => (step._tag === "ColumnRenamed" ? [step.to] : []))
      : [],
  );
  assert.deepEqual(renamed, ["__uncutsql_old_age", "name"], sql);
  const copies = data(own).filter((flow) => flow.target?.name.startsWith("__uncutsql_rebuild"));
  assert.deepEqual(
    copies.map((flow) => flow.assignments.map((item) => item.column)),
    [["age", "name"], ["id"]],
  );
});

const sideWrites = (sql: string) => data(flows(sql)).at(-1)!.sideWrites;
const parent = "CREATE TABLE p (id INTEGER PRIMARY KEY, a TEXT, b TEXT);";
const audit = `${parent} CREATE TABLE audit (id INTEGER, a TEXT);`;
const log = (event: string) =>
  `${audit} CREATE TRIGGER log AFTER ${event} ON p BEGIN INSERT INTO audit (id) VALUES (1); END;`;
const child = (action: string) =>
  `${parent} CREATE TABLE c (p INTEGER REFERENCES p (id) ${action});`;

test("a fill reports what the triggers it fires write", () => {
  const fill = "UPDATE p SET a = b;";
  assert.deepEqual(sideWrites(`${log("UPDATE")} ${fill}`), [id("audit")]);
  assert.deepEqual(sideWrites(`${log("UPDATE OF a")} ${fill}`), [id("audit")]);
  assert.deepEqual(sideWrites(`${log("UPDATE OF b")} ${fill}`), []);
  assert.deepEqual(sideWrites(`${log("UPDATE OF id")} UPDATE p SET rowid = 2;`), [id("audit")]);
  assert.deepEqual(sideWrites(`${log("DELETE")} ${fill}`), []);
  assert.deepEqual(sideWrites(`${log("INSERT")} INSERT INTO p (a) VALUES ('x');`), [id("audit")]);
  assert.deepEqual(
    sideWrites(
      `${log("UPDATE")} INSERT INTO p (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 'x';`,
    ),
    [id("audit")],
  );
});

test("foreign-key actions report the child tables", () => {
  const update = "UPDATE p SET id = 2;";
  const remove = "DELETE FROM p;";
  assert.deepEqual(sideWrites(`${child("ON UPDATE CASCADE")} ${update}`), [id("c")]);
  assert.deepEqual(sideWrites(`${child("ON DELETE SET NULL")} ${remove}`), [id("c")]);
  assert.deepEqual(sideWrites(`${child("ON DELETE SET NULL")} ${update}`), []);
  assert.deepEqual(sideWrites(`${child("ON DELETE RESTRICT ON UPDATE NO ACTION")} ${remove}`), []);
  // REPLACE deletes the rows it conflicts with.
  assert.deepEqual(
    sideWrites(`${child("ON DELETE CASCADE")} INSERT OR REPLACE INTO p (id) VALUES (1);`),
    [id("c")],
  );
});

test("what a trigger or an action writes fires further ones", () => {
  const chain = `${child("ON DELETE CASCADE")} CREATE TABLE audit (id INTEGER);
CREATE TRIGGER log AFTER DELETE ON c BEGIN INSERT INTO audit (id) VALUES (1); END;`;
  assert.deepEqual(sideWrites(`${chain} DELETE FROM p;`), [id("audit"), id("c")]);
});

test("a trigger body that does not resolve writes every table", () => {
  const sql = `${parent} CREATE TRIGGER log AFTER UPDATE ON p BEGIN INSERT INTO later (id) VALUES (1); END;
UPDATE p SET a = b; CREATE TABLE later (id INTEGER);`;
  assert.equal(data(flows(sql)).at(-1)!.sideWrites, "every table");
});

test("no trigger and no action gives no side write", () => {
  assert.deepEqual(sideWrites(`${audit} DELETE FROM p;`), []);
});

test("generated columns are marked with the columns of the table they read", () => {
  const [create, add] = flows(
    `CREATE TABLE t (B TEXT, "A" TEXT, g AS (a || b || a || "x") STORED CHECK (g <> h), h TEXT);
ALTER TABLE t ADD COLUMN i AS (upper(H)) CHECK (i <> a);`,
  ).flatMap((flow) => (flow._tag === "StructureFlow" ? flow.steps : []));
  assert.ok(create?._tag === "TableCreated" && add?._tag === "ColumnAdded");
  assert.deepEqual(
    create.columns.map((item) => item.generated),
    [undefined, undefined, { reads: ["a", "b"] }, undefined],
  );
  assert.deepEqual(add.generated, { reads: ["h"] });
});

test("a rebuild keeps the generated column of its table, and stays plumbing", () => {
  const before = "CREATE TABLE t (a TEXT, g AS (upper(a)) STORED, b TEXT)";
  const result = generated(before, "CREATE TABLE t (a TEXT, g AS (upper(a)) STORED, b INTEGER)");
  allPlumbing(result);
  assert.deepEqual(
    generatedColumns(flows(`${before};\n${result.sql}`)),
    new Map([[tableKey(id("t")), new Map([["g", ["a"]]])]]),
  );
});

test("DROP COLUMN is a ColumnDropped step with folded names", () => {
  const found = Effect.runSync(
    dialect.toDataFlow!(
      Effect.runSync(dialect.parse("CREATE TABLE t (a, b); ALTER TABLE T DROP COLUMN B;")),
    ),
  );
  assert.deepEqual((found[1] as StructureFlow).steps, [
    { _tag: "ColumnDropped", column: "b", table: id("t") },
  ]);
});
