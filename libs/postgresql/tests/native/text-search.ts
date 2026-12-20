// Text search parsers, templates and dictionaries on PostgreSQL 18.7 (ADR 0073 Decisions 7.1, 7.3,
// 7.6 and 14.4, PGC-05-3): `CREATE | ALTER | DROP TEXT SEARCH PARSER | TEMPLATE | DICTIONARY`, the
// function and option checks, the drops that cascade, and the stated limits, each with the engine's
// SQLSTATE and message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import type { Native } from "./expand-contract.ts";
import { values } from "./expand-contract.ts";
import { diagnosticsOf, outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  /** Statements run before `sql`, on the engine and in the model. */
  readonly before?: string;
  /** Our diagnostic code, when we refuse. */
  readonly code?: string;
  /** The engine refuses, and we accept: a stated limit (Decision 7.6). */
  readonly limitAccepts?: true;
  /** The engine accepts, and we refuse: a stated limit (Decision 14.4). */
  readonly limitRefuses?: true;
  /** What our message holds, when it is not the engine's. */
  readonly ours?: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const schemaDocument = document(schema, trivia);

/** The model of `sql`, or its refusals. */
const modelOf = (sql: string): DatabaseSchema => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(sql)))),
  );
  assert.ok(Result.isSuccess(result), `model accepts ${sql}`);
  return result.success;
};

const prs =
  "(START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)";
const parser = `CREATE TEXT SEARCH PARSER p ${prs}`;
const template = "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = dsimple_lexize)";
const initTemplate = "CREATE TEXT SEARCH TEMPLATE t (INIT = dsimple_init, LEXIZE = dsimple_lexize)";
const simple = "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple)";
const parserHint = (key: string) => `unique constraint "${key}"`;
// The engine's own functions of the dict_int extension, under names of our own.
const initFunction = (name: string) =>
  `CREATE FUNCTION ${name}(internal) RETURNS internal LANGUAGE c AS '$libdir/dict_int', 'dintdict_init';`;
const lexizeFunction = (name: string) =>
  `CREATE FUNCTION ${name}(internal, internal, internal, internal) RETURNS internal LANGUAGE c AS '$libdir/dict_int', 'dintdict_lexize';`;
const functions = `${initFunction("i")} ${lexizeFunction("l")}`;
const withFunctions = `${functions} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l)`;

