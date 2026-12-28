// ADR 0057 Decision 7: the syntax of `CREATE`, `ALTER` and `DROP DOMAIN`, their replay, and domains
// as column, attribute, cast and signature types.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import {
  dialect,
  fromDatabaseSchema,
  functionDependents,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const write = (sql: string): string => Effect.runSync(schemaDocument.encode(parse(sql)));
const failed = (sql: string): string => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.equal(result._tag, "Failure", `${sql} is refused`);
  return String((result as { failure: { message: string } }).failure.message);
};

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(toDatabaseSchema(parse(withRoles(sql)), "after"));
const codesOf = (sql: string): readonly string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(withRoles(sql)), "after")));
  assert.equal(result._tag, "Failure", `${sql} is refused`);
  return (
    (result as { failure: SchemaDiffError }).failure.diagnostics as readonly { code: string }[]
  ).map((item) => item.code);
};
const messagesOf = (sql: string): readonly string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(withRoles(sql)), "after")));
  return (
    (result as { failure: SchemaDiffError }).failure.diagnostics as readonly { message: string }[]
  ).map((item) => item.message);
};
const regenerated = (sql: string): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(modelOf(sql)), (statements) =>
      schemaDocument.encode(statements),
    ),
  );

void dialect;

test("domain statements round-trip in canonical form", () => {
  const cases: readonly (readonly [string, string])[] = [
    [`CREATE DOMAIN d integer`, `CREATE DOMAIN d AS INTEGER;`],
    [`create domain s.d as text collate "C"`, `CREATE DOMAIN s.d AS TEXT COLLATE "C";`],
    [
      `CREATE DOMAIN d AS text COLLATE s.c DEFAULT 'x' NOT NULL CHECK (VALUE <> '') CONSTRAINT len CHECK (length(VALUE) < 10)`,
      `CREATE DOMAIN d AS TEXT COLLATE s.c DEFAULT 'x' NOT NULL CHECK (value <> '') CONSTRAINT len CHECK (length(value) < 10);`,
    ],
    [`CREATE DOMAIN d AS integer NULL`, `CREATE DOMAIN d AS INTEGER NULL;`],
    [`CREATE DOMAIN d AS integer[]`, `CREATE DOMAIN d AS INTEGER[];`],
    [`ALTER DOMAIN d SET DEFAULT 0`, `ALTER DOMAIN d SET DEFAULT 0;`],
    [`ALTER DOMAIN s.d DROP DEFAULT`, `ALTER DOMAIN s.d DROP DEFAULT;`],
    [`ALTER DOMAIN d SET NOT NULL`, `ALTER DOMAIN d SET NOT NULL;`],
    [`ALTER DOMAIN d DROP NOT NULL`, `ALTER DOMAIN d DROP NOT NULL;`],
    [`ALTER DOMAIN d ADD CHECK (VALUE > 0)`, `ALTER DOMAIN d ADD CHECK (value > 0);`],
    [
      `ALTER DOMAIN d ADD CONSTRAINT c CHECK (VALUE > 0) NOT VALID`,
      `ALTER DOMAIN d ADD CONSTRAINT c CHECK (value > 0) NOT VALID;`,
    ],
    [`ALTER DOMAIN d ADD NOT NULL`, `ALTER DOMAIN d ADD NOT NULL;`],
    [`ALTER DOMAIN d ADD CONSTRAINT n NOT NULL`, `ALTER DOMAIN d ADD CONSTRAINT n NOT NULL;`],
    [`ALTER DOMAIN d DROP CONSTRAINT c`, `ALTER DOMAIN d DROP CONSTRAINT c;`],
    [
      `ALTER DOMAIN d DROP CONSTRAINT IF EXISTS c CASCADE`,
      `ALTER DOMAIN d DROP CONSTRAINT IF EXISTS c CASCADE;`,
    ],
    [`ALTER DOMAIN d DROP CONSTRAINT c RESTRICT`, `ALTER DOMAIN d DROP CONSTRAINT c;`],
    [`ALTER DOMAIN d RENAME CONSTRAINT c TO e`, `ALTER DOMAIN d RENAME CONSTRAINT c TO e;`],
    [`ALTER DOMAIN d VALIDATE CONSTRAINT c`, `ALTER DOMAIN d VALIDATE CONSTRAINT c;`],
    [`ALTER DOMAIN d OWNER TO current_user`, `ALTER DOMAIN d OWNER TO CURRENT_USER;`],
    [`ALTER DOMAIN d OWNER TO someone`, `ALTER DOMAIN d OWNER TO someone;`],
    [`ALTER DOMAIN d RENAME TO e`, `ALTER DOMAIN d RENAME TO e;`],
    [`ALTER DOMAIN d SET SCHEMA s`, `ALTER DOMAIN d SET SCHEMA s;`],
    [`DROP DOMAIN d`, `DROP DOMAIN d;`],
    [`DROP DOMAIN IF EXISTS a, s.b CASCADE`, `DROP DOMAIN IF EXISTS a, s.b CASCADE;`],
    [`DROP DOMAIN d RESTRICT`, `DROP DOMAIN d;`],
  ];
  for (const [source, expected] of cases) {
    assert.equal(write(source), expected, source);
    assert.equal(write(expected), expected, expected);
  }
});

