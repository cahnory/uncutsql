import assert from "node:assert/strict";
import { test } from "node:test";

import { definitions, referenceAt, referencesTo, renameSiteAt, renameSpans } from "@uncutsql/core";
import type { SchemaAnalysis, SourceSpan } from "@uncutsql/core";

import { languageService } from "../src/index.ts";

const { analyze } = languageService;

const text = (source: string, span: SourceSpan) => source.slice(span.start, span.end);

const declarations = [
  "CREATE SCHEMA app;",
  "CREATE EXTENSION citext;",
  "CREATE TYPE app.status AS ENUM ('open');",
  'CREATE TABLE app.t (id integer PRIMARY KEY, "Name" text);',
  "CREATE INDEX t_name ON app.t (id);",
  "CREATE SEQUENCE app.s;",
  "CREATE FUNCTION app.f(x app.status) RETURNS integer LANGUAGE sql AS 'x';",
  "CREATE FUNCTION app.f(x integer) RETURNS integer LANGUAGE sql AS 'x';",
  "CREATE FUNCTION app.trg() RETURNS trigger LANGUAGE plpgsql AS 'x';",
  "CREATE TRIGGER stamp BEFORE UPDATE ON app.t FOR EACH ROW EXECUTE FUNCTION app.trg();",
  "CREATE VIEW app.v (label) AS SELECT id FROM app.t;",
  "CREATE MATERIALIZED VIEW app.m AS SELECT id FROM app.t;",
].join("\n");

const comments = [
  "COMMENT ON SCHEMA app IS 'x';",
  "COMMENT ON TABLE App.T IS 'x';",
  "COMMENT ON VIEW app.v IS 'x';",
  "COMMENT ON MATERIALIZED VIEW app.m IS 'x';",
  "COMMENT ON COLUMN app.t.\"Name\" IS 'x';",
  "COMMENT ON COLUMN app.v.label IS 'x';",
  "COMMENT ON COLUMN app.m.id IS 'x';",
  "COMMENT ON SEQUENCE app.s IS 'x';",
  "COMMENT ON INDEX app.t_name IS 'x';",
  "COMMENT ON CONSTRAINT t_pkey ON app.t IS 'x';",
  "COMMENT ON TRIGGER stamp ON app.t IS 'x';",
  "COMMENT ON TYPE app.status IS 'x';",
  "COMMENT ON FUNCTION app.f(y app.status) IS 'x';",
  "COMMENT ON EXTENSION citext IS 'x';",
].join("\n");

const source = `${declarations}\n${comments}`;
const analysis = analyze(source);
const before = analyze(declarations);

/** The written text of the entries inside the `COMMENT ON` statements. */
const inComments = <A extends SourceSpan>(entries: readonly A[]) =>
  entries
    .filter((entry) => entry.start >= declarations.length)
    .toSorted((a, b) => a.start - b.start);

/** The offset of `needle` plus `skip` inside the comment statements. */
const at = (sql: string, statement: string, needle: string) =>
  sql.indexOf(needle, sql.indexOf(statement));

/** The text after replacing every rename site of the name at `offset` with the new name. */
const renamed = (sql: string, found: SchemaAnalysis, offset: number, input: string) => {
  const site = renameSiteAt(found, offset);
  assert.ok(site, `no rename site at ${offset}`);
  const target = languageService.name!(input)!;
  return renameSpans(site.key, found)
    .toReversed()
    .reduce(
      (result, span) => result.slice(0, span.start) + target.text + result.slice(span.end),
      sql,
    );
};

test("comment targets are references, and view columns occurrences", () => {
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    inComments(analysis.references).map((reference) => [text(source, reference), reference.key]),
    [
      ["App.T", '["app","t"]'],
      ["app.v", '["app","v"]'],
      ["app.m", '["app","m"]'],
      ["app.t", '["app","t"]'],
      ['"Name"', '["app","t","Name"]'],
      ["app.v", '["app","v"]'],
      ["app.m", '["app","m"]'],
      ["app.t", '["app","t"]'],
      ["stamp", '["pg_trigger","app","t","stamp"]'],
      ["app.t", '["app","t"]'],
      ["app.status", '["pg_type","app","status"]'],
      ["app.f", '["pg_proc","app","f"]'],
      ["app.status", '["pg_type","app","status"]'],
      ["citext", '["pg_extension","citext"]'],
    ],
  );
  assert.deepEqual(
    inComments(analysis.occurrences!).map((use) => [text(source, use), use.key]),
    [
      ["label", '["app","v","label"]'],
      ["id", '["app","m","id"]'],
    ],
  );
  assert.deepEqual(inComments(analysis.unresolvedNames ?? []), []);
});

