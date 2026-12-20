// ADR 0073 Decisions 7.1, 7.3, 7.6 and 14.4: text search parsers, templates and dictionaries. The
// engine's messages for the same statements are checked in `native/text-search.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const parses = (sql: string) =>
  Result.isSuccess(Effect.runSync(Effect.result(schemaDocument.decode(sql))));

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isFailure(result)
    ? (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message])
    : [];
};

const accepted = (sql: string) => assert.deepEqual(refusals(sql), [], sql);
const refused = (sql: string, code: string, text: string) => {
  const [first, ...rest] = refusals(sql);
  assert.ok(first !== undefined, `${sql} is refused`);
  assert.equal(rest.length, 0, `${sql}: ${JSON.stringify(rest)}`);
  assert.equal(first[0], code, sql);
  assert.ok(first[1].includes(text), `${sql}: ${first[1]}`);
};

const prs =
  "(START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)";
const parser = `CREATE TEXT SEARCH PARSER p ${prs};`;
const template = "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = dsimple_lexize);";
const dictionary = "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, Foo = 'x');";
const initTemplate = `CREATE TEXT SEARCH TEMPLATE t (INIT = dsimple_init, LEXIZE = dsimple_lexize);`;
const lexize = (name: string, schemaName = "") =>
  `CREATE FUNCTION ${schemaName}${name}(internal, internal, internal, internal) RETURNS internal LANGUAGE c AS '$libdir/dict_int', 'dintdict_lexize';`;
const init = (name: string, schemaName = "") =>
  `CREATE FUNCTION ${schemaName}${name}(internal) RETURNS internal LANGUAGE c AS '$libdir/dict_int', 'dintdict_init';`;
const names = (database: DatabaseSchema) =>
  (database.textSearch ?? []).map(
    (item) => `${item.kind} ${item.identity.schema}.${item.identity.name}`,
  );

test("text search statements parse and are written back", () => {
  for (const [sql, written] of [
    [`CREATE TEXT SEARCH PARSER p ${prs}`, undefined],
    [
      "create text search parser s.p (lextypes = f, end = f, gettoken = f, start = f, headline = g.h)",
      "CREATE TEXT SEARCH PARSER s.p (START = f, GETTOKEN = f, END = f, LEXTYPES = f, HEADLINE = g.h)",
    ],
    ["CREATE TEXT SEARCH TEMPLATE t (LEXIZE = l)", undefined],
    [
      "CREATE TEXT SEARCH TEMPLATE s.t (LEXIZE = l, INIT = i)",
      "CREATE TEXT SEARCH TEMPLATE s.t (INIT = i, LEXIZE = l)",
    ],
    ["CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple)", undefined],
    [
      "CREATE TEXT SEARCH DICTIONARY d (StopWords = english, TEMPLATE = s.t, Accept = false, n = -3, q = a.b, m = 'x''y')",
      "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = s.t, stopwords = english, accept = false, n = -3, q = a.b, m = 'x''y')",
    ],
    ["ALTER TEXT SEARCH DICTIONARY d (a = 1, b, c = 'x')", undefined],
    ["ALTER TEXT SEARCH DICTIONARY s.d RENAME TO e", undefined],
    ["ALTER TEXT SEARCH PARSER p RENAME TO q", undefined],
    ["ALTER TEXT SEARCH TEMPLATE t SET SCHEMA s", undefined],
    ["ALTER TEXT SEARCH DICTIONARY d OWNER TO r", undefined],
    ["ALTER TEXT SEARCH DICTIONARY d OWNER TO CURRENT_USER", undefined],
    ["DROP TEXT SEARCH PARSER p", undefined],
    ["DROP TEXT SEARCH TEMPLATE IF EXISTS s.t, u CASCADE", undefined],
    ["DROP TEXT SEARCH DICTIONARY d RESTRICT", "DROP TEXT SEARCH DICTIONARY d"],
  ] as const) {
    assert.equal(format(sql), `${written ?? sql};`, sql);
  }
  assert.deepEqual(
    parse("CREATE TEXT SEARCH DICTIONARY s.d (TEMPLATE = t, a = 1, b = 'x')").at(0),
    {
      _tag: "CreateTextSearchDictionary",
      name: "d",
      options: [
        { name: "a", value: { kind: "number", text: "1" } },
        { name: "b", value: { kind: "string", text: "x" } },
      ],
      schema: "s",
      template: { name: "t" },
    },
  );
});

