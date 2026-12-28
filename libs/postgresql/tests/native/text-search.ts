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
import { withRoles } from "../declared-roles.ts";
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
  /** The engine's message only starts with `refused` (its detail holds object ids). */
  readonly prefix?: true;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const schemaDocument = document(schema, trivia);

/** The model of `sql`, or its refusals. */
const modelOf = (sql: string): DatabaseSchema => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(withRoles(sql))))),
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
const cfg = "CREATE TEXT SEARCH CONFIGURATION c (PARSER = default)";
const addWord = "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, asciiword WITH simple";
const dictionary = "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple)";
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
  // CREATE TEXT SEARCH CONFIGURATION.
  { sql: cfg },
  { sql: "CREATE TEXT SEARCH CONFIGURATION c (PARSER = pg_catalog.default)" },
  { sql: "CREATE TEXT SEARCH CONFIGURATION c (COPY = english)" },
  { sql: "CREATE SCHEMA s; CREATE TEXT SEARCH CONFIGURATION s.c (COPY = pg_catalog.simple)" },
  { before: `${cfg}; ${addWord}`, sql: "CREATE TEXT SEARCH CONFIGURATION c2 (COPY = c)" },
  { before: parser, sql: "CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)" },
  {
    code: "IncompatibleChange",
    refused: ["42601", "cannot specify both PARSER and COPY options"],
    sql: "CREATE TEXT SEARCH CONFIGURATION c (PARSER = default, COPY = english)",
  },
  {
    code: "UndeclaredTextSearchParser",
    refused: ["42704", 'text search parser "nosuch" does not exist'],
    sql: "CREATE TEXT SEARCH CONFIGURATION c (PARSER = nosuch)",
  },
  {
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "nosuch" does not exist'],
    sql: "CREATE TEXT SEARCH CONFIGURATION c (COPY = nosuch)",
  },
  {
    code: "UndeclaredNamespace",
    ours: "which no earlier CREATE SCHEMA declares",
    refused: ["3F000", 'schema "nosuch" does not exist'],
    sql: "CREATE TEXT SEARCH CONFIGURATION nosuch.c (PARSER = default)",
  },
  {
    before: cfg,
    code: "DuplicateTextSearchConfiguration",
    ours: 'unique constraint "pg_ts_config_cfgname_index"',
    refused: [
      "23505",
      'duplicate key value violates unique constraint "pg_ts_config_cfgname_index". Key (cfgname, cfgnamespace)=(c, 2200) already exists.',
    ],
    sql: cfg,
  },
  // ADD MAPPING: tokens checked against the parser, dictionaries must exist.
  { before: cfg, sql: addWord },
  {
    before: cfg,
    sql: "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, asciiword WITH english_stem, simple",
  },
  {
    before: cfg,
    sql: "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR Word, ASCIIWORD WITH pg_catalog.simple",
  },
  {
    before: cfg,
    sql: "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH simple, simple",
  },
  {
    before: cfg,
    code: "IncompatibleChange",
    refused: ["22023", 'token type "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, nosuch WITH simple",
  },
  {
    before: cfg,
    code: "UndeclaredTextSearchDictionary",
    refused: ["42704", 'text search dictionary "nosuch" does not exist'],
    sql: addWord.replace("simple", "nosuch"),
  },
  {
    before: cfg,
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH CONFIGURATION nosuch ADD MAPPING FOR word WITH simple",
  },
  {
    before: `${cfg}; ${addWord}`,
    code: "IncompatibleChange",
    ours: 'unique constraint "pg_ts_config_map_index"',
    prefix: true,
    refused: [
      "23505",
      'duplicate key value violates unique constraint "pg_ts_config_map_index". Key (mapcfg, maptokentype, mapseqno)=(',
    ],
    sql: addWord,
  },
  // A repeated token type is mapped once.
  { before: cfg, sql: "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, word WITH simple" },
  // Token types of a declared parser: the built-in list for prsd_lextype, as written for another.
  { before: `${parser}; CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)`, sql: addWord },
  {
    before: `${parser}; CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)`,
    code: "IncompatibleChange",
    refused: ["22023", 'token type "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR nosuch WITH simple",
  },
  // ALTER MAPPING, with and without a mapping to replace.
  {
    before: `${cfg}; ${addWord}`,
    sql: "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word WITH english_stem",
  },
  {
    before: cfg,
    sql: "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word WITH english_stem",
  },
  {
    before: `${cfg}; ${addWord}`,
    code: "IncompatibleChange",
    refused: ["22023", 'token type "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR nosuch WITH simple",
  },
  {
    before: `${cfg}; ${addWord}`,
    sql: "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING REPLACE simple WITH english_stem",
  },
  {
    before: `${cfg}; ${addWord}`,
    sql: "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word REPLACE simple WITH english_stem",
  },
  {
    before: `${cfg}; ${addWord}`,
    sql: "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR asciiword REPLACE simple WITH english_stem",
  },
  {
    before: `${cfg}; ${addWord}`,
    code: "UndeclaredTextSearchDictionary",
    refused: ["42704", 'text search dictionary "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING REPLACE nosuch WITH simple",
  },
  {
    before: `${cfg}; ${addWord}`,
    code: "UndeclaredTextSearchDictionary",
    refused: ["42704", 'text search dictionary "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING REPLACE simple WITH nosuch",
  },
  // DROP MAPPING.
  { before: `${cfg}; ${addWord}`, sql: "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR word" },
  {
    before: cfg,
    code: "IncompatibleChange",
    refused: ["42704", 'mapping for token type "word" does not exist'],
    sql: "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR word",
  },
  {
    before: cfg,
    sql: "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING IF EXISTS FOR word, asciiword",
  },
  {
    before: cfg,
    code: "IncompatibleChange",
    refused: ["22023", 'token type "nosuch" does not exist'],
    sql: "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING IF EXISTS FOR nosuch",
  },
  // RENAME TO, SET SCHEMA, OWNER TO, DROP.
  { before: cfg, sql: "ALTER TEXT SEARCH CONFIGURATION c RENAME TO d" },
  {
    before: `${cfg}; CREATE TEXT SEARCH CONFIGURATION d (COPY = c)`,
    code: "DuplicateTextSearchConfiguration",
    refused: ["42710", 'text search configuration "d" already exists in schema "public"'],
    sql: "ALTER TEXT SEARCH CONFIGURATION c RENAME TO d",
  },
  {
    before: `${cfg}; CREATE SCHEMA s`,
    sql: "ALTER TEXT SEARCH CONFIGURATION c SET SCHEMA s; DROP TEXT SEARCH CONFIGURATION s.c",
  },
  { before: cfg, sql: "DROP TEXT SEARCH CONFIGURATION c" },
  { before: cfg, sql: "DROP TEXT SEARCH CONFIGURATION IF EXISTS c, nosuch CASCADE" },
  {
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "nosuch" does not exist'],
    sql: "DROP TEXT SEARCH CONFIGURATION nosuch",
  },
  { sql: "DROP TEXT SEARCH CONFIGURATION IF EXISTS nosuch" },
  // Dependencies: a parser or a dictionary a configuration names, renames that follow.
  {
    before: `${parser}; CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)`,
    code: "DependentObject",
    ours: "text search configuration c depends on text search parser p",
    refused: [
      "2BP01",
      "cannot drop text search parser p because other objects depend on it. text search configuration c depends on text search parser p",
    ],
    sql: "DROP TEXT SEARCH PARSER p",
  },
  {
    before: `${parser}; CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)`,
    sql: "DROP TEXT SEARCH PARSER p CASCADE; DROP TEXT SEARCH CONFIGURATION IF EXISTS c",
  },
  {
    before: `${parser}; CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)`,
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "c" does not exist'],
    sql: "DROP TEXT SEARCH PARSER p CASCADE; DROP TEXT SEARCH CONFIGURATION c",
  },
  {
    before: `${parser}; CREATE TEXT SEARCH CONFIGURATION c (PARSER = p); CREATE SCHEMA s`,
    code: "DependentObject",
    ours: "text search configuration c depends on text search parser s.q",
    refused: [
      "2BP01",
      "cannot drop text search parser s.q because other objects depend on it. text search configuration c depends on text search parser s.q",
    ],
    sql: "ALTER TEXT SEARCH PARSER p SET SCHEMA s; ALTER TEXT SEARCH PARSER s.p RENAME TO q; DROP TEXT SEARCH PARSER s.q",
  },
  {
    before: `${cfg}; ${dictionary}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d`,
    code: "DependentObject",
    ours: "text search configuration c depends on text search dictionary d",
    refused: [
      "2BP01",
      "cannot drop text search dictionary d because other objects depend on it. text search configuration c depends on text search dictionary d",
    ],
    sql: "DROP TEXT SEARCH DICTIONARY d",
  },
  {
    before: `${cfg}; ${dictionary}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d`,
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "c" does not exist'],
    sql: "DROP TEXT SEARCH DICTIONARY d CASCADE; DROP TEXT SEARCH CONFIGURATION c",
  },
  {
    before: `${cfg}; ${dictionary}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d; CREATE SCHEMA s`,
    code: "DependentObject",
    ours: "text search configuration c depends on text search dictionary s.e",
    refused: [
      "2BP01",
      "cannot drop text search dictionary s.e because other objects depend on it. text search configuration c depends on text search dictionary s.e",
    ],
    sql: "ALTER TEXT SEARCH DICTIONARY d SET SCHEMA s; ALTER TEXT SEARCH DICTIONARY s.d RENAME TO e; DROP TEXT SEARCH DICTIONARY s.e",
  },
  {
    before: `${cfg}; ${dictionary}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d; CREATE SCHEMA s`,
    code: "DependentObject",
    ours: "text search configuration c depends on text search dictionary s.d",
    refused: [
      "2BP01",
      "cannot drop text search dictionary s.d because other objects depend on it. text search configuration c depends on text search dictionary s.d",
    ],
    sql: "ALTER TEXT SEARCH DICTIONARY d SET SCHEMA s; DROP TEXT SEARCH DICTIONARY s.d",
  },
  // A template that goes takes its dictionaries, and their configurations.
  {
    before: `${withFunctions}; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t); ${cfg}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d`,
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "c" does not exist'],
    sql: "DROP TEXT SEARCH TEMPLATE t CASCADE; DROP TEXT SEARCH CONFIGURATION c",
  },
  // DROP SCHEMA.
  {
    before: `CREATE SCHEMA s; CREATE TEXT SEARCH CONFIGURATION s.c (COPY = english)`,
    code: "DependentObject",
    ours: "text search configuration s.c depends on schema s",
    refused: [
      "2BP01",
      "cannot drop schema s because other objects depend on it. text search configuration s.c depends on schema s",
    ],
    sql: "DROP SCHEMA s",
  },
  {
    before: `CREATE SCHEMA s; CREATE TEXT SEARCH CONFIGURATION s.c (COPY = english)`,
    sql: "DROP SCHEMA s CASCADE",
  },
  {
    before: `CREATE SCHEMA s; CREATE TEXT SEARCH DICTIONARY s.d (TEMPLATE = simple); ${cfg}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH s.d`,
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "c" does not exist'],
    sql: "DROP SCHEMA s CASCADE; DROP TEXT SEARCH CONFIGURATION c",
  },
  {
    before: `CREATE SCHEMA s; CREATE TEXT SEARCH DICTIONARY s.d (TEMPLATE = simple); CREATE TEXT SEARCH CONFIGURATION s.c (PARSER = default); ALTER TEXT SEARCH CONFIGURATION s.c ADD MAPPING FOR word WITH s.d`,
    code: "DependentObject",
    ours: "text search configuration t.c depends on text search dictionary t.d",
    refused: [
      "2BP01",
      "cannot drop text search dictionary t.d because other objects depend on it. text search configuration t.c depends on text search dictionary t.d",
    ],
    sql: "ALTER SCHEMA s RENAME TO t; DROP TEXT SEARCH DICTIONARY t.d",
  },
  // Built-in configurations: copied, never altered (Decision 14.4).
  // The engine drops a built-in configuration (it is not pinned); Decision 14.4 refuses it.
  {
    code: "DependentObject",
    limitRefuses: true,
    ours: "cannot drop text search configuration english because it is required by the database system",
    sql: "DROP TEXT SEARCH CONFIGURATION english",
  },
  {
    code: "UndeclaredTextSearchConfiguration",
    limitRefuses: true,
    ours: 'text search configuration "english" is built in',
    sql: "ALTER TEXT SEARCH CONFIGURATION english DROP MAPPING FOR email",
  },
  {
    code: "UndeclaredTextSearchConfiguration",
    limitRefuses: true,
    ours: 'text search configuration "english" is built in',
    sql: "ALTER TEXT SEARCH CONFIGURATION english RENAME TO english2",
  },
  // regconfig and regdictionary constants (Decision 7.5): the object must exist, and is a dependency.
  {
    sql: "CREATE VIEW v AS SELECT to_tsvector('english', 'x') AS a, ts_lexize('simple', 'x') AS b",
  },
  { before: cfg, sql: "CREATE VIEW v AS SELECT 'c'::regconfig AS a, regconfig 'public.c' AS b" },
  {
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "nocfg" does not exist'],
    sql: "CREATE VIEW v AS SELECT to_tsvector('nocfg', 'x') AS a",
  },
  {
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "nocfg" does not exist'],
    sql: "CREATE VIEW v AS SELECT 'NoCfg'::regconfig AS a",
  },
  {
    code: "UndeclaredTextSearchDictionary",
    refused: ["42704", 'text search dictionary "nodict" does not exist'],
    sql: "CREATE VIEW v AS SELECT ts_lexize('nodict', 'x') AS a",
  },
  {
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "c" does not exist'],
    sql: "CREATE VIEW v AS SELECT regconfig 'c' AS a",
  },
  {
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "nosuch.c" does not exist'],
    sql: "CREATE VIEW v AS SELECT 'nosuch.c'::regconfig AS a",
  },
  {
    code: "UndeclaredTextSearchConfiguration",
    refused: ["42704", 'text search configuration "nocfg" does not exist'],
    sql: "CREATE TABLE t (a text, g tsvector GENERATED ALWAYS AS (to_tsvector('nocfg', a)) STORED)",
  },
  // The names a constant spells are folded and unquoted as the engine reads them.
  { before: cfg, sql: "CREATE VIEW v AS SELECT '\"c\"'::regconfig AS a, ' C '::regconfig AS b" },
  // DROP of a configuration or dictionary that a stored expression names.
  ...[
    ["view v", "CREATE VIEW v AS SELECT 'c'::regconfig AS a", "view public.v"],
    [
      "generated column",
      "CREATE TABLE t (a text, g tsvector GENERATED ALWAYS AS (to_tsvector('c', a)) STORED)",
      "generated column g of table public.t",
    ],
    [
      "index",
      "CREATE TABLE t (a text); CREATE INDEX i ON t USING gin (to_tsvector('c', a))",
      "index i of table public.t",
    ],
    [
      "default",
      "CREATE TABLE t (a text DEFAULT to_tsvector('c', 'x')::text)",
      "the default of column a of table public.t",
    ],
    [
      "check",
      "CREATE TABLE t (a text, CONSTRAINT k CHECK (to_tsvector('c', a) IS NOT NULL))",
      "check constraint k of table public.t",
    ],
  ].map(([, sql, label]): Case => ({
    before: `${cfg}; ${sql}`,
    code: "DependentObject",
    ours: `${label} depends on text search configuration c`,
    prefix: true,
    refused: [
      "2BP01",
      "cannot drop text search configuration c because other objects depend on it",
    ],
    sql: "DROP TEXT SEARCH CONFIGURATION c",
  })),
  {
    before: `${dictionary}; CREATE VIEW v AS SELECT ts_lexize('d', 'x') AS a`,
    code: "DependentObject",
    ours: "view public.v depends on text search dictionary d",
    prefix: true,
    refused: ["2BP01", "cannot drop text search dictionary d because other objects depend on it"],
    sql: "DROP TEXT SEARCH DICTIONARY d",
  },
  // CASCADE drops them.
  {
    before: `${cfg}; CREATE TABLE t (a text, g tsvector GENERATED ALWAYS AS (to_tsvector('c', a)) STORED); CREATE INDEX i ON t USING gin (to_tsvector('c', a)); CREATE VIEW v AS SELECT 'c'::regconfig AS a`,
    sql: "DROP TEXT SEARCH CONFIGURATION c CASCADE",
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
     UNION ALL
     SELECT 'configuration ' || n.nspname || '.' || c.cfgname || ': ' || pn.nspname || '.' || p.prsname || ' ' || coalesce((
         SELECT string_agg(s.token || '=' || s.dicts, ';' ORDER BY s.id)
           FROM (SELECT m.maptokentype AS id,
                        (SELECT t.alias FROM ts_token_type(c.cfgparser) t WHERE t.tokid = m.maptokentype) AS token,
                        string_agg(dn.nspname || '.' || d.dictname, ',' ORDER BY m.mapseqno) AS dicts
                   FROM pg_ts_config_map m JOIN pg_ts_dict d ON d.oid = m.mapdict
                   JOIN pg_namespace dn ON dn.oid = d.dictnamespace
                  WHERE m.mapcfg = c.oid GROUP BY m.maptokentype) s), '')
       FROM pg_ts_config c JOIN pg_namespace n ON n.oid = c.cfgnamespace
       JOIN pg_ts_parser p ON p.oid = c.cfgparser JOIN pg_namespace pn ON pn.oid = p.prsnamespace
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
      if (item.kind === "configuration") {
        const parserName = item.definition["postgresql:parser"] as {
          readonly name: string;
          readonly schema: string;
        };
        const mappings = (
          (item.definition["postgresql:mappings"] ?? []) as readonly {
            readonly dictionaries: readonly { readonly name: string; readonly schema: string }[];
            readonly token: string;
          }[]
        )
          .map(
            (mapping) =>
              `${mapping.token}=${mapping.dictionaries.map((dictionary) => `${dictionary.schema}.${dictionary.name}`).join(",")}`,
          )
          .join(";");
        return `${head}: ${parserName.schema}.${parserName.name} ${mappings}`;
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
            engine && [
              engine.code,
              item.prefix === true ? engine.text.slice(0, item.refused[1].length) : engine.text,
            ],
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

  native(
    "configurations: the model holds pg_ts_config and pg_ts_config_map after each form",
    async () => {
      const mapping = (sql: string) => `${cfg}; ${sql}`;
      for (const sql of [
        // COPY of built-in and declared configurations: parser and mappings at the statement.
        "CREATE TEXT SEARCH CONFIGURATION c (COPY = english)",
        "CREATE TEXT SEARCH CONFIGURATION c (COPY = pg_catalog.simple)",
        "CREATE TEXT SEARCH CONFIGURATION c (COPY = german); CREATE TEXT SEARCH CONFIGURATION d (COPY = c); ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR email;",
        `${parser}; CREATE TEXT SEARCH CONFIGURATION c (PARSER = p); ${addWord}; CREATE TEXT SEARCH CONFIGURATION d (COPY = c);`,
        // The mapping forms.
        mapping(
          "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, asciiword WITH english_stem, simple",
        ),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR email, url WITH simple`,
        ),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR hword, email WITH english_stem; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR blank WITH simple`,
        ),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word WITH english_stem, simple`,
        ),
        mapping("ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word WITH english_stem"),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING REPLACE simple WITH english_stem`,
        ),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR email WITH simple; ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word, email REPLACE simple WITH german_stem`,
        ),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word REPLACE english_stem WITH simple`,
        ),
        mapping(`${addWord}; ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR word`),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING IF EXISTS FOR word, email`,
        ),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word WITH simple, simple`,
        ),
        mapping(
          "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, word, email WITH simple, english_stem",
        ),
        mapping(
          `${addWord}; ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word, word WITH english_stem`,
        ),
        // Renames and moves follow into the mappings.
        `CREATE SCHEMA s; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); ${cfg}; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d; ALTER TEXT SEARCH DICTIONARY d SET SCHEMA s; ALTER TEXT SEARCH DICTIONARY s.d RENAME TO e; ALTER TEXT SEARCH CONFIGURATION c SET SCHEMA s;`,
        `${parser}; CREATE SCHEMA s; CREATE TEXT SEARCH CONFIGURATION c (PARSER = p); ALTER TEXT SEARCH PARSER p SET SCHEMA s; ALTER TEXT SEARCH PARSER s.p RENAME TO q; ALTER TEXT SEARCH CONFIGURATION c RENAME TO c2;`,
      ]) {
        await sameStored(server, sql);
      }
    },
  );

  native(
    "regconfig constants: CASCADE drops what names the object, a rename is shown",
    async () => {
      const setup = `${cfg}; CREATE TABLE t (a text, g tsvector GENERATED ALWAYS AS (to_tsvector('c', a)) STORED); CREATE INDEX i ON t USING gin (to_tsvector('c', a)); CREATE VIEW v AS SELECT 'c'::regconfig AS a, to_tsvector('c', 'x') AS b`;
      // The generated column, the index and the view after DROP … CASCADE.
      await server.withDatabase(async (client) => {
        await client.query(setup);
        await client.query("DROP TEXT SEARCH CONFIGURATION c CASCADE");
        const left = await client.query(
          "SELECT (SELECT count(*) FROM pg_attribute WHERE attrelid = 't'::regclass AND attname = 'g' AND NOT attisdropped) AS columns, (SELECT count(*) FROM pg_class WHERE relname IN ('i', 'v')) AS others",
        );
        assert.deepEqual(left.rows, [{ columns: "0", others: "0" }]);
        const ours = modelOf(`${setup}; DROP TEXT SEARCH CONFIGURATION c CASCADE`);
        assert.deepEqual(
          (ours.tables ?? []).flatMap((table) =>
            (table.columns ?? []).map((column) => column.name),
          ),
          ["a"],
        );
        assert.deepEqual(ours.tables?.[0]?.indexes ?? [], []);
        assert.deepEqual(ours.views ?? [], []);
      });
      // A rename and a move show in what the engine prints.
      await server.withDatabase(async (client) => {
        await client.query(setup);
        await client.query("CREATE SCHEMA s");
        const shown = async () =>
          (
            await client.query(
              "SELECT pg_get_viewdef('v'::regclass) AS view, pg_get_indexdef('i'::regclass) AS index, (SELECT pg_get_expr(adbin, adrelid) FROM pg_attrdef WHERE adrelid = 't'::regclass) AS generated",
            )
          ).rows[0] as {
            readonly generated: string;
            readonly index: string;
            readonly view: string;
          };
        const first = await shown();
        assert.match(first.view, /'c'::regconfig/);
        assert.match(first.index, /to_tsvector\('c'::regconfig, a\)/);
        assert.match(first.generated, /to_tsvector\('c'::regconfig, a\)/);
        await client.query("ALTER TEXT SEARCH CONFIGURATION c RENAME TO d");
        const renamed = await shown();
        assert.match(renamed.view, /'d'::regconfig/);
        assert.match(renamed.index, /to_tsvector\('d'::regconfig, a\)/);
        assert.match(renamed.generated, /to_tsvector\('d'::regconfig, a\)/);
        await client.query("ALTER TEXT SEARCH CONFIGURATION d SET SCHEMA s");
        const moved = await shown();
        assert.match(moved.view, /'s\.d'::regconfig/);
        assert.match(moved.index, /to_tsvector\('s\.d'::regconfig, a\)/);
        assert.match(moved.generated, /to_tsvector\('s\.d'::regconfig, a\)/);
        // The model rewrites the constants as the engine prints them.
        const ours = modelOf(
          `${setup}; CREATE SCHEMA s; ALTER TEXT SEARCH CONFIGURATION c RENAME TO d; ALTER TEXT SEARCH CONFIGURATION d SET SCHEMA s;`,
        );
        const text = JSON.stringify([ours.views, ours.tables]);
        assert.ok(text.includes('"value":"s.d"') && !text.includes('"value":"c"'), text);
      });
    },
  );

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