test("COMMENT ON declares and outlines nothing", () => {
  assert.deepEqual(analysis.symbols, before.symbols);
  assert.deepEqual(analysis.declarations, before.declarations);
});

test("comment targets go to their definitions and are found as references", () => {
  for (const [statement, needle, expected] of [
    ["COMMENT ON TABLE", "T IS", ["t"]],
    ["COMMENT ON COLUMN app.t", '"Name"', ['"Name"']],
    ["COMMENT ON TRIGGER", "stamp", ["stamp"]],
    ["COMMENT ON TYPE", "status", ["status"]],
    ["COMMENT ON FUNCTION", "f(", ["f", "f"]],
    ["COMMENT ON EXTENSION", "citext", ["citext"]],
  ] as const) {
    const offset = at(source, statement, needle);
    const reference = referenceAt(analysis, offset);
    assert.ok(reference, statement);
    assert.deepEqual(
      definitions(reference, analysis).map((span) => text(source, span)),
      expected,
      statement,
    );
    assert.ok(
      referencesTo(reference.key, analysis, false).some(
        (span) => span.start <= offset && offset < span.end,
      ),
    );
  }
});

test("renaming a table, column, type or trigger rewrites the comment target", () => {
  const rename = (needle: string, input: string) =>
    renamed(source, analysis, source.indexOf(needle), input);
  const table = rename("t (id", "u");
  assert.match(table, /COMMENT ON TABLE App\.u IS/);
  assert.match(table, /COMMENT ON COLUMN app\.u\."Name" IS/);
  assert.match(table, /COMMENT ON CONSTRAINT t_pkey ON app\.u IS/);
  assert.match(table, /COMMENT ON TRIGGER stamp ON app\.u IS/);
  assert.match(rename('"Name" text', "title"), /COMMENT ON COLUMN app\.t\.title IS/);
  assert.match(rename("stamp BEFORE", "touch"), /COMMENT ON TRIGGER touch ON app\.t IS/);
  const type = rename("status AS", "state");
  assert.match(type, /COMMENT ON TYPE app\.state IS/);
  assert.match(type, /COMMENT ON FUNCTION app\.f\(y app\.state\) IS/);
  // A rename started in the comment edits the declaration too.
  const started = renamed(source, analysis, at(source, "COMMENT ON TRIGGER", "stamp"), "touch");
  assert.match(started, /CREATE TRIGGER touch /);
});

test("function and view column targets are rename sites of names that cannot be renamed", () => {
  const spans = renameSpans('["pg_proc","app","f"]', analysis);
  assert.equal(spans.length, 3);
  assert.ok(spans.at(-1)!.start >= declarations.length);
  // Functions have no `nameKey` and view columns no declaration, so the editor refuses both.
  assert.equal(
    analysis.declarations.find((declaration) => declaration.key === '["pg_proc","app","f"]')!
      .nameKey,
    undefined,
  );
  const column = renameSiteAt(analysis, at(source, "COMMENT ON COLUMN app.v", "label"));
  assert.equal(column?.key, '["app","v","label"]');
  assert.equal(
    analysis.declarations.some((declaration) => declaration.key === column.key),
    false,
  );
});

test("a table declared in another document is still referenced", () => {
  const sql = "COMMENT ON COLUMN accounts.id IS 'x';";
  assert.deepEqual(
    analyze(sql).references.map((reference) => reference.key),
    ['["public","accounts"]', '["public","accounts","id"]'],
  );
});

test("unresolved comment targets are unresolved names of context comment", () => {
  const sql = [
    "COMMENT ON TYPE app.Mood IS 'x';",
    "COMMENT ON FUNCTION app.missing(mood, integer) IS 'x';",
    "COMMENT ON FUNCTION lower(text) IS 'x';",
  ].join("\n");
  const found = analyze(sql);
  assert.deepEqual(found.diagnostics, []);
  assert.deepEqual(found.references, []);
  assert.deepEqual(
    found.unresolvedNames?.map(({ context, nameKey }) => [context, nameKey]),
    [
      ["comment", "mood"],
      ["comment", "missing"],
      ["comment", "mood"],
      ["comment", "lower"],
    ],
  );
  // Rename refuses a name that an unresolved use shares, as a column called `mood` does here.
  const project = analyze(`CREATE TABLE t (mood integer);\n${sql}`);
  assert.ok(project.unresolvedNames?.some((use) => use.nameKey === "mood"));
});

test("comment targets are not completion sites", () => {
  for (const sql of ["COMMENT ON TABLE ", "COMMENT ON COLUMN t."]) {
    const document = `CREATE TABLE t (a integer);\n${sql}`;
    assert.equal(languageService.complete!(document, document.length), undefined);
  }
});