test("parameter names are a closed set, each at most once", () => {
  for (const bad of [
    "CREATE TEXT SEARCH PARSER p (START = f, GETTOKEN = f, END = f, LEXTYPES = f, FOO = f)",
    "CREATE TEXT SEARCH PARSER p (START = f, START = g, GETTOKEN = f, END = f, LEXTYPES = f)",
    "CREATE TEXT SEARCH PARSER p (START)",
    "CREATE TEXT SEARCH PARSER p ()",
    "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = l, FOO = f)",
    "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = l, LEXIZE = m)",
    "CREATE TEXT SEARCH TEMPLATE t (INIT)",
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, TEMPLATE = u)",
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, a)",
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE)",
    "CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)",
    "ALTER TEXT SEARCH PARSER p OWNER TO r",
    "ALTER TEXT SEARCH TEMPLATE t OWNER TO r",
    "ALTER TEXT SEARCH DICTIONARY d",
    "ALTER TEXT SEARCH DICTIONARY d ()",
    "DROP TEXT SEARCH PARSER",
    "DROP TEXT SEARCH CONFIGURATION c",
  ]) {
    assert.ok(!parses(bad), bad);
  }
});

test("a parser, a template and a dictionary are model entries without defaults", () => {
  const database = model(`${parser} ${initTemplate} ${dictionary}`);
  assert.deepEqual(names(database), [
    "parser public.p",
    "template public.t",
    "dictionary public.d",
  ]);
  assert.deepEqual(database.textSearch?.[0]?.definition, {
    "postgresql:end": { name: "prsd_end", schema: "pg_catalog" },
    "postgresql:gettoken": { name: "prsd_nexttoken", schema: "pg_catalog" },
    "postgresql:lextypes": { name: "prsd_lextype", schema: "pg_catalog" },
    "postgresql:start": { name: "prsd_start", schema: "pg_catalog" },
  });
  assert.deepEqual(database.textSearch?.[1]?.definition, {
    "postgresql:init": { name: "dsimple_init", schema: "pg_catalog" },
    "postgresql:lexize": { name: "dsimple_lexize", schema: "pg_catalog" },
  });
  assert.deepEqual(database.textSearch?.[2]?.definition, {
    "postgresql:options": [{ name: "foo", value: "x" }],
    "postgresql:template": { name: "t", schema: "public" },
  });
  // INIT and HEADLINE are recorded when written; a dictionary without options has none.
  const full = model(
    `${init("i")} ${lexize("l")} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l); CREATE TEXT SEARCH PARSER p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype, HEADLINE = prsd_headline); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = pg_catalog.simple);`,
  );
  assert.deepEqual(full.textSearch?.[0]?.definition["postgresql:headline"], {
    name: "prsd_headline",
    schema: "pg_catalog",
  });
  assert.deepEqual(full.textSearch?.[1]?.definition["postgresql:init"], {
    name: "i",
    schema: "public",
  });
  assert.deepEqual(full.textSearch?.[2]?.definition, {
    "postgresql:template": { name: "simple", schema: "pg_catalog" },
  });
  // A string and a name are one value; a number is recorded apart.
  assert.deepEqual(
    model("CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, StopWords = 'english');")
      .textSearch?.[0]?.definition["postgresql:options"],
    model("CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, StopWords = english);")
      .textSearch?.[0]?.definition["postgresql:options"],
  );
  assert.equal(model(`${parser} DROP TEXT SEARCH PARSER p;`).textSearch, undefined);
  assert.equal(model(init("i")).textSearch, undefined);
});

