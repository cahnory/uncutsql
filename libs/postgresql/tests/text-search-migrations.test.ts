// `generate` for text search objects (ADR 0073 Decisions 2.5 and 7, PGC-05-6): created after the
// functions, templates, parsers and dictionaries they name, changed in place where PostgreSQL 18
// allows (dictionary options, mappings, owners), otherwise dropped and created with the stored
// expressions that name them; the native runs are the `text-search-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { modelOf, script, upMigration } from "./workflow.ts";

const parser = `CREATE TEXT SEARCH PARSER p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);`;
const template = `CREATE TEXT SEARCH TEMPLATE t (INIT = dsimple_init, LEXIZE = dsimple_lexize);`;
const base = `${parser} ${template}
  CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, Accept = false);
  CREATE TEXT SEARCH CONFIGURATION c (PARSER = p);
  ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR asciiword, word WITH d, simple;`;
const dependents = `CREATE TABLE docs (txt text, v tsvector GENERATED ALWAYS AS (to_tsvector('c', txt)) STORED);
  CREATE INDEX docs_i ON docs USING gin (to_tsvector('c', txt));
  CREATE VIEW vw AS SELECT to_tsvector('c', txt) AS q FROM docs;`;

const generated = (before: string, after: string): string[] => {
  const up = upMigration(modelOf(before), modelOf(after));
  assert.ok(typeof up !== "string");
  return Effect.runSync(script(up, modelOf(before), modelOf(after)))
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line));
};

const textSearch = (lines: readonly string[]) => lines.filter((line) => /TEXT SEARCH/.test(line));

test("objects are created parser and template first, then dictionaries, then configurations", () => {
  const lines = textSearch(generated("", base));
  assert.deepEqual(
    lines.map((line) => line.split(" (")[0]!.replace(/ ADD MAPPING.*/, " MAPPING")),
    [
      "CREATE TEXT SEARCH PARSER public.p",
      "CREATE TEXT SEARCH TEMPLATE public.t",
      "CREATE TEXT SEARCH DICTIONARY public.d",
      "CREATE TEXT SEARCH CONFIGURATION public.c",
      "ALTER TEXT SEARCH CONFIGURATION public.c MAPPING",
    ],
  );
});

test("the objects come before the generated column, index and view that name them", () => {
  const lines = generated(`CREATE TABLE docs (txt text);`, `${base} ${dependents}`);
  const last = lines.findLastIndex((line) => /TEXT SEARCH/.test(line));
  for (const pattern of [/ADD COLUMN v/, /CREATE INDEX/, /CREATE VIEW/]) {
    assert.ok(lines.findIndex((line) => pattern.test(line)) > last, String(pattern));
  }
});

test("objects are dropped in reverse, after the view, index and column that name them", () => {
  const lines = generated(`${base} ${dependents}`, `CREATE TABLE docs (txt text);`);
  const first = lines.findIndex((line) => /DROP TEXT SEARCH/.test(line));
  assert.ok(first > lines.findIndex((line) => line === "DROP VIEW public.vw;"));
  assert.ok(first > lines.findIndex((line) => line === "DROP INDEX public.docs_i;"));
  assert.ok(first > lines.findIndex((line) => /DROP COLUMN v/.test(line)));
  assert.deepEqual(textSearch(lines), [
    "DROP TEXT SEARCH CONFIGURATION public.c;",
    "DROP TEXT SEARCH DICTIONARY public.d;",
    "DROP TEXT SEARCH TEMPLATE public.t;",
    "DROP TEXT SEARCH PARSER public.p;",
  ]);
});

test("a dropped table goes before the text search objects its generated column, index and default name", () => {
  const lines = generated(
    `${base} CREATE TABLE docs (txt text, v tsvector GENERATED ALWAYS AS (to_tsvector('c', txt)) STORED, w regconfig DEFAULT 'c');
  CREATE INDEX docs_i ON docs USING gin (to_tsvector('c', txt));`,
    "",
  );
  const table = lines.findIndex((line) => /^DROP TABLE public\.docs;?$/.test(line));
  assert.notEqual(table, -1);
  assert.ok(table < lines.findIndex((line) => /DROP TEXT SEARCH/.test(line)));
});

test("a dictionary option is set, changed and removed with ALTER TEXT SEARCH DICTIONARY", () => {
  const dictionary = (options: string) =>
    `${template} CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t${options});`;
  assert.deepEqual(
    textSearch(generated(dictionary(", Accept = false"), dictionary(", Accept = true"))),
    ["ALTER TEXT SEARCH DICTIONARY public.d (accept = 'true');"],
  );
  assert.deepEqual(textSearch(generated(dictionary(", Accept = false"), dictionary(""))), [
    "ALTER TEXT SEARCH DICTIONARY public.d (accept);",
  ]);
  assert.deepEqual(textSearch(generated(dictionary(""), dictionary(", Accept = false"))), [
    "ALTER TEXT SEARCH DICTIONARY public.d (accept = 'false');",
  ]);
});