const cases: readonly Case[] = [
  // CREATE TEXT SEARCH PARSER.
  { sql: parser },
  {
    sql: `CREATE TEXT SEARCH PARSER p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype, HEADLINE = prsd_headline)`,
  },
  { sql: `CREATE SCHEMA s; CREATE TEXT SEARCH PARSER s.p ${prs}` },
  { sql: `CREATE TEXT SEARCH PARSER "default" ${prs}` },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "text search parser gettoken method is required"],
    sql: "CREATE TEXT SEARCH PARSER p (START = prsd_start)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "text search parser start method is required"],
    sql: "CREATE TEXT SEARCH PARSER p (GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "text search parser lextypes method is required"],
    sql: "CREATE TEXT SEARCH PARSER p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end)",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(internal, integer) does not exist"],
    sql: "CREATE TEXT SEARCH PARSER p (START = nosuch, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function prsd_end(internal, integer) does not exist"],
    sql: "CREATE TEXT SEARCH PARSER p (START = prsd_end, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function prsd_start(internal) does not exist"],
    sql: "CREATE TEXT SEARCH PARSER p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_start, LEXTYPES = prsd_lextype)",
  },
  {
    code: "UndeclaredNamespace",
    ours: "which no earlier CREATE SCHEMA declares",
    refused: ["3F000", 'schema "nosuch" does not exist'],
    sql: `CREATE TEXT SEARCH PARSER nosuch.p ${prs}`,
  },
  {
    before: parser,
    code: "DuplicateTextSearchParser",
    ours: parserHint("pg_ts_parser_prsname_index"),
    refused: [
      "23505",
      'duplicate key value violates unique constraint "pg_ts_parser_prsname_index". Key (prsname, prsnamespace)=(p, 2200) already exists.',
    ],
    sql: parser,
  },
  // The function result is checked.
  {
    before:
      "CREATE FUNCTION f(internal, integer) RETURNS void LANGUAGE c AS '$libdir/dict_int', 'dintdict_init'",
    code: "IncompatibleChange",
    refused: ["42P17", "function f(internal, integer) should return type internal"],
    sql: "CREATE TEXT SEARCH PARSER p (START = f, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)",
  },
  // CREATE TEXT SEARCH TEMPLATE.
  { sql: template },
  { sql: initTemplate },
  { before: functions, sql: "CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l)" },
  { sql: "CREATE TEXT SEARCH TEMPLATE simple (LEXIZE = dsimple_lexize)" },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "text search template lexize method is required"],
    sql: "CREATE TEXT SEARCH TEMPLATE t (INIT = dsimple_init)",
  },
  {
    code: "UndeclaredFunction",
    refused: [
      "42883",
      "function dsimple_init(internal, internal, internal, internal) does not exist",
    ],
    sql: "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = dsimple_init)",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function dsimple_lexize(internal) does not exist"],
    sql: "CREATE TEXT SEARCH TEMPLATE t (INIT = dsimple_lexize, LEXIZE = dsimple_lexize)",
  },
  {
    before: template,
    code: "DuplicateTextSearchTemplate",
    ours: parserHint("pg_ts_template_tmplname_index"),
    refused: [
      "23505",
      'duplicate key value violates unique constraint "pg_ts_template_tmplname_index". Key (tmplname, tmplnamespace)=(t, 2200) already exists.',
    ],
    sql: template,
  },
  // CREATE TEXT SEARCH DICTIONARY.
  { sql: simple },
  { sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = pg_catalog.simple, Accept = false)" },
  { sql: "CREATE TEXT SEARCH DICTIONARY d (Accept = false, TEMPLATE = simple)" },
  { sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, StopWords = english)" },
  { sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = snowball, Language = english)" },
  { before: withFunctions, sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, MaxLen = 5)" },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "text search template is required"],
    sql: "CREATE TEXT SEARCH DICTIONARY d (Accept = false)",
  },
  {
    code: "UndeclaredTextSearchTemplate",
    refused: ["42704", 'text search template "nosuch" does not exist'],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = nosuch)",
  },
  {
    code: "IncompatibleChange",
    refused: ["22023", 'unrecognized simple dictionary parameter: "foo"'],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, Foo = x)",
  },
  {
    code: "IncompatibleChange",
    refused: ["22023", 'unrecognized simple dictionary parameter: "language"'],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, Language = english)",
  },
  {
    code: "IncompatibleChange",
    refused: ["22023", "missing Language parameter"],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = snowball)",
  },
  {
    code: "IncompatibleChange",
    refused: ["22023", "missing Synonyms parameter"],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = synonym)",
  },
  {
    code: "IncompatibleChange",
    refused: ["22023", "missing DictFile parameter"],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = thesaurus)",
  },
  {
    code: "IncompatibleChange",
    refused: ["22023", "missing AffFile parameter"],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = ispell)",
  },
  {
    before: template,
    code: "IncompatibleChange",
    refused: ["42601", 'text search template "t" does not accept options'],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, Foo = 1)",
  },
  {
    before: simple,
    code: "DuplicateTextSearchDictionary",
    ours: parserHint("pg_ts_dict_dictname_index"),
    refused: [
      "23505",
      'duplicate key value violates unique constraint "pg_ts_dict_dictname_index". Key (dictname, dictnamespace)=(d, 2200) already exists.',
    ],
    sql: simple,
  },
  // The options of a built-in template are checked by name only: values and files are not (Decision 7.6).
  {
    limitAccepts: true,
    refused: ["22023", "multiple Accept parameters"],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, Accept = false, Accept = true)",
  },
  {
    limitAccepts: true,
    refused: ["42601", "accept requires a Boolean value"],
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, Accept = 'maybe')",
  },
  // ALTER TEXT SEARCH DICTIONARY.
  { before: simple, sql: "ALTER TEXT SEARCH DICTIONARY d (Accept = false)" },
  {
    before: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, Accept = false)",
    sql: "ALTER TEXT SEARCH DICTIONARY d (Accept)",
  },
  { before: simple, sql: "ALTER TEXT SEARCH DICTIONARY d (Accept = false, Accept = true)" },
  { before: simple, sql: "ALTER TEXT SEARCH DICTIONARY d (Foo)" },
  {
    before: simple,
    code: "IncompatibleChange",
    refused: ["22023", 'unrecognized simple dictionary parameter: "foo"'],
    sql: "ALTER TEXT SEARCH DICTIONARY d (Foo = false)",
  },
  {
    before: simple,
    code: "IncompatibleChange",
    refused: ["22023", 'unrecognized simple dictionary parameter: "template"'],
    sql: "ALTER TEXT SEARCH DICTIONARY d (TEMPLATE = snowball)",
  },
  {
    before: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = snowball, Language = english)",
    code: "IncompatibleChange",
    refused: ["22023", "missing Language parameter"],
    sql: "ALTER TEXT SEARCH DICTIONARY d (Language)",
  },
  {
    before: `${template}; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t)`,
    code: "IncompatibleChange",
    refused: ["42601", 'text search template "t" does not accept options'],
    sql: "ALTER TEXT SEARCH DICTIONARY d (Foo = 1)",
  },
  {
    code: "UndeclaredTextSearchDictionary",
    refused: ["42704", 'text search dictionary "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH DICTIONARY nosuch (Accept = false)",
  },
  // RENAME TO, SET SCHEMA and OWNER TO.
  { before: parser, sql: "ALTER TEXT SEARCH PARSER p RENAME TO q" },
  { before: template, sql: "ALTER TEXT SEARCH TEMPLATE t RENAME TO q" },
  { before: simple, sql: "ALTER TEXT SEARCH DICTIONARY d RENAME TO q" },
  { before: `${parser}; CREATE SCHEMA s`, sql: "ALTER TEXT SEARCH PARSER p SET SCHEMA s" },
  { before: `${parser}`, sql: "ALTER TEXT SEARCH PARSER p SET SCHEMA public" },
  { before: simple, sql: "ALTER TEXT SEARCH DICTIONARY d OWNER TO CURRENT_USER" },
  {
    before: `${parser}; CREATE TEXT SEARCH PARSER q ${prs}`,
    code: "DuplicateTextSearchParser",
    refused: ["42710", 'text search parser "q" already exists in schema "public"'],
    sql: "ALTER TEXT SEARCH PARSER p RENAME TO q",
  },
  {
    before: simple,
    code: "DuplicateTextSearchDictionary",
    refused: ["42710", 'text search dictionary "d" already exists in schema "public"'],
    sql: "ALTER TEXT SEARCH DICTIONARY d RENAME TO d",
  },
  {
    before: `${parser}; CREATE SCHEMA s; CREATE TEXT SEARCH PARSER s.p ${prs}`,
    code: "DuplicateTextSearchParser",
    refused: ["42710", 'text search parser "p" already exists in schema "s"'],
    sql: "ALTER TEXT SEARCH PARSER p SET SCHEMA s",
  },
  {
    before: parser,
    code: "UndeclaredNamespace",
    ours: "does not exist",
    refused: ["3F000", 'schema "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH PARSER p SET SCHEMA nosuch",
  },
  {
    code: "UndeclaredTextSearchParser",
    refused: ["42704", 'text search parser "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH PARSER nosuch RENAME TO x",
  },
  {
    code: "UndeclaredTextSearchTemplate",
    refused: ["42704", 'text search template "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH TEMPLATE nosuch RENAME TO x",
  },
  // Built-in and extension objects (Decision 14.4): the engine allows a superuser to change them.
  {
    code: "UndeclaredTextSearchDictionary",
    limitRefuses: true,
    ours: "is built in, which no schema file declares",
    sql: "ALTER TEXT SEARCH DICTIONARY simple (Accept = false)",
  },
  {
    code: "UndeclaredTextSearchDictionary",
    limitRefuses: true,
    ours: "is built in, which no schema file declares",
    sql: "ALTER TEXT SEARCH DICTIONARY pg_catalog.simple RENAME TO x",
  },
  {
    code: "UndeclaredTextSearchDictionary",
    limitRefuses: true,
    ours: "is built in, which no schema file declares",
    sql: "ALTER TEXT SEARCH DICTIONARY simple SET SCHEMA public",
  },
  {
    code: "UndeclaredTextSearchDictionary",
    limitRefuses: true,
    ours: "is built in, which no schema file declares",
    sql: "ALTER TEXT SEARCH DICTIONARY simple OWNER TO CURRENT_USER",
  },
  {
    code: "UndeclaredTextSearchTemplate",
    limitRefuses: true,
    ours: "is built in, which no schema file declares",
    sql: "ALTER TEXT SEARCH TEMPLATE simple RENAME TO x",
  },
  {
    code: "UndeclaredTextSearchParser",
    limitRefuses: true,
    ours: "is built in, which no schema file declares",
    sql: 'ALTER TEXT SEARCH PARSER pg_catalog."default" SET SCHEMA public',
  },
  {
    before: "CREATE EXTENSION dict_int",
    code: "UndeclaredTextSearchDictionary",
    limitRefuses: true,
    ours: "is provided by extension dict_int, which no schema file declares",
    sql: "ALTER TEXT SEARCH DICTIONARY intdict (MAXLEN = 5)",
  },
  {
    before: "CREATE EXTENSION dict_int",
    sql: "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = intdict_template, MAXLEN = 5)",
  },
  // DROP TEXT SEARCH.
  { before: parser, sql: "DROP TEXT SEARCH PARSER p" },
  { before: template, sql: "DROP TEXT SEARCH TEMPLATE t" },
  { before: simple, sql: "DROP TEXT SEARCH DICTIONARY d RESTRICT" },
  { sql: "DROP TEXT SEARCH DICTIONARY IF EXISTS nosuch" },
  { sql: "DROP TEXT SEARCH DICTIONARY IF EXISTS nosuch.d" },
  {
    before: `${simple}; CREATE TEXT SEARCH DICTIONARY e (TEMPLATE = simple)`,
    sql: "DROP TEXT SEARCH DICTIONARY d, e",
  },
  { before: simple, sql: "DROP TEXT SEARCH DICTIONARY IF EXISTS d, e" },
  {
    code: "UndeclaredTextSearchDictionary",
    refused: ["42704", 'text search dictionary "nosuch" does not exist'],
    sql: "DROP TEXT SEARCH DICTIONARY nosuch",
  },
  {
    before: simple,
    code: "UndeclaredTextSearchDictionary",
    refused: ["42704", 'text search dictionary "e" does not exist'],
    sql: "DROP TEXT SEARCH DICTIONARY d, e",
  },
  {
    code: "UndeclaredNamespace",
    ours: "does not exist",
    refused: ["3F000", 'schema "nosuch" does not exist'],
    sql: "DROP TEXT SEARCH DICTIONARY nosuch.d",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop text search dictionary simple because it is required by the database system",
    ],
    sql: "DROP TEXT SEARCH DICTIONARY simple",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop text search dictionary simple because it is required by the database system",
    ],
    sql: "DROP TEXT SEARCH DICTIONARY IF EXISTS simple CASCADE",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop text search template simple because it is required by the database system",
    ],
    sql: "DROP TEXT SEARCH TEMPLATE simple",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      'cannot drop text search parser "default" because it is required by the database system',
    ],
    sql: 'DROP TEXT SEARCH PARSER "default"',
  },
  {
    before: "CREATE EXTENSION dict_int",
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop text search dictionary intdict because extension dict_int requires it",
    ],
    sql: "DROP TEXT SEARCH DICTIONARY intdict",
  },
  {
    before: "CREATE EXTENSION dict_int",
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop text search template intdict_template because extension dict_int requires it",
    ],
    sql: "DROP TEXT SEARCH TEMPLATE intdict_template",
  },
  // A template is dropped with RESTRICT or CASCADE; its dictionaries follow its name.
  {
    before: `${withFunctions}; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t)`,
    code: "DependentObject",
    ours: "text search dictionary d depends on text search template t",
    refused: [
      "2BP01",
      "cannot drop text search template t because other objects depend on it. text search dictionary d depends on text search template t",
    ],
    sql: "DROP TEXT SEARCH TEMPLATE t",
  },
  {
    before: `${withFunctions}; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t)`,
    sql: "DROP TEXT SEARCH TEMPLATE t CASCADE; DROP TEXT SEARCH DICTIONARY IF EXISTS d",
  },
  {
    before: `${withFunctions}; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t); CREATE SCHEMA s`,
    code: "DependentObject",
    ours: "text search dictionary d depends on text search template u",
    refused: [
      "2BP01",
      "cannot drop text search template u because other objects depend on it. text search dictionary d depends on text search template u",
    ],
    sql: "ALTER TEXT SEARCH TEMPLATE t RENAME TO u; DROP TEXT SEARCH TEMPLATE u",
  },
  {
    before: `${withFunctions}; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t); CREATE SCHEMA s`,
    sql: "ALTER TEXT SEARCH TEMPLATE t SET SCHEMA s; DROP TEXT SEARCH TEMPLATE s.t CASCADE; DROP TEXT SEARCH DICTIONARY IF EXISTS d",
  },
  {
    before: `CREATE SCHEMA s; ${functions} CREATE TEXT SEARCH TEMPLATE s.t (INIT = i, LEXIZE = l); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = s.t)`,
    code: "DependentObject",
    ours: "text search template s.t depends on schema s",
    refused: [
      "2BP01",
      "cannot drop schema s because other objects depend on it. text search template s.t depends on schema s\ntext search dictionary d depends on text search template s.t",
    ],
    sql: "DROP SCHEMA s",
  },
  {
    before: `CREATE SCHEMA s; ${functions} CREATE TEXT SEARCH TEMPLATE s.t (INIT = i, LEXIZE = l); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = s.t)`,
    sql: "DROP SCHEMA s CASCADE; DROP TEXT SEARCH DICTIONARY IF EXISTS d",
  },
  // DROP EXTENSION of an extension whose template a dictionary uses.
  {
    before:
      "CREATE EXTENSION dict_int; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = intdict_template)",
    code: "DependentObject",
    ours: "text search dictionary public.d depends on text search template intdict_template",
    refused: [
      "2BP01",
      "cannot drop extension dict_int because other objects depend on it. text search dictionary d depends on text search template intdict_template",
    ],
    sql: "DROP EXTENSION dict_int",
  },
  {
    before:
      "CREATE EXTENSION dict_int; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = intdict_template)",
    sql: "DROP EXTENSION dict_int CASCADE; DROP TEXT SEARCH DICTIONARY IF EXISTS d",
  },
  // A function of a parser or a template: RESTRICT, CASCADE, renames and moves.
  {
    before: `${withFunctions}`,
    code: "DependentObject",
    ours: "text search template t depends on function",
    refused: [
      "2BP01",
      "cannot drop function i(internal) because other objects depend on it. text search template t depends on function i(internal)",
    ],
    sql: "DROP FUNCTION i(internal)",
  },
  {
    before: `${withFunctions}; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t)`,
    sql: "DROP FUNCTION i(internal) CASCADE; DROP TEXT SEARCH DICTIONARY IF EXISTS d",
  },
  {
    before: withFunctions,
    sql: "ALTER FUNCTION i(internal) RENAME TO i2; DROP FUNCTION i2(internal) CASCADE",
  },
  {
    before: `${withFunctions}; CREATE SCHEMA s`,
    code: "DependentObject",
    ours: "text search template t depends on function",
    refused: [
      "2BP01",
      "cannot drop function s.l(internal,internal,internal,internal) because other objects depend on it. text search template t depends on function s.l(internal,internal,internal,internal)",
    ],
    sql: "ALTER FUNCTION l(internal, internal, internal, internal) SET SCHEMA s; DROP FUNCTION s.l(internal, internal, internal, internal)",
  },
];

