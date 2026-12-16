// ADR 0057 Decision 7.4: domains are created after the types they read and before the tables,
// dropped after them, and changed with their `ALTER DOMAIN` form; what PostgreSQL cannot alter is
// `UnsupportedTypeChange`. The fixtures run natively (`fixtures/migrations-driver-pending/domains-*`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { lowerMigration } from "../src/migration/lower.ts";
import { MigrationPlanError } from "../src/migration/plan.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const written = (migration: ReturnType<typeof upMigration>, beforeSql: string, afterSql: string) =>
  Effect.runSync(script(migration, modelOf(beforeSql), modelOf(afterSql)))
    .split("\n")
    .filter((line) => !line.startsWith("--") && line !== "BEGIN;" && line !== "COMMIT;");

const statements = (beforeSql: string, afterSql: string): readonly string[] =>
  written(upMigration(modelOf(beforeSql), modelOf(afterSql)), beforeSql, afterSql);

const refusals = (beforeSql: string, afterSql: string) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, after), before, after)),
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  return result.failure.diagnostics.map(({ code, message }) => ({ code, message }));
};

test("a domain is created after the types it reads and before the types and tables that use it", () => {
  assert.deepEqual(
    statements(
      "CREATE TABLE t (id integer)",
      `CREATE TABLE t (id integer);
       CREATE DOMAIN pair_label AS text;
       CREATE TYPE pair AS (label pair_label, n integer);
       CREATE DOMAIN a_pair AS pair;
       CREATE TABLE u (p a_pair)`,
    ).filter((line) => line.startsWith("CREATE")),
    [
      "CREATE DOMAIN public.pair_label AS TEXT;",
      "CREATE TYPE public.pair AS (label public.pair_label, n INTEGER);",
      "CREATE DOMAIN public.a_pair AS public.pair;",
      "CREATE TABLE public.u (",
    ],
  );
});

test("domains are dropped after the tables and the types that use them", () => {
  const lines = statements(
    `CREATE DOMAIN pair_label AS text;
     CREATE TYPE pair AS (label pair_label, n integer);
     CREATE DOMAIN a_pair AS pair;
     CREATE TABLE u (p integer)`,
    "CREATE TABLE u (p integer)",
  );
  assert.deepEqual(lines, [
    "DROP DOMAIN public.a_pair;",
    "DROP TYPE public.pair;",
    "DROP DOMAIN public.pair_label;",
  ]);
});

test("a domain rename and move are ALTER DOMAIN, and the columns follow", () => {
  const [beforeSql, afterSql] = [
    "CREATE SCHEMA a; CREATE SCHEMA b; CREATE DOMAIN a.amount AS integer; CREATE TABLE t (n a.amount)",
    "CREATE SCHEMA a; CREATE SCHEMA b; CREATE DOMAIN b.total AS integer; CREATE TABLE t (n b.total)",
  ];
  const [before, after] = [modelOf(beforeSql), modelOf(afterSql)];
  assert.deepEqual(
    written(
      {
        procedures: [
          { _tag: "RenameDomain", after: after.domains![0]!, before: before.domains![0]! },
        ],
      },
      beforeSql,
      afterSql,
    ),
    ["ALTER DOMAIN a.amount RENAME TO total;", "ALTER DOMAIN a.total SET SCHEMA b;"],
  );
});

test("a changed owner is OWNER TO, and a removed one CURRENT_USER", () => {
  assert.deepEqual(
    statements(
      "CREATE DOMAIN d AS integer",
      "CREATE DOMAIN d AS integer; ALTER DOMAIN d OWNER TO app",
    ),
    ["ALTER DOMAIN public.d OWNER TO app;"],
  );
  assert.deepEqual(
    statements(
      "CREATE DOMAIN d AS integer; ALTER DOMAIN d OWNER TO app",
      "CREATE DOMAIN d AS integer",
    ),
    ["ALTER DOMAIN public.d OWNER TO CURRENT_USER;"],
  );
});

test("a changed base type is UnsupportedTypeChange", () => {
  assert.deepEqual(refusals("CREATE DOMAIN d AS integer", "CREATE DOMAIN d AS bigint"), [
    {
      code: "UnsupportedTypeChange",
      message:
        "Domain public.d changes its base type, which PostgreSQL cannot change in place; drop and create the domain, or write the ALTER DOMAIN by hand",
    },
  ]);
});

test("a changed collation recreates an unused domain and is refused for a used one", () => {
  const [from, to] = [
    'CREATE DOMAIN d AS text COLLATE "C"',
    'CREATE DOMAIN d AS text COLLATE "POSIX"',
  ];
  assert.deepEqual(statements(from, to), [
    "DROP DOMAIN public.d;",
    'CREATE DOMAIN public.d AS TEXT COLLATE "POSIX";',
  ]);
  for (const user of ["CREATE TABLE t (n d)", "CREATE DOMAIN e AS d", "CREATE TYPE c AS (n d[])"]) {
    const [message] = refusals(`${from}; ${user}`, `${to}; ${user}`);
    assert.equal(message!.code, "UnsupportedTypeChange");
    assert.match(
      message!.message,
      /^Domain public\.d changes its collation, and (table public\.t|domain public\.e|type public\.c) uses it, which PostgreSQL cannot change in place/,
    );
  }
});