test("CREATE TEXT SEARCH PARSER and TEMPLATE check the schema, the functions and the names", () => {
  accepted(parser);
  accepted(`${parser} CREATE SCHEMA s; CREATE TEXT SEARCH PARSER s.p ${prs};`);
  refused(
    `CREATE TEXT SEARCH PARSER s.p ${prs};`,
    "UndeclaredNamespace",
    "which no earlier CREATE SCHEMA declares",
  );
  refused(
    "CREATE TEXT SEARCH PARSER p (START = prsd_start);",
    "IncompatibleChange",
    "text search parser gettoken method is required",
  );
  refused(
    "CREATE TEXT SEARCH PARSER p (GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);",
    "IncompatibleChange",
    "text search parser start method is required",
  );
  refused(
    "CREATE TEXT SEARCH PARSER p (START = nosuch, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);",
    "UndeclaredFunction",
    "function nosuch(internal, integer) does not exist",
  );
  refused(
    "CREATE TEXT SEARCH PARSER p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_start, LEXTYPES = prsd_lextype);",
    "UndeclaredFunction",
    "function prsd_start(internal) does not exist",
  );
  refused(
    `CREATE FUNCTION f(internal, integer) RETURNS void LANGUAGE c AS '$libdir/x', 'y'; CREATE TEXT SEARCH PARSER p (START = f, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);`,
    "IncompatibleChange",
    "function f(internal, integer) should return type internal",
  );
  refused(
    `${parser} ${parser}`,
    "DuplicateTextSearchParser",
    'unique constraint "pg_ts_parser_prsname_index"',
  );
  // A parser and a template of one name are two objects; so are two schemas.
  accepted(`${parser} CREATE TEXT SEARCH TEMPLATE p (LEXIZE = dsimple_lexize);`);
  accepted(`${template} ${template.replace("t ", "pg_catalog_t ")}`);
  refused(
    "CREATE TEXT SEARCH TEMPLATE t (INIT = dsimple_init);",
    "IncompatibleChange",
    "text search template lexize method is required",
  );
  refused(
    "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = dsimple_init);",
    "UndeclaredFunction",
    "function dsimple_init(internal, internal, internal, internal) does not exist",
  );
  refused(
    `${template} ${template}`,
    "DuplicateTextSearchTemplate",
    "pg_ts_template_tmplname_index",
  );
  // Declared functions resolve as the built-in ones do.
  accepted(`${init("i")} ${lexize("l")} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l);`);
  accepted(
    `CREATE SCHEMA s; ${init("i", "s.")} ${lexize("l", "s.")} CREATE TEXT SEARCH TEMPLATE t (INIT = s.i, LEXIZE = s.l);`,
  );
});

test("CREATE TEXT SEARCH DICTIONARY resolves the template and checks the options of built-in ones", () => {
  accepted("CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple);");
  accepted("CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = pg_catalog.simple, Accept = false);");
  accepted("CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = snowball, Language = english);");
  accepted(
    `${template} ${dictionary.replace("Foo = 'x'", "TEMPLATE = t")}`.replace(
      "TEMPLATE = t, TEMPLATE = t",
      "TEMPLATE = t",
    ),
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (Accept = false);",
    "IncompatibleChange",
    "text search template is required",
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = nosuch);",
    "UndeclaredTextSearchTemplate",
    'text search template "nosuch" does not exist',
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, Foo = x);",
    "IncompatibleChange",
    'unrecognized simple dictionary parameter: "foo"',
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = snowball);",
    "IncompatibleChange",
    "missing Language parameter",
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = synonym);",
    "IncompatibleChange",
    "missing Synonyms parameter",
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = thesaurus);",
    "IncompatibleChange",
    "missing DictFile parameter",
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = ispell);",
    "IncompatibleChange",
    "missing AffFile parameter",
  );
  // A declared template without INIT accepts no option; with one, the options are not checked.
  refused(
    `${template} ${dictionary}`,
    "IncompatibleChange",
    'text search template "t" does not accept options',
  );
  accepted(
    `${init("i")} ${lexize("l")} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l); ${dictionary}`,
  );
  // A template of a declared extension is not checked either.
  accepted(
    "CREATE EXTENSION dict_int; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = intdict_template, MAXLEN = 5);",
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = intdict_template);",
    "UndeclaredTextSearchTemplate",
    "does not exist",
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple);",
    "DuplicateTextSearchDictionary",
    "pg_ts_dict_dictname_index",
  );
  // An extension the catalog does not list may provide the template: it is recorded as written.
  const recorded = model(
    "CREATE EXTENSION some_unlisted_ext; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = whatever, a = 1);",
  );
  assert.deepEqual(recorded.textSearch?.[0]?.definition["postgresql:template"], {
    name: "whatever",
    schema: "public",
  });
});

