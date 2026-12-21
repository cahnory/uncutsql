// `generate` for foreign tables (ADR 0073 Decisions 2.5 and 9, PGC-07-4): written with the tables
// after their server, changed with `ALTER FOREIGN TABLE`, dropped before their server, recreated
// when the server or the kind changes. The native runs are the `foreign-tables-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { prepareMigrationDecisions } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const generated = (before: string, after: string): string[] => {
  const up = upMigration(modelOf(before), modelOf(after));
  assert.ok(typeof up !== "string");
  return Effect.runSync(script(up, modelOf(before), modelOf(after)))
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line));
};

const servers = `CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;
  CREATE SERVER s2 FOREIGN DATA WRAPPER w;`;

test("a foreign table is written after its server, with column options, checks and table options", () => {
  const lines = generated(
    "",
    `${servers} CREATE FOREIGN TABLE ft (
      id integer OPTIONS (column_name 'remote_id') NOT NULL,
      CONSTRAINT ft_id CHECK (id > 0)
    ) SERVER s2 OPTIONS (table_name 'items');`,
  );
  assert.deepEqual(lines, [
    "CREATE FOREIGN DATA WRAPPER w;",
    "CREATE SERVER s FOREIGN DATA WRAPPER w;",
    "CREATE SERVER s2 FOREIGN DATA WRAPPER w;",
    "CREATE FOREIGN TABLE public.ft (",
    "  id INTEGER OPTIONS (column_name 'remote_id') CONSTRAINT ft_id_not_null NOT NULL,",
    "  CONSTRAINT ft_id CHECK (id > 0)",
    ") SERVER s2 OPTIONS (table_name 'items');",
  ]);
});

test("a foreign partition and a foreign inheritance child are written with their parents", () => {
  const lines = generated(
    `${servers} CREATE TABLE p (a integer) PARTITION BY RANGE (a); CREATE TABLE q (a integer);`,
    `${servers} CREATE TABLE p (a integer) PARTITION BY RANGE (a);
     CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES FROM (0) TO (10) SERVER s OPTIONS (table_name 'x');
     CREATE TABLE q (a integer); CREATE FOREIGN TABLE c (z integer) INHERITS (q) SERVER s;`,
  );
  assert.deepEqual(lines, [
    "CREATE FOREIGN TABLE public.fp PARTITION OF public.p FOR VALUES FROM (0) TO (10) SERVER s OPTIONS (table_name 'x');",
    "CREATE FOREIGN TABLE public.c (",
    "  z INTEGER",
    ") INHERITS (public.q) SERVER s;",
  ]);
});

test("foreign tables are dropped before their server, without IF EXISTS, CASCADE or a loss warning", () => {
  const before = `${servers} CREATE FOREIGN TABLE ft (a integer) SERVER s;
    CREATE FOREIGN TABLE ft2 (a integer) SERVER s; CREATE VIEW v AS SELECT a FROM ft;`;
  const up = upMigration(modelOf(before), modelOf(""));
  assert.ok(typeof up !== "string");
  const sql = Effect.runSync(script(up, modelOf(before), modelOf("")));
  const lines = sql.split("\n");
  assert.deepEqual(
    lines.filter((line) => line.startsWith("DROP")),
    [
      "DROP VIEW public.v;",
      "DROP FOREIGN TABLE public.ft, public.ft2;",
      "DROP SERVER s;",
      "DROP SERVER s2;",
      "DROP FOREIGN DATA WRAPPER w;",
    ],
  );
  assert.ok(!/IF EXISTS|CASCADE|WARNING/.test(sql));
});

test("a local child of a dropped foreign table is detached before the foreign drop (2BP01)", () => {
  const lines = generated(
    `${servers} CREATE FOREIGN TABLE ft (a integer) SERVER s; CREATE TABLE c () INHERITS (ft);`,
    servers,
  );
  assert.deepEqual(
    lines.filter((line) => /^(ALTER|DROP)/.test(line)),
    [
      "ALTER TABLE public.c NO INHERIT public.ft;",
      "DROP FOREIGN TABLE public.ft;",
      "DROP TABLE public.c;",
    ],
  );
});

test("columns, constraints, options and the owner change with ALTER FOREIGN TABLE", () => {
  const before = `${servers} CREATE FOREIGN TABLE ft (
      id integer OPTIONS (column_name 'a', keep 'k') NOT NULL, old text,
      CONSTRAINT ft_check CHECK (id > 0)
    ) SERVER s OPTIONS (schema_name 'a', table_name 'b', extra 'x');`;
  const after = `${servers} CREATE FOREIGN TABLE ft (
      id bigint OPTIONS (column_name 'b', added 'y') NOT NULL, extra integer OPTIONS (column_name 'e'),
      CONSTRAINT ft_check CHECK (id > 0), CONSTRAINT ft_extra CHECK (extra > 0)
    ) SERVER s OPTIONS (schema_name 'c', table_name 'b', added 'z');
    ALTER FOREIGN TABLE ft OWNER TO pg_read_all_data;`;
  assert.deepEqual(generated(before, after), [
    "ALTER FOREIGN TABLE public.ft DROP COLUMN old;",
    "ALTER FOREIGN TABLE public.ft ADD extra INTEGER OPTIONS (column_name 'e');",
    "ALTER FOREIGN TABLE public.ft ALTER COLUMN id TYPE BIGINT;",
    "ALTER FOREIGN TABLE public.ft ALTER COLUMN id OPTIONS (DROP keep, SET column_name 'b', ADD added 'y');",
    "ALTER FOREIGN TABLE public.ft OWNER TO pg_read_all_data;",
    "ALTER FOREIGN TABLE public.ft OPTIONS (DROP extra, SET schema_name 'c', ADD added 'z');",
    "ALTER FOREIGN TABLE public.ft ADD CONSTRAINT ft_extra CHECK (extra > 0);",
  ]);
});

