// ADR 0020 Decisions 1, 2 and 5: index options. PostgreSQL writes `postgresql:method` for a
// non-default access method and refuses keys of other dialects, naming the index; method
// capabilities are model diagnostics.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, SchemaValue } from "@uncutsql/core";

import { canonicalDatabaseSchema, dialect, fromDatabaseSchema } from "../src/index.ts";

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
const written = (database: DatabaseSchema): string =>
  Effect.runSync(Effect.flatMap(fromDatabaseSchema(database), (ast) => dialect.format(ast))).trim();

const table = "CREATE TABLE t (id INTEGER PRIMARY KEY, x INTEGER)";
const plain = model(`${table}; CREATE INDEX t_x ON t (x)`);
const foreign = withOptions(plain, { "mysql:using": "HASH" });
const expected = /^Index t_x of public.t has option mysql:using, which PostgreSQL cannot write$/;

test("USING btree and no USING give the same model, without options", () => {
  const explicit = model(`${table}; CREATE INDEX t_x ON t USING BTREE (x)`);
  assert.deepEqual(explicit, plain);
  assert.ok(plain.tables[0]!.indexes!.every((index) => !Object.hasOwn(index, "options")));
  assert.deepEqual(
    Effect.runSync(fromDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(fromDatabaseSchema(plain)),
  );
});

test("a non-default method is the postgresql:method option and is written back", () => {
  for (const method of ["hash", "gin", "gist", "spgist", "brin"]) {
    // btree_gin and btree_gist provide the default classes of integer for gin and gist.
    const indexed = model(
      `CREATE EXTENSION btree_gin; CREATE EXTENSION btree_gist; ${table};
      CREATE INDEX t_x ON t USING ${method} (x)`,
    );
    assert.deepEqual(indexed.tables[0]!.indexes![0]!.options, { "postgresql:method": method });
    assert.match(
      written(indexed),
      new RegExp(`CREATE INDEX t_x ON public.t USING ${method} \\(x\\);$`),
    );
    assert.deepEqual(
      Effect.runSync(canonicalDatabaseSchema(indexed)).tables[0]!.indexes![0]!.options,
      { "postgresql:method": method },
    );
  }
});

test("fromDatabaseSchema refuses a foreign option or a malformed method, naming the index", () => {
  assert.match(refused(fromDatabaseSchema(foreign)), expected);
  for (const method of ["btree", "rum", "GIN", 1]) {
    assert.match(
      refused(fromDatabaseSchema(withOptions(plain, { "postgresql:method": method }))),
      /^Index t_x of public.t has postgresql:method .*, which is not a non-default built-in access method/,
    );
  }
});

test("the canonical form refuses a foreign option and keeps an empty map absent", () => {
  assert.match(refused(canonicalDatabaseSchema(foreign)), expected);
  assert.deepEqual(
    Effect.runSync(canonicalDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(canonicalDatabaseSchema(plain)),
  );
});

test("planned migrations refuse a foreign option and recreate an index whose method changes", () => {
  assert.match(refused(lower(model(table), foreign)), expected);
  assert.match(refused(lower(plain, foreign)), expected);
  const script = (before: DatabaseSchema, after: DatabaseSchema) =>
    Effect.runSync(Effect.flatMap(lower(before, after), dialect.encodeMigration)).trim();
  assert.equal(script(plain, withOptions(plain, {})), script(plain, plain));
  const hash = withOptions(plain, { "postgresql:method": "hash" });
  assert.match(
    script(plain, hash),
    /DROP INDEX public\.t_x;\nCREATE INDEX t_x ON public\.t USING hash \(x\);/,
  );
});

test("combinations the access method forbids are model diagnostics", () => {
  const diagnostics = (sql: string): readonly string[] => {
    const result = Effect.runSync(
      Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
    );
    return Result.isFailure(result) ? [result.failure.message] : [];
  };
  const base =
    "CREATE EXTENSION btree_gin; CREATE EXTENSION btree_gist; CREATE TABLE t (a integer, b integer)";
  for (const [index, what] of [
    [
      "CREATE UNIQUE INDEX i ON t USING hash (a)",
      "access method hash does not support unique indexes",
    ],
    [
      "CREATE INDEX i ON t USING hash (a, b)",
      "access method hash does not support multicolumn indexes",
    ],
    [
      "CREATE INDEX i ON t USING spgist (a, b)",
      "access method spgist does not support multicolumn indexes",
    ],
    [
      "CREATE INDEX i ON t USING brin (a ASC)",
      "access method brin does not support ASC, DESC and NULLS options",
    ],
    [
      "CREATE INDEX i ON t USING gin (a NULLS FIRST)",
      "access method gin does not support ASC, DESC and NULLS options",
    ],
  ] as const) {
    const [message] = diagnostics(`${base}; ${index}`);
    assert.ok(message?.includes(`Index public.i: ${what}`), `${index}: ${message}`);
  }
  for (const index of [
    "CREATE UNIQUE INDEX i ON t USING btree (a DESC NULLS LAST, b)",
    "CREATE INDEX i ON t USING gist (a, b)",
    "CREATE INDEX i ON t USING brin (a, b) WHERE a > 0",
  ]) {
    assert.deepEqual(diagnostics(`${base}; ${index}`), [], index);
  }
  const [message] = diagnostics(`${base}; CREATE INDEX i ON t USING gin (a text_pattern_ops)`);
  assert.ok(
    message?.includes(
      "Index public.i: operator class text_pattern_ops does not exist for access method gin",
    ),
    message,
  );
});

// ADR 0020 Decision 3: operator classes.

const classes = `CREATE TABLE c (u uuid, v varchar(9), t text, b character(2), n integer,
  j jsonb, a integer[])`;
const terms = (sql: string): readonly SchemaValue[] =>
  model(`${classes}; ${sql}`).tables[0]!.indexes![0]!.terms.map((term) => {
    const { expression: _expression, ...rest } = term as { readonly [key: string]: SchemaValue };
    return rest;
  });

test("a default operator class is normalized away, a non-default one is kept", () => {
  // Column terms: the default for the column's type and the method.
  assert.deepEqual(
    terms("CREATE INDEX i ON c (u uuid_ops, v text_ops, t pg_catalog.text_ops, b bpchar_ops)"),
    [{}, {}, {}, {}],
  );
  assert.deepEqual(terms("CREATE INDEX i ON c USING gin (j jsonb_ops, a array_ops)"), [{}, {}]);
  assert.deepEqual(terms("CREATE INDEX i ON c USING spgist (v text_ops)"), [{}]);
  assert.deepEqual(terms("CREATE INDEX i ON c USING brin (n int4_minmax_ops)"), [{}]);
  assert.deepEqual(
    terms(`CREATE INDEX i ON c (t COLLATE "C" text_pattern_ops DESC, v varchar_pattern_ops)`),
    [
      { collation: "C", opclass: "text_pattern_ops", order: "DESC" },
      { opclass: "varchar_pattern_ops" },
    ],
  );
  assert.deepEqual(terms("CREATE INDEX i ON c USING gin (j jsonb_path_ops)"), [
    { opclass: "jsonb_path_ops" },
  ]);
  // bpchar_ops on a text column and oid_ops on an integer column are not their defaults.
  assert.deepEqual(terms("CREATE INDEX i ON c (t bpchar_ops, n oid_ops)"), [
    { opclass: "bpchar_ops" },
    { opclass: "oid_ops" },
  ]);
  // Expression terms: a default class is dropped unless it is ambiguous.
  assert.deepEqual(
    terms("CREATE INDEX i ON c (lower(t) text_ops, (n + 1) int4_ops, (t || '') bpchar_ops)"),
    [{}, {}, { opclass: "bpchar_ops" }],
  );
  assert.deepEqual(terms("CREATE INDEX i ON c ((t || '') text_pattern_ops)"), [
    { opclass: "text_pattern_ops" },
  ]);
});

test("a written operator class is kept by fromDatabaseSchema and the canonical form", () => {
  const indexed = model(`${classes}; CREATE INDEX i ON c (t text_pattern_ops DESC, u uuid_ops)`);
  assert.match(written(indexed), /CREATE INDEX i ON public\.c \(t text_pattern_ops DESC, u\);/);
  const canonical = Effect.runSync(canonicalDatabaseSchema(indexed));
  assert.deepEqual(canonical.tables[0]!.indexes![0]!.terms, [
    { column: "t", opclass: "text_pattern_ops", order: "DESC" },
    { column: "u" },
  ]);
  const withTerm = (term: SchemaValue): DatabaseSchema => ({
    ...indexed,
    tables: indexed.tables.map((table) => ({
      ...table,
      indexes: table.indexes!.map((index) => ({ ...index, terms: [term] })),
    })),
  });
  const column = { _tag: "ColumnReference", column: "t" };
  assert.match(
    refused(fromDatabaseSchema(withTerm({ expression: column, opclass: 1 }))),
    /has an index term unsupported by PostgreSQL/,
  );
  // A name is held as written; replay says whether the class exists (ADR 0073 Decision 4.3).
  for (const opclass of ["jsonb_path_ops", "gin_trgm_ops"]) {
    assert.match(
      refused(fromDatabaseSchema(withTerm({ expression: column, opclass }))),
      /perator class .*(does not exist for access method btree|is for access method gin)/,
    );
  }
});

// ADR 0020 Decision 4: INCLUDE.

test("INCLUDE is the postgresql:include option, in written order, kept by every form", () => {
  const sql = `CREATE TABLE t (a integer, b integer, "C" text);
    CREATE UNIQUE INDEX i ON t USING btree (a) INCLUDE ("C", b) WHERE a > 0`;
  const indexed = model(sql);
  const [index] = indexed.tables[0]!.indexes!;
  assert.deepEqual(index!.options, { "postgresql:include": ["C", "b"] });
  // A unique index with INCLUDE is unique on its key terms only.
  assert.equal(index!.terms.length, 1);
  assert.match(
    written(indexed),
    /CREATE UNIQUE INDEX i ON public\.t \(a\) INCLUDE \("C", b\) WHERE a > 0;$/,
  );
  assert.deepEqual(model(written(indexed)), indexed);
  assert.deepEqual(
    Effect.runSync(canonicalDatabaseSchema(indexed)).tables[0]!.indexes![0]!.options,
    { "postgresql:include": ["C", "b"] },
  );
  const both = model(
    `CREATE EXTENSION btree_gist; ${sql.split(";")[0]}; CREATE INDEX i ON t USING gist (a) INCLUDE (b)`,
  );
  assert.deepEqual(both.tables[0]!.indexes![0]!.options, {
    "postgresql:include": ["b"],
    "postgresql:method": "gist",
  });
  assert.match(written(both), /CREATE INDEX i ON public\.t USING gist \(a\) INCLUDE \(b\);$/);
});

test("INCLUDE on a method without included columns is a model diagnostic", () => {
  for (const method of ["gin", "hash", "brin"]) {
    const message = refused(
      Effect.flatMap(
        dialect.parse(
          `CREATE TABLE t (a integer, b integer); CREATE INDEX i ON t USING ${method} (a) INCLUDE (b)`,
        ),
        (ast) => dialect.toDatabaseSchema(ast),
      ),
    );
    assert.ok(
      message.includes(`Index public.i: access method ${method} does not support included columns`),
      message,
    );
  }
});

test("fromDatabaseSchema refuses a malformed postgresql:include, naming the index", () => {
  for (const include of [[], "b", [1], [""], { b: true }]) {
    assert.match(
      refused(fromDatabaseSchema(withOptions(plain, { "postgresql:include": include }))),
      /^Index t_x of public.t has postgresql:include .*, which is not a non-empty list of column names$/,
    );
  }
});
