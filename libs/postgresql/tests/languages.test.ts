// ADR 0073 Decisions 6.1, 6.2 and 6.5: `CREATE | ALTER | DROP LANGUAGE`, and the language of a
// routine. The engine's messages for the same statements are checked in
// `native/function-languages.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema =>
  Effect.runSync(toDatabaseSchema(parse(withRoles(sql))));
const write = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)),
  );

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
  assert.equal(rest.length, 0, sql);
  assert.equal(first[0], code, sql);
  assert.ok(first[1].includes(text), `${sql}: ${first[1]}`);
};

const handlers = `
  CREATE FUNCTION h() RETURNS language_handler LANGUAGE c AS '$libdir/h';
  CREATE FUNCTION i(internal) RETURNS void LANGUAGE c AS '$libdir/h';
  CREATE FUNCTION v(oid) RETURNS void LANGUAGE c AS '$libdir/h';
`;

test("every language statement parses and is written back", () => {
  for (const sql of [
    "CREATE LANGUAGE l HANDLER h",
    "CREATE OR REPLACE TRUSTED PROCEDURAL LANGUAGE l HANDLER s.h INLINE i VALIDATOR v",
    "CREATE LANGUAGE l HANDLER h INLINE i NO VALIDATOR",
    "CREATE LANGUAGE l",
    "ALTER LANGUAGE l RENAME TO m",
    "ALTER PROCEDURAL LANGUAGE l OWNER TO CURRENT_USER",
    "ALTER LANGUAGE l OWNER TO some_role",
    "DROP LANGUAGE IF EXISTS l CASCADE",
    "DROP PROCEDURAL LANGUAGE l",
  ]) {
    assert.equal(format(sql), `${sql};`);
  }
  assert.equal(format("DROP LANGUAGE l RESTRICT"), "DROP LANGUAGE l;");
  assert.equal(format("create language L handler H"), "CREATE LANGUAGE l HANDLER h;");
});

test("INLINE and VALIDATOR need a HANDLER, in this order", () => {
  for (const sql of [
    "CREATE LANGUAGE l INLINE i",
    "CREATE LANGUAGE l VALIDATOR v",
    "CREATE LANGUAGE l NO VALIDATOR",
    "CREATE LANGUAGE l HANDLER h VALIDATOR v INLINE i",
    "CREATE LANGUAGE 'l' HANDLER h",
    "CREATE LANGUAGE l HANDLER h, g",
    "ALTER LANGUAGE l",
    "ALTER LANGUAGE l SET SCHEMA s",
  ]) {
    assert.throws(() => parse(sql), sql);
  }
});

test("the AST keeps TRUSTED, PROCEDURAL and the handler names", () => {
  const [statement] = parse("CREATE OR REPLACE TRUSTED PROCEDURAL LANGUAGE l HANDLER s.h");
  assert.deepEqual(statement, {
    _tag: "CreateLanguage",
    handler: { name: "h", schema: "s" },
    name: "l",
    orReplace: true,
    procedural: true,
    trusted: true,
  });
});

test("CREATE LANGUAGE with a handler declares a language", () => {
  const [created] = model(
    `${handlers} CREATE TRUSTED LANGUAGE l HANDLER h INLINE i VALIDATOR v`,
  ).languages!;
  assert.deepEqual(created, {
    definition: {
      "postgresql:handler": { name: "h", schema: "public" },
      "postgresql:inline": { name: "i", schema: "public" },
      "postgresql:trusted": true,
      "postgresql:validator": { name: "v", schema: "public" },
    },
    name: "l",
  });
  // A default is absent.
  assert.deepEqual(model(`${handlers} CREATE LANGUAGE l HANDLER h`).languages![0]!.definition, {
    "postgresql:handler": { name: "h", schema: "public" },
  });
  // The model is written back.
  assert.match(
    write(model(`${handlers} CREATE TRUSTED LANGUAGE l HANDLER h INLINE i`)),
    /CREATE TRUSTED LANGUAGE l HANDLER public\.h INLINE public\.i;/,
  );
});

