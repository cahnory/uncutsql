// Virtual tables in replay (ADR 0077 Decisions 6 and 8), against node:sqlite.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError, StatementFlow } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, sqliteModel, toDatabaseSchema } from "../src/index.ts";

const { toDataFlow } = sqliteModel();

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const combined = (documents: readonly string[]) => dialect.combineSchemas!(documents.map(parse));
const model = (...documents: string[]) => Effect.runSync(toDatabaseSchema(combined(documents)));
const refusals = (...documents: string[]) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(combined(documents))));
  return Result.isSuccess(result)
    ? []
    : (result.failure as SchemaDiffError).diagnostics.map(({ code, message }) => ({
        code,
        message,
      }));
};

/** The message of SQLite on `sql`, or `undefined` when it runs. */
const engine = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  } finally {
    database.close();
  }
};

/** Both accept the script. */
const accepted = (sql: string) => {
  assert.equal(engine(sql), undefined, sql);
  assert.deepEqual(refusals(sql), [], sql);
};

/** Whether node:sqlite protects shadow tables, which needs its defensive mode (not on Node 22). */
const defensive =
  engine("CREATE VIRTUAL TABLE t USING rtree(id, x, y); DROP TABLE t_node;") !== undefined;
/** The messages of Node 24 only: shadow protection, and the edits of constraints. */
const newer = /reserved for internal use|may not |shadow table|edit constraints/;

/** SQLite refuses the script with `message`, and replay with the code and that message. */
const refused = (sql: string, code: string, message: string) => {
  if (defensive || !newer.test(message)) {
    assert.equal(engine(sql), message, sql);
  }
  const found = refusals(sql);
  assert.deepEqual(
    found.map((item) => item.code),
    [code],
    sql,
  );
  assert.ok(found[0]!.message.endsWith(message), found[0]!.message);
};

const u = "CREATE TABLE t (a); CREATE VIRTUAL TABLE u USING fts5(a, b);";
const aux = "ATTACH ':memory:' AS aux;";

const virtualNames = (sql: string) =>
  (model(sql).virtualTables ?? []).map(({ identity }) => `${identity.catalog}.${identity.name}`);

test("a virtual table is created in main, temp and an attached schema, which ends", () => {
  const sql = `${aux} CREATE VIRTUAL TABLE a USING fts5(x); CREATE VIRTUAL TABLE temp.b USING FTS5(x);
    CREATE VIRTUAL TABLE aux.c USING fts5(x);`;
  accepted(sql);
  assert.deepEqual(virtualNames(sql), ["main.a", "temp.b"]);
  assert.deepEqual(model("CREATE VIRTUAL TABLE Docs USING 'FTS4'(body  TEXT)").virtualTables, [
    {
      columns: [
        { key: "body", name: "body" },
        { hidden: true, key: "docs", name: "Docs" },
        { hidden: true, key: "docid", name: "docid" },
        { hidden: true, key: "__langid", name: "__langid" },
      ],
      definition: { columns: ["body"] },
      identity: { catalog: "main", name: "docs" },
      module: "fts4",
      name: "Docs",
    },
  ]);
  assert.deepEqual(
    model("CREATE VIRTUAL TABLE t USING m").virtualTables,
    model("CREATE VIRTUAL TABLE t USING m()").virtualTables,
  );
});

test("a virtual table shares the relation name space", () => {
  for (const [sql, message] of [
    [`${u} CREATE VIRTUAL TABLE u USING fts5(a);`, "the name is taken by a virtual table"],
    [`${u} CREATE VIRTUAL TABLE t USING fts5(a);`, "the name is taken by a table"],
    [`${u} CREATE TABLE u (a);`, "the name is taken by a virtual table"],
    [`${u} CREATE VIEW u AS SELECT 1;`, "the name is taken by a virtual table"],
    [`${u} CREATE INDEX u ON t (a);`, "the name is taken by a virtual table"],
  ] as const) {
    assert.ok(engine(sql), sql);
    const found = refusals(sql);
    assert.deepEqual(
      found.map((item) => item.code),
      ["RelationNameCollision"],
      sql,
    );
    assert.ok(found[0]!.message.endsWith(message), found[0]!.message);
  }
});

