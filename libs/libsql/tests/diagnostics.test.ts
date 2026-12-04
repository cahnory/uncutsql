// libSQL's model rules (ADR 0017 Decisions 2 and 4): one test per rule, each with the engine's
// behavior from the probes, and the forms that the rules accept.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect, isVectorType } from "../src/index.ts";

const model = (source: string, side: DiffDiagnostic["side"] = "after") =>
  Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(source), (ast) => dialect.toDatabaseSchema(ast, side)),
    ),
  );

const accepted = (source: string): DatabaseSchema => {
  const result = model(source);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${Result.isFailure(result) ? String(result.failure) : ""}`,
  );
  return result.success;
};

const refused = (source: string, side: DiffDiagnostic["side"] = "after") => {
  const result = model(source, side);
  assert.ok(Result.isFailure(result), source);
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  return result.failure.diagnostics;
};

const vectorTable = `CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3), f FLOAT32, x INTEGER);`;

test("RANDOM ROWID with WITHOUT ROWID is refused", () => {
  assert.deepEqual(
    refused("CREATE TABLE t (id PRIMARY KEY, a) WITHOUT ROWID, RANDOM ROWID;", "before"),
    [
      {
        code: "RandomRowidWithoutRowid",
        message:
          "Table t combines RANDOM ROWID with WITHOUT ROWID, but a WITHOUT ROWID table has no rowid to randomize; remove one of the two options",
        side: "before",
        statement: 0,
        table: { catalog: "main", name: "t" },
      },
    ],
  );
  accepted("CREATE TABLE t (id INTEGER PRIMARY KEY, a) STRICT, RANDOM ROWID;");
});

test("RANDOM ROWID with AUTOINCREMENT is refused", () => {
  const [diagnostic, ...rest] = refused(
    "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, a) RANDOM ROWID;",
  );
  assert.equal(rest.length, 0);
  assert.equal(diagnostic!.code, "RandomRowidAutoincrement");
  assert.equal(diagnostic!.column, "id");
  assert.match(diagnostic!.message, /remove AUTOINCREMENT or RANDOM ROWID$/);
  accepted("CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, a);");
});

test("a vector type in a STRICT table is refused", () => {
  const diagnostics = refused("CREATE TABLE t (a FLOAT32(3), b f8_blob (2), c BLOB) STRICT;");
  assert.deepEqual(
    diagnostics.map((item) => [item.code, item.column]),
    [
      ["VectorTypeInStrictTable", "a"],
      ["VectorTypeInStrictTable", "b"],
    ],
  );
  assert.match(diagnostics[0]!.message, /remove STRICT, or declare the column BLOB$/);
  accepted("CREATE TABLE t (a FLOAT32(3), b F8_BLOB(2));");
});

test("vector types: L6 names in any case, then a positive parenthesized dimension", () => {
  for (const type of [
    "F32_BLOB(3)",
    "float32 ( 3 )",
    "FLOAT1BIT(8)",
    "FB16_BLOB(1)",
    "Float64(0010)",
  ]) {
    assert.ok(isVectorType(type), type);
  }
  for (const type of [
    "FLOAT32",
    "F32_BLOBX(3)",
    "FLOAT32(0)",
    "FLOAT32(3, 4)",
    "FLOAT",
    "BLOB(3)",
    null,
  ]) {
    assert.equal(isVectorType(type), false, String(type));
  }
});

test("a vector index has exactly one key part", () => {
  for (const terms of ["libsql_vector_idx(e), id", "id, libsql_vector_idx(e)"]) {
    const [diagnostic] = refused(`${vectorTable} CREATE INDEX vi ON v (${terms});`);
    assert.equal(diagnostic!.code, "VectorIndexKeyParts");
    assert.deepEqual(diagnostic!.table, { catalog: "main", name: "v" });
  }
});

test("a vector index key part takes no COLLATE", () => {
  const [diagnostic] = refused(
    `${vectorTable} CREATE INDEX vi ON v (libsql_vector_idx(e) COLLATE nocase);`,
  );
  assert.equal(diagnostic!.code, "VectorIndexCollation");
});

test("the first argument of libsql_vector_idx is a bare vector column of the table", () => {
  const codes = (argument: string) =>
    refused(`${vectorTable} CREATE INDEX vi ON v (libsql_vector_idx(${argument}));`).map(
      (item) => item.code,
    );
  // No argument crashes the pinned engine (exit 139): the model refuses it first.
  assert.deepEqual(codes(""), ["VectorIndexColumn"]);
  assert.deepEqual(codes("e || 1"), ["VectorIndexColumn"]);
  assert.deepEqual(codes("v.e"), ["VectorIndexColumn"]);
  assert.deepEqual(codes("missing"), ["VectorIndexColumn"]);
  assert.deepEqual(codes("x"), ["VectorIndexColumnType"]);
  assert.deepEqual(codes("f"), ["VectorIndexColumnType"]);
  accepted(`${vectorTable} CREATE INDEX vi ON v (LIBSQL_VECTOR_IDX("E"));`);
});

test("vector index parameters are string literals of L7's keys and values", () => {
  const parameters = (list: string) =>
    model(`${vectorTable} CREATE INDEX vi ON v (libsql_vector_idx(e, ${list}));`);
  for (const list of [
    "'type=diskann', 'metric=l2', 'alpha=1.2', 'search_l=200', 'insert_l=70', 'max_neighbors=20'",
    "'METRIC=COSINE', 'Compress_Neighbors=floatb16'",
    "'alpha=1e1', 'max_neighbors=0x10', 'search_l=1.5'",
    "'metric=cosine', 'metric=l2'",
  ]) {
    assert.ok(Result.isSuccess(parameters(list)), list);
  }
  for (const list of [
    "'foo=bar'",
    "'metric = cosine'",
    "'metric=dot'",
    "'compress_neighbors=float64'",
    "'alpha=abc'",
    "'insert_l= 5'",
    "'metric'",
    "1",
    "x",
  ]) {
    const result = parameters(list);
    assert.ok(Result.isFailure(result), list);
    const diagnostics = (result.failure as SchemaDiffError).diagnostics;
    assert.deepEqual(
      diagnostics.map((item) => item.code),
      ["VectorIndexParameter"],
      list,
    );
    assert.match(
      diagnostics[0]!.message,
      /pass string literals of the form 'key=value' among 'alpha=<number>'/,
    );
  }
});

test("the shadow names of vector indexes are reserved, in any case", () => {
  const index = "CREATE INDEX vi ON v (libsql_vector_idx(e));";
  for (const object of [
    "CREATE TABLE vi_shadow (a);",
    "CREATE TABLE VI_SHADOW_IDX (a);",
    "CREATE VIEW Vi_Shadow AS SELECT 1;",
    "CREATE INDEX vi_shadow_idx ON v (x);",
    "CREATE TABLE libsql_vector_meta_shadow (a);",
  ]) {
    const diagnostics = refused(`${vectorTable} ${index} ${object}`);
    assert.deepEqual(
      diagnostics.map((item) => item.code),
      ["ReservedVectorName"],
      object,
    );
    assert.match(diagnostics[0]!.message, /rename the object/);
  }
  // Without a vector index, only the metadata table is reserved.
  accepted(`${vectorTable} CREATE TABLE vi_shadow (a);`);
  refused(`CREATE TABLE LIBSQL_VECTOR_META_SHADOW (a);`);
  // Another schema, and triggers, which the engine does not confuse with the shadow objects.
  accepted(`${vectorTable} ${index} CREATE TABLE temp.vi_shadow (a);`);
  accepted(
    `${vectorTable} ${index} CREATE TRIGGER vi_shadow AFTER INSERT ON v BEGIN SELECT 1; END;`,
  );
});