test("domain statements refuse what PostgreSQL's grammar refuses", () => {
  assert.match(
    failed(`CREATE DOMAIN d AS integer CHECK (VALUE > 0) NOT VALID`),
    /end of|NOT VALID/,
  );
  assert.match(failed(`CREATE DOMAIN d AS integer DEFAULT (SELECT 1)`), /subquer/);
  assert.match(failed(`CREATE DOMAIN d AS integer CHECK (VALUE > (SELECT 1))`), /subquer/);
  assert.match(failed(`ALTER DOMAIN d ADD NOT NULL NOT VALID`), /NOT VALID/);
  assert.match(failed(`ALTER DOMAIN d ADD NULL`), /CHECK or NOT NULL/);
  assert.match(failed(`ALTER DOMAIN d`), /ALTER DOMAIN action/);
  assert.match(failed(`CREATE DOMAIN d AS integer CONSTRAINT c`), /CHECK, NOT NULL or NULL/);
});

const domainOf = (sql: string, name = "d") =>
  (modelOf(sql).domains ?? []).find((item) => item.name === name)!;

test("a domain replays with its base type, collation, default, NOT NULL and constraints", () => {
  const found = domainOf(
    `CREATE DOMAIN d AS text COLLATE "C" DEFAULT 'x' NOT NULL CHECK (VALUE <> '') CONSTRAINT len CHECK (length(VALUE) < 10)`,
  );
  assert.deepEqual(found.identity, { name: "d", schema: "public" });
  assert.deepEqual(found.definition["postgresql:type"], { name: "text" });
  assert.equal(found.definition["postgresql:collation"], "C");
  assert.ok(found.definition["postgresql:default"] !== undefined);
  assert.deepEqual((found.definition["postgresql:notNull"] as { name: string }).name, "d_not_null");
  assert.deepEqual(
    (found.definition["postgresql:checks"] as { name: string }[]).map((item) => item.name),
    ["d_check", "len"],
  );
});

test("an integer domain without qualifiers has no properties but its base type", () => {
  assert.deepEqual(domainOf(`CREATE DOMAIN d AS integer`).definition, {
    "postgresql:type": { name: "integer" },
  });
  assert.equal(modelOf(`CREATE TABLE t (a integer)`).domains, undefined);
});

test("unnamed constraints get the names PostgreSQL derives", () => {
  const names = (sql: string) =>
    (domainOf(sql).definition["postgresql:checks"] as { name: string }[]).map((item) => item.name);
  assert.deepEqual(
    names(`CREATE DOMAIN d AS integer CHECK (VALUE > 0) CHECK (VALUE < 9) CHECK (VALUE <> 5)`),
    ["d_check", "d_check1", "d_check2"],
  );
  assert.deepEqual(
    names(`CREATE DOMAIN d AS integer CONSTRAINT d_check CHECK (VALUE > 0) CHECK (VALUE > 5)`),
    ["d_check", "d_check1"],
  );
  assert.deepEqual(
    names(
      `CREATE DOMAIN d AS integer CHECK (VALUE > 0) CONSTRAINT d_check1 CHECK (VALUE > 1); ALTER DOMAIN d ADD CHECK (VALUE > 5)`,
    ),
    ["d_check", "d_check1", "d_check2"],
  );
  assert.equal(
    (
      domainOf(`CREATE DOMAIN d AS integer; ALTER DOMAIN d SET NOT NULL`).definition[
        "postgresql:notNull"
      ] as { name: string }
    ).name,
    "d_not_null",
  );
});

