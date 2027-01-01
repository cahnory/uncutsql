// schemaDependencies (ADR 0065 Decision 10.2, adapting ADR 0062 Decision 2): the keys a document
// declares and needs. Keys keep the declared spelling, as the MySQL model does. Unqualified object
// and view FROM names use the connection database; an unqualified foreign-key target uses the
// child table's database. The document does not name the connection database.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { orderSchemaDocuments } from "@uncutsql/core";

import { dialect } from "../src/dialect.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const key = (database: string | undefined, name: string) => ({
  key: JSON.stringify([null, database ?? null, name]),
  kind: "relation",
});

const databaseKey = (name: string) => ({ key: name, kind: "database" });

const dependencies = (sql: string) => dialect.schemaDependencies!(parse(sql));

const declared = (sql: string) => dependencies(sql).declares;

/** The needs as `[key, label]` pairs. */
const needed = (sql: string) =>
  dependencies(sql).needs.map((item) => [item.key, item.label] as const);

test("every declaring statement declares the key of its name", () => {
  const cases: readonly (readonly [string, readonly { key: string; kind: string }[]])[] = [
    ["CREATE TABLE a (id INT PRIMARY KEY);", [key(undefined, "a")]],
    ["CREATE TABLE db.a (id INT PRIMARY KEY);", [key("db", "a")]],
    ["CREATE VIEW v AS SELECT 1 AS x;", [key(undefined, "v")]],
    ["CREATE VIEW db.v AS SELECT 1 AS x;", [key("db", "v")]],
    ["DECLARE EXTERNAL TABLE a (id INT);", [key(undefined, "a")]],
    ["DECLARE EXTERNAL TABLE db.a (id INT);", [key("db", "a")]],
    ["CREATE DATABASE db;", [databaseKey("db")]],
    ["CREATE SCHEMA db;", [databaseKey("db")]],
    // An index shares no name space with tables and views: it declares nothing.
    ["CREATE INDEX i ON a (id);", []],
  ];
  for (const [sql, keys] of cases) {
    assert.deepEqual(declared(sql), keys, sql);
  }
});

test("a foreign key needs its target in the child database unless the target is qualified", () => {
  assert.deepEqual(
    needed(
      "CREATE TABLE b (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id));",
    ),
    [[key(undefined, "a"), "table a"]],
  );
  const qualifiedTarget = [
    [databaseKey("db"), "database db"],
    [key("db", "a"), "table db.a"],
  ] as const;
  assert.deepEqual(
    needed(
      "CREATE TABLE b (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES db.a (id));",
    ),
    qualifiedTarget,
  );
  // An unqualified target of a qualified child is in the child's database, not the connection's.
  assert.deepEqual(
    needed(
      "CREATE TABLE db.b (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id));",
    ),
    qualifiedTarget,
  );
  assert.deepEqual(needed("ALTER TABLE b ADD CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id);"), [
    [key(undefined, "b"), "table b"],
    [key(undefined, "a"), "table a"],
  ]);
  assert.deepEqual(
    needed("ALTER TABLE db.b ADD CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id);"),
    [
      [databaseKey("db"), "database db"],
      [key("db", "b"), "table db.b"],
      [key("db", "a"), "table db.a"],
    ],
  );
});