test("a retype of a foreign column asks nothing and writes no USING", () => {
  const lines = generated(
    `${servers} CREATE FOREIGN TABLE ft (a bigint) SERVER s;`,
    `${servers} CREATE FOREIGN TABLE ft (a integer) SERVER s;`,
  );
  assert.deepEqual(lines, ["ALTER FOREIGN TABLE public.ft ALTER COLUMN a TYPE INTEGER;"]);
});

test("a server change is a drop and a create that rebuilds the view, trigger and comment", () => {
  const model = (server: string) => `${servers}
    CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
    CREATE FOREIGN TABLE ft (a integer OPTIONS (column_name 'x')) SERVER ${server};
    CREATE TRIGGER g BEFORE INSERT ON ft FOR EACH ROW EXECUTE FUNCTION f();
    COMMENT ON FOREIGN TABLE ft IS 'hi'; CREATE VIEW v AS SELECT a FROM ft;`;
  const lines = generated(model("s"), model("s2"));
  assert.deepEqual(
    lines.filter((line) => !/^\s|^\)/.test(line)),
    [
      "DROP TRIGGER g ON public.ft;",
      "DROP VIEW public.v;",
      "DROP FOREIGN TABLE public.ft;",
      "CREATE FOREIGN TABLE public.ft (",
      "CREATE VIEW public.v AS SELECT a FROM public.ft;",
      "CREATE TRIGGER g BEFORE INSERT ON public.ft FOR EACH ROW EXECUTE FUNCTION public.f();",
      "COMMENT ON FOREIGN TABLE public.ft IS 'hi';",
    ],
  );
  assert.ok(lines.includes(") SERVER s2;"));
});

test("a table that becomes foreign, and the reverse, is recreated; the warning names a table only", () => {
  const model = (first: string, second: string) => `${servers} ${first} ${second}`;
  const sql = (before: string, after: string, resolutions?: Resolutions) => {
    const up = upMigration(modelOf(before), modelOf(after), resolutions);
    assert.ok(typeof up !== "string");
    return Effect.runSync(script(up, modelOf(before), modelOf(after)));
  };
  const toForeign = sql(
    model("CREATE TABLE t (a integer);", ""),
    model("CREATE FOREIGN TABLE t (a integer) SERVER s;", ""),
    { "public.t": { action: "drop" } },
  );
  assert.match(toForeign, /^-- WARNING: Dropping table public\.t removes all its data\.$/m);
  assert.match(toForeign, /^DROP TABLE public\.t;$/m);
  assert.match(toForeign, /^\) SERVER s;$/m);
  const toTable = sql(
    model("CREATE FOREIGN TABLE t (a integer) SERVER s;", ""),
    model("CREATE TABLE t (a integer);", ""),
  );
  assert.doesNotMatch(toTable, /WARNING/);
  assert.match(toTable, /^DROP FOREIGN TABLE public\.t;$/m);
  assert.match(toTable, /^CREATE TABLE public\.t \($/m);
});

test("unchanged foreign tables and models without them write nothing foreign", () => {
  const same = `${servers} CREATE FOREIGN TABLE ft (a integer OPTIONS (b 'c')) SERVER s OPTIONS (d 'e');`;
  assert.deepEqual(generated(same, same), []);
  // The order of the options is not state.
  assert.deepEqual(
    generated(
      `${servers} CREATE FOREIGN TABLE ft (a integer) SERVER s OPTIONS (d 'e', f 'g');`,
      `${servers} CREATE FOREIGN TABLE ft (a integer) SERVER s OPTIONS (f 'g', d 'e');`,
    ),
    [],
  );
  assert.deepEqual(
    generated("CREATE TABLE t (a integer);", "CREATE TABLE t (a integer, b text);").filter((line) =>
      /FOREIGN/.test(line),
    ),
    [],
  );
});

test("a table that becomes foreign is a removed table: asked, guarded, and never renamed to a foreign one (Decision 9.6)", () => {
  const local = `${servers} CREATE TABLE t (a integer);`;
  const foreign = `${servers} CREATE FOREIGN TABLE t (a integer) SERVER s;`;
  const asked = (before: string, after: string) =>
    Effect.runSync(
      prepareMigrationDecisions(modelOf(before), modelOf(after), dialect.typeChange),
    ).decisions.map((item) => ("kind" in item ? item.kind : item.question));
  assert.deepEqual(asked(local, foreign), ['Drop table [null,"public","t"] and its data?']);
  assert.deepEqual(asked(foreign, local), []);
  // A local table removed next to a foreign table added is no rename, and the reverse.
  assert.deepEqual(
    asked(
      `${servers} CREATE TABLE old (a integer);`,
      `${servers} CREATE FOREIGN TABLE nu (a integer) SERVER s;`,
    ),
    ['Drop table [null,"public","old"] and its data?'],
  );
  assert.deepEqual(
    asked(
      `${servers} CREATE FOREIGN TABLE old (a integer) SERVER s;`,
      `${servers} CREATE TABLE nu (a integer);`,
    ),
    [],
  );
  const guarded = Effect.runSync(
    script(
      upMigration(modelOf(local), modelOf(foreign), { "public.t": { action: "drop_if_empty" } }),
      modelOf(local),
      modelOf(foreign),
    ),
  );
  assert.match(guarded, /^LOCK TABLE public\.t IN ACCESS EXCLUSIVE MODE;$/m);
  assert.match(guarded, /drop_if_empty: public\.t contains data/);
  assert.ok(guarded.indexOf("drop_if_empty") < guarded.indexOf("DROP TABLE public.t;"));
  assert.match(guarded, /^\) SERVER s;$/m);
});
