// ADR 0029 Decision 1: `COMMENT ON` folds into the model, and canonical output writes it back.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { commentObjects } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  lowerMigration,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { commented } from "./fixtures/comment-cases.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const written = (model: DatabaseSchema): string =>
  Effect.runSync(Effect.flatMap(fromDatabaseSchema(model), schemaDocument.encode));

const diagnosticsOf = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items))),
  );
  assert.ok(Result.isFailure(result), sql);
  const error = result.failure;
  assert.ok(error._tag === "SchemaDiffError", error.message);
  return error.diagnostics;
};

test("each target folds into its object", () => {
  const model = modelOf(commented);
  const named = <T extends { readonly name: string }>(
    items: readonly T[] | undefined,
    name: string,
  ) => items!.find((item) => item.name === name)!;
  const table = named(model.tables, "t");
  assert.deepEqual(
    model.namespaces!.map((item) => [item.name, item.comment]),
    [
      ["public", "the public schema"],
      ["app", "schema"],
    ],
  );
  assert.equal(named(model.extensions, "citext").comment, "extension");
  assert.equal(named(model.enums, "mood").comment, "type");
  assert.equal(named(model.sequences, "counter").comment, "sequence");
  assert.equal(named(model.sequences, "t_id_seq").comment, "serial");
  assert.deepEqual(
    model.functions!.map((item) => [item.name, item.signature.length, item.comment]),
    [
      ["f", 2, "function"],
      ["f", 1, undefined],
      ["touch", 0, undefined],
    ],
  );
  assert.equal(table.comment, "table");
  assert.deepEqual(
    table.columns.map((item) => item.comment),
    [undefined, "column a", "column b"],
  );
  assert.deepEqual(
    [...table.columns.flatMap((item) => item.constraints), ...table.constraints]
      .filter((item) => item.comment !== undefined)
      .map((item) => [item.kind, item.comment]),
    [
      ["Check", "column check"],
      ["PrimaryKey", "primary key"],
      ["Unique", "unique"],
      ["ForeignKey", "foreign key"],
      ["Check", "named check"],
    ],
  );
  assert.equal(table.indexes![0]!.comment, "index");
  const view = named(model.views, "v");
  assert.equal(view.comment, "view");
  assert.deepEqual(view.columnComments, { a: "view column a", other: "view column other" });
  assert.equal(named(model.views, "m").comment, "materialized view");
  assert.deepEqual(named(model.views, "m").columnComments, { a: "materialized column" });
  assert.equal(model.triggers![0]!.comment, "line1\nline2");
});

test("unnamed column constraints resolve by derived name", () => {
  const model = modelOf(`
    CREATE TABLE u (id integer PRIMARY KEY, a integer UNIQUE, b integer REFERENCES u, CHECK (id > b));
    COMMENT ON CONSTRAINT u_pkey ON u IS 'p';
    COMMENT ON CONSTRAINT u_a_key ON u IS 'u';
    COMMENT ON CONSTRAINT u_b_fkey ON u IS 'f';
    COMMENT ON CONSTRAINT u_check ON u IS 'c';
  `);
  const table = model.tables[0]!;
  assert.deepEqual(
    [...table.columns.flatMap((item) => item.constraints), ...table.constraints].map(
      (item) => item.comment,
    ),
    ["p", "u", "f", "c"],
  );
});

test("a comment survives later changes and repeated declarations of its object", () => {
  const model = modelOf(`
    CREATE TABLE IF NOT EXISTS t (a integer);
    COMMENT ON TABLE t IS 'x';
    ALTER TABLE t ALTER COLUMN a SET DEFAULT 1;
    CREATE TYPE e AS ENUM ('a');
    COMMENT ON TYPE e IS 'y';
    ALTER TYPE e ADD VALUE 'b';
    CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'select 1';
    COMMENT ON FUNCTION f() IS 'z';
    CREATE OR REPLACE FUNCTION f() RETURNS integer LANGUAGE sql AS 'select 1';
  `);
  assert.deepEqual(
    [model.tables[0]!.comment, model.enums![0]!.comment, model.functions![0]!.comment],
    ["x", "y", "z"],
  );
});

