// ADR 0028 Decision 1: enum statements and user type names. The model refuses them (enums.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";

import { schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));

const failure = (sql: string): ParseError => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  assert.ok(result.failure instanceof ParseError, sql);
  return result.failure;
};

const fixedPoint = (sql: string, expected = sql): void => {
  const once = format(sql);
  assert.equal(once, `${expected};`, sql);
  assert.equal(format(once), once);
  assert.deepEqual(parse(once), parse(sql));
};

test("CREATE TYPE … AS ENUM and the corpus spellings", () => {
  fixedPoint("CREATE TYPE status AS ENUM ('a', 'b')");
  fixedPoint("CREATE TYPE app.status AS ENUM ()");
  fixedPoint("CREATE TYPE s AS ENUM ('', ' a ', 'A', 'a')");
  fixedPoint("CREATE TYPE \"select\" AS ENUM ('it''s')");
  fixedPoint(
    "CREATE TYPE s AS ENUM (E'it\\'s', E'a\\\\b')",
    format("CREATE TYPE s AS ENUM ('it''s', E'a\\\\b')").slice(0, -1),
  );
  // Drizzle
  fixedPoint(
    `CREATE TYPE "public"."Role" AS ENUM('admin', 'member')`,
    `CREATE TYPE public."Role" AS ENUM ('admin', 'member')`,
  );
  // Prisma
  fixedPoint(`CREATE TYPE "Role" AS ENUM ('USER', 'ADMIN')`);
  // pg_dump
  fixedPoint(
    "CREATE TYPE public.status AS ENUM (\n    'open',\n    'closed'\n)",
    "CREATE TYPE public.status AS ENUM ('open', 'closed')",
  );
  fixedPoint("create type status as enum ('a')", "CREATE TYPE status AS ENUM ('a')");
  assert.deepEqual(parse("CREATE TYPE S.T AS ENUM (E'a\\tb', 'c''d')"), [
    { _tag: "CreateEnumType", labels: ["a\tb", "c'd"], name: "t", schema: "s" },
  ]);
  fixedPoint(`CREATE TYPE s AS ENUM ('${"x".repeat(63)}')`);
});

test("ALTER TYPE … ADD VALUE", () => {
  fixedPoint("ALTER TYPE status ADD VALUE 'c'");
  fixedPoint(
    `alter type "public"."Role" add value 'c' before 'a'`,
    `ALTER TYPE public."Role" ADD VALUE 'c' BEFORE 'a'`,
  );
  fixedPoint("ALTER TYPE app.status ADD VALUE 'c' AFTER 'b'");
  assert.deepEqual(parse("ALTER TYPE t ADD VALUE 'c' AFTER 'b'"), [
    { _tag: "AlterTypeAddValue", label: "c", name: "t", position: { kind: "AFTER", label: "b" } },
  ]);
});

test("DECLARE EXTERNAL TYPE", () => {
  fixedPoint("DECLARE EXTERNAL TYPE auth.aal_level AS ENUM ('aal1', 'aal2')");
  fixedPoint("declare external type auth.t as enum()", "DECLARE EXTERNAL TYPE auth.t AS ENUM ()");
});

test("user types in column types, casts and function signatures", () => {
  fixedPoint(
    `create table t (a status default 'a'::status, b "public"."Role"[] default '{}'::public."Role"[])`,
    `CREATE TABLE t (\n  a status DEFAULT 'a'::status,\n  b public."Role"[] DEFAULT '{}'::public."Role"[]\n)`,
  );
  for (const expression of [
    "CAST('a' AS status)",
    "'{a,b}'::status[]",
    "ARRAY[]::status[]",
    "'a'::public.regclass",
    "a::app.status",
  ]) {
    fixedPoint(`CREATE VIEW v AS SELECT ${expression}`);
  }
  fixedPoint(
    "CREATE FUNCTION f(a status, app.mood, b app.mood[] DEFAULT NULL) RETURNS status LANGUAGE sql AS $$x$$",
  );
  fixedPoint("CREATE FUNCTION f() RETURNS SETOF public.record LANGUAGE sql AS $$x$$");
  fixedPoint("CREATE FUNCTION f() RETURNS TABLE (a status) LANGUAGE sql AS $$x$$");
  fixedPoint("CREATE FUNCTION f(internal.status) RETURNS VOID LANGUAGE sql AS $$x$$");
  fixedPoint("DECLARE EXTERNAL FUNCTION s.f(a auth.level, status) RETURNS SETOF auth.level");
});

test("multi-word built-in argument types are not a name and a user type", () => {
  for (const type of [
    "DOUBLE PRECISION",
    "CHARACTER VARYING",
    "TIMESTAMP",
    "TIME WITH TIME ZONE",
  ]) {
    fixedPoint(`DECLARE EXTERNAL FUNCTION f(${type}) RETURNS VOID`);
  }
  fixedPoint(
    "DECLARE EXTERNAL FUNCTION f(timestamp without time zone) RETURNS VOID",
    "DECLARE EXTERNAL FUNCTION f(TIMESTAMP) RETURNS VOID",
  );
  assert.match(
    String(failure("DECLARE EXTERNAL FUNCTION f(bit varying) RETURNS VOID")),
    /type bit/,
  );
});

