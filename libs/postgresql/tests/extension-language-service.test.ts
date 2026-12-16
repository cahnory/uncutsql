import assert from "node:assert/strict";
import { test } from "node:test";

import { definitions, referenceAt, referencesTo, renameSiteAt } from "@uncutsql/core";
import type { SchemaAnalysis, SourceSpan } from "@uncutsql/core";

import { languageService } from "../src/index.ts";

const { analyze, complete } = languageService;

const text = (source: string, span: SourceSpan) => source.slice(span.start, span.end);

const declarations = [
  "CREATE SCHEMA extensions;",
  "CREATE EXTENSION IF NOT EXISTS citext;",
  'CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;',
  "CREATE EXTENSION vector;",
  "DECLARE EXTERNAL EXTENSION pg_trgm WITH SCHEMA public;",
].join("\n");

const uses = [
  "CREATE TABLE t (",
  "  id uuid DEFAULT extensions.uuid_generate_v4(),",
  "  email public.citext NOT NULL,",
  "  tags citext[],",
  "  embedding vector(3),",
  "  CHECK (email <> 'x'::citext)",
  ");",
  "CREATE INDEX t_embedding ON t USING hnsw (embedding vector_cosine_ops);",
  "CREATE INDEX t_email ON t USING gin (email public.gin_trgm_ops);",
  "ALTER TABLE t ALTER COLUMN id SET DEFAULT extensions.uuid_generate_v4();",
  "CREATE VIEW v AS SELECT similarity(email, 'a')::real FROM t;",
  "CREATE FUNCTION f(a citext) RETURNS citext LANGUAGE sql AS 'select a';",
  "DECLARE EXTERNAL TABLE auth.users (email citext);",
].join("\n");

const declared = analyze(declarations);
const used = analyze(uses);

/** The extension references of an analysis, as `[extension, reference text, name text]`. */
const extensionUses = (source: string, analysis: SchemaAnalysis) =>
  analysis.references
    .filter((reference) => reference.key.startsWith('["pg_extension"'))
    .toSorted((a, b) => a.start - b.start)
    .map((reference) => [
      (JSON.parse(reference.key) as string[])[1],
      text(source, reference),
      text(source, reference.selection ?? reference),
    ]);

test("extension declarations have a key, no nameKey, no completion kind", () => {
  assert.deepEqual(declared.diagnostics, []);
  assert.deepEqual(
    declared.declarations.map(({ key, selection, ...rest }) => [
      JSON.parse(key),
      text(declarations, selection),
      rest,
    ]),
    [
      [["pg_extension", "citext"], "citext", {}],
      [["pg_extension", "uuid-ossp"], '"uuid-ossp"', {}],
      [["pg_extension", "vector"], "vector", {}],
      [["pg_extension", "pg_trgm"], "pg_trgm", {}],
    ],
  );
});

test("the Outline lists managed and external extensions", () => {
  assert.deepEqual(
    declared.symbols.map(({ detail, kind, name }) => [kind, name, detail]),
    [
      ["namespace", "extensions", undefined],
      ["extension", "citext", undefined],
      ["extension", "uuid-ossp", "extensions"],
      ["extension", "vector", undefined],
      ["extension", "pg_trgm", "external extension"],
    ],
  );
});

test("types, calls, index methods and operator classes reference their extension", () => {
  assert.deepEqual(used.diagnostics, []);
  assert.deepEqual(extensionUses(uses, used), [
    ["uuid-ossp", "extensions.uuid_generate_v4", "uuid_generate_v4"],
    ["citext", "public.citext", "citext"],
    ["citext", "citext", "citext"],
    ["vector", "vector", "vector"],
    ["citext", "citext", "citext"],
    ["vector", "hnsw", "hnsw"],
    ["vector", "vector_cosine_ops", "vector_cosine_ops"],
    ["pg_trgm", "public.gin_trgm_ops", "gin_trgm_ops"],
    ["uuid-ossp", "extensions.uuid_generate_v4", "uuid_generate_v4"],
    ["pg_trgm", "similarity", "similarity"],
    ["citext", "citext", "citext"],
    ["citext", "citext", "citext"],
    ["citext", "citext", "citext"],
  ]);
});

test("definition goes to the declaration and references list the uses", () => {
  for (const [token, name] of [
    ["citext[]", "citext"],
    ["uuid_generate_v4", '"uuid-ossp"'],
    ["hnsw", "vector"],
    ["gin_trgm_ops", "pg_trgm"],
  ] as const) {
    const reference = referenceAt(used, uses.indexOf(token));
    assert.ok(reference, token);
    assert.deepEqual(
      definitions(reference, declared).map((span) => text(declarations, span)),
      [name],
    );
  }
  const key = JSON.stringify(["pg_extension", "uuid-ossp"]);
  assert.deepEqual(
    referencesTo(key, used, false).map((span) => text(uses, span)),
    ["extensions.uuid_generate_v4", "extensions.uuid_generate_v4"],
  );
});

test("an extension cannot be renamed, from its declaration or a use", () => {
  const source = "CREATE EXTENSION citext;\nCREATE TABLE t (a citext);";
  const analysis = analyze(source);
  for (const offset of [source.indexOf("citext"), source.lastIndexOf("citext")]) {
    const site = renameSiteAt(analysis, offset);
    const found = analysis.declarations.filter((declaration) => declaration.key === site?.key);
    assert.equal(found.length, 1);
    assert.equal(found[0]!.nameKey, undefined);
  }
});

test("uses are references without a declaration; built-in and declared names are not", () => {
  const source = [
    "CREATE FUNCTION similarity(a text) RETURNS text LANGUAGE sql AS 'select a';",
    "CREATE TABLE t (a text DEFAULT similarity('a'), b uuid DEFAULT gen_random_uuid(),",
    "  c uuid DEFAULT public.gen_random_uuid(), d uuid DEFAULT pg_catalog.gen_random_uuid());",
    "CREATE INDEX i ON t (a text_pattern_ops);",
    "CREATE INDEX j ON t USING gist (a gist_trgm_ops);",
  ].join("\n");
  assert.deepEqual(extensionUses(source, analyze(source)), [
    ["pgcrypto", "public.gen_random_uuid", "gen_random_uuid"],
    ["pg_trgm", "gist_trgm_ops", "gist_trgm_ops"],
  ]);
});

test("statements using extension objects keep their table and column names", () => {
  const analysis = analyze(
    "CREATE INDEX t_email ON t USING gin (email gin_trgm_ops, (lower(name)));",
  );
  assert.deepEqual(
    analysis.occurrences?.map((occurrence) => JSON.parse(occurrence.key)),
    [
      ["public", "t"],
      ["public", "t", "email"],
    ],
  );
  assert.deepEqual(
    analysis.unresolvedNames?.map((use) => use.nameKey),
    // A built-in method name stays unresolved, as before; the extension class does not.
    ["gin", "name"],
  );
});

test("no completion is offered for extension names", () => {
  for (const source of ["CREATE EXTENSION ", "CREATE EXTENSION citext;\nCREATE TABLE t (a "]) {
    assert.equal(complete!(source, source.length), undefined);
  }
});
