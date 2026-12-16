// The dialect side of `extract` (ADR 0031 Decisions 5 and 6): `restoreDefinitions` on texts in
// PostgreSQL's deparsed spelling and the output layout of `schemaParts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import { formatExtractOmissions, functionKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  dialect,
  restoreDefinitions,
  schema,
  schemaParts,
  toDatabaseSchema,
} from "../src/index.ts";
import type { ExtractDefinitions, SchemaPart } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const run = Effect.runSync;
const schemaDocument = document(schema, trivia);

const canonicalOf = (sql: string): DatabaseSchema => run(canonicalDatabaseSchema(modelOf(sql)));

const restore = (sql: string, definitions: ExtractDefinitions) =>
  run(restoreDefinitions(canonicalOf(sql), definitions));

const partsOf = (model: DatabaseSchema) => run(schemaParts(model));

/** The text of the parts of a restored model, which must refuse nothing. */
const written = (sql: string, definitions: ExtractDefinitions): string => {
  const { model, refusals } = restore(sql, definitions);
  assert.deepEqual(refusals, []);
  const text = partsOf(model)
    .map((part) => part.sql)
    .join("\n");
  assertReadsBack(text, canonicalOf(sql));
  return text;
};

/** `sql` is a formatting fixed point that reads back to `expected`. */
const assertReadsBack = (sql: string, expected: DatabaseSchema) => {
  const statements = run(schemaDocument.decode(sql));
  assert.equal(run(dialect.format(statements)), sql);
  assert.deepEqual(run(canonicalDatabaseSchema(run(toDatabaseSchema(statements)))), expected);
};

test("restoreDefinitions restores defaults, generated expressions and CHECK constraints", () => {
  const sql = `CREATE EXTENSION citext;
    CREATE TYPE mood AS ENUM ('ok', 'no');
    CREATE SEQUENCE counter;
    CREATE TABLE t (id serial, n bigint DEFAULT nextval('counter'), m mood DEFAULT 'ok',
      c citext DEFAULT 'a', g integer GENERATED ALWAYS AS (id * 2) STORED,
      CONSTRAINT positive CHECK (id > 0), CONSTRAINT named CHECK (c LIKE 'a%'));`;
  const column = (name: string, text: string) => ({
    column: name,
    schema: "public",
    table: "t",
    text,
  });
  const check = (name: string, text: string) => ({ name, schema: "public", table: "t", text });
  const text = written(sql, {
    checks: [
      check("positive", "CHECK ((id > 0))"),
      check("named", "CHECK ((c ~~ 'a%'::public.citext))"),
    ],
    columns: [
      column("id", "nextval('public.t_id_seq'::regclass)"),
      column("n", "nextval('public.counter'::regclass)"),
      column("m", "'ok'::public.mood"),
      column("c", "'a'::public.citext"),
      column("g", "(id * 2)"),
    ],
  });
  assert.match(text, /id serial/i);
  assert.match(text, /n bigint DEFAULT nextval\('counter'::regclass\)/i);
  assert.match(text, /m public\.mood DEFAULT 'ok'::public\.mood/i);
  assert.match(text, /c citext DEFAULT 'a'::citext/i);
  assert.match(text, /GENERATED ALWAYS AS \(id \* 2\) STORED/i);
  assert.match(text, /CONSTRAINT named CHECK \(c ~~ 'a%'::citext\)/i);
});