test("IF NOT EXISTS has no effect over an equal virtual table only", () => {
  accepted(`${u} CREATE VIRTUAL TABLE IF NOT EXISTS u USING FTS5(a, b);`);
  for (const sql of [
    `${u} CREATE VIRTUAL TABLE IF NOT EXISTS u USING nomod;`,
    `${u} CREATE VIRTUAL TABLE IF NOT EXISTS t USING fts5(a);`,
    `${u} CREATE TABLE IF NOT EXISTS u (a);`,
  ]) {
    assert.equal(engine(sql), undefined, sql);
    assert.deepEqual(
      refusals(sql).map((item) => item.code),
      ["IgnoredIfNotExists"],
      sql,
    );
  }
  // The source's columns and presence do not matter to equality (ADR 0077 Decisions 6.1 and 6.4).
  const fts = "CREATE TABLE s (x); CREATE VIRTUAL TABLE t USING fts4(content=s);";
  const again = "CREATE VIRTUAL TABLE IF NOT EXISTS t USING fts4(content=s);";
  accepted(`${fts} ALTER TABLE s ADD COLUMN y; ${again}`);
  accepted(
    `${aux} CREATE VIRTUAL TABLE d USING dbstat(aux); DETACH aux; CREATE VIRTUAL TABLE IF NOT EXISTS d USING dbstat(aux);`,
  );
  const changed = `${fts} CREATE VIRTUAL TABLE IF NOT EXISTS t USING fts4(content=s, order=desc);`;
  assert.equal(engine(changed), undefined, changed);
  assert.deepEqual(
    refusals(changed).map((item) => item.code),
    ["IgnoredIfNotExists"],
    changed,
  );
  const missing = "CREATE VIRTUAL TABLE t USING fts4(content=missing);";
  assert.notEqual(engine(missing), undefined, missing);
  assert.deepEqual(
    refusals(missing).map((item) => item.message),
    ["CREATE VIRTUAL TABLE t: no such table: main.missing"],
    missing,
  );
});

test("DROP TABLE drops a virtual table, DROP VIEW does not", () => {
  for (const sql of [
    `${u} DROP TABLE u; CREATE TABLE u (a);`,
    "CREATE VIRTUAL TABLE temp.v USING fts5(a); DROP TABLE v;",
    `${aux} CREATE VIRTUAL TABLE aux.v USING fts5(a); DROP TABLE aux.v; CREATE TABLE aux.v (a);`,
  ]) {
    accepted(sql);
    assert.deepEqual(virtualNames(sql), [], sql);
  }
  assert.equal(engine(`${u} DROP VIEW u;`), "use DROP TABLE to delete table u");
  assert.deepEqual(refusals(`${u} DROP VIEW u;`), [
    { code: "WrongObjectKind", message: "DROP VIEW u: u is a virtual table, not a view" },
  ]);
  // A view that still reads it is left unresolved.
  assert.deepEqual(
    refusals(`${u} CREATE VIEW v AS SELECT a FROM u; DROP TABLE u;`).map((item) => item.code),
    ["UndeclaredTable"],
  );
});

test("ALTER TABLE, indexes and triggers are refused as SQLite refuses them", () => {
  for (const [sql, message] of [
    ["ALTER TABLE u ADD COLUMN c", "virtual tables may not be altered"],
    ["ALTER TABLE u RENAME COLUMN a TO c", 'cannot rename columns of virtual table "u"'],
    ["ALTER TABLE u DROP COLUMN a", 'cannot drop column from virtual table "u"'],
    ["ALTER TABLE u ALTER COLUMN a SET NOT NULL", 'cannot edit constraints of virtual table "u"'],
    ["ALTER TABLE u ALTER COLUMN a DROP NOT NULL", 'cannot edit constraints of virtual table "u"'],
    ["ALTER TABLE u ADD CHECK (a > 0)", 'cannot edit constraints of virtual table "u"'],
    ["ALTER TABLE u DROP CONSTRAINT c", 'cannot edit constraints of virtual table "u"'],
    ["CREATE INDEX i ON u (a)", "virtual tables may not be indexed"],
    ["CREATE INDEX IF NOT EXISTS main.i ON u (zz)", "virtual tables may not be indexed"],
    [
      "CREATE TRIGGER x AFTER INSERT ON u BEGIN SELECT 1; END",
      "cannot create triggers on virtual tables",
    ],
    [
      "CREATE TRIGGER x INSTEAD OF INSERT ON u BEGIN SELECT 1; END",
      "cannot create triggers on virtual tables",
    ],
    [
      "CREATE TEMP TRIGGER x AFTER DELETE ON u BEGIN SELECT 1; END",
      "cannot create triggers on virtual tables",
    ],
  ] as const) {
    refused(`${u} ${sql};`, "IncompatibleChange", message);
  }
});

