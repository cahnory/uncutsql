// ADR 0026 Decisions 3 and 4, types: extension types in every type position, their resolution
// against the declared extensions, the written form, migrations and the semantic domain. The codec
// is tested in type-name.test.ts; native checks of the `valid-external/extension-types*.sql`
// fixtures are in native.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  encodeMigration,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { castable, involvesExtensionType, lossless } from "../src/migration/casts.ts";
import { fromDataType } from "../src/model/data-type.ts";
import type { DataType } from "../src/model/data-type.ts";
import { resolveColumnType } from "../src/semantic/column-type.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

const format = (sql: string): string => Effect.runSync(schemaDocument.encode(parse(sql)));

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics;
};

const written = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (statements) =>
      schemaDocument.encode(statements),
    ),
  );

const columnType = (model: DatabaseSchema, table: string, column: string): unknown =>
  model.tables.find((item) => item.name === table)?.columns?.find((item) => item.name === column)
    ?.dataType;

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/schema/valid-external/${name}`, import.meta.url), "utf8");

const fixtures = ["extension-types.sql", "extension-types-external.sql"];

test("extension types are accepted in columns, arrays, casts and typed literals", () => {
  const model = modelOf(`CREATE EXTENSION citext;
CREATE EXTENSION hstore;
CREATE TABLE t (
  a citext,
  b public.citext[] DEFAULT '{}'::citext[],
  c hstore DEFAULT hstore '' CHECK (c IS NOT NULL),
  d text CHECK (d::public.citext <> CAST('x' AS citext))
);`);
  assert.deepEqual(columnType(model, "t", "a"), {
    name: "citext",
    schema: "public",
  });
  assert.deepEqual(columnType(model, "t", "b"), {
    dimensions: 1,
    name: "citext",
    schema: "public",
  });
  assert.deepEqual(columnType(model, "t", "c"), {
    name: "hstore",
    schema: "public",
  });
});

test("a public qualifier is dropped from expressions, so both spellings give one model", () => {
  const base = "CREATE EXTENSION citext; CREATE TABLE t (a text DEFAULT 'x'::%s, b %s);";
  assert.deepEqual(
    modelOf(base.replaceAll("%s", "citext")),
    modelOf(base.replaceAll("%s", "public.citext")),
  );
  const external = modelOf(
    "DECLARE EXTERNAL EXTENSION citext SCHEMA extensions; CREATE TABLE t (a text DEFAULT 'x'::extensions.citext)",
  );
  assert.match(written(external), /DEFAULT 'x'::extensions\.citext/);
});

test("vector modifiers are part of the data type and bounded by the catalog", () => {
  const model = modelOf(
    "CREATE EXTENSION vector; CREATE TABLE items (a public.vector(20), b vector, c vector(1536)[])",
  );
  assert.deepEqual(columnType(model, "items", "a"), {
    modifiers: [20],
    name: "vector",
    schema: "public",
  });
  assert.deepEqual(columnType(model, "items", "b"), {
    name: "vector",
    schema: "public",
  });
  assert.deepEqual(columnType(model, "items", "c"), {
    dimensions: 1,
    modifiers: [1536],
    name: "vector",
    schema: "public",
  });
  assert.deepEqual(
    diagnosticsOf("CREATE EXTENSION vector; CREATE TABLE items (a vector(16001))").map((item) => [
      item.code,
      item.message,
    ]),
    [["InvalidDataType", "Column a: dimensions for type vector cannot exceed 16000"]],
  );
});

test("unresolved extension types are UndeclaredType with the ADR messages", () => {
  const cases: readonly (readonly [string, readonly string[]])[] = [
    [
      "CREATE TABLE t (a citext)",
      [
        "Type citext is provided by extension citext, which no CREATE EXTENSION or DECLARE EXTERNAL EXTENSION declares",
      ],
    ],
    [
      "DECLARE EXTERNAL EXTENSION citext SCHEMA extensions; CREATE TABLE t (a citext)",
      ["Type citext: extension citext is in schema extensions; write extensions.citext"],
    ],
    [
      "CREATE EXTENSION citext; CREATE TABLE t (a extensions.citext)",
      ["Type extensions.citext: extension citext is in schema public; write citext"],
    ],
    [
      'DECLARE EXTERNAL EXTENSION hstore SCHEMA "Ext"; CREATE TABLE t (a other.hstore[])',
      ['Type other.hstore: extension hstore is in schema Ext; write "Ext".hstore'],
    ],
    [
      "CREATE TABLE t (a text DEFAULT 'x'::citext); CREATE EXTENSION citext;",
      [
        "Type citext is provided by extension citext, which is declared later; declare an extension before the statements that use its types",
      ],
    ],
  ];
  for (const [sql, messages] of cases) {
    const found = diagnosticsOf(sql).filter((item) => item.code === "UndeclaredType");
    assert.deepEqual(
      found.map((item) => item.message),
      messages,
      sql,
    );
  }
  const [column] = diagnosticsOf("CREATE TABLE s (k citext[] CHECK (k IS NOT NULL))");
  assert.deepEqual(column?.table, { name: "s", schema: "public" });
  assert.equal(column?.column, "k");
});

test("every type position resolves extension types", () => {
  const undeclared = (sql: string) =>
    diagnosticsOf(sql)
      .filter((item) => item.code === "UndeclaredType")
      .map((item) => item.table.name);
  assert.deepEqual(
    undeclared("CREATE FUNCTION f(a hstore) RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$"),
    ["f"],
  );
  assert.deepEqual(
    undeclared("CREATE FUNCTION f() RETURNS TABLE (a hstore) LANGUAGE sql AS $$ SELECT NULL $$"),
    ["f"],
  );
  assert.deepEqual(undeclared("CREATE TABLE t (a text); CREATE INDEX i ON t ((a::citext))"), ["i"]);
  assert.deepEqual(
    undeclared("CREATE TABLE t (a text); ALTER TABLE t ALTER COLUMN a SET DEFAULT 'x'::citext"),
    ["t"],
  );
  assert.deepEqual(undeclared("CREATE VIEW v AS SELECT 'x'::citext AS a"), ["v"]);
  assert.deepEqual(undeclared("CREATE SCHEMA x; DECLARE EXTERNAL TABLE x.t (a citext)"), ["t"]);
  assert.deepEqual(
    undeclared("CREATE SCHEMA x; DECLARE EXTERNAL FUNCTION x.f(hstore) RETURNS hstore"),
    ["f"],
  );
});

test("CREATE FUNCTION and external declarations accept extension types", () => {
  const model = modelOf(`DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;
