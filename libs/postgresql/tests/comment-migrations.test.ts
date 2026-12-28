// Comment migrations of ADR 0029 Decision 3: phase 12c for created objects and `SetComment`.
// Native execution of the same plans lives in `tests/native.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { encodeMigration, lowerMigration } from "../src/index.ts";
import { catalog, catalogComments } from "./fixtures/catalog-comments.ts";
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

/** A retype of `u.id`, with every kind of object on or over the rewritten tables. */
const retyped = (type: string) => `
CREATE TABLE u (id ${type} PRIMARY KEY CHECK (id > 0));
CREATE TABLE t (u ${type} REFERENCES u);
CREATE INDEX i ON u (id);
CREATE VIEW v AS SELECT u.id FROM u;
CREATE MATERIALIZED VIEW m AS SELECT v.id FROM v;
CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
CREATE TRIGGER r BEFORE UPDATE OF id ON u FOR EACH ROW EXECUTE FUNCTION g();
COMMENT ON COLUMN u.id IS 'id';
COMMENT ON CONSTRAINT u_pkey ON u IS 'key';
COMMENT ON CONSTRAINT u_id_check ON u IS 'check';
COMMENT ON CONSTRAINT t_u_fkey ON t IS 'fk';
COMMENT ON INDEX i IS 'i';
COMMENT ON VIEW v IS 'v';
COMMENT ON COLUMN v.id IS 'v id';
COMMENT ON MATERIALIZED VIEW m IS 'm';
COMMENT ON COLUMN m.id IS 'm id';
COMMENT ON TRIGGER r ON u IS 'r';`;

test("a retype restores the dropped foreign key, views and trigger, and nothing kept", () => {
  const up = upOf(retyped("integer"), retyped("bigint"));
  const expected = [
    "COMMENT ON CONSTRAINT t_u_fkey ON public.t IS 'fk';",
    "COMMENT ON VIEW public.v IS 'v';",
    "COMMENT ON COLUMN public.v.id IS 'v id';",
    "COMMENT ON MATERIALIZED VIEW public.m IS 'm';",
    "COMMENT ON COLUMN public.m.id IS 'm id';",
    "COMMENT ON TRIGGER r ON public.u IS 'r';",
  ];
  assert.ok(up.some((line) => line.includes("ALTER COLUMN id TYPE")));
  assert.deepEqual(comments(up), expected);
});

test("changed constraints, indexes and triggers are recreated with their comments", () => {
  const document = (value: number, timing: string) => `
  CREATE TABLE t (a integer, CONSTRAINT k CHECK (a > ${value}));
  CREATE INDEX i ON t (a) WHERE a > ${value};
  CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
  CREATE TRIGGER r ${timing} UPDATE ON t FOR EACH ROW EXECUTE FUNCTION g();
  COMMENT ON CONSTRAINT k ON t IS 'k'; COMMENT ON INDEX i IS 'i'; COMMENT ON TRIGGER r ON t IS 'r';`;
  const { down, up } = migrations(document(0, "BEFORE"), document(1, "AFTER"));
  const expected = [
    "COMMENT ON CONSTRAINT k ON public.t IS 'k';",
    "COMMENT ON INDEX public.i IS 'i';",
    "COMMENT ON TRIGGER r ON public.t IS 'r';",
  ];
  assert.deepEqual(comments(up), expected);
  assert.deepEqual(comments(down), expected);
});

test("a recreated function and its rebuilt dependents get their comments back", () => {
  const document = (type: string) => `
  CREATE FUNCTION f(x integer) RETURNS ${type} LANGUAGE sql IMMUTABLE AS 'select 1';
  CREATE TABLE t (a integer, CONSTRAINT k CHECK (f(a) > 0));
  CREATE INDEX i ON t (f(a));
  CREATE VIEW v AS SELECT f(t.a) AS b FROM t;
  COMMENT ON FUNCTION f(integer) IS 'f'; COMMENT ON CONSTRAINT k ON t IS 'k';
  COMMENT ON INDEX i IS 'i'; COMMENT ON COLUMN v.b IS 'b';`;
  const { down, up } = migrations(document("integer"), document("bigint"));
  const expected = [
    "COMMENT ON FUNCTION public.f(INTEGER) IS 'f';",
    "COMMENT ON CONSTRAINT k ON public.t IS 'k';",
    "COMMENT ON INDEX public.i IS 'i';",
    "COMMENT ON COLUMN public.v.b IS 'b';",
  ];
  assert.ok(up.some((line) => line.startsWith("DROP FUNCTION")));
  assert.deepEqual(comments(up), expected);
  assert.deepEqual(comments(down), expected);
});