test("RENAME TO rewrites views, triggers and foreign keys as SQLite does", () => {
  const sql = `CREATE TABLE t (a); CREATE VIRTUAL TABLE u USING fts5(a);
    CREATE TABLE child (p REFERENCES u (a));
    CREATE VIEW v AS SELECT a FROM u;
    CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO u VALUES (new.a); END;
    ALTER TABLE u RENAME TO w;`;
  accepted(sql);
  const database = new DatabaseSync(":memory:");
  database.exec(sql);
  const rows = database
    .prepare("SELECT sql FROM sqlite_schema WHERE name IN ('w', 'child', 'v', 'x')")
    .all() as { sql: string }[];
  database.close();
  const native = model("CREATE TABLE t (a);", ...rows.map((row) => `${row.sql};`));
  assert.deepEqual(virtualNames(sql), ["main.w"]);
  const found = model(sql);
  assert.deepEqual(found.views, native.views);
  assert.deepEqual(found.triggers, native.triggers);
  assert.deepEqual(
    found.tables.find((table) => table.name === "child"),
    native.tables.find((table) => table.name === "child"),
  );
});

test("RENAME TO works for the shipped modules only", () => {
  for (const module of [
    "fts5(a)",
    "fts4(a)",
    "fts3(a)",
    "rtree(id, a, b)",
    "geopoly()",
    "dbstat",
  ]) {
    accepted(`CREATE VIRTUAL TABLE x USING ${module}; ALTER TABLE x RENAME TO y;`);
  }
  assert.deepEqual(refusals("CREATE VIRTUAL TABLE x USING nomod; ALTER TABLE x RENAME TO y;"), [
    { code: "IncompatibleChange", message: "ALTER TABLE x RENAME TO y: no such module: nomod" },
  ]);
  assert.deepEqual(
    refusals(`${u} ALTER TABLE u RENAME TO t;`).map((item) => item.code),
    ["DuplicateTable"],
  );
});

test("foreign keys, views, temp triggers and trigger bodies may name a virtual table", () => {
  accepted(`${u} CREATE TABLE child (p REFERENCES u);
    CREATE VIEW v AS SELECT a, rank FROM u WHERE u MATCH 'x';
    CREATE VIEW w AS SELECT * FROM u('x');
    CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO u VALUES (new.a, 1); DELETE FROM u WHERE a = 1; END;
    CREATE TEMP TRIGGER y AFTER INSERT ON t BEGIN SELECT a FROM u; END;`);
});

test("rollback restores virtual tables, and EXPLAIN changes nothing", () => {
  for (const [sql, names] of [
    ["BEGIN; CREATE VIRTUAL TABLE a USING fts5(x); ROLLBACK;", []],
    [`${u} BEGIN; DROP TABLE u; ROLLBACK;`, ["main.u"]],
    [`${u} SAVEPOINT s; ALTER TABLE u RENAME TO w; ROLLBACK TO s; RELEASE s;`, ["main.u"]],
    ["EXPLAIN CREATE VIRTUAL TABLE a USING fts5(x);", []],
  ] as const) {
    accepted(sql);
    assert.deepEqual(virtualNames(sql), names, sql);
  }
});