CREATE EXTENSION hstore;
DECLARE EXTERNAL TABLE extensions.accounts (email extensions.citext PRIMARY KEY, tags hstore);
DECLARE EXTERNAL FUNCTION extensions.lookup(extensions.citext[]) RETURNS SETOF hstore STABLE;
CREATE FUNCTION normalize(value extensions.citext, extra public.hstore DEFAULT ''::hstore)
  RETURNS extensions.citext LANGUAGE sql IMMUTABLE AS $$ SELECT value $$;`);
  const [fn] = model.functions ?? [];
  assert.deepEqual(fn?.signature, [
    { name: "citext", schema: "extensions" },
    { name: "hstore", schema: "public" },
  ]);
  assert.deepEqual(fn?.definition["returns"], {
    type: { name: "citext", schema: "extensions" },
  });
  assert.deepEqual(model.externals?.functions?.[0]?.signature, [
    { dimensions: 1, name: "citext", schema: "extensions" },
  ]);
  assert.deepEqual(
    columnType({ ...model, tables: [...(model.externals?.tables ?? [])] }, "accounts", "email"),
    {
      name: "citext",
      schema: "extensions",
    },
  );
  const text = written(model);
  assert.match(
    text,
    /DECLARE EXTERNAL TABLE extensions\.accounts \(\n {2}email extensions\.citext,/,
  );
  assert.match(
    text,
    /DECLARE EXTERNAL FUNCTION extensions\.lookup\(extensions\.citext\[\]\) RETURNS SETOF hstore/,
  );
  assert.match(text, /normalize"\(value extensions\.citext, extra hstore DEFAULT ''::hstore\)/);
  assert.match(text, /RETURNS extensions\.citext/);
  assert.deepEqual(modelOf(text), model);
});

test("fromDatabaseSchema qualifies unless the schema is public, and formatting is a fixed point", () => {
  for (const name of fixtures) {
    const sql = fixture(name);
    const formatted = format(sql);
    assert.equal(format(formatted), formatted, name);
    const model = modelOf(sql);
    const text = written(model);
    assert.equal(format(text), text, name);
    assert.deepEqual(modelOf(text), model, name);
  }
  const text = written(modelOf(fixture("extension-types.sql")));
  assert.doesNotMatch(text, /public\.(citext|hstore)/);
  assert.match(
    written(modelOf(fixture("extension-types-external.sql"))),
    /login extensions\.citext NOT NULL/,
  );
  const vector =
    "CREATE EXTENSION vector;\nCREATE TABLE items (\n  embedding public.vector(20)\n);";
  assert.equal(format(vector), vector);
  assert.match(written(modelOf(vector)), /embedding vector\(20\)/);
});

test("the canonical model keeps the schema of extension types", () => {
  const model = modelOf(
    "CREATE EXTENSION citext; CREATE TABLE t (a citext, b text DEFAULT 'x'::public.citext)",
  );
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.deepEqual(columnType(canonical, "t", "a"), {
    name: "citext",
    schema: "public",
  });
});

// Lowering refuses every model with an extension, managed or external, until PGA-05-8, and it
// re-reads both models, which needs the declarations. So column type changes are tested through the
// lowering helpers: the cast rules, then the `ALTER COLUMN TYPE` statement of the after type.

/** The `ALTER COLUMN TYPE` text that lowering writes for a column of `dataType`. */
const alterColumnType = (dataType: DataType): string =>
  Effect.runSync(
    encodeMigration({
      operations: [
        {
          _tag: "AlterTable",
          action: {
            _tag: "AlterColumnType",
            column: "embedding",
            type: Result.getOrThrow(fromDataType(dataType)),
          },
          table: { name: "items", schema: "public" },
        },
      ],
      warnings: [],
    }),
  );

test("a modifier change of an extension type is a column type change", () => {
  const model = (type: string) =>
    columnType(
      modelOf(
        `DECLARE EXTERNAL EXTENSION vector SCHEMA extensions; CREATE EXTENSION hstore; CREATE TABLE items (embedding ${type})`,
      ),
      "items",
      "embedding",
    ) as DataType;
  const [before, after] = [model("extensions.vector(1536)"), model("extensions.vector(768)")];
  assert.notDeepEqual(before, after);
  assert.ok(castable(before, after));
  assert.ok(!lossless(before, after));
  assert.ok(lossless(before, before));
  assert.match(
    alterColumnType(after),
    /ALTER TABLE public\.items ALTER COLUMN embedding TYPE extensions\.vector\(768\);/,
  );
  assert.match(
    alterColumnType({ dimensions: 1, modifiers: [4], name: "vector", schema: "public" }),
    /ALTER COLUMN embedding TYPE vector\(4\)\[\];/,
  );
  assert.ok(castable(model("hstore[]"), model("public.hstore[]")));
  assert.ok(!castable(model("hstore"), model("hstore[]")));
});

test("a change between an extension type and another type has no known cast", () => {
  const citext = { name: "citext", schema: "public" } as const;
  for (const [before, after] of [
    [{ name: "text" }, citext],
    [citext, { name: "text" }],
    [citext, { name: "hstore", schema: "public" }],
    [citext, { name: "citext", schema: "extensions" }],
  ] as const) {
    assert.ok(!castable(before, after), JSON.stringify([before, after]));
    assert.ok(involvesExtensionType(before, after));
  }
  assert.ok(!involvesExtensionType({ name: "text" }, { name: "integer" }));
});

test("extension-typed columns are opaque, with a warning naming the qualified type", () => {
  for (const [dataType, label] of [
    [{ name: "citext", schema: "public" }, "public.citext"],
    [{ dimensions: 1, name: "citext", schema: "extensions" }, "extensions.citext[]"],
    [{ modifiers: [3], name: "vector", schema: "public" }, "public.vector(3)"],
  ] as const) {
    const resolution = resolveColumnType(dataType);
    assert.deepEqual(resolution.type.declared, {
      status: "known",
      value: { kind: "opaque" },
    });
    assert.deepEqual(resolution.diagnostics, [
      {
        code: "postgresql.type.opaque",
        message: `Column type ${label} has no semantic domain. Configure a qualified column type override in the mapper profile.`,
        severity: "warning",
      },
    ]);
  }
  assert.equal(
    resolveColumnType({ name: "citext" }).diagnostics[0]?.code,
    "postgresql.type.invalid",
  );
});