test("ALTER TEXT SEARCH DICTIONARY applies the options in order and checks the result", () => {
  const base = "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple, Accept = false);";
  const options = (sql: string) => model(sql).textSearch?.[0]?.definition["postgresql:options"];
  assert.deepEqual(
    options(`${base} ALTER TEXT SEARCH DICTIONARY d (Accept = true, StopWords = english);`),
    [
      { name: "accept", value: "true" },
      { name: "stopwords", value: "english" },
    ],
  );
  // Without a value, the option goes; the last of one name wins.
  assert.equal(options(`${base} ALTER TEXT SEARCH DICTIONARY d (Accept);`), undefined);
  assert.deepEqual(options(`${base} ALTER TEXT SEARCH DICTIONARY d (Accept = a, Accept = b);`), [
    { name: "accept", value: "b" },
  ]);
  refused(
    `${base} ALTER TEXT SEARCH DICTIONARY d (Foo = 1);`,
    "IncompatibleChange",
    'unrecognized simple dictionary parameter: "foo"',
  );
  refused(
    `${base} ALTER TEXT SEARCH DICTIONARY d (TEMPLATE = snowball);`,
    "IncompatibleChange",
    'unrecognized simple dictionary parameter: "template"',
  );
  refused(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = snowball, Language = english); ALTER TEXT SEARCH DICTIONARY d (Language);",
    "IncompatibleChange",
    "missing Language parameter",
  );
  refused(
    "ALTER TEXT SEARCH DICTIONARY nosuch (Accept = false);",
    "UndeclaredTextSearchDictionary",
    'text search dictionary "nosuch" does not exist',
  );
  // The owner stays.
  assert.equal(
    model(
      `${base} ALTER TEXT SEARCH DICTIONARY d OWNER TO r; ALTER TEXT SEARCH DICTIONARY d (Accept = true);`,
    ).textSearch?.[0]?.definition["postgresql:owner"],
    "r",
  );
});

test("RENAME TO, SET SCHEMA and OWNER TO follow PostgreSQL", () => {
  const two = `${parser} CREATE TEXT SEARCH PARSER q ${prs};`;
  assert.deepEqual(names(model(`${parser} ALTER TEXT SEARCH PARSER p RENAME TO r;`)), [
    "parser public.r",
  ]);
  refused(
    `${two} ALTER TEXT SEARCH PARSER p RENAME TO q;`,
    "DuplicateTextSearchParser",
    'text search parser "q" already exists in schema "public"',
  );
  refused(
    `${parser} ALTER TEXT SEARCH PARSER p RENAME TO p;`,
    "DuplicateTextSearchParser",
    "already exists",
  );
  assert.deepEqual(
    names(model(`${parser} CREATE SCHEMA s; ALTER TEXT SEARCH PARSER p SET SCHEMA s;`)),
    ["parser s.p"],
  );
  accepted(`${parser} ALTER TEXT SEARCH PARSER p SET SCHEMA public;`);
  refused(
    `${parser} ALTER TEXT SEARCH PARSER p SET SCHEMA nosuch;`,
    "UndeclaredNamespace",
    "does not exist",
  );
  refused(
    `${parser} CREATE SCHEMA s; CREATE TEXT SEARCH PARSER s.p ${prs}; ALTER TEXT SEARCH PARSER p SET SCHEMA s;`,
    "DuplicateTextSearchParser",
    'already exists in schema "s"',
  );
  refused(
    "ALTER TEXT SEARCH TEMPLATE nosuch RENAME TO x;",
    "UndeclaredTextSearchTemplate",
    "does not exist",
  );
  refused(
    "ALTER TEXT SEARCH PARSER nosuch SET SCHEMA public;",
    "UndeclaredTextSearchParser",
    "does not exist",
  );
  // OWNER TO is for dictionaries; the running-role words clear it.
  const owned = (role: string) =>
    model(
      `CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); ALTER TEXT SEARCH DICTIONARY d OWNER TO ${role};`,
    ).textSearch?.[0]?.definition;
  assert.equal(owned("r")?.["postgresql:owner"], "r");
  assert.equal(owned("CURRENT_USER")?.["postgresql:owner"], undefined);
});