test("restoreDefinitions restores indexes, views, argument defaults and trigger conditions", () => {
  const sql = `CREATE FUNCTION f(a integer, b integer DEFAULT 1, c text DEFAULT 'x') RETURNS integer
      LANGUAGE sql AS 'select 1';
    CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
    CREATE TABLE t (a integer, b text);
    CREATE INDEX i ON t (lower(b) DESC, a) WHERE a > 0;
    CREATE VIEW v AS SELECT a FROM t;
    CREATE MATERIALIZED VIEW m AS SELECT b FROM t;
    CREATE TRIGGER g BEFORE UPDATE ON t FOR EACH ROW WHEN (new.a > 0) EXECUTE FUNCTION touch();`;
  const fn = canonicalOf(sql).functions!.find((item) => item.name === "f")!;
  const text = written(sql, {
    functions: [{ key: functionKey(fn), text: "1, 'x,y'::text" }],
    indexes: [
      {
        name: "i",
        schema: "public",
        text: "CREATE INDEX i ON public.t USING btree (lower(b) DESC, a) WHERE (a > 0)",
      },
    ],
    triggers: [
      {
        name: "g",
        schema: "public",
        table: "t",
        text: "CREATE TRIGGER g BEFORE UPDATE ON public.t FOR EACH ROW WHEN ((new.a > 0)) EXECUTE FUNCTION public.touch()",
      },
    ],
    views: [
      { name: "v", schema: "public", text: " SELECT a\n   FROM public.t;" },
      { name: "m", schema: "public", text: " SELECT b\n   FROM public.t;" },
      // A text whose object the model does not hold is ignored.
      { name: "gone", schema: "public", text: "not SQL" },
    ],
  });
  assert.match(text, /b integer DEFAULT 1, c text DEFAULT 'x,y'::text/i);
  assert.match(text, /CREATE INDEX i ON public\.t \(lower\(b\) DESC, a\) WHERE a > 0/i);
  assert.match(text, /CREATE VIEW public\.v AS SELECT a FROM public\.t/i);
  assert.match(text, /CREATE MATERIALIZED VIEW public\.m AS SELECT b FROM public\.t/i);
  assert.match(text, /WHEN \(new\.a > 0\)/i);
});

test("restoreDefinitions refuses each rejected text and drops its object", () => {
  const sql = `CREATE FUNCTION f(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS 'select 1';
    CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
    CREATE TABLE bad_default (a integer DEFAULT 1);
    CREATE TABLE bad_check (a integer, CONSTRAINT k CHECK (a > 0));
    CREATE TABLE bad_generated (a integer, b integer GENERATED ALWAYS AS (a) STORED);
    CREATE TABLE t (a integer);
    CREATE INDEX i ON t (a);
    CREATE VIEW v AS SELECT a FROM t;
    CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
    CREATE TRIGGER g BEFORE UPDATE ON t FOR EACH ROW WHEN (new.a > 0) EXECUTE FUNCTION touch();`;
  const fn = canonicalOf(sql).functions!.find((item) => item.name === "f")!;
  const { model, refusals } = restore(sql, {
    checks: [
      { name: "k", schema: "public", table: "bad_check", text: "CHECK ((a > 0)) DEFERRABLE" },
    ],
    columns: [
      {
        column: "a",
        schema: "public",
        table: "bad_default",
        text: "(1 + nextval('public.s'::regclass))",
        unit: "pg_class:1",
      },
    ],
    functions: [{ key: functionKey(fn), text: "1, 2" }],
    indexes: [
      {
        name: "i",
        schema: "public",
        text: "CREATE UNIQUE INDEX i ON public.t USING rum (a)",
      },
    ],
    triggers: [{ name: "g", schema: "public", table: "t", text: "CREATE TRIGGER g" }],
    views: [
      {
        name: "v",
        schema: "public",
        text: " SELECT (id)::regclass AS a\n   FROM public.t;",
      },
    ],
  });
  assert.deepEqual(
    refusals.map(({ kind, name }) => `${kind} ${name}`),
    [
      "check constraint public.bad_check.k",
      "column default public.bad_default.a",
      "generated column expression public.bad_generated.b",
      "index definition public.i",
      "materialized view definition public.m",
      "view definition public.v",
      "function argument default public.f",
      "trigger definition public.t.g",
    ],
  );
  const lines = formatExtractOmissions(refusals);
  for (const line of [
    "unsupported view definition public.v (regclass is not supported except as the cast of a string literal)",
    'unsupported check constraint public.bad_check.k (Expected a CHECK constraint without DEFERRABLE at 1:17, found "DEFERRABLE")',
    "unsupported index definition public.i (index access method rum is not supported)",
    "unsupported generated column expression public.bad_generated.b (no definition was read)",
    "unsupported function argument default public.f (2 defaults were read for 1 arguments)",
  ]) {
    assert.ok(lines.includes(line), `${line} in ${lines.join("\n")}`);
  }
  assert.match(refusals[1]!.detail, /nextval is not supported/);
  assert.equal(refusals[1]!.unit, "pg_class:1");
  assert.deepEqual(
    model.tables.map((table) => [table.name, table.indexes]),
    [["t", undefined]],
  );
  assert.deepEqual(
    model.functions!.map((item) => item.name),
    ["touch"],
  );
  assert.equal(model.views, undefined);
  assert.equal(model.triggers, undefined);
  assert.equal(partsOf(model).length, 2);
});