test("a view needs the tables and views its query reads", () => {
  assert.deepEqual(needed("CREATE VIEW v AS SELECT id FROM a;"), [
    [key(undefined, "a"), "table a"],
  ]);
  assert.deepEqual(needed("CREATE VIEW v AS SELECT id FROM db.a;"), [
    [databaseKey("db"), "database db"],
    [key("db", "a"), "table db.a"],
  ]);
  // Joins and compound selects read every FROM item.
  assert.deepEqual(
    needed("CREATE VIEW v AS SELECT a.id FROM a JOIN b ON a.id = b.id UNION SELECT id FROM c;"),
    [
      [key(undefined, "a"), "table a"],
      [key(undefined, "b"), "table b"],
      [key(undefined, "c"), "table c"],
    ],
  );
  // A view over another view needs it all the same: one name space per database.
  assert.deepEqual(needed("CREATE VIEW w AS SELECT id FROM v;"), [
    [key(undefined, "v"), "table v"],
  ]);
  // The current declaration is not an earlier one: replay refuses a self-view.
  assert.deepEqual(needed("CREATE VIEW v AS SELECT id FROM v;"), [
    [key(undefined, "v"), "table v"],
  ]);
  assert.deepEqual(needed("CREATE VIEW db.v AS SELECT id FROM db.v;"), [
    [databaseKey("db"), "database db"],
    [key("db", "v"), "table db.v"],
  ]);
  // An unqualified FROM name stays in the connection database, not the view's database.
  assert.deepEqual(needed("CREATE VIEW db.v AS SELECT id FROM a;"), [
    [databaseKey("db"), "database db"],
    [key(undefined, "a"), "table a"],
  ]);
});

test("CREATE INDEX and ALTER TABLE need their targets", () => {
  assert.deepEqual(needed("CREATE INDEX i ON a (id);"), [[key(undefined, "a"), "table a"]]);
  assert.deepEqual(needed("CREATE INDEX i ON db.a (id);"), [
    [databaseKey("db"), "database db"],
    [key("db", "a"), "table db.a"],
  ]);
  assert.deepEqual(needed("ALTER TABLE a ADD COLUMN x INT;"), [[key(undefined, "a"), "table a"]]);
  assert.deepEqual(needed("ALTER TABLE db.a ADD COLUMN x INT;"), [
    [databaseKey("db"), "database db"],
    [key("db", "a"), "table db.a"],
  ]);
});

test("a qualified name needs its database", () => {
  assert.deepEqual(needed("CREATE TABLE db.a (id INT PRIMARY KEY);"), [
    [databaseKey("db"), "database db"],
  ]);
  assert.deepEqual(needed("CREATE VIEW db.v AS SELECT 1 AS x;"), [
    [databaseKey("db"), "database db"],
  ]);
  // An unqualified name lives in the connection database and needs none.
  assert.deepEqual(needed("CREATE TABLE a (id INT PRIMARY KEY);"), []);
});

test("an external declaration needs no database, unlike a qualified managed name", () => {
  assert.deepEqual(needed("DECLARE EXTERNAL TABLE a (id INT);"), []);
  assert.deepEqual(needed("DECLARE EXTERNAL TABLE db.a (id INT);"), []);
});

test("DROP and database statements need the targets replay resolves", () => {
  assert.deepEqual(needed("DROP TABLE a;"), [[key(undefined, "a"), "table a"]]);
  assert.deepEqual(needed("DROP TABLE db.a;"), [
    [databaseKey("db"), "database db"],
    [key("db", "a"), "table db.a"],
  ]);
  assert.deepEqual(needed("DROP VIEW db.v;"), [
    [databaseKey("db"), "database db"],
    [key("db", "v"), "table db.v"],
  ]);
  assert.deepEqual(needed("DROP TABLE a, db.b;"), [
    [key(undefined, "a"), "table a"],
    [databaseKey("db"), "database db"],
    [key("db", "b"), "table db.b"],
  ]);
  assert.deepEqual(needed("ALTER DATABASE db CHARACTER SET utf8mb4;"), [
    [databaseKey("db"), "database db"],
  ]);
  assert.deepEqual(needed("DROP DATABASE db;"), [[databaseKey("db"), "database db"]]);
});