test("ANALYZE and REINDEX take a virtual table; only ANALYZE locks its schema", () => {
  accepted(`${u} ANALYZE u; ANALYZE main.u; REINDEX u; REINDEX main.u;`);
  const open = `${aux} CREATE VIRTUAL TABLE aux.v USING fts5(a); BEGIN;`;
  accepted(`${open} REINDEX aux.v; DETACH aux; COMMIT;`);
  refused(`${open} ANALYZE aux.v; DETACH aux;`, "IncompatibleChange", "database aux is locked");
});

test("an unknown module is recorded, read and written as opaque", () => {
  const sql = `CREATE TABLE t (a INTEGER NOT NULL);
    CREATE VIRTUAL TABLE m USING nomod(anything, x = 1);
    INSERT INTO t SELECT whatever FROM m;
    INSERT INTO m (p, q) VALUES (1, 2);
    UPDATE m SET p = 1 WHERE q = 2;
    DELETE FROM m;`;
  const flows = Effect.runSync(toDataFlow(parse(sql))) as readonly Extract<
    StatementFlow,
    { _tag: "DataFlow" }
  >[];
  const [, , read, insert, update, remove] = flows;
  assert.equal(read!.reads, "every table");
  assert.equal(read!.rows.shape._tag, "Opaque");
  assert.ok(read!.assignments.every(({ value }) => value._tag === "Opaque"));
  for (const flow of [insert!, update!, remove!]) {
    assert.equal(flow.mayAbort, true);
    assert.equal(flow.rows.shape._tag, "Opaque");
    assert.deepEqual(flow.target, { catalog: "main", name: "m" });
    assert.ok(flow.assignments.every(({ value }) => value._tag === "Opaque"));
  }
  assert.equal(update!.reads, "every table");
  assert.equal(remove!.reads, "every table");
});

test("creating, renaming and dropping a virtual table are steps on a table", () => {
  const flows = Effect.runSync(
    toDataFlow(
      parse(`CREATE VIRTUAL TABLE a USING fts5(x); CREATE VIRTUAL TABLE IF NOT EXISTS a USING fts5(x);
        ALTER TABLE a RENAME TO b; DROP TABLE b;`),
    ),
  );
  const a = { catalog: "main", name: "a" };
  const b = { catalog: "main", name: "b" };
  assert.deepEqual(
    flows.map((flow) => (flow._tag === "StructureFlow" ? flow.steps : undefined)),
    [
      [{ _tag: "TableCreated", columns: [{ column: "x", content: { _tag: "Null" } }], table: a }],
      [],
      [{ _tag: "TableRenamed", from: a, to: b }],
      [{ _tag: "TableDropped", table: b }],
    ],
  );
  assert.deepEqual(
    flows.map((flow) => flow.costs?.map((cost) => cost._tag)),
    [["Lock"], undefined, undefined, undefined],
  );
});

test("virtual tables round-trip through the model", () => {
  const database = model(
    "CREATE VIRTUAL TABLE a USING m; CREATE VIRTUAL TABLE temp.b USING m(,x (y), 'z')",
  );
  const written = Effect.runSync(fromDatabaseSchema(database));
  assert.deepEqual(Effect.runSync(toDatabaseSchema(written)), database);
});

const rtree = "CREATE TABLE q (a); CREATE VIRTUAL TABLE t USING rtree(id, x, y);";

