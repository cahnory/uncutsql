// ADR 0073 Decisions 5.4 to 5.6: `CREATE [DEFAULT] | ALTER | DROP CONVERSION`. The engine's
// messages for the same statements are checked in `native/conversions.ts`.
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

const signature = "integer, integer, cstring, internal, integer, boolean";
const fn = `CREATE FUNCTION cf(${signature}) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';`;
const conversion = `${fn} CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;`;
const defaultConversion = `${fn} CREATE DEFAULT CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;`;
const inS = "CREATE SCHEMA s; CREATE DEFAULT CONVERSION s.d FOR 'LATIN1' TO 'UTF8' FROM cf;";
const names = (database: DatabaseSchema) =>
  (database.conversions ?? []).map((item) => `${item.identity.schema}.${item.name}`);

test("conversion statements parse and are written back", () => {
  for (const [sql, written] of [
    ["CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM f", undefined],
    ["create default conversion s.c for 'latin1' to 'unicode' from t.f", undefined],
    ["ALTER CONVERSION s.c RENAME TO d", undefined],
    ["ALTER CONVERSION c OWNER TO r", undefined],
    ["ALTER CONVERSION c OWNER TO CURRENT_USER", undefined],
    ["ALTER CONVERSION c SET SCHEMA s", undefined],
    ["DROP CONVERSION c", undefined],
    ["DROP CONVERSION IF EXISTS s.c CASCADE", undefined],
    ["DROP CONVERSION c RESTRICT", "DROP CONVERSION c"],
  ] as const) {
    const canonical =
      written ??
      sql
        .replace(/^create default conversion/, "CREATE DEFAULT CONVERSION")
        .replace(/ for 'latin1' to 'unicode' from /, " FOR 'latin1' TO 'unicode' FROM ");
    assert.equal(format(sql), `${canonical};`, sql);
  }
  // The AST keeps the written encodings and the role word.
  assert.deepEqual(parse("CREATE DEFAULT CONVERSION s.c FOR 'a' TO 'b' FROM t.f").at(0), {
    _tag: "CreateConversion",
    default: true,
    destination: "b",
    function: { name: "f", schema: "t" },
    name: "c",
    schema: "s",
    source: "a",
  });
  for (const bad of [
    "CREATE CONVERSION c FOR LATIN1 TO UTF8 FROM f",
    "CREATE CONVERSION c FOR 'a' TO 'b'",
    "CREATE OR REPLACE CONVERSION c FOR 'a' TO 'b' FROM f",
    "ALTER CONVERSION c",
    "DROP CONVERSION c, d",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(bad)))), bad);
  }
});

test("a conversion is a model entry with canonical encodings", () => {
  assert.deepEqual(model(conversion).conversions, [
    {
      definition: {
        "postgresql:for": "LATIN1",
        "postgresql:function": { name: "cf", schema: "public" },
        "postgresql:to": "UTF8",
      },
      identity: { name: "c", schema: "public" },
      name: "c",
    },
  ]);
  // Aliases and the case of an encoding name are the engine's; a default is recorded when written.
  const aliased = model(
    `${fn} CREATE DEFAULT CONVERSION c FOR 'iso-8859-1' TO 'Unicode' FROM public.cf;`,
  );
  assert.deepEqual(aliased.conversions?.[0]?.definition, {
    "postgresql:default": true,
    "postgresql:for": "LATIN1",
    "postgresql:function": { name: "cf", schema: "public" },
    "postgresql:to": "UTF8",
  });
  // A built-in function of pg_catalog is the function of an unqualified name.
  assert.deepEqual(
    model("CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8;").conversions?.[0]
      ?.definition["postgresql:function"],
    { name: "iso8859_1_to_utf8", schema: "pg_catalog" },
  );
  // No conversion, no list.
  assert.equal(model(`${conversion} DROP CONVERSION c;`).conversions, undefined);
  assert.equal(model(fn).conversions, undefined);
});

