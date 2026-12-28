// ADR 0073 Decisions 7.1, 7.3, 7.6 and 14.4: text search parsers, templates and dictionaries. The
// engine's messages for the same statements are checked in `native/text-search.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema =>
  Effect.runSync(toDatabaseSchema(parse(withRoles(sql))));
const parses = (sql: string) =>
  Result.isSuccess(Effect.runSync(Effect.result(schemaDocument.decode(sql))));

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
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
    "ALTER TEXT SEARCH PARSER p OWNER TO r",
    "ALTER TEXT SEARCH TEMPLATE t OWNER TO r",
    "ALTER TEXT SEARCH DICTIONARY d",
    "ALTER TEXT SEARCH DICTIONARY d ()",
    "DROP TEXT SEARCH PARSER",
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

// Configurations and mappings (ADR 0073 Decisions 7.1, 7.2 and 14.4). The engine's messages for the same
// statements are checked in `native/text-search.ts`.
const cfg = "CREATE TEXT SEARCH CONFIGURATION c (PARSER = default);";
const key = (schemaName: string, name: string) => JSON.stringify([null, schemaName, name]);
const withFunctions = `${init("i")} ${lexize("l")} ${initTemplate}`;
const mappingsOf = (sql: string) =>
  (mappingOf(sql)?.["postgresql:mappings"] ?? []) as unknown as readonly {
    dictionaries: readonly { name: string }[];
    token: string;
  }[];
const mappingOf = (sql: string) =>
  (model(sql).textSearch ?? []).find((item) => item.kind === "configuration")?.definition;

test("configuration statements parse and are written back", () => {
  for (const [sql, written] of [
    [
      "CREATE TEXT SEARCH CONFIGURATION c (PARSER = default)",
      'CREATE TEXT SEARCH CONFIGURATION c (PARSER = "default")',
    ],
    [
      "CREATE TEXT SEARCH CONFIGURATION s.c (PARSER = pg_catalog.default)",
      'CREATE TEXT SEARCH CONFIGURATION s.c (PARSER = pg_catalog."default")',
    ],
    ["CREATE TEXT SEARCH CONFIGURATION c (COPY = english)", undefined],
    [
      "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, asciiword WITH english_stem, simple",
      undefined,
    ],
    [
      "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR Word WITH s.d",
      "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word WITH s.d",
    ],
    ["ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING REPLACE simple WITH english_stem", undefined],
    [
      "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word, email REPLACE simple WITH english_stem",
      undefined,
    ],
    ["ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR word", undefined],
    ["ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING IF EXISTS FOR word, email", undefined],
    ["ALTER TEXT SEARCH CONFIGURATION c RENAME TO d", undefined],
    ["ALTER TEXT SEARCH CONFIGURATION c OWNER TO r", undefined],
    ["ALTER TEXT SEARCH CONFIGURATION s.c SET SCHEMA t", undefined],
    ["DROP TEXT SEARCH CONFIGURATION IF EXISTS c, s.d CASCADE", undefined],
    ["DROP TEXT SEARCH CONFIGURATION c RESTRICT", "DROP TEXT SEARCH CONFIGURATION c"],
  ] as const) {
    assert.equal(format(sql), `${written ?? sql};`, sql);
  }
  assert.deepEqual(
    parse("ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING IF EXISTS FOR word").at(0),
    {
      _tag: "AlterTextSearchMapping",
      action: "drop",
      ifExists: true,
      name: "c",
      tokens: ["word"],
    },
  );
  for (const bad of [
    "CREATE TEXT SEARCH CONFIGURATION c ()",
    "CREATE TEXT SEARCH CONFIGURATION c (FOO = p)",
    "CREATE TEXT SEARCH CONFIGURATION c (PARSER = p, PARSER = q)",
    "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word",
    "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING WITH simple",
    "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING WITH simple",
    "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING",
    "ALTER TEXT SEARCH CONFIGURATION c",
  ]) {
    assert.ok(!parses(bad), bad);
  }
});

