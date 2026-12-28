import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import type { SemanticColumn, SemanticHiddenColumn } from "@uncutsql/core";
import { dialect } from "@uncutsql/sqlite";

const resolve = (sql: string) => {
  const parsed = Effect.runSync(dialect.parse(sql).pipe(Effect.flatMap(dialect.toDatabaseSchema)));
  const restored = Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(parsed))));
  const result = Effect.runSync(dialect.resolveSemanticSchema(parsed));
  assert.deepEqual(Effect.runSync(dialect.resolveSemanticSchema(restored)), result);
  return result;
};

const relationOf = (sql: string, name = "v") => {
  const relation = resolve(sql).schema.relations.find((item) => item.name === name);
  assert.ok(relation?.status === "resolved");
  assert.equal(relation.kind, "virtualTable");
  assert.deepEqual(relation.foreignKeys, []);
  return relation;
};

const value = <T>(fact: { readonly status: string; readonly value?: T }) => {
  assert.equal(fact.status, "known");
  return fact.value;
};

const typeOf = ({ type }: SemanticHiddenColumn) =>
  value(type.possibleValues)!
    .map((domain) => domain.kind)
    .join("|");

const nullability = (column: SemanticHiddenColumn) => (value(column.readNullable) ? "?" : "");

/** `name?: types` of each column. */
const shape = (columns: readonly SemanticHiddenColumn[] = []) =>
  columns.map((column) => `${column.name}${nullability(column)}: ${typeOf(column)}`);

/** `insert omission/NULL, update NULL` of each column, `-` for a refused write. */
const writes = (columns: readonly SemanticColumn[]) =>
  columns.map(({ insert, name, update }) => {
    const inserted = value(insert.allowed)
      ? `${value(insert.omission)}/${value(insert.explicitNull)}`
      : "-";
    return `${name} ${inserted} ${value(update.allowed) ? value(update.explicitNull) : "-"}`;
  });

const anyValue = "integer|real|text|binary";
const free = "allowed/accepted accepted";
const rowid = "rowid: integer";

test("fts5 has any-value columns and hidden rowid, table and rank columns", () => {
  const relation = relationOf("CREATE VIRTUAL TABLE v USING fts5(Title, body UNINDEXED);");
  assert.deepEqual(shape(relation.columns), [`Title?: ${anyValue}`, `body?: ${anyValue}`]);
  assert.deepEqual(writes(relation.columns), [`Title ${free}`, `body ${free}`]);
  assert.deepEqual(shape(relation.hiddenColumns), [rowid, "v?: opaque", "rank?: real"]);
  assert.deepEqual(relation.keys, [{ columns: ["rowid"], kind: "primary" }]);
});

test("a contentless fts5 table updates only the columns SQLite lets it", () => {
  const plain = relationOf("CREATE VIRTUAL TABLE v USING fts5(a, b UNINDEXED, content='');");
  assert.deepEqual(writes(plain.columns), ["a allowed/accepted -", `b ${free}`]);
  assert.deepEqual(shape(plain.columns), [`a?: ${anyValue}`, `b?: ${anyValue}`]);
  const deletes = relationOf(
    "CREATE VIRTUAL TABLE v USING fts5(a, b, content='', contentless_delete=1);",
  );
  assert.deepEqual(writes(deletes.columns), [`a ${free}`, `b ${free}`]);
});

test("an external-content fts5 table is written as one that stores its text", () => {
  const relation = relationOf(`
    CREATE TABLE source (a);
    CREATE VIRTUAL TABLE v USING fts5(a, content='source');
  `);
  assert.deepEqual(writes(relation.columns), [`a ${free}`]);
});

test("fts4 has docid and the language id hidden, and a contentless one no update", () => {
  const relation = relationOf("CREATE VIRTUAL TABLE v USING fts4(a);");
  assert.deepEqual(writes(relation.columns), [`a ${free}`]);
  assert.deepEqual(shape(relation.hiddenColumns), [
    rowid,
    "v?: opaque",
    "docid: integer",
    `__langid?: ${anyValue}`,
  ]);
  assert.deepEqual(relation.keys, [{ columns: ["rowid"], kind: "primary" }]);
  const contentless = relationOf("CREATE VIRTUAL TABLE v USING fts4(a, content='');");
  assert.deepEqual(writes(contentless.columns), ["a allowed/accepted -"]);
});