/** Restores every definition of a canonical model from the expressions of its declaration. */
const layout = `CREATE SCHEMA app;
  CREATE EXTENSION citext;
  CREATE TYPE app.mood AS ENUM ('ok');
  CREATE SEQUENCE app.counter;
  CREATE SEQUENCE app.owned;
  CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
  CREATE TABLE app.users (id serial PRIMARY KEY, rank bigint, team integer REFERENCES public.teams (id));
  CREATE TABLE public.teams (id integer PRIMARY KEY, lead integer REFERENCES app.users (id));
  CREATE INDEX users_rank ON app.users (rank);
  ALTER SEQUENCE app.owned OWNED BY app.users.rank;
  CREATE VIEW app.v AS SELECT users.id FROM app.users;
  CREATE TRIGGER on_view INSTEAD OF INSERT ON app.v FOR EACH ROW EXECUTE FUNCTION app.touch();
  CREATE TRIGGER on_table BEFORE UPDATE ON app.users FOR EACH ROW EXECUTE FUNCTION app.touch();
  COMMENT ON SCHEMA public IS 'public';
  COMMENT ON SCHEMA app IS 'app';
  COMMENT ON EXTENSION citext IS 'extension';
  COMMENT ON TYPE app.mood IS 'type';
  COMMENT ON SEQUENCE app.counter IS 'counter';
  COMMENT ON SEQUENCE app.users_id_seq IS 'serial';
  COMMENT ON FUNCTION app.touch() IS 'function';
  COMMENT ON TABLE app.users IS 'table';
  COMMENT ON COLUMN app.users.rank IS 'column';
  COMMENT ON CONSTRAINT users_pkey ON app.users IS 'constraint';
  COMMENT ON INDEX app.users_rank IS 'index';
  COMMENT ON TRIGGER on_table ON app.users IS 'table trigger';
  COMMENT ON VIEW app.v IS 'view';
  COMMENT ON COLUMN app.v.id IS 'view column';
  COMMENT ON TRIGGER on_view ON app.v IS 'view trigger';`;

const restoredLayout = () =>
  restore(layout, {
    columns: [
      {
        column: "id",
        schema: "app",
        table: "users",
        text: "nextval('app.users_id_seq'::regclass)",
      },
    ],
    indexes: [
      {
        name: "users_rank",
        schema: "app",
        text: "CREATE INDEX users_rank ON app.users USING btree (rank)",
      },
    ],
    views: [{ name: "v", schema: "app", text: " SELECT users.id\n   FROM app.users;" }],
  });

const heads = (part: SchemaPart): readonly string[] =>
  run(schemaDocument.decode(part.sql)).map((statement) =>
    statement._tag === "CommentOn" ? `COMMENT ${statement.text}` : statement._tag,
  );

test("schemaParts writes the parts of ADR 0031 Decision 5 in load order", () => {
  const { model, refusals } = restoredLayout();
  assert.deepEqual(refusals, []);
  const parts = partsOf(model);
  assert.deepEqual(
    parts.map((part) => [part.name, part.path, heads(part)]),
    [
      ["schemas", ["0-schemas"], ["COMMENT public", "CreateSchema", "COMMENT app"]],
      ["extensions", ["1-extensions"], ["CreateExtension", "COMMENT extension"]],
      ["types", ["2-types"], ["CreateEnumType", "COMMENT type"]],
      ["sequences", ["4-sequences"], ["CreateSequence", "COMMENT counter", "CreateSequence"]],
      ["functions", ["5-functions"], ["CreateFunction", "COMMENT function"]],
      [
        "app.users",
        ["6-tables", "app", "users"],
        [
          "CreateTable",
          "COMMENT table",
          "COMMENT column",
          "COMMENT constraint",
          "COMMENT serial",
          "CreateIndex",
          "COMMENT index",
          "AlterSequenceOptions",
          "CreateTrigger",
          "COMMENT table trigger",
        ],
      ],
      ["public.teams", ["6-tables", "public", "teams"], ["CreateTable"]],
      [
        "views",
        ["7-views"],
        [
          "CreateView",
          "COMMENT view",
          "COMMENT view column",
          "CreateTrigger",
          "COMMENT view trigger",
        ],
      ],
    ],
  );
  // Decision 7: foreign keys stay inline, cycles included.
  assert.match(parts[5]!.sql, /FOREIGN KEY \(team\) REFERENCES public\.teams \(id\)/i);
  assert.match(parts[6]!.sql, /FOREIGN KEY \(lead\) REFERENCES app\.users \(id\)/i);
  assert.doesNotMatch(parts.map((part) => part.sql).join("\n"), /ALTER TABLE/);
});