test("a configuration is a model entry: parser, mappings by token id, owner", () => {
  assert.deepEqual(mappingOf(`${cfg} ALTER TEXT SEARCH CONFIGURATION c OWNER TO r;`), {
    "postgresql:owner": "r",
    "postgresql:parser": { name: "default", schema: "pg_catalog" },
  });
  // Tokens are in token-id order whatever the order written; the dictionaries keep their sequence.
  assert.deepEqual(
    mappingOf(
      `${cfg} ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR email WITH simple; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, asciiword WITH english_stem, simple;`,
    )?.["postgresql:mappings"],
    [
      {
        dictionaries: [
          { name: "english_stem", schema: "pg_catalog" },
          { name: "simple", schema: "pg_catalog" },
        ],
        token: "asciiword",
      },
      {
        dictionaries: [
          { name: "english_stem", schema: "pg_catalog" },
          { name: "simple", schema: "pg_catalog" },
        ],
        token: "word",
      },
      { dictionaries: [{ name: "simple", schema: "pg_catalog" }], token: "email" },
    ],
  );
  // A declared dictionary is recorded in its schema, a parser too; a repeated token is mapped once.
  const declared = mappingOf(
    `${parser} CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); CREATE TEXT SEARCH CONFIGURATION c (PARSER = p); ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, word WITH d;`,
  );
  assert.deepEqual(declared?.["postgresql:parser"], { name: "p", schema: "public" });
  assert.deepEqual(declared?.["postgresql:mappings"], [
    { dictionaries: [{ name: "d", schema: "public" }], token: "word" },
  ]);
});

test("COPY copies the parser and the mappings of the source at the statement", () => {
  const english = mappingOf("CREATE TEXT SEARCH CONFIGURATION c (COPY = english);");
  assert.deepEqual(english?.["postgresql:parser"], { name: "default", schema: "pg_catalog" });
  const mappings = english?.["postgresql:mappings"] as readonly { token: string }[];
  assert.equal(mappings[0]?.token, "asciiword");
  assert.ok(mappings.some((item) => item.token === "email"));
  // The copy of a declared configuration holds the mappings of that moment only.
  const copied = (
    model(
      `${cfg} ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH simple; CREATE TEXT SEARCH CONFIGURATION d (COPY = c); ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR email WITH simple;`,
    ).textSearch ?? []
  ).find((item) => item.identity.name === "d");
  assert.deepEqual(copied?.definition["postgresql:mappings"], [
    { dictionaries: [{ name: "simple", schema: "pg_catalog" }], token: "word" },
  ]);
  refused(
    "CREATE TEXT SEARCH CONFIGURATION c (PARSER = default, COPY = english);",
    "IncompatibleChange",
    "cannot specify both PARSER and COPY options",
  );
});

test("CREATE TEXT SEARCH CONFIGURATION resolves the parser and the source", () => {
  accepted(cfg);
  accepted(`${parser} CREATE TEXT SEARCH CONFIGURATION c (PARSER = p);`);
  accepted(`${cfg} CREATE TEXT SEARCH CONFIGURATION d (COPY = c);`);
  refused(
    "CREATE TEXT SEARCH CONFIGURATION c (PARSER = nosuch);",
    "UndeclaredTextSearchParser",
    'text search parser "nosuch" does not exist',
  );
  refused(
    "CREATE TEXT SEARCH CONFIGURATION c (COPY = nosuch);",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nosuch" does not exist',
  );
  refused(
    "CREATE TEXT SEARCH CONFIGURATION s.c (PARSER = default);",
    "UndeclaredNamespace",
    "which no earlier CREATE SCHEMA declares",
  );
  refused(
    `${cfg} ${cfg}`,
    "DuplicateTextSearchConfiguration",
    'unique constraint "pg_ts_config_cfgname_index"',
  );
});