test("the functions of a language resolve, internal arguments included", () => {
  // (a) The built-in handlers of plpgsql.
  accepted(
    "CREATE LANGUAGE pl2 HANDLER plpgsql_call_handler INLINE plpgsql_inline_handler VALIDATOR plpgsql_validator",
  );
  accepted("CREATE LANGUAGE pl2 HANDLER pg_catalog.plpgsql_call_handler");
  // (b) The handlers of a catalog extension.
  accepted(`CREATE EXTENSION plperl;
    CREATE LANGUAGE plperl2 HANDLER plperl_call_handler INLINE plperl_inline_handler VALIDATOR plperl_validator`);
  accepted(handlers + "CREATE LANGUAGE l HANDLER h INLINE i VALIDATOR v");
});

test("a missing or wrong function is refused with PostgreSQL's message", () => {
  refused(
    "CREATE LANGUAGE l HANDLER nosuch",
    "UndeclaredFunction",
    "function nosuch() does not exist",
  );
  refused(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler INLINE nosuch",
    "UndeclaredFunction",
    "function nosuch(internal) does not exist",
  );
  refused(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler VALIDATOR nosuch",
    "UndeclaredFunction",
    "function nosuch(oid) does not exist",
  );
  refused(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler INLINE plpgsql_validator",
    "UndeclaredFunction",
    "function plpgsql_validator(internal) does not exist",
  );
  refused(
    "CREATE FUNCTION h() RETURNS int LANGUAGE sql AS 'select 1'; CREATE LANGUAGE l HANDLER h",
    "IncompatibleChange",
    "function h must return type language_handler",
  );
  // The functions of plpgsql resolve while its extension is present.
  refused(
    "DROP EXTENSION plpgsql; CREATE LANGUAGE l HANDLER plpgsql_call_handler",
    "UndeclaredFunction",
    "function plpgsql_call_handler() does not exist",
  );
  refused(
    "CREATE LANGUAGE l HANDLER pg_catalog.nosuch",
    "UndeclaredFunction",
    "function pg_catalog.nosuch() does not exist",
  );
  // The extension's functions resolve once it is declared.
  refused(
    "CREATE LANGUAGE l HANDLER plperl_call_handler",
    "UndeclaredFunction",
    "function plperl_call_handler() does not exist",
  );
});

test("a language name exists once", () => {
  refused(
    "CREATE LANGUAGE sql HANDLER plpgsql_call_handler",
    "DuplicateLanguage",
    'language "sql" already exists',
  );
  refused(
    "CREATE LANGUAGE plpgsql HANDLER plpgsql_call_handler",
    "DuplicateLanguage",
    'language "plpgsql" already exists',
  );
  refused(
    "CREATE EXTENSION plperl; CREATE LANGUAGE plperl HANDLER plpgsql_call_handler",
    "DuplicateLanguage",
    'language "plperl" already exists',
  );
  refused(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler; CREATE LANGUAGE l HANDLER plpgsql_call_handler",
    "DuplicateLanguage",
    'language "l" already exists',
  );
  // OR REPLACE replaces a declared language and keeps its owner.
  const replaced = model(`CREATE LANGUAGE l HANDLER plpgsql_call_handler;
    ALTER LANGUAGE l OWNER TO r;
    CREATE OR REPLACE TRUSTED LANGUAGE l HANDLER plpgsql_call_handler`).languages!;
  assert.equal(replaced.length, 1);
  assert.deepEqual(replaced[0]!.definition, {
    "postgresql:handler": { name: "plpgsql_call_handler", schema: "pg_catalog" },
    "postgresql:owner": "r",
    "postgresql:trusted": true,
  });
  accepted("CREATE OR REPLACE LANGUAGE l HANDLER plpgsql_call_handler");
});

test("CREATE LANGUAGE without a handler is CREATE EXTENSION", () => {
  // (c) is below: plpgsql after DROP EXTENSION plpgsql.
  const created = model("DROP EXTENSION plpgsql; CREATE LANGUAGE plpgsql");
  assert.deepEqual(created.extensions, [{ name: "plpgsql" }]);
  assert.deepEqual(
    model("CREATE LANGUAGE plperl").extensions?.map((item) => item.name),
    ["plpgsql", "plperl"],
  );
  assert.equal(model("CREATE LANGUAGE plperl").languages, undefined);
  refused("CREATE LANGUAGE plpgsql", "DuplicateExtension", 'extension "plpgsql" already exists');
  accepted("CREATE OR REPLACE LANGUAGE plpgsql");
  // The language of the extension resolves for routines.
  accepted("CREATE LANGUAGE plperl; CREATE FUNCTION f() RETURNS int LANGUAGE plperl AS 'x'");
});

