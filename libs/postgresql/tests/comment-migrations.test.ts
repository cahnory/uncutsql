// Comment migrations of ADR 0029 Decision 3: phase 12c for created objects and `SetComment`.
// Native execution of the same plans lives in `tests/native.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { encodeMigration, lowerMigration } from "../src/index.ts";
import { commented } from "./fixtures/comment-cases.ts";
import { downMigration, modelOf, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const encoded = (...[migration, before, after]: Parameters<typeof lowerMigration>) =>
  Effect.runSync(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter((item) => item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"));

const comments = (lines: readonly string[]) =>
  lines.filter((line) => line.startsWith("COMMENT ON"));

/** The up statements between two documents, and the down statements back. */
const migrations = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before: DatabaseSchema = modelOf(beforeSql);
  const after: DatabaseSchema = modelOf(afterSql);
  const up = upMigration(before, after, resolutions);
  const down = downMigration(up);
  assert.ok(typeof down !== "string", String(down));
  return {
    down: statements(encoded(down, after, before)),
    up: statements(encoded(up, before, after)),
  };
};

const upOf = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return statements(encoded(upMigration(before, after, resolutions), before, after));
};

test("every created object gets its comment, once, in model order", () => {
  const lines = upOf("", commented);
  assert.deepEqual(comments(lines), [
    "COMMENT ON SCHEMA public IS 'the public schema';",
    "COMMENT ON SCHEMA app IS 'schema';",
    "COMMENT ON EXTENSION citext IS 'extension';",
    "COMMENT ON TYPE app.mood IS 'type';",
    "COMMENT ON SEQUENCE app.counter IS 'sequence';",
    "COMMENT ON SEQUENCE app.t_id_seq IS 'serial';",
    "COMMENT ON FUNCTION app.f(INTEGER, citext) IS 'function';",
    "COMMENT ON TABLE app.t IS 'table';",
    "COMMENT ON COLUMN app.t.a IS 'column a';",
    "COMMENT ON COLUMN app.t.b IS 'column b';",
    "COMMENT ON CONSTRAINT t_a_check ON app.t IS 'column check';",
    "COMMENT ON CONSTRAINT t_pkey ON app.t IS 'primary key';",
    "COMMENT ON CONSTRAINT t_a_key ON app.t IS 'unique';",
    "COMMENT ON CONSTRAINT t_b_fkey ON app.t IS 'foreign key';",
    "COMMENT ON CONSTRAINT both_set ON app.t IS 'named check';",
    "COMMENT ON INDEX app.t_b IS 'index';",
    "COMMENT ON VIEW app.v IS 'view';",
    "COMMENT ON COLUMN app.v.a IS 'view column a';",
    "COMMENT ON COLUMN app.v.other IS 'view column other';",
    "COMMENT ON MATERIALIZED VIEW app.m IS 'materialized view';",
    "COMMENT ON COLUMN app.m.a IS 'materialized column';",
    "COMMENT ON TRIGGER touched ON app.t IS 'line1\nline2';",
  ]);
  // Phase 12c is last when nothing is dropped.
  assert.deepEqual(lines.slice(-comments(lines).length), comments(lines));
});

test("dropped objects take their comments; public gets its default back", () => {
  const before = modelOf(commented);
  const after = modelOf("");
  const lines = statements(encoded(upMigration(before, after), before, after));
  assert.deepEqual(comments(lines), ["COMMENT ON SCHEMA public IS 'standard public schema';"]);
});

test("added columns, constraints, indexes and a foreign key get their comments", () => {
  const base = "CREATE TABLE u (id integer PRIMARY KEY); CREATE TABLE t (a integer);";
  const { down, up } = migrations(
    base,
    `CREATE TABLE u (id integer PRIMARY KEY);
    CREATE TABLE t (a integer, b integer REFERENCES u CHECK (b > 0), CONSTRAINT positive CHECK (a > 0));
    CREATE INDEX i ON t (a);
    COMMENT ON COLUMN t.b IS 'b';
    COMMENT ON CONSTRAINT t_b_fkey ON t IS 'fk';
    COMMENT ON CONSTRAINT t_b_check ON t IS 'inline check';
    COMMENT ON CONSTRAINT positive ON t IS 'added check';
    COMMENT ON INDEX i IS 'i';`,
    { "public.t.b": { action: "drop" } },
  );
  assert.deepEqual(comments(up), [
    "COMMENT ON COLUMN public.t.b IS 'b';",
    "COMMENT ON CONSTRAINT t_b_fkey ON public.t IS 'fk';",
    "COMMENT ON CONSTRAINT t_b_check ON public.t IS 'inline check';",
    "COMMENT ON CONSTRAINT positive ON public.t IS 'added check';",
    "COMMENT ON INDEX public.i IS 'i';",
  ]);
  assert.deepEqual(comments(down), []);
});

const documented = (text: (name: string) => string) => `
CREATE SCHEMA app;
CREATE EXTENSION citext;
CREATE TYPE app.e AS ENUM ('a');
CREATE SEQUENCE app.s;
CREATE FUNCTION app.f(x integer) RETURNS integer LANGUAGE sql AS 'select 1';
CREATE FUNCTION app.g() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
CREATE TABLE app.t (a integer PRIMARY KEY);
CREATE INDEX i ON app.t (a);
CREATE VIEW app.v AS SELECT t.a FROM app.t;
CREATE TRIGGER r BEFORE UPDATE ON app.t FOR EACH ROW EXECUTE FUNCTION app.g();
COMMENT ON SCHEMA public IS '${text("public")}';
COMMENT ON SCHEMA app IS '${text("schema")}';
COMMENT ON EXTENSION citext IS '${text("extension")}';
COMMENT ON TYPE app.e IS '${text("type")}';
COMMENT ON SEQUENCE app.s IS '${text("sequence")}';
COMMENT ON FUNCTION app.f(integer) IS '${text("function")}';
COMMENT ON TABLE app.t IS '${text("table")}';
COMMENT ON COLUMN app.t.a IS '${text("column")}';
COMMENT ON CONSTRAINT t_pkey ON app.t IS '${text("constraint")}';
COMMENT ON INDEX app.i IS '${text("index")}';
COMMENT ON VIEW app.v IS '${text("view")}';
COMMENT ON COLUMN app.v.a IS '${text("view column")}';
COMMENT ON TRIGGER r ON app.t IS '${text("trigger")}';
`;

const uncommented = documented(() => "").replaceAll(/^COMMENT ON .*$/gm, "");

const targets = [
  ["SCHEMA public", "public"],
  ["SCHEMA app", "schema"],
  ["EXTENSION citext", "extension"],
  ["TYPE app.e", "type"],
  ["SEQUENCE app.s", "sequence"],
  ["FUNCTION app.f(INTEGER)", "function"],
  ["TABLE app.t", "table"],
  ["COLUMN app.t.a", "column"],
  ["CONSTRAINT t_pkey ON app.t", "constraint"],
  ["INDEX app.i", "index"],
  ["VIEW app.v", "view"],
  ["COLUMN app.v.a", "view column"],
  ["TRIGGER r ON app.t", "trigger"],
] as const;

const written = (text: (name: string) => string) =>
  targets.map(([target, name]) => `COMMENT ON ${target} IS ${text(name)};`);

const removed = written((name) =>
  name === "public"
    ? "'standard public schema'"
    : name === "extension"
      ? "'data type for case-insensitive character strings'"
      : "NULL",
);

test("a changed comment is exactly one statement per object, and down restores the text", () => {
  const { down, up } = migrations(
    documented((name) => `old ${name}`),
    documented((name) => `new ${name}`),
  );
  assert.deepEqual(
    up,
    written((name) => `'new ${name}'`),
  );
  assert.deepEqual(
    down,
    written((name) => `'old ${name}'`),
  );
});

test("a removed comment is IS NULL or the default text; down writes it again", () => {
  const { down, up } = migrations(
    documented((name) => name),
    uncommented,
  );
  assert.deepEqual(up, removed);
  assert.deepEqual(
    down,
    written((name) => `'${name}'`),
  );
});

test("an added comment on a kept object; down removes it", () => {
  const { down, up } = migrations(
    uncommented,
    documented((name) => name),
  );
  assert.deepEqual(
    up,
    written((name) => `'${name}'`),
  );
  assert.deepEqual(down, removed);
});

test("a dropped object's comment comes back with its create in the down plan", () => {
  const table = "CREATE TABLE t (a integer);";
  const { down, up } = migrations(
    `${table} CREATE INDEX i ON t (a); CREATE VIEW v AS SELECT t.a FROM t;
    COMMENT ON INDEX i IS 'i'; COMMENT ON VIEW v IS 'v';`,
    table,
    { "public.v": { action: "drop" } },
  );
  assert.deepEqual(comments(up), []);
  assert.deepEqual(comments(down), [
    "COMMENT ON INDEX public.i IS 'i';",
    "COMMENT ON VIEW public.v IS 'v';",
  ]);
});

test("a changed constraint comment follows a table rename and its derived name", () => {
  const document = (name: string, text: string) =>
    `CREATE TABLE ${name} (a integer PRIMARY KEY); COMMENT ON TABLE ${name} IS '${text}';
    COMMENT ON CONSTRAINT ${name}_pkey ON ${name} IS '${text} key';`;
  const { down, up } = migrations(document("t", "old"), document("s", "new"), {
    "public.t": { action: "rename", target: "s" },
  });
  assert.deepEqual(comments(up), [
    "COMMENT ON TABLE public.s IS 'new';",
    "COMMENT ON CONSTRAINT s_pkey ON public.s IS 'new key';",
  ]);
  assert.deepEqual(comments(down), [
    "COMMENT ON TABLE public.t IS 'old';",
    "COMMENT ON CONSTRAINT t_pkey ON public.t IS 'old key';",
  ]);
});

test("comments of a renamed column and of a constraint over it", () => {
  const document = (column: string, text: string) =>
    `CREATE TABLE t (${column} integer, CONSTRAINT k UNIQUE (${column}));
    COMMENT ON COLUMN t.${column} IS '${text}'; COMMENT ON CONSTRAINT k ON t IS '${text} key';`;
  const { down, up } = migrations(document("a", "old"), document("b", "new"), {
    "public.t.a": { action: "rename", target: "b" },
  });
  assert.deepEqual(comments(up), [
    "COMMENT ON COLUMN public.t.b IS 'new';",
    "COMMENT ON CONSTRAINT k ON public.t IS 'new key';",
  ]);
  assert.deepEqual(comments(down), [
    "COMMENT ON COLUMN public.t.a IS 'old';",
    "COMMENT ON CONSTRAINT k ON public.t IS 'old key';",
  ]);
});

test("a function comment changes across an enum rename", () => {
  const document = (type: string, text: string) =>
    `CREATE TYPE ${type} AS ENUM ('a'); CREATE FUNCTION f(x ${type}) RETURNS integer LANGUAGE sql AS 'select 1';
    COMMENT ON FUNCTION f(${type}) IS '${text}';`;
  const lines = upOf(document("e", "old"), document("n", "new"), {
    "public.e": { action: "rename", target: "n" },
  });
  assert.deepEqual(comments(lines), ["COMMENT ON FUNCTION public.f(public.n) IS 'new';"]);
});

test("a recreated view whose commented column is gone writes no IS NULL for it", () => {
  const document = (column: string, rest: string) =>
    `CREATE TABLE t (a integer, b integer); CREATE VIEW v AS SELECT t.${column} FROM t; ${rest}`;
  const lines = upOf(document("a", "COMMENT ON COLUMN v.a IS 'a';"), document("b", ""));
  assert.deepEqual(comments(lines), []);
});