test("R*Tree columns refuse what SQLite would convert", () => {
  for (const [module, kind] of [
    ["rtree", "real"],
    ["rtree_i32", "integer"],
  ]) {
    const relation = relationOf(`CREATE VIRTUAL TABLE v USING ${module}(id, lo, hi, +note TEXT);`);
    assert.deepEqual(shape(relation.columns), [
      "id: integer",
      `lo: ${kind}`,
      `hi: ${kind}`,
      `note?: ${anyValue}`,
    ]);
    assert.deepEqual(writes(relation.columns), [
      "id allowed/generates-value generates-value",
      "lo required/rejected rejected",
      "hi required/rejected rejected",
      `note ${free}`,
    ]);
    assert.equal(relation.hiddenColumns, undefined);
    assert.deepEqual(relation.keys, [{ columns: ["id"], kind: "primary" }]);
  }
  const [, coordinate] = relationOf("CREATE VIRTUAL TABLE v USING rtree_i32(id, a, b);").columns;
  assert.deepEqual(value(coordinate!.type.declared), {
    kind: "integer",
    maximum: "2147483647",
    minimum: "-2147483648",
  });
});

test("geopoly columns hold any value, and _shape must be given", () => {
  const relation = relationOf("CREATE VIRTUAL TABLE v USING geopoly(a, b INTEGER HIDDEN);");
  assert.deepEqual(writes(relation.columns), ["_shape required/rejected rejected", `a ${free}`]);
  assert.deepEqual(shape(relation.columns), [`_shape: ${anyValue}`, `a?: ${anyValue}`]);
  assert.deepEqual(shape(relation.hiddenColumns), [rowid, "b?: integer|real|text|binary"]);
});

// node:sqlite 3.54.1
test("SQLite refuses a geopoly row without a polygon in _shape", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE VIRTUAL TABLE v USING geopoly(a);");
    database.exec("INSERT INTO v (_shape) VALUES ('[[0,0],[1,0],[0,1],[0,0]]');");
    for (const statement of [
      "INSERT INTO v (a) VALUES (1);",
      "INSERT INTO v (_shape) VALUES (NULL);",
      "UPDATE v SET _shape = NULL;",
    ]) {
      assert.throws(() => database.exec(statement), /_shape does not contain a valid polygon/);
    }
  } finally {
    database.close();
  }
});

test("read-only modules take no write and report their types", () => {
  const dbstat = relationOf("CREATE VIRTUAL TABLE v USING dbstat;");
  assert.deepEqual(shape(dbstat.columns).slice(0, 3), [
    "name?: text|binary",
    "path?: text|binary",
    "pageno?: integer|real|text|binary",
  ]);
  assert.ok(writes(dbstat.columns).every((line) => line.endsWith(" - -")));
  assert.deepEqual(
    dbstat.hiddenColumns?.map((column) => column.name),
    ["rowid", "schema", "aggregate"],
  );
  assert.deepEqual(dbstat.keys, [{ columns: ["rowid"], kind: "primary" }]);

  const vocabulary = relationOf(`
    CREATE VIRTUAL TABLE docs USING fts5(a);
    CREATE VIRTUAL TABLE v USING fts5vocab(docs, row);
  `);
  assert.deepEqual(writes(vocabulary.columns), ["term - -", "doc - -", "cnt - -"]);
  assert.deepEqual(shape(vocabulary.hiddenColumns), [rowid]);
});

test("a table whose columns are not known is unsupported with a warning", () => {
  const { diagnostics, schema } = resolve("CREATE VIRTUAL TABLE main.V USING mine(a, b);");
  const identity = { catalog: "main", name: "v" };
  assert.deepEqual(schema.relations, [
    { identity, kind: "virtualTable", name: "V", status: "unsupported" },
  ]);
  assert.deepEqual(diagnostics, [
    {
      code: "sqlite.virtual-table.unsupported",
      message:
        'Virtual table "main"."V" will be omitted by consumers that require resolved relations: the columns of module "mine" are not known.',
      severity: "warning",
      subjects: [{ identity, kind: "relation" }],
    },
  ]);
});