test("a reserved name is refused for new objects while the virtual table exists", () => {
  for (const [sql, message] of [
    [`${rtree} CREATE TABLE t_node (a);`, "t_node"],
    [`${rtree} CREATE TABLE IF NOT EXISTS T_NODE (a);`, "T_NODE"],
    [`${rtree} CREATE TEMP TABLE t_rowid (a);`, "t_rowid"],
    [`${rtree} CREATE TABLE t_parent AS SELECT 1 AS x;`, "t_parent"],
    [`${rtree} CREATE VIEW IF NOT EXISTS t_node AS SELECT 1;`, "t_node"],
    [`${rtree} CREATE INDEX IF NOT EXISTS t_node ON q (a);`, "t_node"],
    [`${rtree} CREATE TRIGGER t_node AFTER INSERT ON q BEGIN SELECT 1; END;`, "t_node"],
    [`${rtree} CREATE VIRTUAL TABLE IF NOT EXISTS t_node USING fts5(a);`, "t_node"],
    [`${aux} CREATE VIRTUAL TABLE aux.t USING rtree(id, x, y); CREATE TABLE t_node (a);`, "t_node"],
    [`${rtree} ${aux} CREATE TABLE aux.t_node (a);`, "t_node"],
    ["CREATE VIRTUAL TABLE t USING fts5(a, content=''); CREATE TABLE t_content (a);", "t_content"],
    ["CREATE VIRTUAL TABLE t USING fts3(a); CREATE TABLE t_stat (a);", "t_stat"],
    [`${rtree} ALTER TABLE t RENAME TO u; CREATE TABLE u_node (a);`, "u_node"],
    [
      "CREATE VIRTUAL TABLE t USING fts5(a, content=''); CREATE TABLE q (a); ALTER TABLE q RENAME TO t_content;",
      "t_content",
    ],
  ] as const) {
    refused(sql, "RelationNameCollision", `object name reserved for internal use: ${message}`);
  }
  refused(
    `${rtree} ALTER TABLE q RENAME TO t_node;`,
    "RelationNameCollision",
    "there is already another table or index with this name: t_node",
  );
});

test("dropping or renaming the virtual table frees or moves the reserved names", () => {
  for (const sql of [
    `${rtree} DROP TABLE t; CREATE TABLE t_node (a);`,
    `${rtree} ALTER TABLE t RENAME TO u; CREATE TABLE t_node (a);`,
    "BEGIN; CREATE VIRTUAL TABLE t USING rtree(id, x, y); ROLLBACK; CREATE TABLE t_node (a);",
    "CREATE VIRTUAL TABLE t USING nomod; CREATE TABLE t_data (a);".replace("nomod", "dbstat"),
    "CREATE TEMP TABLE t_node (a); CREATE VIRTUAL TABLE t USING rtree(id, x, y); DROP TABLE temp.t_node;",
  ]) {
    accepted(sql);
  }
  // An unknown module reserves nothing.
  assert.deepEqual(refusals("CREATE VIRTUAL TABLE t USING nomod; CREATE TABLE t_data (a);"), []);
});

test("a virtual table whose shadow table's name is taken is refused with its module's message", () => {
  for (const [sql, module] of [
    ["CREATE TABLE t_data (x);", "fts5(a)"],
    ["CREATE VIEW t_idx AS SELECT 1;", "fts5(a)"],
    ["CREATE TABLE q (x); CREATE INDEX t_config ON q (x);", "fts5(a)"],
    ["CREATE VIRTUAL TABLE t_docsize USING fts5(z);", "fts5(a)"],
    ["CREATE TABLE t_content (x);", "fts4(a)"],
    ["CREATE TABLE t_segdir (x);", "fts3(a)"],
    ["CREATE TABLE t_node (x);", "rtree(id, x, y)"],
    ["CREATE VIEW t_parent AS SELECT 1;", "geopoly()"],
    ["CREATE TABLE q (x); CREATE INDEX t_rowid ON q (x);", "rtree_i32(id, x, y)"],
  ] as const) {
    const script = `${sql} CREATE VIRTUAL TABLE t USING ${module};`;
    refused(script, "RelationNameCollision", engine(script)!);
  }
  for (const [sql, to] of [
    ["CREATE TABLE u_node (x); CREATE VIRTUAL TABLE t USING rtree(id, x, y);", "u"],
    ["CREATE VIEW u_config AS SELECT 1; CREATE VIRTUAL TABLE t USING fts5(a);", "u"],
  ] as const) {
    refused(`${sql} ALTER TABLE t RENAME TO ${to};`, "RelationNameCollision", "SQL logic error");
  }
});

