// ADR 0020 Decision 2 and ADR 0021: MariaDB writes mysql:using HASH and refuses every other index
// option, naming the index.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, SchemaValue } from "@uncutsql/core";
import { supportIndexes } from "@uncutsql/mysql";

import { canonicalDatabaseSchema, dialect, fromDatabaseSchema } from "../src/index.ts";
import { mariadbUsableKeyPart } from "../src/model.ts";

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)));
const withOptions = (
  database: DatabaseSchema,
  options: { readonly [key: string]: SchemaValue },
): DatabaseSchema => ({
  ...database,
  tables: database.tables.map((table) => ({
    ...table,
    ...(table.indexes === undefined
      ? {}
      : { indexes: table.indexes.map((index) => ({ ...index, options })) }),
  })),
});
const lower = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.flatMap(diffDatabases(before, after), (diff) =>
    dialect.lowerMigration(planDatabaseMigration(diff), before, after),
  );
const refused = (effect: Effect.Effect<unknown, { readonly message: string }>): string => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result), "the model is accepted");
  return result.failure.message;
};

const table = "CREATE TABLE t (id INT PRIMARY KEY, x INT)";
const plain = model(`${table}; CREATE INDEX t_x ON t (x)`);
const tagged = withOptions(plain, { "postgresql:method": "gin" });
const expected = /^Index t_x of t has option postgresql:method, which the subset cannot write$/;

test("parsed indexes carry no options and an empty options map writes as an absent one", () => {
  assert.ok(plain.tables[0]!.indexes!.every((index) => !Object.hasOwn(index, "options")));
  assert.deepEqual(
    Effect.runSync(fromDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(fromDatabaseSchema(plain)),
  );
});

test("fromDatabaseSchema refuses an index option with the index and key named", () => {
  assert.match(refused(fromDatabaseSchema(tagged)), expected);
});

test("planned migrations refuse an added or changed index option", () => {
  assert.match(refused(lower(model(table), tagged)), expected);
  assert.match(refused(lower(plain, tagged)), expected);
  assert.equal(
    Effect.runSync(
      Effect.flatMap(lower(plain, withOptions(plain, {})), dialect.encodeMigration),
    ).trim(),
    Effect.runSync(Effect.flatMap(lower(plain, plain), dialect.encodeMigration)).trim(),
  );
});

// ADR 0021 Decisions 1 to 3: MariaDB keeps USING HASH as mysql:using; BTREE has no model value.

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const hashed = { "mysql:using": "HASH" };
const indexOf = (database: DatabaseSchema, name: string) =>
  database.tables.flatMap((item) => item.indexes ?? []).find((index) => index.name === name)!;
const script = (before: DatabaseSchema, after: DatabaseSchema): string =>
  run(Effect.flatMap(lower(before, after), dialect.encodeMigration));
const codes = (sql: string): readonly string[] => {
  const result = run(Effect.result(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema)));
  assert.ok(Result.isFailure(result), `${sql} is accepted`);
  return (
    result.failure as unknown as { diagnostics: readonly { code: string }[] }
  ).diagnostics.map((item) => item.code);
};

test("USING HASH at either position models as mysql:using HASH, BTREE as nothing", () => {
  const forms = [
    `${table}; CREATE INDEX t_x USING HASH ON t (x)`,
    `${table}; CREATE INDEX t_x ON t (x) USING HASH`,
    "CREATE TABLE t (id INT PRIMARY KEY, x INT, KEY t_x USING HASH (x))",
    "CREATE TABLE t (id INT PRIMARY KEY, x INT, INDEX t_x (x) using hash)",
  ];
  for (const sql of forms) {
    assert.deepEqual(indexOf(model(sql), "t_x").options, hashed, sql);
  }
  assert.deepEqual(model(`${table}; CREATE INDEX t_x USING BTREE ON t (x)`), plain);
  const unique = model(
    "CREATE TABLE t (id INT PRIMARY KEY, x TEXT, CONSTRAINT u UNIQUE (x) USING HASH)",
  );
  assert.deepEqual(indexOf(unique, "u"), {
    key: "u",
    name: "u",
    options: hashed,
    terms: [{ column: "x" }],
    unique: true,
    where: null,
  });
});

test("UNIQUE … USING HASH is refused unless the server stores the key as HASH anyway", () => {
  // PGA-08-11-b probe: MariaDB turns a short unique HASH key into a BTREE at the next ALTER TABLE.
  for (const sql of [
    "CREATE TABLE t (x INT, UNIQUE KEY u (x) USING HASH)",
    "CREATE TABLE t (x VARCHAR(768) CHARACTER SET utf8mb4, UNIQUE KEY u (x) USING HASH)",
    "CREATE TABLE t (x VARCHAR(1000), UNIQUE KEY u (x) USING HASH)",
    "CREATE TABLE t (x INT); CREATE UNIQUE INDEX u ON t (x) USING HASH",
  ]) {
    assert.deepEqual(codes(sql), ["UnsupportedIndexType"], sql);
  }
  for (const sql of [
    "CREATE TABLE t (x VARCHAR(769) CHARACTER SET utf8mb4, UNIQUE KEY u (x) USING HASH)",
    "CREATE TABLE t (x BLOB, y INT, UNIQUE KEY u (y, x) USING HASH)",
  ]) {
    assert.deepEqual(indexOf(model(sql), "u").options, hashed, sql);
  }
  assert.match(
    refused(
      fromDatabaseSchema({
        ...plain,
        tables: plain.tables.map((item) => ({
          ...item,
          indexes: [{ ...item.indexes![0]!, options: hashed, unique: true }],
        })),
      }),
    ),
    /UNIQUE … USING HASH is kept only on a key the server stores as HASH anyway/,
  );
});