/** The text search objects of the catalog that no extension owns, as `kind schema.name: details`. */
const stored = async (
  client: Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0],
): Promise<readonly string[]> => {
  const rows = await values(
    client,
    `SELECT 'parser ' || n.nspname || '.' || p.prsname || ': ' || (SELECT proname FROM pg_proc WHERE oid = p.prsstart) || ',' || (SELECT proname FROM pg_proc WHERE oid = p.prstoken) || ',' || (SELECT proname FROM pg_proc WHERE oid = p.prsend) || ',' || (SELECT proname FROM pg_proc WHERE oid = p.prslextype) || ',' || coalesce((SELECT proname FROM pg_proc WHERE oid = p.prsheadline), '')
       FROM pg_ts_parser p JOIN pg_namespace n ON n.oid = p.prsnamespace WHERE n.nspname <> 'pg_catalog'
     UNION ALL
     SELECT 'template ' || n.nspname || '.' || t.tmplname || ': ' || coalesce((SELECT proname FROM pg_proc WHERE oid = t.tmplinit), '') || ',' || (SELECT proname FROM pg_proc WHERE oid = t.tmpllexize)
       FROM pg_ts_template t JOIN pg_namespace n ON n.oid = t.tmplnamespace WHERE n.nspname <> 'pg_catalog'
     UNION ALL
     SELECT 'dictionary ' || n.nspname || '.' || d.dictname || ': ' || tn.nspname || '.' || t.tmplname || ' ' || coalesce(d.dictinitoption, '')
       FROM pg_ts_dict d JOIN pg_namespace n ON n.oid = d.dictnamespace
       JOIN pg_ts_template t ON t.oid = d.dicttemplate JOIN pg_namespace tn ON tn.oid = t.tmplnamespace
      WHERE n.nspname <> 'pg_catalog'
     ORDER BY 1`,
  );
  return rows.map((row) => String(row[0]));
};