test("a user table with a reserved name the module does not create stays and is protected", () => {
  const sql = `CREATE TABLE src (a); CREATE TABLE docs_content (a);
    CREATE VIRTUAL TABLE docs USING fts5(a, content='src');
    CREATE INDEX i ON docs_content (a); SELECT a FROM docs_content;`;
  accepted(sql);
  const database = model(sql);
  assert.deepEqual(
    database.tables.map((table) => table.name),
    ["src", "docs_content"],
  );
  assert.deepEqual(
    Effect.runSync(toDatabaseSchema(Effect.runSync(fromDatabaseSchema(database)))),
    database,
  );
  refused(
    `${sql} DROP TABLE docs_content;`,
    "IncompatibleChange",
    "table docs_content may not be dropped",
  );
  refused(
    `${sql} DELETE FROM docs_content;`,
    "IncompatibleChange",
    "table docs_content may not be modified",
  );
  // DROP and RENAME of the virtual table leave it. SQLite keeps protecting it after the DROP
  // until it reads the schema again, which replay does not follow.
  for (const end of ["DROP TABLE docs;", "ALTER TABLE docs RENAME TO other;"]) {
    assert.deepEqual(refusals(`${sql} ${end} DELETE FROM docs_content;`), [], end);
  }
});

test("DROP TABLE of an FTS3 or FTS4 table takes the _docsize and _stat tables of the user", () => {
  for (const [name, module] of [
    ["t_docsize", "fts3(a)"],
    ["t_stat", "fts3(a)"],
    ["t_docsize", "fts4(a, matchinfo=fts3)"],
  ] as const) {
    const sql = `CREATE TABLE ${name} (x); CREATE VIRTUAL TABLE t USING ${module}; DROP TABLE t;`;
    accepted(`${sql} CREATE TABLE ${name} (y);`);
    assert.deepEqual(model(sql).tables, [], sql);
    const steps = (Effect.runSync(toDataFlow(parse(sql))).at(-1) as { steps: unknown }).steps;
    assert.deepEqual(steps, [
      { _tag: "TableDropped", table: { catalog: "main", name } },
      { _tag: "TableDropped", table: { catalog: "main", name: "t" } },
    ]);
  }
});

test("shadow tables are protected", () => {
  for (const [sql, message] of [
    ["DROP TABLE t_node", "table t_node may not be dropped"],
    ["DROP TABLE IF EXISTS t_node", "table t_node may not be dropped"],
    ["DROP VIEW t_node", "table t_node may not be dropped"],
    ["ALTER TABLE t_node ADD COLUMN z", "table t_node may not be altered"],
    ["ALTER TABLE t_node RENAME TO zz", "table t_node may not be altered"],
    ["ALTER TABLE t_node RENAME COLUMN data TO z", "table t_node may not be altered"],
    ["ALTER TABLE t_node DROP COLUMN data", "table t_node may not be altered"],
    ["ALTER TABLE t_node ADD CHECK (1)", "table t_node may not be altered"],
    ["INSERT INTO t_node VALUES (9, NULL)", "table t_node may not be modified"],
    ["UPDATE t_node SET data = NULL", "table t_node may not be modified"],
    ["DELETE FROM t_node", "table t_node may not be modified"],
    [
      "CREATE TRIGGER x AFTER INSERT ON t_node BEGIN SELECT 1; END",
      "cannot create triggers on shadow tables",
    ],
    [
      "CREATE TEMP TRIGGER x AFTER INSERT ON t_node BEGIN SELECT 1; END",
      "cannot create triggers on shadow tables",
    ],
    [
      "CREATE TRIGGER x AFTER INSERT ON q BEGIN DELETE FROM t_node; END",
      'trigger "x" may not write to shadow table "t_node"',
    ],
  ] as const) {
    refused(`${rtree} ${sql};`, "IncompatibleChange", message);
  }
  accepted(
    `${rtree} ANALYZE t_node; REINDEX t_node; CREATE TRIGGER x AFTER INSERT ON q BEGIN SELECT * FROM t_node; END;`,
  );
});

test("an index on a shadow table is not modelled", () => {
  const sql = `${rtree} CREATE INDEX i ON t_node (data);`;
  assert.equal(engine(sql), undefined);
  assert.deepEqual(refusals(sql), [
    {
      code: "NotModelledYet",
      message: "CREATE INDEX i: an index on a shadow table is not supported yet",
    },
  ]);
});