test("ALTER LANGUAGE renames and owns declared languages", () => {
  const renamed = model(`CREATE LANGUAGE l HANDLER plpgsql_call_handler;
    CREATE FUNCTION f() RETURNS int LANGUAGE l AS 'x';
    ALTER PROCEDURAL LANGUAGE l RENAME TO m`);
  assert.deepEqual(
    renamed.languages?.map((item) => item.name),
    ["m"],
  );
  assert.equal(renamed.functions![0]!.definition["language"], "m");
  const owned = model(`CREATE LANGUAGE l HANDLER plpgsql_call_handler;
    ALTER LANGUAGE l OWNER TO r`);
  assert.equal(owned.languages![0]!.definition["postgresql:owner"], "r");
  const cleared = model(`CREATE LANGUAGE l HANDLER plpgsql_call_handler;
    ALTER LANGUAGE l OWNER TO r; ALTER LANGUAGE l OWNER TO CURRENT_USER`);
  assert.equal(cleared.languages![0]!.definition["postgresql:owner"], undefined);
  assert.match(write(owned), /ALTER LANGUAGE l OWNER TO r;/);
  refused(
    "ALTER LANGUAGE nosuch RENAME TO x",
    "UndeclaredLanguage",
    'language "nosuch" does not exist',
  );
  refused(
    "ALTER LANGUAGE nosuch OWNER TO r",
    "UndeclaredLanguage",
    'language "nosuch" does not exist',
  );
  refused(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler; ALTER LANGUAGE l RENAME TO sql",
    "DuplicateLanguage",
    'language "sql" already exists',
  );
  refused(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler; ALTER LANGUAGE l RENAME TO l",
    "DuplicateLanguage",
    'language "l" already exists',
  );
  // A built-in language or an extension's is no object of a schema file.
  refused("ALTER LANGUAGE sql RENAME TO x", "UndeclaredLanguage", "built in");
  refused(
    "ALTER LANGUAGE plpgsql OWNER TO r",
    "UndeclaredLanguage",
    "provided by extension plpgsql",
  );
});

test("DROP LANGUAGE", () => {
  assert.equal(
    model("CREATE LANGUAGE l HANDLER plpgsql_call_handler; DROP LANGUAGE l").languages,
    undefined,
  );
  refused("DROP LANGUAGE nosuch", "UndeclaredLanguage", 'language "nosuch" does not exist');
  accepted("DROP LANGUAGE IF EXISTS nosuch");
  refused(
    "DROP LANGUAGE plpgsql",
    "DependentObject",
    "cannot drop language plpgsql because extension plpgsql requires it",
  );
  refused(
    "DROP LANGUAGE sql",
    "DependentObject",
    "cannot drop language sql because it is required by the database system",
  );
  refused(
    "DROP LANGUAGE IF EXISTS c",
    "DependentObject",
    "cannot drop language c because it is required by the database system",
  );
  refused(
    "CREATE EXTENSION plperl; DROP LANGUAGE plperl",
    "DependentObject",
    "cannot drop language plperl because extension plperl requires it",
  );
  const used = `CREATE LANGUAGE l HANDLER plpgsql_call_handler;
    CREATE FUNCTION f() RETURNS int LANGUAGE l AS 'x';`;
  refused(`${used} DROP LANGUAGE l`, "DependentObject", "function f() depends on language l");
  refused(`${used} DROP LANGUAGE l RESTRICT`, "DependentObject", "depends on language l");
  const dropped = model(`${used} DROP LANGUAGE l CASCADE`);
  assert.equal(dropped.languages, undefined);
  assert.equal(dropped.functions, undefined);
});