const base = `
CREATE EXTENSION citext;
DECLARE EXTERNAL TABLE auth.users (id integer);
DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA public;
CREATE TYPE e AS ENUM ('a');
CREATE TABLE t (a integer NOT NULL, i integer GENERATED ALWAYS AS IDENTITY, PRIMARY KEY (a), UNIQUE (i));
CREATE VIEW v AS SELECT t.a FROM t;
CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS 'select 1';
`;

type Expected = readonly [
  sql: string,
  code: string,
  message: RegExp,
  table: string,
  column?: string,
];

const cases: readonly Expected[] = [
  ["TABLE nope", "UndeclaredTable", /no earlier CREATE TABLE declares public\.nope/, "public.nope"],
  ["VIEW nope", "UndeclaredTable", /no earlier CREATE VIEW/, "public.nope"],
  ["COLUMN nope.a", "UndeclaredTable", /public\.nope/, "public.nope", "a"],
  ["COLUMN t.nope", "UndeclaredColumn", /does not declare column nope/, "public.t", "nope"],
  ["COLUMN v.nope", "UndeclaredColumn", /no output column nope/, "public.v", "nope"],
  ["FUNCTION f(text)", "UndeclaredFunction", /public\.f\(text\)/, "public.f"],
  ["FUNCTION f(mood)", "UndeclaredType", /public\.mood/, "public.f"],
  ["TYPE nope", "UndeclaredType", /public\.nope/, "public.nope"],
  ["SCHEMA nope", "UndeclaredNamespace", /nope/, "nope"],
  ["EXTENSION hstore", "UndeclaredExtension", /hstore/, "hstore"],
  ["INDEX nope", "UndeclaredCommentTarget", /CREATE INDEX/, "public.nope"],
  ["SEQUENCE nope", "UndeclaredCommentTarget", /CREATE SEQUENCE/, "public.nope"],
  ["CONSTRAINT nope ON t", "UndeclaredCommentTarget", /constraint nope/, "public.t"],
  ["TRIGGER nope ON t", "UndeclaredCommentTarget", /CREATE TRIGGER/, "public.t"],
  ["TABLE auth.users", "ExternalObjectComment", /is external/, "auth.users"],
  ["COLUMN auth.users.id", "ExternalObjectComment", /is external/, "auth.users", "id"],
  ["EXTENSION pg_trgm", "ExternalObjectComment", /is external/, "pg_trgm"],
  ["SCHEMA auth", "ExternalObjectComment", /unmanaged/, "auth"],
  ["TABLE other.x", "ExternalObjectComment", /unmanaged/, "other.x"],
  ["TYPE citext", "ExtensionObjectComment", /extension citext/, "public.citext"],
  ["FUNCTION citext_eq(citext, citext)", "ExtensionObjectComment", /citext/, "public.citext_eq"],
  ["TABLE v", "InvalidCommentTarget", /public\.v is a view, not a table/, "public.v"],
  ["VIEW t", "InvalidCommentTarget", /is a table, not a view/, "public.t"],
  ["MATERIALIZED VIEW v", "InvalidCommentTarget", /not a materialized view/, "public.v"],
  ["TYPE t", "InvalidCommentTarget", /not an enum type/, "public.t"],
  ["TYPE integer", "InvalidCommentTarget", /built-in type/, "public.integer"],
  ["CONSTRAINT t_a_not_null ON t", "InvalidCommentTarget", /NOT NULL constraint/, "public.t"],
  [
    "INDEX t_pkey",
    "InvalidCommentTarget",
    /t_pkey is the index of constraint t_pkey; comment on the constraint/,
    "public.t_pkey",
  ],
  ["INDEX t_i_key", "InvalidCommentTarget", /index of constraint/, "public.t_i_key"],
  ["SEQUENCE t_i_seq", "InvalidCommentTarget", /identity column/, "public.t_i_seq"],
];

test("targets that cannot take a comment are reported at the target name", () => {
  for (const [target, code, message, table, column] of cases) {
    const found = diagnosticsOf(`${base}COMMENT ON ${target} IS 'x';`);
    const diagnostic = found.find((item) => item.code === code);
    assert.ok(diagnostic, `${target}: ${found.map((item) => item.message).join("; ")}`);
    assert.match(diagnostic.message, message, target);
    const { name, schema: namespace } = diagnostic.table;
    assert.equal([namespace, name].filter(Boolean).join("."), table, target);
    assert.equal(diagnostic.column, column, target);
  }
});