test("mappings check the token types, the dictionaries and the mapped tokens", () => {
  const add = (tokens: string, dictionaries = "simple") =>
    `ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR ${tokens} WITH ${dictionaries};`;
  accepted(`${cfg} ${add("word, asciiword", "english_stem, simple")}`);
  refused(
    `${cfg} ${add("word, nosuch")}`,
    "IncompatibleChange",
    'token type "nosuch" does not exist',
  );
  refused(
    `${cfg} ${add("word", "nosuch")}`,
    "UndeclaredTextSearchDictionary",
    'text search dictionary "nosuch" does not exist',
  );
  refused(
    `${cfg} ${add("word")} ${add("word, email")}`,
    "IncompatibleChange",
    'unique constraint "pg_ts_config_map_index"',
  );
  refused(
    `ALTER TEXT SEARCH CONFIGURATION nosuch ADD MAPPING FOR word WITH simple;`,
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nosuch" does not exist',
  );
  // ALTER MAPPING replaces the mapping of a token, mapped or not; the token must exist.
  assert.deepEqual(
    mappingOf(
      `${cfg} ${add("word")} ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word, email WITH english_stem;`,
    )?.["postgresql:mappings"],
    [
      { dictionaries: [{ name: "english_stem", schema: "pg_catalog" }], token: "word" },
      { dictionaries: [{ name: "english_stem", schema: "pg_catalog" }], token: "email" },
    ],
  );
  refused(
    `${cfg} ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR nosuch WITH simple;`,
    "IncompatibleChange",
    'token type "nosuch" does not exist',
  );
  // REPLACE swaps one dictionary for another, for the listed tokens or for all.
  const replaced = (sql: string) =>
    mappingsOf(`${cfg} ${add("word, email", "simple, english_stem")} ${sql}`).map((item) =>
      item.dictionaries.map((dictionary) => dictionary.name).join("+"),
    );
  assert.deepEqual(
    replaced("ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING REPLACE simple WITH german_stem;"),
    ["german_stem+english_stem", "german_stem+english_stem"],
  );
  assert.deepEqual(
    replaced(
      "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR email REPLACE simple WITH german_stem;",
    ),
    ["simple+english_stem", "german_stem+english_stem"],
  );
  refused(
    `${cfg} ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING REPLACE simple WITH nosuch;`,
    "UndeclaredTextSearchDictionary",
    'text search dictionary "nosuch" does not exist',
  );
  // DROP MAPPING.
  assert.equal(
    mappingOf(`${cfg} ${add("word")} ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR word;`)?.[
      "postgresql:mappings"
    ],
    undefined,
  );
  refused(
    `${cfg} ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR word;`,
    "IncompatibleChange",
    'mapping for token type "word" does not exist',
  );
  accepted(`${cfg} ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING IF EXISTS FOR word;`);
  refused(
    `${cfg} ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING IF EXISTS FOR nosuch;`,
    "IncompatibleChange",
    'token type "nosuch" does not exist',
  );
});

test("token types: the built-in list for default and prsd_lextype, as written for another parser", () => {
  accepted(
    `${parser} CREATE TEXT SEARCH CONFIGURATION c (PARSER = p); ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH simple;`,
  );
  refused(
    `${parser} CREATE TEXT SEARCH CONFIGURATION c (PARSER = p); ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR nosuch WITH simple;`,
    "IncompatibleChange",
    'token type "nosuch" does not exist',
  );
  // Another LEXTYPES function: the engine would run it, so the names are recorded as written.
  const other = `CREATE FUNCTION lt(internal) RETURNS internal LANGUAGE c AS '$libdir/x', 'y'; CREATE TEXT SEARCH PARSER q (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = lt); CREATE TEXT SEARCH CONFIGURATION c (PARSER = q);`;
  const add = "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR zeta, alpha WITH simple;";
  accepted(`${other} ${add}`);
  assert.deepEqual(
    mappingsOf(`${other} ${add}`).map((item) => item.token),
    ["zeta", "alpha"],
  );
  refused(
    `${other} ${add} ${add}`,
    "IncompatibleChange",
    'unique constraint "pg_ts_config_map_index"',
  );
});