test("built-in and extension objects are no objects of a schema file (Decision 14.4)", () => {
  refused(
    "ALTER TEXT SEARCH DICTIONARY simple (Accept = false);",
    "UndeclaredTextSearchDictionary",
    "is built in, which no schema file declares",
  );
  refused(
    "ALTER TEXT SEARCH DICTIONARY pg_catalog.english_stem RENAME TO x;",
    "UndeclaredTextSearchDictionary",
    "is built in",
  );
  refused(
    "ALTER TEXT SEARCH DICTIONARY simple SET SCHEMA public;",
    "UndeclaredTextSearchDictionary",
    "is built in",
  );
  refused(
    "ALTER TEXT SEARCH DICTIONARY simple OWNER TO r;",
    "UndeclaredTextSearchDictionary",
    "is built in",
  );
  refused(
    "ALTER TEXT SEARCH TEMPLATE simple RENAME TO x;",
    "UndeclaredTextSearchTemplate",
    "is built in",
  );
  refused(
    'ALTER TEXT SEARCH PARSER "default" SET SCHEMA public;',
    "UndeclaredTextSearchParser",
    "is built in",
  );
  refused(
    "CREATE EXTENSION dict_int; ALTER TEXT SEARCH DICTIONARY intdict (MAXLEN = 5);",
    "UndeclaredTextSearchDictionary",
    "is provided by extension dict_int, which no schema file declares",
  );
  refused(
    "DROP TEXT SEARCH DICTIONARY simple;",
    "DependentObject",
    "cannot drop text search dictionary simple because it is required by the database system",
  );
  refused(
    "DROP TEXT SEARCH DICTIONARY IF EXISTS simple CASCADE;",
    "DependentObject",
    "because it is required by the database system",
  );
  refused(
    "DROP TEXT SEARCH TEMPLATE simple;",
    "DependentObject",
    "cannot drop text search template simple because it is required by the database system",
  );
  refused(
    'DROP TEXT SEARCH PARSER "default";',
    "DependentObject",
    'cannot drop text search parser "default" because it is required by the database system',
  );
  refused(
    "CREATE EXTENSION dict_int; DROP TEXT SEARCH TEMPLATE intdict_template;",
    "DependentObject",
    "cannot drop text search template intdict_template because extension dict_int requires it",
  );
  // A name that resolves nowhere is recorded as written while an unlisted extension is declared.
  accepted(
    "CREATE EXTENSION some_unlisted_ext; ALTER TEXT SEARCH DICTIONARY other (a = 1); DROP TEXT SEARCH PARSER other;",
  );
});

test("DROP TEXT SEARCH checks the names, IF EXISTS and the lists", () => {
  assert.equal(model(`${parser} DROP TEXT SEARCH PARSER p;`).textSearch, undefined);
  accepted("DROP TEXT SEARCH DICTIONARY IF EXISTS nosuch;");
  accepted("DROP TEXT SEARCH DICTIONARY IF EXISTS nosuch.d;");
  refused(
    "DROP TEXT SEARCH DICTIONARY nosuch;",
    "UndeclaredTextSearchDictionary",
    'text search dictionary "nosuch" does not exist',
  );
  refused("DROP TEXT SEARCH DICTIONARY nosuch.d;", "UndeclaredNamespace", "does not exist");
  const two =
    "CREATE TEXT SEARCH DICTIONARY a (TEMPLATE = simple); CREATE TEXT SEARCH DICTIONARY b (TEMPLATE = simple);";
  assert.equal(model(`${two} DROP TEXT SEARCH DICTIONARY a, b;`).textSearch, undefined);
  // All or none: a missing name keeps the first one.
  const [first] = refusals(`${two} DROP TEXT SEARCH DICTIONARY a, c;`);
  assert.equal(first?.[0], "UndeclaredTextSearchDictionary");
  assert.deepEqual(names(model(`${two} DROP TEXT SEARCH DICTIONARY IF EXISTS a, c;`)), [
    "dictionary public.b",
  ]);
  accepted(`${two} DROP TEXT SEARCH DICTIONARY a RESTRICT;`);
});