test("ALTER DOMAIN changes the default, NOT NULL and constraints", () => {
  const base = `CREATE DOMAIN d AS INTEGER DEFAULT 1 NOT NULL CONSTRAINT c CHECK (VALUE > 0);`;
  const after = (alter: string) => domainOf(`${base} ${alter}`).definition;
  assert.equal(after(`ALTER DOMAIN d DROP DEFAULT`)["postgresql:default"], undefined);
  assert.ok(after(`ALTER DOMAIN d SET DEFAULT 2`)["postgresql:default"] !== undefined);
  assert.equal(after(`ALTER DOMAIN d DROP NOT NULL`)["postgresql:notNull"], undefined);
  assert.equal(after(`ALTER DOMAIN d DROP CONSTRAINT c`)["postgresql:checks"], undefined);
  assert.equal(
    after(`ALTER DOMAIN d DROP CONSTRAINT IF EXISTS nope`)["postgresql:checks"] !== undefined,
    true,
  );
  assert.equal(after(`ALTER DOMAIN d DROP CONSTRAINT d_not_null`)["postgresql:notNull"], undefined);
  assert.deepEqual(
    (
      after(`ALTER DOMAIN d RENAME CONSTRAINT c TO e`)["postgresql:checks"] as { name: string }[]
    ).map((item) => item.name),
    ["e"],
  );
  const added = after(`ALTER DOMAIN d ADD CONSTRAINT n CHECK (VALUE < 9) NOT VALID`)[
    "postgresql:checks"
  ] as { name: string; notValid?: true }[];
  assert.deepEqual(
    added.map((item) => [item.name, item.notValid]),
    [
      ["c", undefined],
      ["n", true],
    ],
  );
  const validated = after(
    `ALTER DOMAIN d ADD CONSTRAINT n CHECK (VALUE < 9) NOT VALID; ALTER DOMAIN d VALIDATE CONSTRAINT n`,
  )["postgresql:checks"] as { name: string; notValid?: true }[];
  assert.equal(validated[1]!.notValid, undefined);
  assert.equal(after(`ALTER DOMAIN d OWNER TO someone`)["postgresql:owner"], "someone");
  assert.equal(domainOf(`${base} ALTER DOMAIN d RENAME TO e`, "e").identity.name, "e");
});

test("ADD NOT NULL on a domain that has one keeps the first", () => {
  const found = domainOf(
    `CREATE DOMAIN d AS integer; ALTER DOMAIN d ADD CONSTRAINT x NOT NULL; ALTER DOMAIN d ADD CONSTRAINT y NOT NULL`,
  );
  assert.equal((found.definition["postgresql:notNull"] as { name: string }).name, "x");
});