test("a parser or a dictionary a configuration names is a dependency, and renames follow", () => {
  const withParser = `${parser} CREATE TEXT SEARCH CONFIGURATION c (PARSER = p);`;
  refused(
    `${withParser} DROP TEXT SEARCH PARSER p;`,
    "DependentObject",
    "text search configuration c depends on text search parser p",
  );
  assert.equal(model(`${withParser} DROP TEXT SEARCH PARSER p CASCADE;`).textSearch, undefined);
  refused(
    `CREATE SCHEMA s; ${withParser} ALTER TEXT SEARCH PARSER p SET SCHEMA s; ALTER TEXT SEARCH PARSER s.p RENAME TO q; DROP TEXT SEARCH PARSER s.q;`,
    "DependentObject",
    "text search configuration c depends on text search parser s.q",
  );
  const withDictionary = `${cfg} CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d;`;
  refused(
    `${withDictionary} DROP TEXT SEARCH DICTIONARY d;`,
    "DependentObject",
    "text search configuration c depends on text search dictionary d",
  );
  // The configuration goes with the dictionary.
  assert.deepEqual(names(model(`${withDictionary} DROP TEXT SEARCH DICTIONARY d CASCADE;`)), []);
  refused(
    `CREATE SCHEMA s; ${withDictionary} ALTER TEXT SEARCH DICTIONARY d SET SCHEMA s; ALTER TEXT SEARCH DICTIONARY s.d RENAME TO e; DROP TEXT SEARCH DICTIONARY s.e;`,
    "DependentObject",
    "text search configuration c depends on text search dictionary s.e",
  );
  // A template that goes takes its dictionaries and their configurations; so does a schema.
  assert.deepEqual(
    names(
      model(
        `${withFunctions} CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t); ${cfg} ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d; DROP TEXT SEARCH TEMPLATE t CASCADE;`,
      ),
    ),
    [],
  );
  refused(
    "CREATE SCHEMA s; CREATE TEXT SEARCH CONFIGURATION s.c (COPY = english); DROP SCHEMA s;",
    "DependentObject",
    "text search configuration s.c depends on schema s",
  );
  assert.deepEqual(
    names(
      model(
        `CREATE SCHEMA s; CREATE TEXT SEARCH DICTIONARY s.d (TEMPLATE = simple); ${cfg} ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH s.d; DROP SCHEMA s CASCADE;`,
      ),
    ),
    [],
  );
  // RENAME TO and SET SCHEMA of a configuration, and OWNER TO.
  assert.deepEqual(
    names(
      model(
        `${cfg} CREATE SCHEMA s; ALTER TEXT SEARCH CONFIGURATION c SET SCHEMA s; ALTER TEXT SEARCH CONFIGURATION s.c RENAME TO d;`,
      ),
    ),
    ["configuration s.d"],
  );
  refused(
    `${cfg} CREATE TEXT SEARCH CONFIGURATION d (COPY = c); ALTER TEXT SEARCH CONFIGURATION c RENAME TO d;`,
    "DuplicateTextSearchConfiguration",
    'text search configuration "d" already exists in schema "public"',
  );
});

test("built-in configurations are copied, never altered or dropped (Decision 14.4)", () => {
  refused(
    "ALTER TEXT SEARCH CONFIGURATION english DROP MAPPING FOR email;",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "english" is built in, which no schema file declares',
  );
  refused(
    "ALTER TEXT SEARCH CONFIGURATION english RENAME TO e2;",
    "UndeclaredTextSearchConfiguration",
    "is built in",
  );
  refused(
    "DROP TEXT SEARCH CONFIGURATION english;",
    "DependentObject",
    "cannot drop text search configuration english because it is required by the database system",
  );
  accepted("DROP TEXT SEARCH CONFIGURATION IF EXISTS nosuch;");
});