/** The same, from the model: functions by name, options as the engine stores them. */
const modelled = (database: DatabaseSchema): readonly string[] =>
  (database.textSearch ?? [])
    .map((item) => {
      const head = `${item.kind} ${item.identity.schema}.${item.identity.name}`;
      const name = (key: string) =>
        (item.definition[key] as { readonly name: string } | undefined)?.name ?? "";
      if (item.kind === "parser") {
        return `${head}: ${["start", "gettoken", "end", "lextypes", "headline"].map((key) => name(`postgresql:${key}`)).join(",")}`;
      }
      if (item.kind === "template") {
        return `${head}: ${name("postgresql:init")},${name("postgresql:lexize")}`;
      }
      const template = item.definition["postgresql:template"] as {
        readonly name: string;
        readonly schema: string;
      };
      const options = (
        (item.definition["postgresql:options"] ?? []) as readonly {
          readonly name: string;
          readonly value: unknown;
        }[]
      )
        .map((option) =>
          typeof option.value === "string"
            ? `${option.name} = '${option.value.replaceAll("'", "''")}'`
            : `${option.name} = ${(option.value as { number: string }).number}`,
        )
        .join(", ");
      return `${head}: ${template.schema}.${template.name} ${options}`;
    })
    .toSorted();

const sameStored = async (
  server: NativeServer,
  sql: string,
  expected?: readonly string[],
): Promise<void> => {
  await server.withDatabase(async (client) => {
    await client.query(sql);
    const engine = await stored(client);
    assert.deepEqual(engine, expected ?? modelled(modelOf(sql)).toSorted(), sql);
  });
};

