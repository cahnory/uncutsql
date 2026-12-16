import assert from "node:assert/strict";
import { test } from "node:test";

import { definitions, referenceAt, referencesTo, renameSiteAt, renameSpans } from "@uncutsql/core";
import type { SchemaAnalysis, SourceSpan } from "@uncutsql/core";

import { languageService } from "../src/index.ts";

const { analyze } = languageService;

const text = (source: string, span: SourceSpan) => source.slice(span.start, span.end);

const source = [
  "CREATE SCHEMA app;",
  "CREATE TYPE status AS ENUM ('open', 'closed');",
  "CREATE TYPE app.\"Role\" AS ENUM ('admin');",
  "DECLARE EXTERNAL TYPE auth.level AS ENUM ('low');",
  "CREATE TABLE app.t (",
  "  a status DEFAULT 'open'::Status,",
  '  b app."Role"[],',
  "  c auth.level,",
  "  d public.status CHECK (d = CAST('open' AS status)),",
  "  e text[] DEFAULT ARRAY['open'::public.status]::status[]",
  ");",
  "DECLARE EXTERNAL TABLE ext.u (id integer PRIMARY KEY, kind auth.level);",
  "CREATE FUNCTION app.f(x status, app.\"Role\"[]) RETURNS auth.level LANGUAGE sql AS 'x';",
  "CREATE FUNCTION app.g() RETURNS TABLE (y status) LANGUAGE sql AS 'x';",
  "CREATE FUNCTION app.h() RETURNS SETOF status LANGUAGE sql AS 'x';",
  'DECLARE EXTERNAL FUNCTION ext.k(v app."Role") RETURNS status;',
  "CREATE VIEW app.v AS SELECT a::status FROM app.t;",
  "ALTER TYPE Status ADD VALUE 'late' BEFORE 'closed';",
].join("\n");

const analysis = analyze(source);

const statusKey = '["pg_type","public","status"]';
const roleKey = '["pg_type","app","Role"]';
const levelKey = '["pg_type","auth","level"]';

const written = (sql: string, found: SchemaAnalysis, key: string) =>
  found.references
    .filter((reference) => reference.key === key)
    .toSorted((a, b) => a.start - b.start)
    .map((reference) => text(sql, reference));