test("a typed literal has no user type form", () => {
  failure("CREATE VIEW v AS SELECT status 'a'");
  failure("CREATE VIEW v AS SELECT app.status 'a'");
  fixedPoint("CREATE VIEW v AS SELECT status(1)");
});

/** Each rejected statement with the offset and the expected text of its failure. */
const rejections: readonly (readonly [string, string, string])[] = [
  [
    "DROP TYPE s",
    "DROP",
    "supported syntax (DROP TYPE is not supported yet: a schema file declares the end state; remove the CREATE TYPE instead)",
  ],
  ...(["RENAME VALUE 'a' TO 'b'", "RENAME TO u", "SET SCHEMA s"] as const).map(
    (action) =>
      [
        `ALTER TYPE t ${action}`,
        action,
        `supported syntax (ALTER TYPE … ${action.startsWith("RENAME VALUE") ? "RENAME VALUE" : action.startsWith("RENAME") ? "RENAME TO" : "SET SCHEMA"} is not supported yet: a schema file declares the end state; rename it in CREATE TYPE, and answer the migration's rename question)`,
      ] as const,
  ),
  [
    "ALTER TYPE t ADD VALUE IF NOT EXISTS 'a'",
    "IF",
    "supported syntax (ALTER TYPE … ADD VALUE IF NOT EXISTS is not supported yet: a schema file declares each label once)",
  ],
  [
    "ALTER TYPE public.t OWNER TO postgres",
    "OWNER",
    "supported syntax (ALTER TYPE … OWNER TO is not supported yet)",
  ],
  [
    "ALTER TYPE t OWNER TO CURRENT_USER",
    "OWNER",
    "supported syntax (ALTER TYPE … OWNER TO is not supported yet)",
  ],
  [
    "ALTER TYPE t ADD ATTRIBUTE a int",
    "ADD",
    "supported syntax (ALTER TYPE … ADD ATTRIBUTE is not supported yet)",
  ],
  ["ALTER TYPE t DROP VALUE 'a'", "DROP", "ADD VALUE (PostgreSQL cannot drop an enum value)"],
  [
    "CREATE TYPE t AS (a int)",
    "(",
    "supported syntax (a composite type, CREATE TYPE … AS (…), is not supported yet)",
  ],
  [
    "CREATE TYPE t AS RANGE (subtype = int4)",
    "RANGE",
    "supported syntax (a range type, CREATE TYPE … AS RANGE, is not supported yet)",
  ],
  [
    "CREATE TYPE t (INPUT = f, OUTPUT = g)",
    "(",
    "supported syntax (a base type, CREATE TYPE … (INPUT = …), is not supported yet)",
  ],
  [
    "CREATE TYPE t;",
    ";",
    "supported syntax (a shell type, CREATE TYPE name, is not supported yet)",
  ],
  [
    "CREATE TYPE IF NOT EXISTS t AS ENUM ()",
    "IF",
    "type name (PostgreSQL has no CREATE TYPE IF NOT EXISTS)",
  ],
  ["CREATE OR REPLACE TYPE t AS ENUM ()", "OR", "TYPE (CREATE TYPE takes no modifiers)"],
  ["CREATE TYPE t AS ENUM ('a', 'b', 'a')", "'a')", 'valid enum label (label "a" is repeated)'],
  [
    `CREATE TYPE t AS ENUM ('${"é".repeat(32)}')`,
    "'é",
    "valid enum label (a label is at most 63 bytes)",
  ],
  [
    `ALTER TYPE t ADD VALUE '${"x".repeat(64)}'`,
    "'x",
    "valid enum label (a label is at most 63 bytes)",
  ],
  [
    "DECLARE EXTERNAL TYPE t AS ENUM ()",
    "t AS",
    "a schema-qualified name (an external type must be qualified)",
  ],
  [
    "DECLARE EXTERNAL TYPE s.t AS (a int)",
    "(",
    "supported syntax (a composite type, CREATE TYPE … AS (…), is not supported yet)",
  ],
  ["CREATE TABLE t (a status(3))", "(3)", "type name (user type names take no modifiers)"],
  ["CREATE TABLE t (a inet)", "inet", "built-in type name (type inet is not supported yet)"],
];

test("rejected enum forms are named and located", () => {
  for (const [sql, at, expected] of rejections) {
    const error = failure(sql);
    // `DROP TYPE` is located at the statement; the others at the last occurrence of `at`.
    const offset =
      at === "DROP" || at === "OR" || at === "IF" ? sql.indexOf(at) : sql.lastIndexOf(at);
    assert.deepEqual([error.offset, error.expected], [offset, [expected]], sql);
  }
  assert.match(String(failure("CREATE DOMAIN d AS text")), /other statements are not supported/);
});