test("a template is dropped with RESTRICT or CASCADE, and its dictionaries follow its name", () => {
  const withTemplate = `${init("i")} ${lexize("l")} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, a = 1);`;
  refused(
    `${withTemplate} DROP TEXT SEARCH TEMPLATE t;`,
    "DependentObject",
    "text search dictionary d depends on text search template t",
  );
  refused(
    `${withTemplate} DROP TEXT SEARCH TEMPLATE t RESTRICT;`,
    "DependentObject",
    "cannot drop text search template t because other objects depend on it",
  );
  assert.equal(model(`${withTemplate} DROP TEXT SEARCH TEMPLATE t CASCADE;`).textSearch, undefined);
  assert.equal(
    model(`${withTemplate} DROP TEXT SEARCH DICTIONARY d; DROP TEXT SEARCH TEMPLATE t;`).textSearch
      ?.length,
    undefined,
  );
  // A rename or a move is followed by the dictionary.
  const renamed = model(
    `${withTemplate} CREATE SCHEMA s; ALTER TEXT SEARCH TEMPLATE t RENAME TO u; ALTER TEXT SEARCH TEMPLATE u SET SCHEMA s;`,
  );
  assert.deepEqual(
    renamed.textSearch?.find((item) => item.kind === "dictionary")?.definition[
      "postgresql:template"
    ],
    { name: "u", schema: "s" },
  );
  refused(
    `${withTemplate} ALTER TEXT SEARCH TEMPLATE t RENAME TO u; DROP TEXT SEARCH TEMPLATE u;`,
    "DependentObject",
    "text search dictionary d depends on text search template u",
  );
  // DROP SCHEMA of the template's schema.
  const inSchema = `CREATE SCHEMA s; ${init("i")} ${lexize("l")} CREATE TEXT SEARCH TEMPLATE s.t (INIT = i, LEXIZE = l); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = s.t);`;
  refused(
    `${inSchema} DROP SCHEMA s;`,
    "DependentObject",
    "text search template s.t depends on schema s",
  );
  assert.equal(model(`${inSchema} DROP SCHEMA s CASCADE;`).textSearch, undefined);
});

test("a function of a parser or template is a dependency, and a rename follows it", () => {
  const withFunctions = `${init("i")} ${lexize("l")} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l);`;
  refused(
    `${withFunctions} DROP FUNCTION i(internal);`,
    "DependentObject",
    "text search template t depends on function",
  );
  refused(
    `${withFunctions} DROP FUNCTION l(internal, internal, internal, internal);`,
    "DependentObject",
    "text search template t depends on function",
  );
  // CASCADE drops the template, and the dictionaries of the template.
  const dependent = `${withFunctions} CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t);`;
  assert.equal(model(`${dependent} DROP FUNCTION i(internal) CASCADE;`).textSearch, undefined);
  // The overloads of another signature are no dependency.
  accepted(
    `${withFunctions} CREATE FUNCTION i(internal, internal) RETURNS internal LANGUAGE c AS '$libdir/dict_int', 'dintdict_init'; DROP FUNCTION i(internal, internal);`,
  );
  // A renamed or moved function stays the template's function.
  const renamed = model(
    `${withFunctions} CREATE SCHEMA s; ALTER FUNCTION i(internal) RENAME TO i2; ALTER FUNCTION l(internal, internal, internal, internal) SET SCHEMA s;`,
  );
  assert.deepEqual(renamed.textSearch?.[0]?.definition, {
    "postgresql:init": { name: "i2", schema: "public" },
    "postgresql:lexize": { name: "l", schema: "s" },
  });
  refused(
    `${withFunctions} ALTER FUNCTION i(internal) RENAME TO i2; DROP FUNCTION i2(internal);`,
    "DependentObject",
    "text search template t depends on function",
  );
  // A parser likewise.
  const p = `CREATE FUNCTION start2(internal, integer) RETURNS internal LANGUAGE c AS '$libdir/x', 'y'; CREATE TEXT SEARCH PARSER p (START = start2, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);`;
  refused(
    `${p} DROP FUNCTION start2(internal, integer);`,
    "DependentObject",
    "text search parser p depends on function",
  );
  assert.equal(
    model(`${p} DROP FUNCTION start2(internal, integer) CASCADE;`).textSearch,
    undefined,
  );
});