test("CREATE CONVERSION checks the encodings, the function and the names", () => {
  accepted(conversion);
  refused(
    `${fn} CREATE CONVERSION c FOR 'nosuch' TO 'UTF8' FROM cf;`,
    "IncompatibleChange",
    'source encoding "nosuch" does not exist',
  );
  refused(
    `${fn} CREATE CONVERSION c FOR 'nosuch' TO 'nosuch2' FROM cf;`,
    "IncompatibleChange",
    'source encoding "nosuch" does not exist',
  );
  refused(
    `${fn} CREATE CONVERSION c FOR 'LATIN1' TO 'nosuch' FROM cf;`,
    "IncompatibleChange",
    'destination encoding "nosuch" does not exist',
  );
  refused(
    "CREATE CONVERSION c FOR 'SQL_ASCII' TO 'UTF8' FROM nosuch;",
    "IncompatibleChange",
    'encoding conversion to or from "SQL_ASCII" is not supported',
  );
  refused(
    "CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM nosuch;",
    "UndeclaredFunction",
    "function nosuch(integer, integer, cstring, internal, integer, boolean) does not exist",
  );
  refused(
    "CREATE FUNCTION other(integer) RETURNS integer LANGUAGE internal AS 'int4abs'; CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM other;",
    "UndeclaredFunction",
    "function other(integer, integer, cstring, internal, integer, boolean) does not exist",
  );
  refused(
    `CREATE FUNCTION bad(${signature}) RETURNS bigint LANGUAGE c AS '$libdir/x', 'y'; CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM bad;`,
    "IncompatibleChange",
    "encoding conversion function bad must return type integer",
  );
  refused(
    "CREATE CONVERSION nosch.c FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8;",
    "UndeclaredNamespace",
    "schema nosch",
  );
  refused(
    `${conversion} CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;`,
    "DuplicateConversion",
    'conversion "c" already exists',
  );
  // A name of a built-in conversion is free in another schema.
  accepted(`${fn} CREATE CONVERSION iso_8859_1_to_utf8 FOR 'LATIN1' TO 'UTF8' FROM cf;`);
});

test("a second default for an encoding pair is refused at CREATE only (Decision 5.6)", () => {
  refused(
    `${defaultConversion} CREATE DEFAULT CONVERSION d FOR 'latin1' TO 'unicode' FROM cf;`,
    "DuplicateConversion",
    "default conversion for LATIN1 to UTF8 already exists",
  );
  // Another pair, another schema, and a conversion that is not a default are accepted.
  accepted(`${defaultConversion} CREATE DEFAULT CONVERSION d FOR 'UTF8' TO 'LATIN1' FROM cf;`);
  accepted(`${defaultConversion} CREATE CONVERSION d FOR 'LATIN1' TO 'UTF8' FROM cf;`);
  accepted(`${defaultConversion} ${inS}`);
  accepted(`${conversion} CREATE DEFAULT CONVERSION d FOR 'LATIN1' TO 'UTF8' FROM cf;`);
  // SET SCHEMA and RENAME TO check the name only: a schema can end up with two defaults.
  const two = model(`${defaultConversion} ${inS} ALTER CONVERSION c SET SCHEMA s;`);
  assert.deepEqual(names(two), ["s.c", "s.d"]);
  assert.deepEqual(
    two.conversions?.map((item) => item.definition["postgresql:default"]),
    [true, true],
  );
  const moved = model(
    `${fn} CREATE DEFAULT CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf; CREATE SCHEMA s; CREATE DEFAULT CONVERSION s.d FOR 'LATIN1' TO 'UTF8' FROM cf; ALTER CONVERSION s.d SET SCHEMA public;`,
  );
  assert.deepEqual(names(moved), ["public.c", "public.d"]);
});