test("a configuration is written after its dictionaries and replays to itself", () => {
  const sql = `${parser} CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); CREATE TEXT SEARCH CONFIGURATION c (PARSER = p); ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, asciiword WITH d, simple; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR email WITH simple; ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR url WITH simple; ALTER TEXT SEARCH CONFIGURATION c OWNER TO r; CREATE TEXT SEARCH CONFIGURATION e (COPY = english);`;
  const original = model(sql);
  const written = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(original))));
  const tags = written.map((statement) => statement._tag);
  assert.ok(
    tags.lastIndexOf("CreateTextSearchDictionary") < tags.indexOf("CreateTextSearchConfiguration"),
  );
  // asciiword and word share a list, email and url another: two statements for c, then the owner.
  const mappings = written.filter(
    (statement) => statement._tag === "AlterTextSearchMapping" && statement.name === "c",
  );
  assert.equal(mappings.length, 2);
  assert.equal(
    Effect.runSync(schemaDocument.encode(written)).includes(
      "MAPPING FOR asciiword, word WITH public.d, pg_catalog.simple",
    ),
    true,
  );
  assert.ok(tags.includes("AlterTextSearchOwner"));
  const replayed = Effect.runSync(toDatabaseSchema(written));
  assert.deepEqual(replayed.textSearch, original.textSearch);
  // A model that is not ours is refused, not dropped.
  const bad = JSON.parse(JSON.stringify(original)) as DatabaseSchema;
  const index = bad.textSearch!.findIndex((item) => item.kind === "configuration");
  const broken = {
    ...bad,
    textSearch: bad.textSearch!.map((item, at) =>
      at === index ? { ...item, definition: { "postgresql:mappings": 3 } } : item,
    ),
  };
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema(broken)))));
});

test("schema dependencies: a configuration needs its parser, source and dictionaries", () => {
  const needs = (sql: string) =>
    dialect.schemaDependencies!(Effect.runSync(dialect.parse(sql))).needs.map((item) => [
      item.key.kind,
      item.key.key,
    ]);
  assert.deepEqual(needs("CREATE TEXT SEARCH CONFIGURATION c (PARSER = p);"), [
    ["textSearchParser", key("public", "p")],
  ]);
  assert.deepEqual(needs("CREATE TEXT SEARCH CONFIGURATION s.c (COPY = d);"), [
    ["schema", "s"],
    ["textSearchConfiguration", key("public", "d")],
  ]);
  assert.deepEqual(needs("ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word WITH d, t.e;"), [
    ["textSearchConfiguration", key("public", "c")],
    ["textSearchDictionary", key("public", "d")],
    ["schema", "t"],
    ["textSearchDictionary", key("t", "e")],
  ]);
  assert.deepEqual(
    dialect.schemaDependencies!(
      Effect.runSync(dialect.parse("CREATE TEXT SEARCH CONFIGURATION c (COPY = english);")),
    ).declares.map((item) => item.kind),
    ["textSearchConfiguration"],
  );
});

const table = (expression: string) =>
  `CREATE TABLE t (a text, g tsvector GENERATED ALWAYS AS (to_tsvector(${expression}, a)) STORED);`;

test("regconfig and regdictionary constants resolve to built-in, declared and extension objects", () => {
  accepted(
    "CREATE TABLE t (a text, g tsvector GENERATED ALWAYS AS (to_tsvector('english', a)) STORED);",
  );
  accepted("CREATE VIEW v AS SELECT to_tsvector('pg_catalog.English', 'x') AS a;");
  accepted("CREATE VIEW v AS SELECT ts_lexize('simple', 'x') AS a;");
  accepted(`${cfg} ${table("'c'")}`);
  accepted(
    `${cfg} CREATE VIEW v AS SELECT 'c'::regconfig AS a, regconfig 'public.c' AS b, CAST('"c"' AS regconfig) AS c;`,
  );
  accepted("CREATE EXTENSION unaccent; CREATE VIEW v AS SELECT ts_lexize('unaccent', 'x') AS a;");
  accepted(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); CREATE VIEW v AS SELECT ts_lexize('d', 'x') AS a;",
  );
  // What is computed at run time, a number and the one-argument forms are not checked.
  accepted(
    "CREATE TABLE t (a text, c text, g tsvector GENERATED ALWAYS AS (to_tsvector(c::regconfig, a)) STORED);",
  );
  accepted("CREATE VIEW v AS SELECT to_tsvector('nothing here') AS a, '12345'::regconfig AS b;");
});