test("fromDatabaseSchema writes USING HASH after the key parts and reads it back", () => {
  const typed = model(`${table}; CREATE INDEX t_x USING HASH ON t (x)`);
  const text = run(Effect.flatMap(fromDatabaseSchema(typed), dialect.format));
  assert.match(text, /INDEX t_x \(x\) USING HASH/);
  assert.deepEqual(model(text), typed);
});

test("the writer refuses a mysql:using value other than HASH and other dialects' keys", () => {
  for (const value of ["BTREE", "RTREE", "hash"]) {
    assert.match(
      refused(fromDatabaseSchema(withOptions(plain, { "mysql:using": value }))),
      new RegExp(`^Index t_x of t has mysql:using "${value}", which the subset cannot write`),
    );
  }
  assert.match(
    refused(fromDatabaseSchema(withOptions(plain, { ...hashed, "postgresql:method": "gin" }))),
    expected,
  );
});

test("a primary key USING HASH, a second USING and DESC under HASH are refused", () => {
  for (const sql of [
    "CREATE TABLE t (a INT, PRIMARY KEY USING HASH (a))",
    "CREATE TABLE t (a INT, PRIMARY KEY (a) USING HASH)",
    "CREATE TABLE t (a INT, KEY i USING HASH (a) USING HASH)",
  ]) {
    assert.ok(Result.isFailure(run(Effect.result(dialect.parse(sql)))), sql);
  }
  assert.deepEqual(codes("CREATE TABLE t (a INT, KEY i (a DESC) USING HASH)"), [
    "UnsupportedIndexOrder",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a TEXT, UNIQUE KEY u (a DESC))"), [
    "UnsupportedIndexOrder",
  ]);
  assert.equal(
    indexOf(model("CREATE TABLE t (a INT, KEY i (a ASC) USING HASH)"), "i").terms.length,
    1,
  );
});

test("a type change drops and adds the index; a rename keeps it a RENAME INDEX", () => {
  const typed = model(`${table}; CREATE INDEX t_x ON t (x) USING HASH`);
  assert.match(
    script(plain, typed),
    /ALTER TABLE t DROP INDEX t_x, ADD INDEX t_x \(x\) USING HASH;/,
  );
  assert.match(script(typed, plain), /ALTER TABLE t DROP INDEX t_x, ADD INDEX t_x \(x\);/);
  const renamed = model(`${table}; CREATE INDEX t_y ON t (x) USING HASH`);
  const rename = script(typed, renamed);
  assert.match(rename, /RENAME INDEX t_x TO t_y/);
  assert.doesNotMatch(rename, /DROP INDEX/);
  assert.match(script(model(table), typed), /ADD INDEX t_x \(x\) USING HASH/);
});

test("a HASH index does not cover a foreign key, so the server's index stays", () => {
  const sql =
    "CREATE TABLE p (id INT PRIMARY KEY); " +
    "CREATE TABLE c (a INT, KEY i (a) USING HASH, CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id))";
  const child = model(sql).tables.find((item) => item.name === "c")!;
  assert.deepEqual(
    supportIndexes(child, mariadbUsableKeyPart).map((index) => index.name),
    ["fk"],
  );
  const btree = model(sql.replace(" USING HASH", "")).tables.find((item) => item.name === "c")!;
  assert.deepEqual(supportIndexes(btree, mariadbUsableKeyPart), []);
});

test("canonical models add the HASH the server chooses for a long unique key", () => {
  const defaults = {
    connection: { charset: "utf8mb4", collation: "utf8mb4_uca1400_ai_ci" },
    server: { charset: "utf8mb4", collation: "utf8mb4_uca1400_ai_ci" },
  };
  const type = (columns: string, key: string) =>
    indexOf(
      Effect.runSync(
        canonicalDatabaseSchema(model(`CREATE TABLE t (${columns}, ${key})`), defaults),
      ),
      "u",
    ).options;
  assert.deepEqual(type("a TEXT", "UNIQUE KEY u (a)"), hashed);
  assert.deepEqual(type("a BLOB", "UNIQUE KEY u (a)"), hashed);
  assert.equal(type("a TEXT", "UNIQUE KEY u (a(768))"), undefined);
  assert.deepEqual(type("a TEXT", "UNIQUE KEY u (a(769))"), hashed);
  assert.equal(type("a VARCHAR(768)", "UNIQUE KEY u (a)"), undefined);
  assert.deepEqual(type("a VARCHAR(769)", "UNIQUE KEY u (a)"), hashed);
  assert.equal(type("a VARCHAR(1024) CHARACTER SET utf8mb3", "UNIQUE KEY u (a)"), undefined);
  assert.deepEqual(type("a VARCHAR(3073) CHARACTER SET latin1", "UNIQUE KEY u (a)"), hashed);
  assert.equal(type("b INT, a VARCHAR(767)", "UNIQUE KEY u (b, a)"), undefined);
  assert.deepEqual(type("b INT, a VARCHAR(768)", "UNIQUE KEY u (b, a)"), hashed);
  assert.equal(type("a VARCHAR(1000)", "KEY u (a(10))"), undefined);
  assert.deepEqual(type("a TEXT", "UNIQUE KEY u (a) USING HASH"), hashed);
});