test("DROP EXTENSION refuses an extension whose template a dictionary uses, or drops the dictionary", () => {
  const sql =
    "CREATE EXTENSION dict_int; CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = intdict_template);";
  refused(
    `${sql} DROP EXTENSION dict_int;`,
    "DependentObject",
    "text search dictionary public.d depends on text search template intdict_template",
  );
  assert.equal(model(`${sql} DROP EXTENSION dict_int CASCADE;`).textSearch, undefined);
  accepted("CREATE EXTENSION dict_int; DROP EXTENSION dict_int;");
});

test("a model that holds text search objects is written and replays to itself", () => {
  const sql = `${init("i")} ${lexize("l")} ${parser} CREATE TEXT SEARCH TEMPLATE t (INIT = i, LEXIZE = l); CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, a = 1, b = 'x', c = -2); CREATE TEXT SEARCH DICTIONARY e (TEMPLATE = simple, StopWords = english); ALTER TEXT SEARCH DICTIONARY e OWNER TO r;`;
  const original = model(sql);
  const written = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(original))));
  const tags = written.map((statement) => statement._tag);
  assert.ok(tags.indexOf("CreateTextSearchTemplate") > tags.indexOf("CreateFunction"));
  assert.ok(tags.indexOf("CreateTextSearchDictionary") > tags.indexOf("CreateTextSearchTemplate"));
  assert.ok(tags.includes("AlterTextSearchOwner"));
  const replayed = Effect.runSync(toDatabaseSchema(written));
  assert.deepEqual(replayed.textSearch, original.textSearch);
  // A model that is not ours is refused, not dropped.
  const bad = JSON.parse(JSON.stringify(original)) as DatabaseSchema;
  const broken = {
    ...bad,
    textSearch: [{ ...bad.textSearch![0]!, definition: { "postgresql:start": 3 } }],
  };
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema(broken)))));
});

test("schema dependencies: a text search object needs its schema, and declares its name", () => {
  const dependencies = (sql: string) =>
    dialect.schemaDependencies!(Effect.runSync(dialect.parse(sql)));
  const needs = (sql: string) =>
    dependencies(sql).needs.map((item) => [item.key.kind, item.key.key]);
  assert.deepEqual(
    needs("CREATE TEXT SEARCH PARSER p (START = f, GETTOKEN = f, END = f, LEXTYPES = f);"),
    [],
  );
  assert.deepEqual(needs("CREATE TEXT SEARCH DICTIONARY s.d (TEMPLATE = t);"), [["schema", "s"]]);
  assert.deepEqual(needs("ALTER TEXT SEARCH TEMPLATE s.t RENAME TO u;"), [["schema", "s"]]);
  assert.deepEqual(needs("ALTER TEXT SEARCH TEMPLATE t SET SCHEMA s;"), [["schema", "s"]]);
  assert.deepEqual(needs("DROP TEXT SEARCH DICTIONARY s.d, t.e;"), [
    ["schema", "s"],
    ["schema", "t"],
  ]);
  assert.deepEqual(
    dependencies("CREATE TEXT SEARCH TEMPLATE t (LEXIZE = l);").declares.map((item) => item.kind),
    ["textSearchTemplate"],
  );
});