// ADR 0057 Decision 7.6: a domain's CHECK and DEFAULT follow the functions they call.
const callee = (name: string, returns = "integer", volatility = "IMMUTABLE") =>
  `CREATE FUNCTION ${name}(a integer) RETURNS ${returns} LANGUAGE sql ${volatility} AS 'SELECT 1';`;
const calling = `CREATE DOMAIN d AS integer DEFAULT pos(1) CHECK (pos(VALUE) > 0)`;

const warnings = (beforeSql: string, afterSql: string): readonly string[] =>
  Effect.runSync(
    script(
      upMigration(modelOf(beforeSql), modelOf(afterSql)),
      modelOf(beforeSql),
      modelOf(afterSql),
    ),
  )
    .split("\n")
    .filter((line) => line.startsWith("-- WARNING"))
    .map((line) => line.slice("-- WARNING: ".length));

test("a created domain calling a created function is created without those parts, which follow the function", () => {
  assert.deepEqual(
    statements(
      "",
      `${callee("pos")} CREATE DOMAIN d AS integer DEFAULT pos(1) CONSTRAINT c CHECK (pos(VALUE) > 0) CONSTRAINT e CHECK (VALUE < 9)`,
    ),
    [
      "CREATE DOMAIN public.d AS INTEGER;",
      "CREATE FUNCTION public.pos(a INTEGER) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$SELECT 1$$;",
      "ALTER DOMAIN public.d SET DEFAULT public.pos(1);",
      "ALTER DOMAIN public.d ADD CONSTRAINT c CHECK (public.pos(value) > 0);",
      "ALTER DOMAIN public.d ADD CONSTRAINT e CHECK (value < 9);",
    ],
  );
});

test("a kept domain that adds a CHECK calling a new function adds it after the function", () => {
  assert.deepEqual(statements("CREATE DOMAIN d AS integer", `${callee("pos")} ${calling}`), [
    "CREATE FUNCTION public.pos(a INTEGER) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$SELECT 1$$;",
    "ALTER DOMAIN public.d SET DEFAULT public.pos(1);",
    "ALTER DOMAIN public.d ADD CONSTRAINT d_check CHECK (public.pos(value) > 0);",
  ]);
});

test("a domain calling a recreated function releases its parts, adds them again and says so", () => {
  const [before, after] = [`${callee("pos")} ${calling}`, `${callee("pos", "bigint")} ${calling}`];
  assert.deepEqual(statements(before, after), [
    "ALTER DOMAIN public.d DROP CONSTRAINT d_check;",
    "ALTER DOMAIN public.d DROP DEFAULT;",
    "DROP FUNCTION public.pos(INTEGER) RESTRICT;",
    "CREATE FUNCTION public.pos(a INTEGER) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$SELECT 1$$;",
    "ALTER DOMAIN public.d ADD CONSTRAINT d_check CHECK (public.pos(value) > 0);",
    "ALTER DOMAIN public.d SET DEFAULT public.pos(1);",
  ]);
  assert.ok(
    warnings(before, after).includes(
      "Function public.pos(integer) is dropped and created, so its dependents are rebuilt: check constraint d_check of domain public.d, the default of domain public.d",
    ),
  );
});

test("a domain dropped with the function it calls releases its parts before the function goes", () => {
  assert.deepEqual(statements(`${callee("pos")} ${calling}`, ""), [
    "ALTER DOMAIN public.d DROP CONSTRAINT d_check;",
    "ALTER DOMAIN public.d DROP DEFAULT;",
    "DROP FUNCTION public.pos(INTEGER) RESTRICT;",
    "DROP DOMAIN public.d;",
  ]);
});

test("a kept domain that stops calling a removed function drops those parts once", () => {
  assert.deepEqual(statements(`${callee("pos")} ${calling}`, "CREATE DOMAIN d AS integer"), [
    "ALTER DOMAIN public.d DROP CONSTRAINT d_check;",
    "ALTER DOMAIN public.d DROP DEFAULT;",
    "DROP FUNCTION public.pos(INTEGER) RESTRICT;",
  ]);
});

test("a domain CHECK calling a function replaced in place with other results is rebuilt", () => {
  const [before, after] = [
    `${callee("pos")} ${calling}`,
    `${callee("pos", "integer", "STABLE")} ${calling}`,
  ];
  assert.deepEqual(statements(before, after), [
    "ALTER DOMAIN public.d DROP CONSTRAINT d_check;",
    "ALTER DOMAIN public.d DROP DEFAULT;",
    "CREATE OR REPLACE FUNCTION public.pos(a INTEGER) RETURNS INTEGER LANGUAGE sql STABLE AS $$SELECT 1$$;",
    "ALTER DOMAIN public.d ADD CONSTRAINT d_check CHECK (public.pos(value) > 0);",
    "ALTER DOMAIN public.d SET DEFAULT public.pos(1);",
  ]);
  assert.deepEqual(warnings(before, after), [
    "Function public.pos(integer) changes in place, so its dependents are rebuilt: check constraint d_check of domain public.d, the default of domain public.d",
  ]);
});

test("a domain that calls no function the migration writes is written as before", () => {
  assert.deepEqual(
    statements(
      `${callee("pos")} ${calling}`,
      `${callee("pos")} ${calling}; CREATE TABLE t (id integer)`,
    ).filter((line) => line.includes("DOMAIN")),
    [],
  );
});