test("every part is a fixed point, and both concatenation orders read back", () => {
  const { model } = restoredLayout();
  // The order of tables in the input does not change the parts.
  const parts = partsOf({ ...model, tables: model.tables.toReversed() });
  for (const part of parts) {
    assert.equal(run(dialect.format(run(schemaDocument.decode(part.sql)))), part.sql);
  }
  const sorted = parts.toSorted((left, right) =>
    left.path.join("/") < right.path.join("/") ? -1 : 1,
  );
  assert.deepEqual(sorted, parts);
  assertReadsBack(parts.map((part) => part.sql).join("\n"), canonicalOf(layout));
});

test("schemaParts writes externals in their own part", () => {
  const declared = modelOf(`DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY);
    CREATE TABLE t (owner integer REFERENCES auth.users (id));`);
  const parts = partsOf({
    ...run(canonicalDatabaseSchema(declared)),
    externals: declared.externals!,
  });
  assert.deepEqual(
    parts.map((part) => part.name),
    ["externals", "public.t"],
  );
});

test("a table that inherits is written in the part of the parent that loads last, parents first", () => {
  // `m` inherits from `z` and `a`; `b` inherits from `m` and sorts before both; `other.c` is in
  // a schema that loads before `public`, and goes with its parent `a`.
  const sql = `CREATE SCHEMA other;
    CREATE TABLE a (x integer);
    CREATE TABLE z (y integer);
    CREATE TABLE m (w integer) INHERITS (z, a);
    COMMENT ON TABLE m IS 'merged';
    CREATE TABLE b () INHERITS (m);
    CREATE TABLE other.c () INHERITS (a);`;
  const model = canonicalOf(sql);
  const parts = partsOf(model);
  assert.deepEqual(
    parts.map((part) => [part.name, part.sql.match(/CREATE TABLE \S+/g)]),
    [
      ["schemas", null],
      ["public.a", ["CREATE TABLE public.a", "CREATE TABLE other.c"]],
      ["public.z", ["CREATE TABLE public.z", "CREATE TABLE public.m", "CREATE TABLE public.b"]],
    ],
  );
  const home = parts.find((part) => part.name === "public.z")!;
  assert.match(
    home.sql,
    /CREATE TABLE public\.m[^]*COMMENT ON TABLE public\.m IS .merged.[^]*CREATE TABLE public\.b/i,
  );
  // Loading the parts in name order declares each parent before its child.
  assertReadsBack(parts.map((part) => part.sql).join("\n"), model);
});

test("schemaParts leaves out empty parts: an empty schema has none", () => {
  assert.deepEqual(partsOf(dialect.emptyDatabaseSchema!), []);
});

test("restoreDefinitions restores domain defaults and CHECK texts and collation properties", () => {
  const sql = `CREATE COLLATION c1 (provider = icu, locale = 'und', deterministic = false, rules = '&a<b');
    CREATE COLLATION c2 (locale = 'C');
    CREATE DOMAIN d AS integer DEFAULT 1 NOT NULL CONSTRAINT pos CHECK (value > 0);
    ALTER DOMAIN d ADD CONSTRAINT lim CHECK (value < 10) NOT VALID`;
  const properties = { collate: null, ctype: null, deterministic: true, locale: null, rules: null };
  const text = written(sql, {
    collations: [
      {
        ...properties,
        deterministic: false,
        locale: "und",
        name: "c1",
        provider: "icu",
        rules: "&a<b",
        schema: "public",
      },
      { ...properties, collate: "C", ctype: "C", name: "c2", provider: "libc", schema: "public" },
    ],
    domainChecks: [
      { constraint: "pos", name: "d", schema: "public", text: "CHECK ((VALUE > 0))" },
      { constraint: "lim", name: "d", schema: "public", text: "CHECK ((VALUE < 10)) NOT VALID" },
    ],
    domainDefaults: [{ name: "d", schema: "public", text: "1" }],
  });
  assert.match(text, /CREATE COLLATION public.c1 \(.*DETERMINISTIC = false/is);
  assert.match(text, /CREATE DOMAIN public.d AS INTEGER DEFAULT 1/);
  const { refusals } = restore(sql, {});
  assert.equal(refusals.length, 5);
});