test("a second comment on an object is a diagnostic", () => {
  const [diagnostic, ...rest] = diagnosticsOf(
    "CREATE TABLE t (a int); COMMENT ON COLUMN t.a IS 'x'; COMMENT ON COLUMN public.t.a IS 'x';",
  );
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [diagnostic!.code, diagnostic!.table.name, diagnostic!.column],
    ["DuplicateComment", "t", "a"],
  );
});

test("a comment before its object says that it is declared later", () => {
  const found = diagnosticsOf(`
    CREATE TABLE t (a integer);
    COMMENT ON TABLE u IS 'x';
    COMMENT ON CONSTRAINT t_pkey ON t IS 'x';
    COMMENT ON FUNCTION f() IS 'x';
    COMMENT ON TABLE v IS 'x';
    CREATE TABLE u (a integer);
    ALTER TABLE t ADD PRIMARY KEY (a);
    CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'select 1';
    CREATE VIEW v AS SELECT 1 AS a;
  `);
  assert.deepEqual(
    found.map((item) => [item.code, item.message.split("; ").at(-1)]),
    [
      ["UndeclaredTable", "public.u is declared later"],
      ["UndeclaredCommentTarget", "t_pkey ON public.t is declared later"],
      ["UndeclaredFunction", "public.f() is declared later"],
      ["InvalidCommentTarget", "COMMENT ON TABLE public.v: public.v is a view, not a table"],
    ],
  );
});

test("canonical output places each comment after the declaration of its object", () => {
  const lines = written(modelOf(commented))
    .split(";")
    .map((text) => text.trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .map((text) => (text.startsWith("COMMENT") ? text : text.split(/[ (]/).slice(0, 3).join(" ")));
  assert.equal(lines[0], "COMMENT ON SCHEMA public IS 'the public schema'");
  const from = lines.indexOf("CREATE TABLE app.t");
  assert.deepEqual(lines.slice(from, from + 12), [
    "CREATE TABLE app.t",
    "COMMENT ON TABLE app.t IS 'table'",
    "COMMENT ON COLUMN app.t.a IS 'column a'",
    "COMMENT ON COLUMN app.t.b IS 'column b'",
    "COMMENT ON CONSTRAINT t_a_check ON app.t IS 'column check'",
    "COMMENT ON CONSTRAINT t_pkey ON app.t IS 'primary key'",
    "COMMENT ON CONSTRAINT t_a_key ON app.t IS 'unique'",
    "COMMENT ON CONSTRAINT t_b_fkey ON app.t IS 'foreign key'",
    "COMMENT ON CONSTRAINT both_set ON app.t IS 'named check'",
    "COMMENT ON SEQUENCE app.t_id_seq IS 'serial'",
    "CREATE INDEX t_b",
    "COMMENT ON INDEX app.t_b IS 'index'",
  ]);
  const view = lines.findIndex((line) => line.startsWith("CREATE VIEW"));
  assert.deepEqual(lines.slice(view + 1, view + 4), [
    "COMMENT ON VIEW app.v IS 'view'",
    "COMMENT ON COLUMN app.v.a IS 'view column a'",
    "COMMENT ON COLUMN app.v.other IS 'view column other'",
  ]);
  for (const [created, comment] of [
    ["CREATE SCHEMA app", "COMMENT ON SCHEMA app"],
    ["CREATE EXTENSION citext", "COMMENT ON EXTENSION citext"],
    ["CREATE TYPE app.mood", "COMMENT ON TYPE app.mood"],
    ["CREATE SEQUENCE app.counter", "COMMENT ON SEQUENCE app.counter"],
    ["CREATE FUNCTION app.f", "COMMENT ON FUNCTION app.f(INTEGER, citext) IS 'function'"],
    ["CREATE TRIGGER touched", "COMMENT ON TRIGGER touched ON app.t"],
  ] as const) {
    const at = lines.findIndex((line) => line.startsWith(comment));
    assert.ok(
      lines
        .slice(0, at)
        .findLast((line) => line.startsWith("CREATE"))!
        .startsWith(created),
      comment,
    );
  }
});

test("parse, model, canonical output and parse again is a fixed point", () => {
  const model = modelOf(commented);
  const text = written(model);
  const again = modelOf(text);
  assert.equal(written(again), text);
  assert.equal(commentObjects([again]).length, commentObjects([model]).length);
  const restored = JSON.parse(JSON.stringify(model)) as DatabaseSchema;
  assert.equal(written(restored), text);
});

test("the canonical model keeps comments", () => {
  const model = modelOf(commented);
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.deepEqual(
    commentObjects([canonical])
      .map((item) => item.label.replace(/^Comment on \w+ constraint/, "constraint"))
      .toSorted(),
    commentObjects([model])
      .map((item) => item.label.replace(/^Comment on \w+ constraint/, "constraint"))
      .toSorted(),
  );
  assert.deepEqual(canonical.tables[0]!.constraints.map((item) => item.comment).toSorted(), [
    "column check",
    "foreign key",
    "named check",
    "primary key",
    "unique",
  ]);
});

test("a comment that PostgreSQL cannot hold is refused", () => {
  const model = modelOf("CREATE TABLE t (a integer NOT NULL);");
  const onNotNull: DatabaseSchema = {
    ...model,
    tables: model.tables.map((table) => ({
      ...table,
      columns: table.columns.map((column) => ({
        ...column,
        constraints: column.constraints.map((item) => ({ ...item, comment: "x" })),
      })),
    })),
  };
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema(onNotNull)))));
});