test("an unknown regconfig or regdictionary constant is refused with the engine's message", () => {
  refused(
    "CREATE VIEW v AS SELECT to_tsvector('nocfg', 'x') AS a;",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nocfg" does not exist',
  );
  refused(
    table("'NoCfg'"),
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nocfg" does not exist',
  );
  refused(
    "CREATE VIEW v AS SELECT 'nocfg'::regconfig AS a;",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nocfg" does not exist',
  );
  refused(
    "CREATE VIEW v AS SELECT regconfig 'pg_catalog.nocfg' AS a;",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "pg_catalog.nocfg" does not exist',
  );
  refused(
    "CREATE VIEW v AS SELECT CAST('nodict' AS regdictionary) AS a;",
    "UndeclaredTextSearchDictionary",
    'text search dictionary "nodict" does not exist',
  );
  refused(
    "CREATE VIEW v AS SELECT ts_lexize('nodict', 'x') AS a;",
    "UndeclaredTextSearchDictionary",
    'text search dictionary "nodict" does not exist',
  );
  refused(
    "CREATE VIEW v AS SELECT 'nosuch.c'::regconfig AS a;",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nosuch.c" does not exist',
  );
  // A configuration is not a dictionary, and a declared one is not found before it is declared.
  refused(
    `${cfg} CREATE VIEW v AS SELECT ts_lexize('c', 'x') AS a;`,
    "UndeclaredTextSearchDictionary",
    'text search dictionary "c" does not exist',
  );
  refused(
    `CREATE VIEW v AS SELECT 'c'::regconfig AS a; ${cfg}`,
    "UndeclaredTextSearchConfiguration",
    'text search configuration "c" does not exist',
  );
  // Also in the other stored expressions.
  refused(
    "CREATE TABLE t (a text, CHECK (to_tsvector('nocfg', a) IS NOT NULL));",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nocfg" does not exist',
  );
  refused(
    "CREATE TABLE t (a text); CREATE INDEX i ON t USING gin (to_tsvector('nocfg', a));",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nocfg" does not exist',
  );
  refused(
    "CREATE TABLE t (a text DEFAULT 'nocfg'::regconfig::text);",
    "UndeclaredTextSearchConfiguration",
    'text search configuration "nocfg" does not exist',
  );
});

test("a configuration a stored expression names is a dependency of DROP, and CASCADE drops it", () => {
  const name = "text search configuration c";
  const dependent = (sql: string, label: string) =>
    refused(
      `${cfg} ${sql} DROP TEXT SEARCH CONFIGURATION c;`,
      "DependentObject",
      `cannot drop ${name} because other objects depend on it (${label} depends on ${name})`,
    );
  dependent(table("'c'"), "generated column g of table public.t");
  dependent("CREATE VIEW v AS SELECT 'c'::regconfig AS a;", "view public.v");
  dependent(
    "CREATE TABLE t (a text DEFAULT to_tsvector('c', 'x')::text);",
    "the default of column a of table public.t",
  );
  dependent(
    "CREATE TABLE t (a text, CONSTRAINT k CHECK (to_tsvector('c', a) IS NOT NULL));",
    "check constraint k of table public.t",
  );
  dependent(
    "CREATE TABLE t (a text); CREATE INDEX i ON t USING gin (to_tsvector('c', a));",
    "index i of table public.t",
  );
  const dropped = model(
    `${cfg} ${table("'c'")} CREATE INDEX i ON t USING gin (to_tsvector('c', a)); CREATE VIEW v AS SELECT regconfig 'c' AS a; DROP TEXT SEARCH CONFIGURATION c CASCADE;`,
  );
  assert.equal(dropped.textSearch, undefined);
  assert.deepEqual(
    (dropped.tables ?? []).flatMap((item) => item.columns ?? []).map((item) => item.name),
    ["a"],
  );
  assert.deepEqual(
    (dropped.tables ?? []).flatMap((item) => item.indexes ?? []),
    [],
  );
  assert.deepEqual(dropped.views ?? [], []);
  // A dictionary, and a configuration that goes with it.
  const withDictionary = `CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); CREATE TEXT SEARCH CONFIGURATION c (COPY = english); ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word WITH d;`;
  refused(
    `${withDictionary} CREATE VIEW v AS SELECT ts_lexize('d', 'x') AS a; DROP TEXT SEARCH DICTIONARY d CASCADE; DROP TEXT SEARCH CONFIGURATION c;`,
    "UndeclaredTextSearchConfiguration",
    "does not exist",
  );
  assert.deepEqual(
    (
      model(
        `${withDictionary} CREATE VIEW v AS SELECT to_tsvector('c', 'x') AS a; DROP TEXT SEARCH DICTIONARY d CASCADE;`,
      ).views ?? []
    ).length,
    0,
  );
  refused(
    `${withDictionary} CREATE VIEW v AS SELECT to_tsvector('c', 'x') AS a; DROP TEXT SEARCH DICTIONARY d;`,
    "DependentObject",
    "text search configuration c depends on text search dictionary d",
  );
});