test("a trigger dropped for its recreated function gets its comment back", () => {
  const document = (type: string) => `
  CREATE TABLE t (a integer);
  CREATE FUNCTION f(x integer) RETURNS ${type} LANGUAGE sql AS 'select 1';
  CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
  CREATE TRIGGER r BEFORE UPDATE ON t FOR EACH ROW WHEN (f(new.a) > 0) EXECUTE FUNCTION g();
  COMMENT ON TRIGGER r ON t IS 'r';`;
  const lines = upOf(document("integer"), document("bigint"));
  assert.ok(lines.some((line) => line.startsWith("DROP TRIGGER")));
  assert.deepEqual(comments(lines), ["COMMENT ON TRIGGER r ON public.t IS 'r';"]);
});

test("a CHECK, index and column over a retyped enum: only the dropped objects are commented", () => {
  const document = (type: string) => `
  CREATE TYPE e AS ENUM ('a'); CREATE TYPE n AS ENUM ('a');
  CREATE TABLE t (c ${type}, CONSTRAINT k CHECK (c <> 'a'));
  CREATE INDEX i ON t (c) WHERE c <> 'a';
  COMMENT ON COLUMN t.c IS 'c'; COMMENT ON CONSTRAINT k ON t IS 'k'; COMMENT ON INDEX i IS 'i';`;
  assert.deepEqual(comments(upOf(document("e"), document("n"))), [
    "COMMENT ON CONSTRAINT k ON public.t IS 'k';",
    "COMMENT ON INDEX public.i IS 'i';",
  ]);
});

test("a sequence moved to another schema is created with its comment", () => {
  const document = (schema: string) =>
    `CREATE SCHEMA app; CREATE SEQUENCE ${schema}.s; COMMENT ON SEQUENCE ${schema}.s IS 's';`;
  const { down, up } = migrations(document("public"), document("app"));
  assert.deepEqual(comments(up), ["COMMENT ON SEQUENCE app.s IS 's';"]);
  assert.deepEqual(comments(down), ["COMMENT ON SEQUENCE public.s IS 's';"]);
});

test("paths that keep an object's identity write no comment", () => {
  const document = (table: string, column: string, body: string, labels: string) => `
  CREATE TYPE e AS ENUM (${labels});
  CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS '${body}';
  CREATE SEQUENCE s;
  CREATE TABLE ${table} (${column} integer, CONSTRAINT k UNIQUE (${column}));
  CREATE INDEX i ON ${table} (${column});
  COMMENT ON TYPE e IS 'e'; COMMENT ON FUNCTION f() IS 'f'; COMMENT ON SEQUENCE s IS 's';
  COMMENT ON TABLE ${table} IS 't'; COMMENT ON COLUMN ${table}.${column} IS 'c';
  COMMENT ON CONSTRAINT k ON ${table} IS 'k'; COMMENT ON INDEX i IS 'i';`;
  const before = document("t", "a", "select 1", "'a'");
  const column = upOf(before, document("t", "b", "select 2", "'a', 'b'"), {
    "public.t.a": { action: "rename", target: "b" },
  });
  for (const start of ["CREATE OR REPLACE FUNCTION", "ALTER TYPE", "ALTER TABLE"]) {
    assert.ok(
      column.some((line) => line.startsWith(start)),
      start,
    );
  }
  assert.deepEqual(comments(column), []);
  const table = upOf(before, document("u", "a", "select 1", "'a'"), {
    "public.t": { action: "rename", target: "u" },
  });
  assert.ok(table.some((line) => line.includes("RENAME TO u")));
  assert.deepEqual(comments(table), []);
});