export const textSearchTests = (native: Native, server: NativeServer): void => {
  native("text search: acceptance and messages match the engine", async () => {
    const failures: string[] = [];
    for (const item of cases) {
      try {
        const before = item.before === undefined ? "" : `${item.before};`;
        await server.withDatabase(async (client) => {
          if (before !== "") {
            await client.query(before);
          }
          const engine = await outcome(client, item.sql);
          const ours = diagnosticsOf(`${before}${item.sql}`);
          if (item.limitRefuses === true) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            const [first] = ours.refusals;
            assert.ok(first !== undefined, `model refuses ${item.sql}`);
            assert.equal(first[0], item.code, item.sql);
            assert.ok(first[1]!.includes(item.ours!), `${item.sql}: ${first[1]}`);
            return;
          }
          if (item.limitAccepts === true) {
            assert.deepEqual(
              engine && [engine.code, engine.text],
              item.refused,
              `engine refuses ${item.sql}`,
            );
            assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            return;
          }
          if (item.refused === undefined) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            return;
          }
          assert.deepEqual(
            engine && [engine.code, engine.text],
            item.refused,
            `engine refuses ${item.sql}`,
          );
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${item.sql}`);
          assert.equal(first[0], item.code, item.sql);
          assert.ok(first[1]!.includes(item.ours ?? item.refused[1]), `${item.sql}: ${first[1]}`);
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 6)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("an unknown parameter is refused by the engine and by the parser", async () => {
    for (const [sql, state] of [
      [
        `CREATE TEXT SEARCH PARSER p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype, FOO = x)`,
        "42601",
      ],
      ["CREATE TEXT SEARCH TEMPLATE t (LEXIZE = dsimple_lexize, FOO = x)", "42601"],
    ] as const) {
      await server.withDatabase(async (client) => {
        const engine = await outcome(client, sql);
        assert.equal(engine?.code, state, sql);
        assert.match(engine!.text, /text search (parser|template) parameter "foo" not recognized/);
      });
      assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(sql)))), sql);
    }
    // The engine reads a repeated parameter (the last wins); the grammar is a closed set, each once.
    for (const sql of [
      `CREATE TEXT SEARCH PARSER p (START = prsd_start, START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)`,
      "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = dsimple_lexize, LEXIZE = dsimple_lexize)",
      "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, TEMPLATE = simple)",
    ]) {
      await server.withDatabase(async (client) => {
        assert.equal(await outcome(client, sql), undefined, sql);
      });
      assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(sql)))), sql);
    }
  });

  native("the model holds what the catalog stores", async () => {
    await sameStored(
      server,
      `${parser}; ${initTemplate}; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t);`,
    );
    await sameStored(
      server,
      `${functions} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, maxlen = 5, rejectlong = 'true');`,
    );
    await sameStored(
      server,
      "CREATE TEXT SEARCH DICTIONARY d (Accept = false, TEMPLATE = simple, StopWords = english); ALTER TEXT SEARCH DICTIONARY d (Accept = true);",
    );
    await sameStored(
      server,
      `CREATE TEXT SEARCH PARSER p (HEADLINE = prsd_headline, START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype); CREATE SCHEMA s; ALTER TEXT SEARCH PARSER p SET SCHEMA s; ALTER TEXT SEARCH PARSER s.p RENAME TO q;`,
    );
    await sameStored(
      server,
      `${functions} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t); CREATE SCHEMA s; ALTER TEXT SEARCH TEMPLATE t SET SCHEMA s; ALTER TEXT SEARCH TEMPLATE s.t RENAME TO u; ALTER FUNCTION i(internal) RENAME TO i2;`,
    );
  });
};