/** The text after replacing every rename site of the name at `offset` with the new name. */
const renamed = (sql: string, offset: number, input: string) => {
  const found = analyze(sql);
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

test("every type position references the declared type", () => {
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(written(source, analysis, statusKey), [
    "status",
    "Status",
    "public.status",
    "status",
    "public.status",
    "status",
    "status",
    "status",
    "status",
    "status",
    "status",
    "Status",
  ]);
  assert.deepEqual(written(source, analysis, roleKey), ['app."Role"', 'app."Role"', 'app."Role"']);
  assert.deepEqual(written(source, analysis, levelKey), ["auth.level", "auth.level", "auth.level"]);
  assert.equal(
    analysis.unresolvedNames?.some((use) => use.context === "type"),
    false,
  );
  for (const reference of referencesTo(statusKey, analysis, false)) {
    assert.match(text(source, reference), /status$/i);
  }
});

test("type names declare renamable keys and go to their definition", () => {
  assert.deepEqual(
    analysis.declarations
      .filter((declaration) => declaration.kind === "type")
      .map(({ key, selection, ...rest }) => [key, text(source, selection), rest]),
    [
      [
        statusKey,
        "status",
        { kind: "type", nameKey: "status", scope: '["public"]', text: "status" },
      ],
      [roleKey, '"Role"', { kind: "type", nameKey: "Role", scope: '["app"]', text: '"Role"' }],
      [levelKey, "level", { kind: "type", nameKey: "level", scope: '["auth"]', text: "level" }],
    ],
  );
  const reference = referenceAt(analysis, source.indexOf("auth.level,"));
  assert.ok(reference);
  assert.deepEqual(
    definitions(reference, analysis).map((span) => span.start),
    [source.indexOf("level AS ENUM")],
  );
});

test("types are outlined with detail enum, and labels are not symbols", () => {
  assert.deepEqual(
    analysis.symbols.slice(0, 5).map(({ children, detail, kind, name }) => ({
      children: children.length,
      detail,
      kind,
      name,
    })),
    [
      { children: 0, detail: undefined, kind: "namespace", name: "app" },
      { children: 0, detail: "enum", kind: "type", name: "status" },
      { children: 0, detail: "enum", kind: "type", name: "Role" },
      { children: 0, detail: "external enum in auth", kind: "type", name: "level" },
      { children: 5, detail: "app", kind: "table", name: "t" },
    ],
  );
  for (const label of ["'open', ", "'admin'", "'low'", "'late'", "'closed';"]) {
    const offset = source.indexOf(label) + 1;
    assert.equal(renameSiteAt(analysis, offset), undefined, label);
    assert.equal(referenceAt(analysis, offset), undefined, label);
  }
});

test("a type rename rewrites every reference, quoted when needed and qualified as written", () => {
  const sql = [
    "CREATE TYPE role AS ENUM ('a');",
    "CREATE TABLE t (a role, b public.Role[] DEFAULT '{a}'::\"role\"[]);",
    "ALTER TYPE public.role ADD VALUE 'b';",
  ].join("\n");
  const expected = (name: string) =>
    [
      `CREATE TYPE ${name} AS ENUM ('a');`,
      `CREATE TABLE t (a ${name}, b public.${name}[] DEFAULT '{a}'::${name}[]);`,
      `ALTER TYPE public.${name} ADD VALUE 'b';`,
    ].join("\n");
  assert.equal(renamed(sql, sql.indexOf("role"), '"Role"'), expected('"Role"'));
  assert.equal(renamed(sql, sql.indexOf("Role["), "user role"), expected('"user role"'));
  assert.equal(renamed(sql, sql.indexOf("role ADD"), "kind"), expected("kind"));
  // From a quoted declaration to a bare name.
  assert.equal(
    renamed(expected('"Role"'), expected('"Role"').indexOf('"Role"'), "role"),
    expected("role"),
  );
});

test("an unresolved type name is reported with context type and cannot be renamed", () => {
  const sql = [
    "CREATE TYPE \"ST\" AS ENUM ('a');",
    "CREATE TABLE t (a st, b other.mood[] DEFAULT NULL::missing);",
    "ALTER TYPE gone ADD VALUE 'b';",
  ].join("\n");
  const found = analyze(sql);
  assert.deepEqual(found.diagnostics, []);
  assert.deepEqual(
    found.unresolvedNames?.map((use) => [use.context, use.nameKey, text(sql, use)]),
    [
      ["type", "st", "st"],
      ["type", "mood", "mood"],
      ["type", "missing", "missing"],
      ["type", "gone", "gone"],
    ],
  );
  assert.deepEqual(written(sql, found, '["pg_type","public","ST"]'), []);
  for (const use of found.unresolvedNames!) {
    assert.equal(renameSiteAt(found, use.start), undefined);
  }
});

test("built-in, serial, regclass and extension types are not user types", () => {
  const sql = [
    "CREATE TABLE t (a serial, b double precision, c citext, d integer DEFAULT 'x'::regclass);",
  ].join("\n");
  const found = analyze(sql);
  assert.deepEqual(found.diagnostics, []);
  assert.equal(found.unresolvedNames?.some((use) => use.context === "type") ?? false, false);
  assert.equal(
    found.references.some((reference) => reference.key.startsWith('["pg_type"')),
    false,
  );
});

test("a type position is not a completion site", () => {
  const sql = "CREATE TYPE status AS ENUM ('a');\nCREATE TABLE t (a sta";
  assert.equal(languageService.complete!(sql, sql.length), undefined);
});

test("composite and shell types are declarations, and a DROP TYPE list references each type", () => {
  const sql = [
    "CREATE TYPE pair AS (a integer, b text);",
    "CREATE TYPE pending;",
    "CREATE TYPE wide AS (p pair, q pair[]);",
    "CREATE TABLE t (x pair, y wide, z integer);",
    "DROP TYPE IF EXISTS wide, pair CASCADE;",
  ].join("\n");
  const found = analyze(sql);
  assert.deepEqual(found.diagnostics, []);
  // A dropped type is a new instance of its key after the drop.
  const spelled = (key: string) =>
    found.references.filter((item) => item.key.startsWith(key)).map((item) => text(sql, item));
  assert.deepEqual(spelled('["pg_type","public","pair"]'), ["pair", "pair", "pair", "pair"]);
  assert.deepEqual(spelled('["pg_type","public","wide"]'), ["wide", "wide"]);
  const declared = sql.slice(0, sql.lastIndexOf("DROP TYPE"));
  assert.deepEqual(
    analyze(declared)
      .declarations.filter((item) => item.kind === "type")
      .map((item) => text(declared, item.selection)),
    ["pair", "pending", "wide"],
  );
});

test("collations are outlined with detail collation and declare no type name", () => {
  const sql = [
    "CREATE SCHEMA app;",
    "CREATE COLLATION app.nocase (provider = icu, locale = 'und-u-ks-level2');",
    "CREATE COLLATION copy FROM app.nocase;",
    "ALTER COLLATION copy REFRESH VERSION;",
    "DROP COLLATION copy;",
    "CREATE TABLE t (a text COLLATE app.nocase);",
  ].join("\n");
  const found = analyze(sql);
  assert.deepEqual(
    found.symbols.map(({ detail, kind, name }) => ({ detail, kind, name })),
    [
      { detail: undefined, kind: "namespace", name: "app" },
      { detail: "collation", kind: "type", name: "nocase" },
      { detail: "collation", kind: "type", name: "copy" },
      { detail: undefined, kind: "table", name: "t" },
    ].map((item) => (item.kind === "table" ? { ...item, detail: found.symbols[3]?.detail } : item)),
  );
});

test("domains are outlined with detail domain and declare a type name", () => {
  const sql = [
    "CREATE DOMAIN positive AS integer CHECK (VALUE > 0);",
    "CREATE TABLE t (a positive, b integer);",
    "ALTER DOMAIN positive SET DEFAULT 1;",
    "DROP DOMAIN positive CASCADE;",
  ].join("\n");
  const found = analyze(sql);
  assert.deepEqual(found.diagnostics, []);
  assert.deepEqual(
    found.symbols.slice(0, 1).map(({ detail, kind, name }) => ({ detail, kind, name })),
    [{ detail: "domain", kind: "type", name: "positive" }],
  );
  assert.deepEqual(
    found.declarations
      .filter((item) => item.kind === "type")
      .map((item) => text(sql, item.selection)),
    ["positive"],
  );
});
