// ADR 0073 Decisions 6.4 and 6.7: `CREATE | DROP TRANSFORM` and a routine's `TRANSFORM FOR TYPE`.
// The engine's messages for the same statements are checked in `native/transforms.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { functionSyntax } from "../src/model/functions.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));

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

// Functions the engine accepts as transform functions: one `internal` argument, not volatile.
const fromFunction =
  "CREATE FUNCTION f(internal) RETURNS internal LANGUAGE c STABLE AS '$libdir/t';";
const toInteger = "CREATE FUNCTION g(internal) RETURNS integer LANGUAGE c STABLE AS '$libdir/t';";
const functions = `${fromFunction} ${toInteger}`;
const integerTransform = `${functions} CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal));`;
const arrayTransform = `${functions} CREATE TRANSFORM FOR integer[] LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal));`;
const routine = (type: string) =>
  `CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE ${type} AS 'begin return 1; end';`;

test("transform statements parse and are written back", () => {
  for (const sql of [
    "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal))",
    "CREATE OR REPLACE TRANSFORM FOR integer[] LANGUAGE plpgsql (TO SQL WITH FUNCTION s.g)",
    "CREATE TRANSFORM FOR s.t LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal), TO SQL WITH FUNCTION g(internal))",
    "DROP TRANSFORM FOR integer LANGUAGE plpgsql",
    "DROP TRANSFORM IF EXISTS FOR integer[] LANGUAGE plpgsql CASCADE",
  ]) {
    // The type codec writes built-in type names in upper case.
    const canonical = sql.replace(/\binteger\b/g, "INTEGER").replace(/\binternal\b/g, "INTERNAL");
    assert.equal(format(sql), `${canonical};`);
  }
  // Either order, written canonically; RESTRICT is read and not kept.
  assert.equal(
    format(
      "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (TO SQL WITH FUNCTION g(internal), FROM SQL WITH FUNCTION f(internal))",
    ),
    "CREATE TRANSFORM FOR INTEGER LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(INTERNAL), TO SQL WITH FUNCTION g(INTERNAL));",
  );
  assert.equal(
    format("DROP TRANSFORM FOR integer LANGUAGE plpgsql RESTRICT"),
    "DROP TRANSFORM FOR INTEGER LANGUAGE plpgsql;",
  );
  for (const bad of [
    "CREATE TRANSFORM FOR integer LANGUAGE plpgsql ()",
    "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION f, FROM SQL WITH FUNCTION f)",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(bad)))), bad);
  }
});

test("a transform is a model entry with its functions", () => {
  assert.deepEqual(
    model(
      `${functions} CREATE TRANSFORM FOR integer LANGUAGE plpgsql (TO SQL WITH FUNCTION g(internal), FROM SQL WITH FUNCTION f(internal));`,
    ).transforms,
    [
      {
        definition: {
          "postgresql:fromSql": { name: "f", schema: "public" },
          "postgresql:toSql": { name: "g", schema: "public" },
        },
        language: "plpgsql",
        type: { name: "integer" },
      },
    ],
  );
  // An array type is a type of its own, and a name alone finds the only function of it.
  assert.deepEqual(model(arrayTransform.replace("f(internal))", "f)")).transforms?.[0]?.type, {
    dimensions: 1,
    name: "integer",
  });
  assert.equal(
    model(`${integerTransform} DROP TRANSFORM FOR int LANGUAGE plpgsql;`).transforms,
    undefined,
  );
});

test("CREATE TRANSFORM checks in the order of PostgreSQL", () => {
  accepted(integerTransform);
  accepted(
    `${functions} CREATE TRANSFORM FOR integer LANGUAGE sql (TO SQL WITH FUNCTION g(internal));`,
  );
  refused(
    "CREATE TRANSFORM FOR nosuch LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal))",
    "UndeclaredType",
    "Type public.nosuch is not declared",
  );
  refused(
    `${fromFunction} CREATE TRANSFORM FOR anyarray LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal));`,
    "IncompatibleChange",
    "data type anyarray is a pseudo-type",
  );
  refused(
    `${fromFunction} CREATE DOMAIN d AS integer; CREATE TRANSFORM FOR d LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal));`,
    "IncompatibleChange",
    "data type d is a domain",
  );
  refused(
    `${fromFunction} CREATE TRANSFORM FOR integer LANGUAGE nolang (FROM SQL WITH FUNCTION f(internal));`,
    "UndeclaredLanguage",
    'language "nolang" does not exist',
  );
  refused(
    "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION nosuch(internal))",
    "UndeclaredFunction",
    "function nosuch(internal) does not exist",
  );
  refused(
    "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (TO SQL WITH FUNCTION nosuch)",
    "UndeclaredFunction",
    'could not find a function named "nosuch"',
  );
  refused(
    `${integerTransform.replace(" CREATE TRANSFORM", " CREATE TRANSFORM FOR text LANGUAGE plpgsql (TO SQL WITH FUNCTION g(internal)); CREATE TRANSFORM")}`,
    "IncompatibleChange",
    "return data type of TO SQL function must be the transform data type",
  );
  refused(
    "CREATE FUNCTION p(internal) RETURNS integer LANGUAGE c STABLE AS '$libdir/t'; CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION p(internal));",
    "IncompatibleChange",
    "return data type of FROM SQL function must be internal",
  );
});