test("domain refusals carry the diagnostics of ADR 0057 Decision 7", () => {
  const cases: readonly (readonly [string, string])[] = [
    [`CREATE DOMAIN d AS integer NULL NOT NULL`, "IncompatibleChange"],
    [`CREATE DOMAIN d AS integer NOT NULL NULL`, "IncompatibleChange"],
    [`CREATE DOMAIN d AS integer NOT NULL NOT NULL`, "IncompatibleChange"],
    [`CREATE DOMAIN d AS integer DEFAULT 1 DEFAULT 2`, "IncompatibleChange"],
    [`CREATE DOMAIN d AS text COLLATE "C" COLLATE "C"`, "IncompatibleChange"],
    [`CREATE DOMAIN d AS integer DEFAULT d`, "IncompatibleChange"],
    [`CREATE DOMAIN d AS integer DEFAULT VALUE`, "IncompatibleChange"],
    [`CREATE DOMAIN d AS integer CHECK (other > 0)`, "IncompatibleChange"],
    [`CREATE DOMAIN d AS integer CHECK (t.value > 0)`, "IncompatibleChange"],
    [
      `CREATE DOMAIN d AS integer CONSTRAINT a CHECK (VALUE > 0) CONSTRAINT a CHECK (VALUE < 5)`,
      "DuplicateConstraintName",
    ],
    [`CREATE DOMAIN d AS integer; CREATE DOMAIN d AS integer`, "DuplicateType"],
    [`CREATE TABLE d (a integer); CREATE DOMAIN d AS integer`, "DuplicateType"],
    [`CREATE DOMAIN d AS integer; CREATE TABLE d (a integer)`, "DuplicateType"],
    [`CREATE TYPE d AS (a integer); CREATE DOMAIN d AS integer`, "DuplicateType"],
    [`CREATE DOMAIN d AS integer; CREATE TYPE d AS ENUM ('a')`, "DuplicateType"],
    [`CREATE DOMAIN d AS nope`, "UndeclaredType"],
    [`CREATE DOMAIN d AS integer COLLATE "C"`, "InvalidDataType"],
    [`CREATE SCHEMA s; CREATE DOMAIN d AS text COLLATE s.nope`, "UndeclaredCollation"],
    [`ALTER DOMAIN nope SET DEFAULT 1`, "UndeclaredType"],
    [`DROP DOMAIN nope`, "UndeclaredType"],
    [`CREATE TABLE t (a integer); ALTER DOMAIN t SET DEFAULT 1`, "WrongObjectKind"],
    [`CREATE TYPE t AS (a integer); ALTER DOMAIN t SET DEFAULT 1`, "WrongObjectKind"],
    [`CREATE TYPE t AS ENUM ('a'); DROP DOMAIN t`, "WrongObjectKind"],
    [`CREATE TABLE t (a integer); DROP DOMAIN t`, "WrongObjectKind"],
    [`CREATE DOMAIN d AS integer; ALTER DOMAIN d DROP CONSTRAINT nope`, "UndeclaredConstraint"],
    [`CREATE DOMAIN d AS integer; ALTER DOMAIN d VALIDATE CONSTRAINT nope`, "UndeclaredConstraint"],
    [
      `CREATE DOMAIN d AS integer; ALTER DOMAIN d RENAME CONSTRAINT nope TO x`,
      "UndeclaredConstraint",
    ],
    [
      `CREATE DOMAIN d AS integer CHECK (VALUE > 0); ALTER DOMAIN d ADD CONSTRAINT d_check CHECK (VALUE > 1)`,
      "DuplicateConstraintName",
    ],
    [
      `CREATE DOMAIN d AS integer CHECK (VALUE > 0) CONSTRAINT z CHECK (VALUE > 1); ALTER DOMAIN d RENAME CONSTRAINT d_check TO z`,
      "DuplicateConstraintName",
    ],
    [`CREATE DOMAIN d AS integer; CREATE TABLE t (a d); DROP DOMAIN d`, "DependentObject"],
    [`CREATE DOMAIN d AS integer; CREATE DOMAIN e AS d; DROP DOMAIN d`, "DependentObject"],
    [`CREATE DOMAIN d AS integer; CREATE TYPE c AS (a d); DROP DOMAIN d`, "DependentObject"],
    [
      `CREATE DOMAIN d AS integer; CREATE FUNCTION f(x d) RETURNS integer LANGUAGE sql AS 'select 1'; DROP DOMAIN d`,
      "DependentObject",
    ],
    [
      `CREATE DOMAIN d AS integer; CREATE DOMAIN e AS integer; ALTER DOMAIN d RENAME TO e`,
      "DuplicateType",
    ],
    [`CREATE DOMAIN d AS integer; ALTER DOMAIN d SET SCHEMA nope`, "UndeclaredNamespace"],
    [`CREATE DOMAIN nope.d AS integer`, "UndeclaredNamespace"],
  ];
  for (const [sql, code] of cases) {
    assert.deepEqual(codesOf(sql), [code], sql);
  }
  assert.deepEqual(codesOf(`DROP DOMAIN IF EXISTS nope; CREATE DOMAIN d AS nope`), [
    "UndeclaredType",
  ]);
  assert.deepEqual(messagesOf(`CREATE DOMAIN d AS integer NULL NOT NULL`), [
    "CREATE DOMAIN public.d: conflicting NULL/NOT NULL constraints",
  ]);
});

test("DROP DOMAIN drops the listed domains, and IF EXISTS skips a missing one", () => {
  const model = modelOf(
    `CREATE DOMAIN a AS integer; CREATE DOMAIN b AS integer; DROP DOMAIN IF EXISTS nope, a`,
  );
  assert.deepEqual(
    (model.domains ?? []).map((item) => item.name),
    ["b"],
  );
  assert.equal(modelOf(`CREATE DOMAIN a AS integer; DROP DOMAIN a`).domains, undefined);
});

test("a domain column replays, is typed through its base type and round-trips", () => {
  const sql = `CREATE DOMAIN positive AS INTEGER CHECK (VALUE > 0);
    CREATE TABLE t (a positive DEFAULT 5, b positive[], c positive NOT NULL);`;
  const model = modelOf(sql);
  const columns = model.tables.find((table) => table.identity.name === "t")!.columns;
  assert.deepEqual(columns[0]!.dataType, { kind: "domain", name: "positive", schema: "public" });
  assert.deepEqual(columns[1]!.dataType, {
    dimensions: 1,
    kind: "domain",
    name: "positive",
    schema: "public",
  });
  const text = regenerated(sql);
  assert.match(
    text,
    /CREATE DOMAIN public\.positive AS INTEGER CONSTRAINT positive_check CHECK \(value > 0\)/,
  );
  assert.deepEqual(modelOf(text), model);
  assert.equal(regenerated(text), text);
});