test("ALTER CONVERSION renames, moves and gives an owner", () => {
  assert.deepEqual(names(model(`${conversion} ALTER CONVERSION c RENAME TO d;`)), ["public.d"]);
  assert.deepEqual(
    names(model(`${conversion} CREATE SCHEMA s; ALTER CONVERSION c SET SCHEMA s;`)),
    ["s.c"],
  );
  assert.equal(
    model(`${conversion} ALTER CONVERSION c OWNER TO r;`).conversions?.[0]?.definition[
      "postgresql:owner"
    ],
    "r",
  );
  assert.equal(
    model(`${conversion} ALTER CONVERSION c OWNER TO r; ALTER CONVERSION c OWNER TO CURRENT_USER;`)
      .conversions?.[0]?.definition["postgresql:owner"],
    undefined,
  );
  // A move into its own schema changes nothing; a rename to its own name is a duplicate.
  accepted(`${conversion} ALTER CONVERSION c SET SCHEMA public;`);
  refused(
    `${conversion} ALTER CONVERSION c RENAME TO c;`,
    "DuplicateConversion",
    'conversion "c" already exists in schema "public"',
  );
  refused(
    `${conversion} CREATE CONVERSION d FOR 'LATIN1' TO 'UTF8' FROM cf; ALTER CONVERSION c RENAME TO d;`,
    "DuplicateConversion",
    'conversion "d" already exists in schema "public"',
  );
  refused(
    `${conversion} CREATE SCHEMA s; CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM cf; ALTER CONVERSION c SET SCHEMA s;`,
    "DuplicateConversion",
    'conversion "c" already exists in schema "s"',
  );
  refused(
    `${conversion} ALTER CONVERSION c SET SCHEMA nosch;`,
    "UndeclaredNamespace",
    'schema "nosch" does not exist',
  );
  refused(
    "ALTER CONVERSION c RENAME TO d;",
    "UndeclaredConversion",
    'conversion "c" does not exist',
  );
  refused(
    `${conversion} ALTER CONVERSION nosch.c OWNER TO r;`,
    "UndeclaredNamespace",
    'schema "nosch" does not exist',
  );
});

test("a built-in conversion is not a declared one (Decision 5.5)", () => {
  // The unqualified name reaches pg_catalog first, even when the schema declares one of that name.
  const builtin = 'conversion "iso_8859_1_to_utf8" is built in, which no schema file declares';
  refused("ALTER CONVERSION iso_8859_1_to_utf8 RENAME TO mine;", "UndeclaredConversion", builtin);
  refused(
    "ALTER CONVERSION pg_catalog.iso_8859_1_to_utf8 OWNER TO r;",
    "UndeclaredConversion",
    builtin,
  );
  refused(
    "CREATE SCHEMA s; ALTER CONVERSION pg_catalog.iso_8859_1_to_utf8 SET SCHEMA s;",
    "UndeclaredConversion",
    builtin,
  );
  refused(
    `${fn} CREATE CONVERSION iso_8859_1_to_utf8 FOR 'LATIN1' TO 'UTF8' FROM cf; ALTER CONVERSION iso_8859_1_to_utf8 RENAME TO mine;`,
    "UndeclaredConversion",
    builtin,
  );
  accepted(
    `${fn} CREATE CONVERSION iso_8859_1_to_utf8 FOR 'LATIN1' TO 'UTF8' FROM cf; ALTER CONVERSION public.iso_8859_1_to_utf8 RENAME TO mine;`,
  );
  const required =
    "cannot drop conversion iso_8859_1_to_utf8 because it is required by the database system";
  refused("DROP CONVERSION iso_8859_1_to_utf8;", "DependentObject", required);
  refused(
    "DROP CONVERSION IF EXISTS pg_catalog.iso_8859_1_to_utf8 CASCADE;",
    "DependentObject",
    required,
  );
  // A name that resolves nowhere is undeclared, whatever the extensions.
  refused(
    "CREATE EXTENSION hstore; ALTER CONVERSION nosuch RENAME TO d;",
    "UndeclaredConversion",
    'conversion "nosuch" does not exist',
  );
});

test("DROP CONVERSION", () => {
  accepted(`${conversion} DROP CONVERSION c;`);
  accepted(`${conversion} DROP CONVERSION IF EXISTS public.c RESTRICT;`);
  accepted(`${conversion} DROP CONVERSION c CASCADE;`);
  accepted("DROP CONVERSION IF EXISTS c;");
  accepted("DROP CONVERSION IF EXISTS nosch.c;");
  refused("DROP CONVERSION c;", "UndeclaredConversion", 'conversion "c" does not exist');
  refused("DROP CONVERSION nosch.c;", "UndeclaredNamespace", 'schema "nosch" does not exist');
  // The name is free again.
  accepted(`${conversion} DROP CONVERSION c; CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;`);
});