test("the transform function is checked as check_transform_function does", () => {
  const using = (create: string, role = "FROM SQL", name = "x(internal)") =>
    `${create} CREATE TRANSFORM FOR integer LANGUAGE plpgsql (${role} WITH FUNCTION ${name});`;
  refused(
    using("CREATE FUNCTION x(internal) RETURNS internal LANGUAGE c AS '$libdir/t';"),
    "IncompatibleChange",
    "transform function must not be volatile",
  );
  refused(
    using("CREATE FUNCTION x(internal) RETURNS SETOF internal LANGUAGE c STABLE AS '$libdir/t';"),
    "IncompatibleChange",
    "transform function must not return a set",
  );
  refused(
    using(
      "CREATE FUNCTION x(internal, integer) RETURNS internal LANGUAGE c STABLE AS '$libdir/t';",
      "FROM SQL",
      "x(internal, integer)",
    ),
    "IncompatibleChange",
    "transform function must take one argument",
  );
  refused(
    using(
      "CREATE FUNCTION x(integer) RETURNS integer LANGUAGE c STABLE AS '$libdir/t';",
      "TO SQL",
      "x(integer)",
    ),
    "IncompatibleChange",
    "first argument of transform function must be type internal",
  );
  refused(
    using("CREATE AGGREGATE x(integer) (SFUNC = int4pl, STYPE = integer);", "TO SQL", "x(integer)"),
    "IncompatibleChange",
    "transform function must be a normal function",
  );
  refused(
    using("CREATE PROCEDURE x(integer) LANGUAGE sql AS 'select 1';", "TO SQL", "x(integer)"),
    "IncompatibleChange",
    "x(integer) is not a function",
  );
  refused(
    using(
      "CREATE FUNCTION x(internal) RETURNS integer LANGUAGE c STABLE AS '$libdir/t'; CREATE FUNCTION x(integer) RETURNS integer LANGUAGE c STABLE AS '$libdir/t';",
      "TO SQL",
      "x",
    ),
    "IncompatibleChange",
    'function name "x" is not unique',
  );
});

test("a duplicate transform is refused, unless OR REPLACE replaces it", () => {
  refused(
    `${integerTransform} CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal));`,
    "DuplicateTransform",
    'transform for type integer language "plpgsql" already exists',
  );
  const replaced = model(
    `${integerTransform} CREATE OR REPLACE TRANSFORM FOR integer LANGUAGE plpgsql (TO SQL WITH FUNCTION g(internal));`,
  ).transforms;
  assert.deepEqual(replaced?.[0]?.definition, {
    "postgresql:toSql": { name: "g", schema: "public" },
  });
  assert.equal(replaced?.length, 1);
});

test("DROP TRANSFORM", () => {
  accepted(`${integerTransform} DROP TRANSFORM FOR integer LANGUAGE plpgsql;`);
  accepted("DROP TRANSFORM IF EXISTS FOR integer LANGUAGE plpgsql;");
  accepted("DROP TRANSFORM IF EXISTS FOR nosuch LANGUAGE plpgsql;");
  accepted("DROP TRANSFORM IF EXISTS FOR integer LANGUAGE nolang;");
  refused(
    "DROP TRANSFORM FOR integer LANGUAGE plpgsql",
    "UndeclaredTransform",
    'transform for type integer language "plpgsql" does not exist',
  );
  refused(
    `${integerTransform} DROP TRANSFORM FOR integer[] LANGUAGE plpgsql;`,
    "UndeclaredTransform",
    'transform for type integer[] language "plpgsql" does not exist',
  );
  refused("DROP TRANSFORM FOR nosuch LANGUAGE plpgsql", "UndeclaredType", "Type public.nosuch");
  refused(
    "DROP TRANSFORM FOR integer LANGUAGE nolang",
    "UndeclaredLanguage",
    'language "nolang" does not exist',
  );
});