test("RENAME TABLE needs each source and declares each destination left to right", () => {
  assert.deepEqual(declared("RENAME TABLE a TO b;"), [key(undefined, "b")]);
  assert.deepEqual(needed("RENAME TABLE a TO b;"), [[key(undefined, "a"), "table a"]]);
  assert.deepEqual(declared("RENAME TABLE db.a TO other.b;"), [key("other", "b")]);
  assert.deepEqual(needed("RENAME TABLE db.a TO other.b;"), [
    [databaseKey("db"), "database db"],
    [key("db", "a"), "table db.a"],
    [databaseKey("other"), "database other"],
  ]);
  // The second source is the first destination, so it needs no other document.
  assert.deepEqual(declared("RENAME TABLE a TO b, b TO c;"), [
    key(undefined, "b"),
    key(undefined, "c"),
  ]);
  assert.deepEqual(needed("RENAME TABLE a TO b, b TO c;"), [[key(undefined, "a"), "table a"]]);
  assert.deepEqual(needed("RENAME TABLE a TO b; ALTER TABLE b ADD COLUMN x INT;"), [
    [key(undefined, "a"), "table a"],
  ]);
  const swap = "RENAME TABLE a TO tmp, b TO a, tmp TO b;";
  assert.deepEqual(declared(swap), [
    key(undefined, "tmp"),
    key(undefined, "a"),
    key(undefined, "b"),
  ]);
  assert.deepEqual(needed(swap), [
    [key(undefined, "a"), "table a"],
    [key(undefined, "b"), "table b"],
  ]);
  assert.deepEqual(needed(`CREATE TABLE a (id INT); CREATE TABLE b (id INT); ${swap}`), []);
});

test("names keep their declared spelling, so case-distinct names give different keys", () => {
  assert.deepEqual(declared("CREATE TABLE Foo (id INT PRIMARY KEY);"), [key(undefined, "Foo")]);
  assert.deepEqual(declared("CREATE TABLE foo (id INT PRIMARY KEY);"), [key(undefined, "foo")]);
  assert.notDeepEqual(
    declared("CREATE TABLE Foo (id INT PRIMARY KEY);"),
    declared("CREATE TABLE foo (id INT PRIMARY KEY);"),
  );
  assert.deepEqual(declared("CREATE TABLE `Foo` (id INT PRIMARY KEY);"), [key(undefined, "Foo")]);
});

test("a need that an earlier statement of the document declares is left out", () => {
  assert.deepEqual(
    needed(
      "CREATE DATABASE db; CREATE TABLE db.a (id INT PRIMARY KEY); CREATE TABLE db.b (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id));",
    ),
    [],
  );
  // Declared by a later statement, the need stays.
  assert.deepEqual(
    needed(
      "CREATE TABLE b (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id)); CREATE TABLE a (id INT PRIMARY KEY);",
    ),
    [[key(undefined, "a"), "table a"]],
  );
  // A self-referencing foreign key is declared by its own statement, in its database too.
  assert.deepEqual(
    needed(
      "CREATE TABLE a (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id));",
    ),
    [],
  );
  assert.deepEqual(
    needed(
      "CREATE DATABASE db; CREATE TABLE db.a (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id));",
    ),
    [],
  );
});

test("the statement index is the position in the document", () => {
  const found = dependencies(
    "CREATE TABLE a (id INT PRIMARY KEY); CREATE VIEW v AS SELECT id FROM b;",
  );
  assert.deepEqual(
    found.needs.map((item) => item.statement),
    [1],
  );
});

test("orderSchemaDocuments loads a view after its table", () => {
  const view = parse("CREATE VIEW v AS SELECT id FROM t;");
  const table = parse("CREATE TABLE t (id INT PRIMARY KEY);");
  const order = orderSchemaDocuments(dialect, [view, table]);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
});

test("orderSchemaDocuments loads a database before its qualified tables", () => {
  const table = parse("CREATE TABLE db.t (id INT PRIMARY KEY);");
  const database = parse("CREATE DATABASE db;");
  const order = orderSchemaDocuments(dialect, [table, database]);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
});

test("orderSchemaDocuments loads an external relation without waiting for its database", () => {
  const view = parse("CREATE VIEW db.v AS SELECT id FROM db.t;");
  const external = parse("DECLARE EXTERNAL TABLE db.t (id INT PRIMARY KEY);");
  const database = parse("CREATE DATABASE db;");
  const order = orderSchemaDocuments(dialect, [view, external, database]);
  assert.ok(Result.isSuccess(order));
  // The view needs both keys. The external declaration needs no database edge, so path order
  // puts it before the independent CREATE DATABASE; the view remains last.
  assert.deepEqual(order.success, [1, 2, 0]);
});