test("a routine's language resolves in the order of Decision 6.5", () => {
  accepted("CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'");
  accepted("CREATE FUNCTION f(int) RETURNS int LANGUAGE internal AS 'int4abs'");
  accepted("CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'x'");
  accepted("CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS 'begin return 1; end'");
  accepted(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler; CREATE FUNCTION f() RETURNS int LANGUAGE l AS 'x'",
  );
  accepted(
    "CREATE EXTENSION plpython3u; CREATE FUNCTION f() RETURNS int LANGUAGE plpython3u AS 'x'",
  );
  // The name is read as PostgreSQL reads it: a quoted or string name is not folded.
  accepted("CREATE FUNCTION f() RETURNS int LANGUAGE SQL AS 'select 1'");
  refused(
    "CREATE FUNCTION f() RETURNS int LANGUAGE 'SQL' AS 'select 1'",
    "UndeclaredLanguage",
    'language "SQL" does not exist',
  );
  refused(
    "CREATE FUNCTION f() RETURNS int LANGUAGE \"Nosuch\" AS 'x'",
    "UndeclaredLanguage",
    'language "Nosuch" does not exist',
  );
  refused(
    "CREATE FUNCTION f() RETURNS int LANGUAGE nosuch AS 'x'",
    "UndeclaredLanguage",
    'language "nosuch" does not exist',
  );
  refused(
    "CREATE FUNCTION f() RETURNS int LANGUAGE plpython3u AS 'x'",
    "UndeclaredLanguage",
    'language "plpython3u" does not exist',
  );
  refused(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler; DROP LANGUAGE l; CREATE FUNCTION f() RETURNS int LANGUAGE l AS 'x'",
    "UndeclaredLanguage",
    'language "l" does not exist',
  );
  refused(
    "CREATE LANGUAGE l HANDLER plpgsql_call_handler; ALTER LANGUAGE l RENAME TO m; CREATE FUNCTION f() RETURNS int LANGUAGE l AS 'x'",
    "UndeclaredLanguage",
    'language "l" does not exist',
  );
});

test("plpgsql keeps UndeclaredExtension, and a declared plpgsql resolves first", () => {
  // (d) After DROP EXTENSION alone.
  refused(
    "DROP EXTENSION plpgsql; CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS 'begin return 1; end'",
    "UndeclaredExtension",
    'language "plpgsql" does not exist (hint: Use CREATE EXTENSION to load the language into the database.)',
  );
  // (c) A language that a schema declares under that name.
  accepted(`DROP EXTENSION plpgsql;
    CREATE FUNCTION plpgsql_call_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql';
    CREATE LANGUAGE plpgsql HANDLER plpgsql_call_handler;
    CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$BEGIN RETURN 1; END$$`);
  // CREATE LANGUAGE without a handler brings the extension back.
  accepted(`DROP EXTENSION plpgsql; CREATE LANGUAGE plpgsql;
    CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS 'begin return 1; end'`);
});

test("an unlisted extension makes the names it may provide recorded as written", () => {
  accepted(
    "CREATE EXTENSION not_in_the_catalog; CREATE FUNCTION f() RETURNS int LANGUAGE plmystery AS 'x'",
  );
  accepted(
    "DECLARE EXTERNAL EXTENSION not_in_the_catalog SCHEMA ext; CREATE FUNCTION f() RETURNS int LANGUAGE plmystery AS 'x'",
  );
  // Only an earlier statement counts, and a listed extension does not.
  refused(
    "CREATE FUNCTION f() RETURNS int LANGUAGE plmystery AS 'x'; CREATE EXTENSION not_in_the_catalog",
    "UndeclaredLanguage",
    'language "plmystery" does not exist',
  );
  refused(
    "CREATE EXTENSION plperl; CREATE FUNCTION f() RETURNS int LANGUAGE plmystery AS 'x'",
    "UndeclaredLanguage",
    'language "plmystery" does not exist',
  );
  // plpgsql still needs its extension or a language.
  refused(
    "DROP EXTENSION plpgsql; CREATE EXTENSION not_in_the_catalog; CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS 'x'",
    "UndeclaredExtension",
    'language "plpgsql" does not exist',
  );
});

test("DROP EXTENSION of a language's extension needs CASCADE when routines use it", () => {
  const used = `CREATE EXTENSION plperl; CREATE FUNCTION f() RETURNS int LANGUAGE plperl AS 'x';`;
  refused(
    `${used} DROP EXTENSION plperl`,
    "DependentObject",
    "function f() depends on language plperl",
  );
  const dropped = model(`${used} DROP EXTENSION plperl CASCADE`);
  assert.equal(dropped.functions, undefined);
  assert.deepEqual(
    dropped.extensions?.map((item) => item.name),
    ["plpgsql"],
  );
});