const defaults = `
CREATE EXTENSION citext;
CREATE EXTENSION vector;
COMMENT ON SCHEMA public IS 'standard public schema';
COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';
COMMENT ON EXTENSION vector IS $$vector data type and ivfflat and hnsw access methods$$;
`;

test("the default comments of public and of extensions fold to no comment", () => {
  const model = modelOf(defaults);
  assert.deepEqual(commentObjects([model]), []);
  assert.deepEqual(model, modelOf("CREATE EXTENSION citext; CREATE EXTENSION vector;"));
});

test("another text is the comment of public or of an extension", () => {
  const model = modelOf(`
    CREATE SCHEMA app;
    CREATE EXTENSION citext;
    CREATE EXTENSION pg_stat_statements;
    COMMENT ON SCHEMA public IS 'Standard public schema';
    COMMENT ON SCHEMA app IS 'standard public schema';
    COMMENT ON EXTENSION citext IS 'cryptographic functions';
    COMMENT ON EXTENSION pg_stat_statements IS 'track execution statistics of all SQL statements executed';
  `);
  assert.deepEqual(
    model.namespaces!.map((item) => item.comment),
    ["Standard public schema", "standard public schema"],
  );
  assert.deepEqual(
    model.extensions!.map((item) => item.comment),
    ["cryptographic functions", "track execution statistics of all SQL statements executed"],
  );
  assert.deepEqual(modelOf(written(model)), model);
});

test("canonical output never writes a default comment", () => {
  const plain = modelOf("CREATE EXTENSION citext;");
  const withDefaults: DatabaseSchema = {
    ...plain,
    extensions: plain.extensions!.map((item) => ({
      ...item,
      comment: "data type for case-insensitive character strings",
    })),
    namespaces: plain.namespaces!.map((item) => ({ ...item, comment: "standard public schema" })),
  };
  assert.equal(written(withDefaults), written(plain));
});

test("a default comment still counts as the comment of its object", () => {
  const [diagnostic] = diagnosticsOf(
    "COMMENT ON SCHEMA public IS 'standard public schema'; COMMENT ON SCHEMA public IS 'x';",
  );
  assert.equal(diagnostic!.code, "DuplicateComment");
});

test("migration lowering refuses comments by name", () => {
  const plain = modelOf("CREATE TABLE public.t (a integer);");
  const after = modelOf("CREATE TABLE public.t (a integer); COMMENT ON COLUMN t.a IS 'Count';");
  const result = Effect.runSync(Effect.result(lowerMigration({ procedures: [] }, plain, after)));
  assert.ok(Result.isFailure(result));
  assert.match(
    result.failure.message,
    /Comment on column public\.t\.a: comments are not supported in PostgreSQL yet/,
  );
});