test("shadow tables are read with their columns, and their rows are opaque", () => {
  accepted(`${rtree} SELECT nodeno, data, rowid FROM t_node; SELECT rowid, nodeno FROM t_rowid;
    CREATE VIEW v AS SELECT parentnode FROM t_parent;`);
  assert.equal(engine(`${u} SELECT rowid FROM u_idx;`), "no such column: rowid");
  assert.deepEqual(
    refusals(`${u} SELECT rowid FROM u_idx;`).map((item) => item.code),
    ["UndeclaredColumn"],
  );
  // A reserved name that the module does not create is as if absent.
  assert.deepEqual(
    refusals("CREATE VIRTUAL TABLE t USING fts5(a, content=''); SELECT * FROM t_content;").map(
      (item) => item.code,
    ),
    ["UndeclaredTable"],
  );
  assert.deepEqual(
    refusals(`${rtree} CREATE VIEW v AS SELECT data FROM t_node; DROP TABLE t;`).map(
      (item) => item.code,
    ),
    ["UndeclaredTable"],
  );
  const flows = Effect.runSync(
    toDataFlow(
      parse(`CREATE TABLE s (a INTEGER NOT NULL); CREATE VIRTUAL TABLE t USING rtree(id, x, y);
        INSERT INTO s SELECT nodeno FROM t_node;`),
    ),
  ) as readonly Extract<StatementFlow, { _tag: "DataFlow" }>[];
  const read = flows.at(-1)!;
  assert.equal(read.reads, "every table");
  assert.equal(read.rows.shape._tag, "Opaque");
  assert.ok(read.assignments.every(({ value }) => value._tag === "Opaque"));
});

test("rollback restores the reserved names", () => {
  assert.deepEqual(
    refusals(`${rtree} BEGIN; DROP TABLE t; ROLLBACK; CREATE TABLE t_node (a);`).map(
      (item) => item.code,
    ),
    ["RelationNameCollision"],
  );
});

test("a written model with a reserved name round-trips, virtual tables last", () => {
  for (const sql of [
    "CREATE TABLE q (x); CREATE INDEX t_stat ON q (x); CREATE VIRTUAL TABLE t USING fts3(a);",
    "CREATE VIEW t_content AS SELECT 1 AS a; CREATE VIRTUAL TABLE t USING fts5(a, content='');",
    "CREATE TABLE q (x); CREATE TRIGGER t_node AFTER INSERT ON q BEGIN SELECT 1; END; CREATE VIRTUAL TABLE t USING rtree(id, x, y);",
    "CREATE TABLE src (a); CREATE TABLE docs_content (a); CREATE TRIGGER g AFTER INSERT ON docs_content BEGIN SELECT 1; END; CREATE VIRTUAL TABLE docs USING fts5(a, content='src');",
  ]) {
    accepted(sql);
    const database = model(sql);
    assert.deepEqual(
      Effect.runSync(toDatabaseSchema(Effect.runSync(fromDatabaseSchema(database)))),
      database,
      sql,
    );
  }
});

test("a shadow table of an attached virtual table is gone with it", () => {
  const created = `${aux} CREATE VIRTUAL TABLE aux.t USING rtree(id, x, y);`;
  const codes = (sql: string) => refusals(sql).map((item) => item.code);
  for (const setup of [
    `${created} DROP TABLE aux.t;`,
    `${created} ALTER TABLE aux.t RENAME TO u;`,
  ]) {
    for (const sql of [`${setup} SELECT * FROM aux.t_node;`, `${setup} DROP TABLE aux.t_node;`]) {
      assert.notEqual(engine(sql), undefined, sql);
      assert.deepEqual(codes(sql), ["UndeclaredTable"], sql);
    }
  }
  accepted(`${created} ALTER TABLE aux.t RENAME TO u; SELECT * FROM aux.u_node;`);
  accepted(`${created} BEGIN; DROP TABLE aux.t; ROLLBACK; SELECT * FROM aux.t_node;`);
});