test("type and value renames keep every comment", () => {
  const document = (type: string, label: string) => `
  CREATE TYPE ${type} AS ENUM ('${label}');
  CREATE FUNCTION f(x ${type}) RETURNS integer LANGUAGE sql AS 'select 1';
  CREATE TABLE t (c ${type}, CONSTRAINT k UNIQUE (c));
  COMMENT ON TYPE ${type} IS 'e';
  COMMENT ON FUNCTION f(${type}) IS 'f'; COMMENT ON CONSTRAINT k ON t IS 'k';`;
  const lines = upOf(document("e", "a"), document("n", "b"), {
    "public.e": { action: "rename", target: "n" },
    "public.e.a": { action: "rename", target: "b" },
  });
  assert.ok(lines.some((line) => line.includes("RENAME VALUE")));
  assert.deepEqual(comments(lines), []);
});

test("an owned sequence renamed with its table keeps its comment", () => {
  const document = (name: string) =>
    `CREATE TABLE ${name} (id serial); COMMENT ON SEQUENCE ${name}_id_seq IS 's';`;
  const lines = upOf(document("t"), document("u"), {
    "public.t": { action: "rename", target: "u" },
  });
  assert.ok(lines.some((line) => line.startsWith("ALTER SEQUENCE")));
  assert.deepEqual(comments(lines), []);
});

test("a retyped column, its index and its constraints keep their comments", () => {
  const document = (type: string) => `
  CREATE TABLE t (a ${type} CHECK (a > 0), CONSTRAINT k UNIQUE (a));
  CREATE INDEX i ON t (a);
  COMMENT ON COLUMN t.a IS 'a'; COMMENT ON CONSTRAINT k ON t IS 'k';
  COMMENT ON CONSTRAINT t_a_check ON t IS 'check'; COMMENT ON INDEX i IS 'i';`;
  const lines = upOf(document("integer"), document("bigint"));
  assert.ok(lines.some((line) => line.includes("ALTER COLUMN a TYPE")));
  assert.deepEqual(comments(lines), []);
});

test("a changed comment on a recreated object is one statement; a removed one writes none, a view replaced in place keeps it", () => {
  const document = (value: number, comment: (name: string) => string) => `
  CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
  CREATE TABLE t (a integer, CONSTRAINT k CHECK (a > ${value}));
  CREATE INDEX i ON t (a) WHERE a > ${value};
  CREATE VIEW v AS SELECT t.a FROM t WHERE t.a > ${value};
  CREATE TRIGGER r BEFORE UPDATE ON t FOR EACH ROW WHEN (new.a > ${value}) EXECUTE FUNCTION g();
  ${["CONSTRAINT k ON t", "INDEX i", "VIEW v", "COLUMN v.a", "TRIGGER r ON t"]
    .map(comment)
    .join("\n")}`;
  const commentedAs = (text: string) => (target: string) => `COMMENT ON ${target} IS '${text}';`;
  const changed = upOf(document(0, commentedAs("old")), document(1, commentedAs("new")));
  assert.deepEqual(comments(changed), [
    "COMMENT ON CONSTRAINT k ON public.t IS 'new';",
    "COMMENT ON INDEX public.i IS 'new';",
    "COMMENT ON VIEW public.v IS 'new';",
    "COMMENT ON COLUMN public.v.a IS 'new';",
    "COMMENT ON TRIGGER r ON public.t IS 'new';",
  ]);
  const removal = upOf(
    document(0, commentedAs("old")),
    document(1, () => ""),
  );
  // The view changes by `CREATE OR REPLACE VIEW`, which keeps its comments (ADR 0061 Decision 3.2).
  assert.deepEqual(comments(removal), [
    "COMMENT ON VIEW public.v IS NULL;",
    "COMMENT ON COLUMN public.v.a IS NULL;",
  ]);
});

test("a recreated view whose commented column is gone writes no IS NULL for it", () => {
  const document = (column: string, rest: string) =>
    `CREATE TABLE t (a integer, b integer); CREATE VIEW v AS SELECT t.${column} FROM t; ${rest}`;
  const lines = upOf(document("a", "COMMENT ON COLUMN v.a IS 'a';"), document("b", ""));
  assert.deepEqual(comments(lines), []);
});

const objects = `
  CREATE TABLE t (a integer, b integer);
  CREATE FUNCTION int_plus(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;
  CREATE AGGREGATE total(integer) (SFUNC = int_plus, STYPE = integer);
  CREATE PROCEDURE clear() LANGUAGE sql AS 'SELECT 1';
  CREATE DOMAIN positive AS integer CONSTRAINT above CHECK (VALUE > 0);
  CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING;
  CREATE STATISTICS s ON a, b FROM t;`;