test("a routine's TRANSFORM FOR TYPE resolves to element types and is stored resolved", () => {
  const stored = (sql: string) =>
    model(sql).functions?.find((item) => item.name === "r")?.definition["postgresql:transforms"];
  assert.deepEqual(stored(`${integerTransform} ${routine("integer")}`), [{ name: "integer" }]);
  // An array type needs the transform of its element, and is stored as the element.
  assert.deepEqual(stored(`${integerTransform} ${routine("integer[]")}`), [{ name: "integer" }]);
  assert.deepEqual(
    model(`${integerTransform} ${routine("integer[]")}`).functions?.find(
      (item) => item.name === "r",
    )?.definition,
    model(`${integerTransform} ${routine("integer")}`).functions?.find((item) => item.name === "r")
      ?.definition,
  );
  // A domain over an array is its element; a domain over a scalar stays a domain.
  assert.deepEqual(stored(`${integerTransform} CREATE DOMAIN da AS integer[]; ${routine("da")}`), [
    { name: "integer" },
  ]);
  refused(
    `${integerTransform} CREATE DOMAIN di AS integer; ${routine("di")}`,
    "UndeclaredTransform",
    'transform for type di language "plpgsql" does not exist',
  );
  // Only an `integer[]` transform does not serve `integer[]`.
  refused(
    `${arrayTransform} ${routine("integer[]")}`,
    "UndeclaredTransform",
    'transform for type integer language "plpgsql" does not exist',
  );
  refused(
    `${integerTransform} ${routine("text")}`,
    "UndeclaredTransform",
    'transform for type text language "plpgsql" does not exist',
  );
  refused(
    `${integerTransform} ${routine("nosuch")}`,
    "UndeclaredType",
    "Type public.nosuch is not declared",
  );
  // The language of the routine is the language of the transform.
  refused(
    `${integerTransform} CREATE FUNCTION r() RETURNS integer LANGUAGE sql TRANSFORM FOR TYPE integer AS 'select 1';`,
    "UndeclaredTransform",
    'transform for type integer language "sql" does not exist',
  );
  // A type listed twice is kept twice, in the written order; a procedure takes the clause too.
  assert.deepEqual(
    stored(`${integerTransform} ${routine("integer, FOR TYPE int4, FOR TYPE integer[]")}`),
    [{ name: "integer" }, { name: "integer" }, { name: "integer" }],
  );
  accepted(
    `${integerTransform} CREATE PROCEDURE p() LANGUAGE plpgsql TRANSFORM FOR TYPE integer AS 'begin end';`,
  );
  // No clause, no key.
  assert.equal(
    stored(`CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql AS 'begin return 1; end';`),
    undefined,
  );
});

test("generate writes the resolved types back, and nothing for a routine without the clause", () => {
  const syntax = (value: DatabaseSchema) =>
    Effect.runSync(
      Effect.flatMap(
        functionSyntax(
          value.functions!.find((item) => item.name === "r")!,
          new Set(["public"]),
        ),
        (created) => schemaDocument.encode([created]),
      ),
    );
  const withClause = model(`${integerTransform} ${routine("integer[]")}`);
  const written = syntax(withClause);
  assert.match(written, /LANGUAGE plpgsql TRANSFORM FOR TYPE INTEGER /);
  assert.ok(!written.includes("[]"));
  assert.deepEqual(
    model(`${integerTransform} ${written}`).functions?.find((item) => item.name === "r"),
    withClause.functions?.find((item) => item.name === "r"),
  );
  const plain = model("CREATE FUNCTION r() RETURNS integer LANGUAGE sql AS 'select 1';");
  assert.ok(!syntax(plain).includes("TRANSFORM"));
  assert.ok(!("postgresql:transforms" in plain.functions![0]!.definition));
  // Transforms are not written until PGC-02-9: a model that holds one is refused, not dropped.
  assert.ok(
    Result.isFailure(
      Effect.runSync(Effect.result(fromDatabaseSchema(JSON.parse(JSON.stringify(withClause))))),
    ),
  );
});

