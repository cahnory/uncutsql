// The MYF-11 internal layout slice (L1): schemaParts writes a model as layout parts with exact
// path segments, explicit tagged owners, a private MySQL path order and dependency ordering over
// the same documents a directory reader parses. Internal only: no public export, capability,
// physical CLI byte-order or MYF-11 closure is claimed here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import type {
  DatabaseColumn,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { orderSchemaDocuments, SchemaDiffError, tableKey } from "@uncutsql/core";

import { dialect } from "../src/dialect.ts";
import { restoreDefinitions } from "../src/extract.ts";
import { canonicalDatabaseSchema, schema, toDatabaseSchema, trivia } from "../src/index.ts";
import { schemaParts } from "../src/schema-parts.ts";
import type { SchemaPart } from "../src/schema-parts.ts";

const schemaDocument = document(schema, trivia);

const defaults = {
  connection: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const canonicalOf = (model: DatabaseSchema): DatabaseSchema =>
  Effect.runSync(canonicalDatabaseSchema(model, defaults));

const parts = (model: DatabaseSchema, connectionDatabase: string): readonly SchemaPart[] =>
  Effect.runSync(schemaParts(model, { connectionDatabase }));

const refusal = (model: DatabaseSchema, connectionDatabase: string) => {
  const result = Effect.runSync(Effect.result(schemaParts(model, { connectionDatabase })));
  assert.ok(Result.isFailure(result), "expected schemaParts to refuse the model");
  return result.failure;
};

const paths = (items: readonly SchemaPart[]): readonly (readonly string[])[] =>
  items.map((item) => item.path);

const joined = (items: readonly SchemaPart[]): string => items.map((item) => item.sql).join("\n");

const column = (name: string): DatabaseColumn => ({
  constraints: [],
  dataType: { name: "int" },
  key: name,
  name,
});

const table = (identity: TableIdentity, name: string): DatabaseTable => ({
  columns: [column("a")],
  constraints: [],
  identity,
  name,
  options: {},
});

const namespace = (name: string): DatabaseNamespace => ({
  identity: { name },
  name,
  options: {},
});

const modelWith = (item: DatabaseTable): DatabaseSchema => ({ namespaces: [], tables: [item] });

const selectFrom = (database: string, tableName: string): SchemaValue => ({
  _tag: "Query",
  body: {
    _tag: "SelectCore",
    columns: [{ _tag: "ExpressionColumn", expression: { _tag: "ColumnReference", column: "x" } }],
    distinct: false,
    from: { _tag: "TableReference", database, table: tableName },
  },
});

const view = (name: string, query: SchemaValue): DatabaseView => ({
  identity: { name, schema: "app" },
  name,
  query,
});

test("multi-database round trip: exact paths, inline indexes and foreign keys, fixed point and joined canonical replay", () => {
  const model = modelOf(`
CREATE DATABASE app;
CREATE DATABASE ext;
CREATE TABLE app.parent (id INT PRIMARY KEY);
CREATE TABLE app.child (id INT PRIMARY KEY, pid INT, INDEX pid_idx (pid), FOREIGN KEY (pid) REFERENCES app.parent(id));
CREATE TABLE ext.other (id INT);
CREATE VIEW app.v AS SELECT id FROM app.child;
CREATE TABLE unqualified (a INT);
`);
  const written = parts(model, "conn");
  assert.deepEqual(paths(written), [
    ["0-databases", "app", "database"],
    ["0-databases", "ext", "database"],
    ["2-tables", "app", "parent"],
    ["2-tables", "app", "child"],
    ["2-tables", "conn", "unqualified"],
    ["2-tables", "ext", "other"],
    ["3-views", "app", "v"],
  ]);
  assert.deepEqual(
    written.map((item) => item.name),
    ["app", "ext", "app.parent", "app.child", "unqualified", "ext.other", "app.v"],
  );
  // Indexes and foreign keys stay inline in the table part.
  const child = written.find((item) => item.path.join("/") === "2-tables/app/child")!;
  assert.ok(child.sql.includes("INDEX pid_idx (pid)"), child.sql);
  assert.ok(child.sql.includes("FOREIGN KEY (pid) REFERENCES app.parent (id)"), child.sql);
  // The connection database substitutes into the path only: SQL and display name stay
  // unqualified, and no database part is invented for it.
  const unqualified = written.find((item) => item.path.join("/") === "2-tables/conn/unqualified")!;
  assert.equal(unqualified.name, "unqualified");
  assert.equal(unqualified.sql, "CREATE TABLE unqualified (\n  a INT\n);");
  assert.equal(written[0]!.sql, "CREATE DATABASE app;");
  // Formatting fixed point: the parts of the replayed model are byte-identical.
  const replayed = modelOf(joined(written));
  assert.deepEqual(parts(replayed, "conn"), written);
  // Joined in the returned order, the parts replay to the same canonical model.
  assert.deepEqual(canonicalOf(replayed), canonicalOf(model));
});

test("dependency order beats path order: foreign-key parent and view chain", () => {
  const foreignKey = modelOf(`
CREATE DATABASE a;
CREATE DATABASE z;
CREATE TABLE z.parent (y INT PRIMARY KEY);
CREATE TABLE a.child (x INT, FOREIGN KEY (x) REFERENCES z.parent(y));
`);
  // Path order alone would put 2-tables/a/child before 2-tables/z/parent.
  assert.deepEqual(paths(parts(foreignKey, "conn")), [
    ["0-databases", "a", "database"],
    ["0-databases", "z", "database"],
    ["2-tables", "z", "parent"],
    ["2-tables", "a", "child"],
  ]);
  const chain = modelOf(`
CREATE DATABASE a;
CREATE DATABASE z;
CREATE TABLE z.base (x INT);
CREATE VIEW z.zview AS SELECT x FROM z.base;
CREATE VIEW a.aview AS SELECT x FROM z.zview;
`);
  assert.deepEqual(paths(parts(chain, "conn")), [
    ["0-databases", "a", "database"],
    ["0-databases", "z", "database"],
    ["2-tables", "z", "base"],
    ["3-views", "z", "zview"],
    ["3-views", "a", "aview"],
  ]);
});

test("reversed independent inputs produce byte-identical parts", () => {
  const model = modelOf(`
CREATE DATABASE b;
CREATE DATABASE a;
CREATE TABLE b.t2 (x INT);
CREATE TABLE a.t1 (x INT);
`);
  const reversed: DatabaseSchema = {
    ...model,
    namespaces: [...(model.namespaces ?? [])].reverse(),
    tables: [...model.tables].reverse(),
  };
  const written = parts(model, "conn");
  assert.deepEqual(parts(reversed, "conn"), written);
  assert.deepEqual(paths(written), [
    ["0-databases", "a", "database"],
    ["0-databases", "b", "database"],
    ["2-tables", "a", "t1"],
    ["2-tables", "b", "t2"],
  ]);
});

test("two connection databases: per-object name and sql identical, exact paths differ, no synthetic creation", () => {
  const model = modelOf(`
CREATE DATABASE app;
CREATE TABLE app.qt (a INT);
CREATE TABLE t (a INT);
CREATE VIEW v AS SELECT a FROM t;
`);
  const first = parts(model, "db1");
  const second = parts(model, "db2");
  assert.deepEqual(paths(first), [
    ["0-databases", "app", "database"],
    ["2-tables", "app", "qt"],
    ["2-tables", "db1", "t"],
    ["3-views", "db1", "v"],
  ]);
  assert.deepEqual(paths(second), [
    ["0-databases", "app", "database"],
    ["2-tables", "app", "qt"],
    ["2-tables", "db2", "t"],
    ["3-views", "db2", "v"],
  ]);
  // Per object the display name and SQL are identical; only the path's database segment moves.
  // Joined byte order across independent objects is deliberately not compared.
  const byName = (items: readonly SchemaPart[]) => new Map(items.map((item) => [item.name, item]));
  const firstByName = byName(first);
  const secondByName = byName(second);
  assert.deepEqual([...firstByName.keys()].sort(), [...secondByName.keys()].sort());
  for (const [name, item] of firstByName) {
    const other = secondByName.get(name)!;
    assert.equal(other.name, item.name);
    assert.equal(other.sql, item.sql);
  }
  // No synthetic CREATE DATABASE is invented for either connection database.
  assert.deepEqual(
    [...first, ...second]
      .filter((item) => item.path[0] === "0-databases")
      .map((item) => item.path[1]),
    ["app", "app"],
  );
});

test("exact path segments: prefix, punctuation, mixed case, Unicode and dotted names", () => {
  const model = modelOf(`
CREATE DATABASE app;
CREATE TABLE app.\`TabLe\` (a INT);
CREATE TABLE app.\`a-b\` (a INT);
CREATE TABLE app.\`a.b\` (a INT);
CREATE TABLE app.\`café\` (a INT);
CREATE TABLE app.a (a INT);
`);
  const written = parts(model, "conn");
  assert.deepEqual(paths(written), [
    ["0-databases", "app", "database"],
    ["2-tables", "app", "TabLe"],
    ["2-tables", "app", "a"],
    ["2-tables", "app", "a-b"],
    ["2-tables", "app", "a.b"],
    ["2-tables", "app", "café"],
  ]);
  // The dotted name is one exact segment, and display-name dots never merge parts.
  const dotted = written.find((item) => item.name === "app.a.b")!;
  assert.deepEqual(dotted.path, ["2-tables", "app", "a.b"]);
  assert.equal(dotted.sql, "CREATE TABLE app.`a.b` (\n  a INT\n);");
  assert.equal(written.filter((item) => item.path[0] === "2-tables").length, 5);
  assert.ok(written.some((item) => item.sql.includes("app.`TabLe`")));
  assert.ok(written.some((item) => item.sql.includes("app.`café`")));
});

test("case-colliding names propagate the writer refusal", () => {
  const model: DatabaseSchema = {
    namespaces: [namespace("app")],
    tables: [
      table({ name: "Tab", schema: "app" }, "Tab"),
      table({ name: "tab", schema: "app" }, "tab"),
    ],
  };
  const failure = refusal(model, "conn");
  assert.ok(failure instanceof EncodeError);
  assert.ok(failure.message.includes("differ only by case"), failure.message);
});

test("empty connection model yields no parts; an empty named namespace keeps its declaration", () => {
  assert.deepEqual(parts({ namespaces: [], tables: [] }, "conn"), []);
  const written = parts({ namespaces: [namespace("app")], tables: [] }, "conn");
  assert.deepEqual(paths(written), [["0-databases", "app", "database"]]);
  assert.equal(written[0]!.name, "app");
  assert.equal(written[0]!.sql, "CREATE DATABASE app;");
  // Absent namespaces are a writer refusal, propagated unchanged.
  const failure = refusal({ tables: [] }, "conn");
  assert.ok(failure instanceof EncodeError);
  assert.ok(failure.message.includes("declares its namespaces"), failure.message);
});

test("refuses an empty connection database name", () => {
  const failure = refusal({ namespaces: [], tables: [] }, "");
  assert.ok(failure instanceof EncodeError);
  assert.equal(
    failure.message,
    "schemaParts needs the exact nonempty resolved connection database name",
  );
});

test("refuses a connection database that is also a named namespace", () => {
  const failure = refusal({ namespaces: [namespace("app")], tables: [] }, "app");
  assert.ok(failure instanceof EncodeError);
  assert.equal(
    failure.message,
    "The connection database app is also a named namespace; unqualified connection objects and qualified namespace objects would share one path",
  );
});

test("refuses a path assigned to two distinct owners", () => {
  const model: DatabaseSchema = {
    namespaces: [namespace("app")],
    tables: [table({ name: "t" }, "t"), table({ name: "t", schema: "app" }, "t")],
  };
  const failure = refusal(model, "app");
  assert.ok(failure instanceof EncodeError);
  assert.equal(
    failure.message,
    "The path 2-tables/app/t is assigned to two distinct owners; parts never merge them",
  );
});

test("refuses unqualified and connection-owned external declarations", () => {
  const unqualified = refusal(
    { externals: { tables: [table({ name: "t" }, "t")] }, namespaces: [], tables: [] },
    "conn",
  );
  assert.ok(unqualified instanceof EncodeError);
  assert.ok(
    unqualified.message.includes("external table identity unsupported by the subset"),
    unqualified.message,
  );
  const owned = refusal(
    {
      externals: { tables: [table({ name: "t", schema: "app" }, "t")] },
      namespaces: [],
      tables: [],
    },
    "app",
  );
  assert.ok(owned instanceof EncodeError);
  assert.equal(
    owned.message,
    "External table app.t belongs to the connection database app, which is managed, not external",
  );
});

test("mutual foreign keys refuse with a path-aware cycle; a view cycle propagates the writer refusal", () => {
  const mutual = modelOf(`
CREATE DATABASE a;
CREATE DATABASE z;
CREATE TABLE a.child (x INT, FOREIGN KEY (x) REFERENCES z.parent(y));
CREATE TABLE z.parent (y INT, FOREIGN KEY (y) REFERENCES a.child(x));
`);
  const cycle = refusal(mutual, "conn");
  assert.ok(cycle instanceof EncodeError);
  assert.equal(
    cycle.message,
    [
      "The model cannot be written as parts: they need each other in a loop",
      "  2-tables/a/child statement 1 needs table z.parent, declared in 2-tables/z/parent",
      "  2-tables/z/parent statement 1 needs table a.child, declared in 2-tables/a/child",
    ].join("\n"),
  );
  // A view cycle fails in the writer before layout: its refusal propagates and is not a
  // path-aware cycle conversion; no partial output is produced either way.
  const viewCycle: DatabaseSchema = {
    namespaces: [namespace("app")],
    tables: [],
    views: [view("v1", selectFrom("app", "v2")), view("v2", selectFrom("app", "v1"))],
  };
  const writer = refusal(viewCycle, "conn");
  assert.ok(writer instanceof EncodeError);
  assert.ok(writer.message.includes("view cycle"), writer.message);
  assert.ok(!writer.message.includes("need each other in a loop"), writer.message);
});

test("writer refusals propagate for unrestored and unsupported inputs", () => {
  const unrestoredDefault = refusal(
    modelWith({
      columns: [
        {
          constraints: [{ kind: "Default", properties: { expression: null } }],
          dataType: { name: "int" },
          key: "a",
          name: "a",
        },
      ],
      constraints: [],
      identity: { name: "t" },
      name: "t",
      options: {},
    }),
    "conn",
  );
  assert.ok(unrestoredDefault instanceof EncodeError);
  assert.ok(
    unrestoredDefault.message.includes("Default constraint unsupported by the subset"),
    unrestoredDefault.message,
  );
  const functionalTerm = refusal(
    modelWith({
      columns: [column("a")],
      constraints: [],
      identity: { name: "t" },
      indexes: [
        { key: "idx", name: "idx", terms: [{ expression: null }], unique: false, where: null },
      ],
      name: "t",
      options: {},
    }),
    "conn",
  );
  assert.ok(functionalTerm instanceof EncodeError);
  assert.ok(
    functionalTerm.message.includes("key part unsupported by the subset"),
    functionalTerm.message,
  );
  const nullQuery = refusal(
    { namespaces: [], tables: [], views: [{ identity: { name: "v" }, name: "v", query: null }] },
    "conn",
  );
  assert.ok(nullQuery instanceof EncodeError);
  assert.ok(nullQuery.message.includes("query unsupported by the subset"), nullQuery.message);
  const trigger = refusal(
    {
      namespaces: [],
      tables: [],
      triggers: [{ definition: null, identity: { name: "tr" }, name: "tr", target: { name: "t" } }],
    },
    "conn",
  );
  assert.ok(trigger instanceof EncodeError);
  assert.ok(trigger.message.includes("triggers"), trigger.message);
  const managedExternal = refusal(
    {
      externals: { tables: [table({ name: "t", schema: "app" }, "t")] },
      namespaces: [namespace("app")],
      tables: [],
    },
    "conn",
  );
  assert.ok(managedExternal instanceof SchemaDiffError);
  assert.ok(
    managedExternal.diagnostics.some((item) => item.message.includes("managed schema app")),
  );
});

test("validated external layout: managed canonical comparison and externals compared separately", () => {
  const model = modelOf(`DECLARE EXTERNAL TABLE ext.t (a INT); CREATE TABLE m (a INT);`);
  const written = parts(model, "conn");
  assert.deepEqual(paths(written), [
    ["1-externals", "ext", "t"],
    ["2-tables", "conn", "m"],
  ]);
  assert.equal(written[0]!.name, "ext.t");
  assert.equal(written[0]!.sql, "DECLARE EXTERNAL TABLE ext.t (\n  a INT\n);");
  // The canonical model omits externals; the managed parts replay to exactly that comparison.
  const canonical = canonicalOf(model);
  assert.equal(canonical.externals, undefined);
  const managed = written.filter((item) => item.path[0] !== "1-externals");
  assert.deepEqual(canonicalOf(modelOf(joined(managed))), canonical);
  // Externals are compared separately: the external part replays to the same declarations.
  const external = written.find((item) => item.path[0] === "1-externals")!;
  assert.deepEqual(modelOf(external.sql).externals, model.externals);
});

test("restoreDefinitions composition: both expressions emitted and canonical read-back equals the reduced model", () => {
  const authored = modelOf(
    "CREATE TABLE t (a INT, b INT AS (a*2) STORED, c INT, CONSTRAINT c_positive CHECK (c > 0))",
  );
  const reduced = canonicalOf(authored);
  const restored = Effect.runSync(
    restoreDefinitions(reduced, {
      checks: [{ kind: "check", name: "c_positive", table: { name: "t" }, text: "c > 0" }],
      generated: [{ kind: "generated", name: "b", table: { name: "t" }, text: "a * 2" }],
    }),
  );
  assert.deepEqual(restored.refusals, []);
  const written = parts(restored.model, "conn");
  assert.deepEqual(paths(written), [["2-tables", "conn", "t"]]);
  const sql = written[0]!.sql;
  assert.ok(sql.includes("GENERATED ALWAYS AS (a * 2) STORED"), sql);
  assert.ok(sql.includes("CONSTRAINT c_positive CHECK (c > 0)"), sql);
  assert.deepEqual(canonicalOf(modelOf(joined(written))), reduced);
});

test("direct schemaDependencies ordering: a database document precedes the objects that need it", () => {
  const tableDocument = Effect.runSync(dialect.parse("CREATE TABLE z.t (a INT);"));
  const databaseDocument = Effect.runSync(dialect.parse("CREATE DATABASE z;"));
  // Retained at the dependency level: category 0-databases already precedes object categories in
  // path order, so no schemaParts database-beats-path claim is made here.
  assert.deepEqual(
    dialect.schemaDependencies!(tableDocument).needs.map((item) => item.key),
    [{ key: "z", kind: "database" }],
  );
  assert.deepEqual(dialect.schemaDependencies!(databaseDocument).declares, [
    { key: "z", kind: "database" },
  ]);
  assert.deepEqual(dialect.schemaDependencies!(tableDocument).declares, [
    { key: tableKey({ name: "t", schema: "z" }), kind: "relation" },
  ]);
  const order = orderSchemaDocuments(dialect, [tableDocument, databaseDocument]);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
});