test("orderSchemaDocuments resolves an unqualified foreign key in the child database", () => {
  const child = parse(
    "CREATE TABLE db.c (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES p (id));",
  );
  const parent = parse("CREATE DATABASE db; CREATE TABLE db.p (id INT PRIMARY KEY);");
  const order = orderSchemaDocuments(dialect, [child, parent]);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
});

test("orderSchemaDocuments loads a rename destination before its view", () => {
  const view = parse("CREATE VIEW v AS SELECT id FROM u;");
  const rename = parse("CREATE TABLE t (id INT PRIMARY KEY); RENAME TABLE t TO u;");
  const order = orderSchemaDocuments(dialect, [view, rename]);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
});

test("orderSchemaDocuments keeps rename and redeclaration in path order", () => {
  const create = parse("CREATE TABLE t (id INT PRIMARY KEY);");
  const rename = parse("RENAME TABLE t TO t_old;");
  const redeclare = parse(
    "CREATE TABLE t (id INT PRIMARY KEY); CREATE VIEW v AS SELECT id FROM t_old;",
  );
  const order = orderSchemaDocuments(dialect, [create, rename, redeclare]);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [0, 1, 2]);
});

test("orderSchemaDocuments loads a valid three-name swap after its sources and replays it", () => {
  const swap = parse("RENAME TABLE a TO tmp, b TO a, tmp TO b;");
  const tables = parse("CREATE TABLE a (a INT); CREATE TABLE b (b INT);");
  const documents = [swap, tables] as const;
  const order = orderSchemaDocuments(dialect, documents);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
  const ordered = order.success.flatMap((index) => documents[index]!);
  const replayed = Effect.runSync(Effect.result(dialect.toDatabaseSchema(ordered)));
  assert.ok(Result.isSuccess(replayed));
  const tableA = replayed.success.tables.find((table) => table.name === "a");
  const tableB = replayed.success.tables.find((table) => table.name === "b");
  assert.ok(tableA && tableB);
  assert.deepEqual(
    tableA.columns.map((column) => column.name),
    ["b"],
  );
  assert.deepEqual(
    tableB.columns.map((column) => column.name),
    ["a"],
  );
});

test("orderSchemaDocuments loads drop targets before dropping and replays them", () => {
  const drop = parse("DROP TABLE t; DROP VIEW v;");
  const objects = parse("CREATE TABLE t (id INT PRIMARY KEY); CREATE VIEW v AS SELECT 1 AS x;");
  const documents = [drop, objects] as const;
  const order = orderSchemaDocuments(dialect, documents);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
  const ordered = order.success.flatMap((index) => documents[index]!);
  const replayed = Effect.runSync(Effect.result(dialect.toDatabaseSchema(ordered)));
  assert.ok(Result.isSuccess(replayed));
  assert.deepEqual(replayed.success.tables, []);
  assert.deepEqual(replayed.success.views ?? [], []);
});

test("orderSchemaDocuments loads a database before altering and dropping it", () => {
  const change = parse("ALTER DATABASE db CHARACTER SET utf8mb4; DROP DATABASE db;");
  const create = parse("CREATE DATABASE db;");
  const documents = [change, create] as const;
  const order = orderSchemaDocuments(dialect, documents);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
  const ordered = order.success.flatMap((index) => documents[index]!);
  const replayed = Effect.runSync(Effect.result(dialect.toDatabaseSchema(ordered)));
  assert.ok(Result.isSuccess(replayed));
  assert.deepEqual(replayed.success.namespaces ?? [], []);
});

test("orderSchemaDocuments refuses a cycle between documents", () => {
  const a = parse(
    "CREATE TABLE a (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES b (id));",
  );
  const b = parse(
    "CREATE TABLE b (id INT PRIMARY KEY, CONSTRAINT fk FOREIGN KEY (id) REFERENCES a (id));",
  );
  const order = orderSchemaDocuments(dialect, [a, b]);
  assert.ok(Result.isFailure(order));
  assert.match(order.failure.message, /needs table b, declared in document 2/);
  assert.match(order.failure.message, /needs table a, declared in document 1/);
});