test("dropping what a transform needs", () => {
  const withRoutine = `${integerTransform} ${routine("integer")}`;
  // The transform's functions: RESTRICT refuses, CASCADE drops the transform and its routines.
  refused(
    `${withRoutine} DROP FUNCTION f(internal);`,
    "DependentObject",
    "transform for integer language plpgsql depends on function public.f(",
  );
  const cascaded = model(`${withRoutine} DROP FUNCTION f(internal) CASCADE;`);
  assert.equal(cascaded.transforms, undefined);
  assert.deepEqual(
    cascaded.functions?.map((item) => item.name),
    ["g"],
  );
  // The transform: RESTRICT refuses while a routine uses it.
  refused(
    `${withRoutine} DROP TRANSFORM FOR integer LANGUAGE plpgsql;`,
    "DependentObject",
    "function r() depends on transform for integer language plpgsql",
  );
  const dropped = model(`${withRoutine} DROP TRANSFORM FOR integer LANGUAGE plpgsql CASCADE;`);
  assert.equal(dropped.transforms, undefined);
  assert.ok(!dropped.functions?.some((item) => item.name === "r"));
  accepted(`${withRoutine} DROP FUNCTION r(); DROP TRANSFORM FOR integer LANGUAGE plpgsql;`);
  // The transform's type.
  const typed = `${fromFunction} CREATE TYPE e AS ENUM ('a'); CREATE TRANSFORM FOR e LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal)); CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE e AS 'begin return 1; end';`;
  refused(
    `${typed} DROP TYPE e;`,
    "DependentObject",
    "transform for e language plpgsql depends on type public.e",
  );
  const typeCascade = model(`${typed} DROP TYPE e CASCADE;`);
  assert.equal(typeCascade.transforms, undefined);
  assert.ok(!typeCascade.functions?.some((item) => item.name === "r"));
});

test("a language's transforms and routines follow its drop and its rename", () => {
  const language = "CREATE LANGUAGE lx HANDLER plpgsql_call_handler;";
  const withLanguage = `${fromFunction} ${language} CREATE TRANSFORM FOR integer LANGUAGE lx (FROM SQL WITH FUNCTION f(internal)); CREATE FUNCTION r() RETURNS integer LANGUAGE lx TRANSFORM FOR TYPE integer AS 'x';`;
  accepted(withLanguage);
  refused(
    `${withLanguage} DROP LANGUAGE lx;`,
    "DependentObject",
    "transform for integer language lx depends on language lx",
  );
  const cascaded = model(`${withLanguage} DROP LANGUAGE lx CASCADE;`);
  assert.equal(cascaded.transforms, undefined);
  assert.ok(!cascaded.functions?.some((item) => item.name === "r"));
  const renamed = model(`${withLanguage} ALTER LANGUAGE lx RENAME TO ly;`);
  assert.equal(renamed.transforms?.[0]?.language, "ly");
  assert.equal(renamed.functions?.find((item) => item.name === "r")?.definition["language"], "ly");
  accepted(
    `${withLanguage} ALTER LANGUAGE lx RENAME TO ly; DROP TRANSFORM FOR integer LANGUAGE ly CASCADE;`,
  );
});

test("ALTER FUNCTION RENAME of a transform function follows into the transform", () => {
  const renamed = model(`${integerTransform} ALTER FUNCTION f(internal) RENAME TO f2;`);
  assert.deepEqual(renamed.transforms?.[0]?.definition, {
    "postgresql:fromSql": { name: "f2", schema: "public" },
  });
});

test("schema dependencies: a transform declares its key, a routine and a drop need it", () => {
  const dependencies = (sql: string) =>
    dialect.schemaDependencies!(Effect.runSync(dialect.parse(sql)));
  const created = dependencies(
    "CREATE TRANSFORM FOR integer[] LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal));",
  );
  const needed = dependencies(
    "CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE integer[] AS 'x';",
  );
  const unarrayed = dependencies(
    "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal)); CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE integer[] AS 'x';",
  );
  assert.deepEqual(
    created.declares.filter((item) => item.kind === "transform").map((item) => item.key),
    [JSON.stringify(["integer", true, "plpgsql"])],
  );
  // `integer[]` is served by the transform of `integer`, so the two statements do not meet.
  assert.deepEqual(
    needed.needs.filter((item) => item.key.kind === "transform").map((item) => item.key.key),
    [JSON.stringify(["integer", false, "plpgsql"])],
  );
  assert.deepEqual(
    unarrayed.needs.filter((item) => item.key.kind === "transform"),
    [],
  );
  // A transform on a user type needs the type, and a drop needs the transform.
  assert.deepEqual(
    dependencies(
      "CREATE TRANSFORM FOR s.t LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal));",
    ).needs.map((item) => item.key.kind),
    ["type"],
  );
  assert.deepEqual(
    dependencies("DROP TRANSFORM FOR integer LANGUAGE plpgsql;").needs.map((item) => item.key.kind),
    ["transform"],
  );
});