test("a domain is usable in attributes, casts and function signatures", () => {
  const sql = `CREATE DOMAIN d AS INTEGER;
    CREATE TYPE c AS (x d);
    CREATE FUNCTION f(v d) RETURNS d LANGUAGE sql AS 'select v';
    CREATE VIEW v AS SELECT CAST(1 AS d) AS a;`;
  const model = modelOf(sql);
  assert.deepEqual(modelOf(regenerated(sql)), model);
});

test("a domain of another domain, of an array and of a declared type", () => {
  const sql = `CREATE TYPE e AS ENUM ('a');
    CREATE DOMAIN d1 AS e;
    CREATE DOMAIN d2 AS d1 DEFAULT 'a';
    CREATE DOMAIN d3 AS d2[];`;
  const model = modelOf(sql);
  assert.equal((model.domains ?? []).length, 3);
  assert.deepEqual(modelOf(regenerated(sql)), model);
});

test("a renamed NOT NULL constraint keeps no empty check list", () => {
  const found = domainOf(
    `CREATE DOMAIN d AS integer NOT NULL; ALTER DOMAIN d DROP CONSTRAINT d_not_null; ALTER DOMAIN d SET NOT NULL; ALTER DOMAIN d RENAME CONSTRAINT d_not_null TO q`,
  );
  assert.deepEqual(found.definition, {
    "postgresql:notNull": { name: "q" },
    "postgresql:type": { name: "integer" },
  });
  assert.match(
    regenerated(
      `CREATE DOMAIN d AS integer NOT NULL; ALTER DOMAIN d RENAME CONSTRAINT d_not_null TO q`,
    ),
    /CONSTRAINT q NOT NULL/,
  );
});

test("function calls in domain CHECK and DEFAULT are resolved and tracked as dependents", () => {
  const f = `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';`;
  assert.deepEqual(codesOf(`CREATE DOMAIN d AS integer CHECK (nope(VALUE) > 0)`), [
    "UndeclaredFunction",
  ]);
  assert.deepEqual(codesOf(`CREATE DOMAIN d AS integer; ALTER DOMAIN d SET DEFAULT nope()`), [
    "UndeclaredFunction",
  ]);
  assert.deepEqual(
    codesOf(`CREATE DOMAIN d AS integer; ALTER DOMAIN d ADD CHECK (nope(VALUE) > 0)`),
    ["UndeclaredFunction"],
  );
  const lower = `CREATE FUNCTION lower(a integer[]) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT 1';`;
  assert.deepEqual(codesOf(`${lower} CREATE DOMAIN d AS text DEFAULT lower('A')`), [
    "AmbiguousFunctionCall",
  ]);
  const model = modelOf(
    `${f} CREATE DOMAIN d AS integer DEFAULT f(1) CHECK (f(VALUE) > 0); ALTER DOMAIN d ADD CONSTRAINT k CHECK (f(VALUE) < 9)`,
  );
  const summary = [...functionDependents(model).values()]
    .flat()
    .map(
      (item) =>
        `${item.kind}:${item.identity.name}${item.constraint === undefined ? "" : `/${item.constraint}`}`,
    )
    .toSorted();
  assert.deepEqual(summary, [
    "domain constraint:d/d_check",
    "domain constraint:d/k",
    "domain default:d",
  ]);
  const calls = JSON.stringify(model.domains);
  assert.match(calls, /"schema":"public"/);
  const [refused] = messagesOf(
    `${f} CREATE DOMAIN d AS integer CHECK (f(VALUE) > 0); DROP FUNCTION f(integer) RESTRICT`,
  );
  assert.match(
    refused!,
    /check constraint d_check of domain public\.d depends on function public\.f/,
  );
  assert.deepEqual(
    codesOf(`${f} CREATE DOMAIN d AS integer DEFAULT f(1); DROP FUNCTION f(integer) RESTRICT`),
    ["DependentObject"],
  );
  modelOf(
    `${f} CREATE DOMAIN d AS integer CHECK (f(VALUE) > 0); DROP DOMAIN d RESTRICT; DROP FUNCTION f(integer) RESTRICT`,
  );
});