test("mappings are dropped, altered and added in place; the owner is CURRENT_USER when removed", () => {
  const configuration = (mappings: string, owner = "") =>
    `${parser} CREATE TEXT SEARCH CONFIGURATION c (COPY = simple);
     ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR asciiword, word, numword, email, url, host, sfloat, version, hword_numpart, hword_part, hword_asciipart, numhword, asciihword, hword, url_path, file, float, int, uint;
     ${mappings} ${owner}`;
  const before = configuration(
    "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR asciiword, word WITH simple;" +
      " ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR email WITH simple;",
    "ALTER TEXT SEARCH CONFIGURATION c OWNER TO pg_read_all_data;",
  );
  const after = configuration(
    "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR asciiword WITH english_stem;" +
      " ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH simple;" +
      " ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR int WITH simple;",
  );
  assert.deepEqual(textSearch(generated(before, after)), [
    "ALTER TEXT SEARCH CONFIGURATION public.c DROP MAPPING FOR email;",
    "ALTER TEXT SEARCH CONFIGURATION public.c ALTER MAPPING FOR asciiword WITH pg_catalog.english_stem;",
    'ALTER TEXT SEARCH CONFIGURATION public.c ADD MAPPING FOR "int" WITH pg_catalog.simple;',
    "ALTER TEXT SEARCH CONFIGURATION public.c OWNER TO CURRENT_USER;",
  ]);
});

test("a changed template rebuilds its dictionaries and the configurations that map them", () => {
  const lines = textSearch(
    generated(base, base.replace("INIT = dsimple_init, ", "").replace(", Accept = false", "")),
  );
  assert.deepEqual(
    lines.map((line) =>
      line.startsWith("DROP") ? line : line.split(" (")[0]!.replace(/ ADD MAPPING.*/, " MAPPING"),
    ),
    [
      "DROP TEXT SEARCH CONFIGURATION public.c;",
      "DROP TEXT SEARCH DICTIONARY public.d;",
      "DROP TEXT SEARCH TEMPLATE public.t;",
      "CREATE TEXT SEARCH TEMPLATE public.t",
      "CREATE TEXT SEARCH DICTIONARY public.d",
      "CREATE TEXT SEARCH CONFIGURATION public.c",
      "ALTER TEXT SEARCH CONFIGURATION public.c MAPPING",
    ],
  );
});

test("a recreated configuration rebuilds the generated column, index and view that name it", () => {
  const moved = `${base} ${dependents}`
    .replace("PARSER = p", "COPY = simple")
    .replace(
      /ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR asciiword, word WITH d, simple;/,
      "",
    );
  const lines = generated(`${base} ${dependents}`, moved);
  const drop = lines.findIndex((line) => line === "DROP TEXT SEARCH CONFIGURATION public.c;");
  const create = lines.findIndex((line) => line.startsWith("CREATE TEXT SEARCH CONFIGURATION"));
  assert.ok(lines.findIndex((line) => line === "DROP VIEW public.vw;") < drop);
  assert.ok(lines.findIndex((line) => line === "DROP INDEX public.docs_i;") < drop);
  assert.ok(lines.findIndex((line) => line.startsWith("CREATE INDEX docs_i")) > create);
  assert.ok(lines.findIndex((line) => line.startsWith("CREATE VIEW public.vw")) > create);
  assert.ok(
    lines.some(
      (line) =>
        line.startsWith("-- WARNING: Text search configuration public.c is dropped and created") &&
        line.includes("index public.docs_i"),
    ),
  );
});

test("a parser whose function is recreated is refused", () => {
  const withFunction = (argument: string) =>
    `CREATE FUNCTION my_start(${argument} internal, integer) RETURNS internal LANGUAGE c AS '$libdir/x', 'start';
     CREATE TEXT SEARCH PARSER p (START = my_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);`;
  const before = modelOf(withFunction(""));
  const after = modelOf(withFunction("state"));
  const up = upMigration(before, after);
  assert.ok(typeof up !== "string");
  const exit = Effect.runSyncExit(script(up, before, after));
  assert.equal(exit._tag, "Failure");
  assert.match(
    JSON.stringify(exit),
    /UnsupportedFunction.*runs a function this migration recreates/s,
  );
});