test("RENAME and SET SCHEMA rewrite the constants of the stored expressions", () => {
  const views = (sql: string) => (model(sql).views ?? []).map((item) => JSON.stringify(item.query));
  const [before] = views(`${cfg} CREATE VIEW v AS SELECT to_tsvector('c', 'x') AS a;`);
  const [renamed] = views(
    `${cfg} CREATE VIEW v AS SELECT to_tsvector('c', 'x') AS a; ALTER TEXT SEARCH CONFIGURATION c RENAME TO d;`,
  );
  assert.ok(before!.includes('"value":"c"'));
  assert.ok(renamed!.includes('"value":"d"') && !renamed!.includes('"value":"c"'));
  const [moved] = views(
    `${cfg} CREATE SCHEMA s; CREATE VIEW v AS SELECT 'c'::regconfig AS a; ALTER TEXT SEARCH CONFIGURATION c SET SCHEMA s;`,
  );
  assert.ok(moved!.includes('"value":"s.c"'), moved);
  // Back into public, the name is unqualified again, and the dictionary of a call follows too.
  const [back] = views(
    `${cfg} CREATE SCHEMA s; CREATE VIEW v AS SELECT regconfig 'c' AS a; ALTER TEXT SEARCH CONFIGURATION c SET SCHEMA s; ALTER TEXT SEARCH CONFIGURATION s.c SET SCHEMA public;`,
  );
  assert.ok(back!.includes('"value":"c"'), back);
  const [dictionary] = views(
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); CREATE VIEW v AS SELECT ts_lexize('d', 'x') AS a; ALTER TEXT SEARCH DICTIONARY d RENAME TO e;",
  );
  assert.ok(dictionary!.includes('"value":"e"'), dictionary);
  // A generated column and an index follow, and the model still replays.
  accepted(
    `${cfg} ${table("'c'")} CREATE INDEX i ON t USING gin (to_tsvector('c', a)); ALTER TEXT SEARCH CONFIGURATION c RENAME TO d;`,
  );
  refused(
    `${cfg} ${table("'c'")} ALTER TEXT SEARCH CONFIGURATION c RENAME TO d; DROP TEXT SEARCH CONFIGURATION d;`,
    "DependentObject",
    "generated column g of table public.t depends on text search configuration d",
  );
});

test("schema dependencies: expressions that name a configuration or a dictionary need its key", () => {
  const needs = (sql: string) =>
    dialect.schemaDependencies!(Effect.runSync(dialect.parse(sql))).needs.map((item) => [
      item.key.kind,
      item.key.key,
    ]);
  assert.deepEqual(needs("CREATE VIEW v AS SELECT to_tsvector('english', 'x') AS a;"), []);
  assert.deepEqual(needs("CREATE VIEW v AS SELECT to_tsvector('c', 'x') AS a;"), [
    ["textSearchConfiguration", key("public", "c")],
  ]);
  assert.deepEqual(needs("CREATE VIEW v AS SELECT 's.d'::regdictionary AS a;"), [
    ["schema", "s"],
    ["textSearchDictionary", key("s", "d")],
  ]);
});