test("dropping what a conversion needs", () => {
  // The function: RESTRICT refuses, CASCADE drops the conversion.
  refused(
    `${conversion} DROP FUNCTION cf(${signature});`,
    "DependentObject",
    "conversion c depends on function public.cf(",
  );
  const cascaded = model(`${conversion} DROP FUNCTION cf(${signature}) CASCADE;`);
  assert.equal(cascaded.conversions, undefined);
  assert.equal(cascaded.functions, undefined);
  accepted(`${conversion} DROP CONVERSION c; DROP FUNCTION cf(${signature});`);
  // The schema: RESTRICT refuses, CASCADE drops the conversion and what it runs.
  const held = `CREATE SCHEMA s; ${fn} CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM cf;`;
  refused(`${held} DROP SCHEMA s;`, "DependentObject", "conversion s.c depends on schema s");
  assert.equal(model(`${held} DROP SCHEMA s CASCADE;`).conversions, undefined);
  // A function of the dropped schema takes the conversion of another schema with it.
  const far = `CREATE SCHEMA s; CREATE FUNCTION s.cf(${signature}) RETURNS integer LANGUAGE c AS '$libdir/x', 'y'; CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM s.cf;`;
  assert.equal(model(`${far} DROP SCHEMA s CASCADE;`).conversions, undefined);
  // A schema rename carries the conversion and its function.
  const renamed = model(`${far} ALTER SCHEMA s RENAME TO t;`);
  assert.deepEqual(renamed.conversions?.[0]?.definition["postgresql:function"], {
    name: "cf",
    schema: "t",
  });
  const inside = model(
    `CREATE SCHEMA s; ${fn} CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM cf; ALTER SCHEMA s RENAME TO t;`,
  );
  assert.deepEqual(names(inside), ["t.c"]);
});

test("ALTER FUNCTION RENAME and SET SCHEMA of the function follow into the conversion", () => {
  const renamed = model(`${conversion} ALTER FUNCTION cf(${signature}) RENAME TO cf2;`);
  assert.deepEqual(renamed.conversions?.[0]?.definition["postgresql:function"], {
    name: "cf2",
    schema: "public",
  });
  const moved = model(
    `${conversion} CREATE SCHEMA s; ALTER FUNCTION cf(${signature}) SET SCHEMA s;`,
  );
  assert.deepEqual(moved.conversions?.[0]?.definition["postgresql:function"], {
    name: "cf",
    schema: "s",
  });
  // The conversion still depends on it after the move.
  refused(
    `${conversion} CREATE SCHEMA s; ALTER FUNCTION cf(${signature}) SET SCHEMA s; DROP FUNCTION s.cf(${signature});`,
    "DependentObject",
    "conversion c depends on function s.cf(",
  );
});

test("a model that holds a conversion is written and replays to itself", () => {
  const written = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(model(conversion)))));
  assert.ok(written.some((statement) => statement._tag === "CreateConversion"));
  assert.ok(
    Result.isSuccess(
      Effect.runSync(Effect.result(fromDatabaseSchema(JSON.parse(JSON.stringify(model(fn)))))),
    ),
  );
});

test("schema dependencies: a conversion needs its schema, and the target of SET SCHEMA", () => {
  const dependencies = (sql: string) =>
    dialect.schemaDependencies!(Effect.runSync(dialect.parse(sql)));
  const needs = (sql: string) =>
    dependencies(sql).needs.map((item) => [item.key.kind, item.key.key]);
  assert.deepEqual(needs("CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM f;"), []);
  assert.deepEqual(needs("CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM f;"), [
    ["schema", "s"],
  ]);
  assert.deepEqual(needs("ALTER CONVERSION s.c RENAME TO d;"), [["schema", "s"]]);
  assert.deepEqual(needs("ALTER CONVERSION s.c OWNER TO r;"), [["schema", "s"]]);
  assert.deepEqual(needs("DROP CONVERSION s.c;"), [["schema", "s"]]);
  assert.deepEqual(needs("ALTER CONVERSION c SET SCHEMA t;"), [["schema", "t"]]);
  assert.deepEqual(needs("ALTER CONVERSION s.c SET SCHEMA t;"), [
    ["schema", "s"],
    ["schema", "t"],
  ]);
  // A schema declared in the same document is not needed from another.
  assert.deepEqual(
    needs("CREATE SCHEMA s; CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM f;"),
    [],
  );
});