test("the comments of the later kinds are written for created objects, changed and removed", () => {
  const commentsOn = `
    COMMENT ON AGGREGATE total(integer) IS 'sums';
    COMMENT ON PROCEDURE clear() IS 'clears';
    COMMENT ON DOMAIN positive IS 'above zero';
    COMMENT ON CONSTRAINT above ON DOMAIN positive IS 'strict';
    COMMENT ON RULE r ON t IS 'skips';
    COMMENT ON STATISTICS s IS 'pair';`;
  const created = comments(upOf("", objects + commentsOn));
  assert.deepEqual(created, [
    "COMMENT ON AGGREGATE public.total(INTEGER) IS 'sums';",
    "COMMENT ON PROCEDURE public.clear() IS 'clears';",
    "COMMENT ON DOMAIN public.positive IS 'above zero';",
    "COMMENT ON CONSTRAINT above ON DOMAIN public.positive IS 'strict';",
    "COMMENT ON RULE r ON public.t IS 'skips';",
    "COMMENT ON STATISTICS public.s IS 'pair';",
  ]);
  const { down, up } = migrations(objects + commentsOn, objects);
  assert.deepEqual(comments(up), [
    "COMMENT ON AGGREGATE public.total(INTEGER) IS NULL;",
    "COMMENT ON PROCEDURE public.clear() IS NULL;",
    "COMMENT ON DOMAIN public.positive IS NULL;",
    "COMMENT ON CONSTRAINT above ON DOMAIN public.positive IS NULL;",
    "COMMENT ON RULE r ON public.t IS NULL;",
    "COMMENT ON STATISTICS public.s IS NULL;",
  ]);
  assert.deepEqual(comments(down), created);
});

test("the comments of the catalog kinds are written for created objects, changed and removed", () => {
  const created = comments(upOf("", catalogComments));
  assert.deepEqual(created.sort(), [
    "COMMENT ON ACCESS METHOD obj_am IS 'access method';",
    "COMMENT ON CAST (public.obj_enum AS INTEGER) IS 'cast';",
    "COMMENT ON COLUMN public.obj_ft.a IS 'foreign column';",
    "COMMENT ON CONVERSION public.obj_conv IS 'conversion';",
    "COMMENT ON FOREIGN DATA WRAPPER obj_fdw IS 'wrapper';",
    "COMMENT ON FOREIGN TABLE public.obj_ft IS 'foreign table';",
    "COMMENT ON LANGUAGE obj_lang IS 'language';",
    "COMMENT ON OPERATOR CLASS public.obj_opc USING btree IS 'class';",
    "COMMENT ON OPERATOR FAMILY public.obj_opf USING btree IS 'family';",
    "COMMENT ON OPERATOR public.===(INTEGER, INTEGER) IS 'operator';",
    "COMMENT ON SERVER obj_srv IS 'server';",
    "COMMENT ON TEXT SEARCH CONFIGURATION public.obj_cfg IS 'configuration';",
    "COMMENT ON TEXT SEARCH DICTIONARY public.obj_dict IS 'dictionary';",
    "COMMENT ON TEXT SEARCH PARSER public.obj_prs IS 'parser';",
    "COMMENT ON TEXT SEARCH TEMPLATE public.obj_tmpl IS 'template';",
    "COMMENT ON TRANSFORM FOR INTEGER LANGUAGE plpgsql IS 'transform';",
  ]);
  const { down, up } = migrations(catalogComments, catalog);
  assert.deepEqual(
    comments(up).sort(),
    created.map((line) => line.replace(/ IS '.*';$/, " IS NULL;")).sort(),
  );
  assert.deepEqual(comments(down).sort(), created);
  const changed = comments(
    upOf(
      catalogComments,
      catalogComments
        .replace("IS 'foreign table'", "IS 'other table'")
        .replace("IS 'family'", "IS 'other family'")
        .replace("IS 'class'", "IS 'other class'"),
    ),
  );
  assert.deepEqual(changed.sort(), [
    "COMMENT ON FOREIGN TABLE public.obj_ft IS 'other table';",
    "COMMENT ON OPERATOR CLASS public.obj_opc USING btree IS 'other class';",
    "COMMENT ON OPERATOR FAMILY public.obj_opf USING btree IS 'other family';",
  ]);
});
