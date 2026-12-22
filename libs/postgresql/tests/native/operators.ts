// Operators on PostgreSQL 18.7 (ADR 0073 Decisions 3.1 and 3.2, PGC-03-2): `CREATE | ALTER | DROP
// OPERATOR`, the checks of `DefineOperator`, `OperatorCreate` and `AlterOperator`, shells and links,
// and the drops that cascade, each with the engine's SQLSTATE and message. The model of a sequence is
// compared with `pg_operator`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../../src/index.ts";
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
  /** The engine accepts, and we refuse: a stated limit. */
  readonly limit?: true;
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
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(withRoles(sql))))),
  );
  assert.ok(Result.isSuccess(result), `model accepts ${sql}`);
  return result.success;
};

const create = (attributes = "", name = "===") =>
  `CREATE OPERATOR ${name} (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int${attributes})`;
const op = `${create()};`;
const beq =
  "CREATE FUNCTION beq(integer, integer) RETURNS boolean LANGUAGE sql AS 'SELECT $1 = $2';";
const prefix = "CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int)";
const signature = "integer, integer";

const cases: readonly Case[] = [
  // CREATE OPERATOR.
  { sql: create() },
  { sql: create(", COMMUTATOR = ===") },
  { sql: create(", COMMUTATOR = OPERATOR(public.===)") },
  { sql: create(", NEGATOR = !==") },
  { sql: create(", RESTRICT = eqsel, JOIN = eqjoinsel, HASHES, MERGES") },
  { sql: create(", SORT1 = <, SORT2 = <, LTCMP = <, GTCMP = >") },
  { sql: "CREATE OPERATOR === (PROCEDURE = int4eq, LEFTARG = int, RIGHTARG = int)" },
  { sql: prefix },
  {
    before: "CREATE SCHEMA s;",
    sql: "CREATE OPERATOR s.=== (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
  },
  { before: beq, sql: "CREATE OPERATOR === (FUNCTION = beq, LEFTARG = int, RIGHTARG = int)" },
  { sql: "CREATE OPERATOR === (FUNCTION = int48eq, LEFTARG = int, RIGHTARG = bigint)" },
  // PostgreSQL warns about an attribute it does not know and ignores it; a parse error here.
  {
    code: "InvalidFunctionDefinition",
    limit: true,
    ours: "",
    sql: create(", UNKNOWN = 1"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "operator function must be specified"],
    sql: "CREATE OPERATOR === (LEFTARG = int, RIGHTARG = int)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "operator argument types must be specified"],
    sql: "CREATE OPERATOR === (FUNCTION = int4eq)",
  },
  {
    code: "IncompatibleChange",
    refused: [
      "42P13",
      "operator right argument type must be specified. Postfix operators are not supported.",
    ],
    sql: "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int)",
  },
  {
    code: "UndeclaredType",
    ours: "Type public.nosuch is not declared",
    refused: ["42704", 'type "nosuch" does not exist'],
    sql: "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = nosuch, RIGHTARG = int)",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(integer, integer) does not exist"],
    sql: "CREATE OPERATOR === (FUNCTION = nosuch, LEFTARG = int, RIGHTARG = int)",
  },
  {
    // Another signature is another function.
    code: "UndeclaredFunction",
    refused: ["42883", "function int4eq(integer, bigint) does not exist"],
    sql: "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = bigint)",
  },
  {
    before: "CREATE SCHEMA s;",
    code: "UndeclaredFunction",
    refused: ["42883", "function s.int4eq(integer, integer) does not exist"],
    sql: "CREATE OPERATOR === (FUNCTION = s.int4eq, LEFTARG = int, RIGHTARG = int)",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(internal, oid, internal, integer) does not exist"],
    sql: create(", RESTRICT = nosuch"),
  },
  {
    code: "UndeclaredFunction",
    refused: [
      "42883",
      "function nosuch(internal, oid, internal, smallint, internal) does not exist",
    ],
    sql: create(", JOIN = nosuch"),
  },
  {
    // The estimators have the signature of the other one.
    code: "UndeclaredFunction",
    refused: ["42883", "function eqjoinsel(internal, oid, internal, integer) does not exist"],
    sql: create(", RESTRICT = eqjoinsel"),
  },
  {
    before:
      "CREATE FUNCTION badsel(internal, oid, internal, integer) RETURNS integer LANGUAGE internal AS 'int4abs';",
    code: "IncompatibleChange",
    refused: ["42P17", "restriction estimator function badsel must return type float8"],
    sql: create(", RESTRICT = badsel"),
  },
  {
    before:
      "CREATE FUNCTION badjoin(internal, oid, internal, smallint, internal) RETURNS integer LANGUAGE internal AS 'int4abs';",
    code: "IncompatibleChange",
    refused: ["42P17", "join estimator function badjoin must return type float8"],
    sql: create(", JOIN = badjoin"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only boolean operators can have negators"],
    sql: "CREATE OPERATOR *** (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int, NEGATOR = !!!)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only boolean operators can have restriction selectivity"],
    sql: "CREATE OPERATOR *** (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int, RESTRICT = eqsel)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only boolean operators can have join selectivity"],
    sql: "CREATE OPERATOR *** (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int, JOIN = eqjoinsel)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only boolean operators can merge join"],
    sql: "CREATE OPERATOR *** (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int, MERGES)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only boolean operators can hash"],
    sql: "CREATE OPERATOR *** (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int, HASHES)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only binary operators can have commutators"],
    sql: "CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int, COMMUTATOR = !!!)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only binary operators can have join selectivity"],
    sql: "CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int, JOIN = eqjoinsel)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only binary operators can merge join"],
    sql: "CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int, MERGES)",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "only binary operators can hash"],
    sql: "CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int, HASHES)",
  },
  {
    code: "UndeclaredNamespace",
    ours: "Operator === is in schema nosch, which no earlier CREATE SCHEMA declares",
    refused: ["3F000", 'schema "nosch" does not exist'],
    sql: "CREATE OPERATOR nosch.=== (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
  },
  {
    before: op,
    code: "DuplicateOperator",
    refused: ["42723", "operator === already exists"],
    sql: create(),
  },
  // Another operand type is another operator.
  { before: op, sql: "CREATE OPERATOR === (FUNCTION = int48eq, LEFTARG = int, RIGHTARG = bigint)" },
  // Shells and links.
  { before: create(", COMMUTATOR = ====") + ";", sql: create("", "====") },
  { before: create(", COMMUTATOR = ====") + ";", sql: create(", COMMUTATOR = ===", "====") },
  { before: create(", NEGATOR = !==") + ";", sql: create(", NEGATOR = ===", "!==") },
  { before: create(", NEGATOR = !==") + ";", sql: create("", "!==") },
  {
    before: create(", NEGATOR = !==") + ";",
    code: "DuplicateOperator",
    refused: ["42723", "operator !== already exists"],
    sql: create("", "!==") + "; " + create("", "!=="),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P13", "operator cannot be its own negator"],
    sql: create(", NEGATOR = ==="),
  },
  {
    before: create(", COMMUTATOR = ====") + ";",
    code: "IncompatibleChange",
    refused: ["42P13", "commutator operator ==== is already the commutator of operator ==="],
    sql: create(", COMMUTATOR = ====", "~~~"),
  },
  {
    before: create(", NEGATOR = !==") + ";",
    code: "IncompatibleChange",
    refused: ["42P13", "negator operator !== is already the negator of operator ==="],
    sql: create(", NEGATOR = !==", "~~~"),
  },
  {
    before: "CREATE SCHEMA s;",
    code: "UndeclaredNamespace",
    refused: ["3F000", 'schema "nosch" does not exist'],
    sql: create(", COMMUTATOR = OPERATOR(nosch.====)"),
  },
  // A shell completed with a link to another operator.
  {
    before: create(", COMMUTATOR = ====") + ";",
    code: "IncompatibleChange",
    refused: ["42P13", "commutator operator === is already the commutator of operator ===="],
    sql: create(", COMMUTATOR = ~~~", "===="),
  },
  {
    before: create(", NEGATOR = !==") + ";",
    code: "IncompatibleChange",
    refused: ["42P13", "negator operator === is already the negator of operator !=="],
    sql: create(", NEGATOR = ~~~", "!=="),
  },
  // ALTER OPERATOR … SET.
  { before: op, sql: `ALTER OPERATOR ===(${signature}) SET (RESTRICT = eqsel)` },
  { before: op, sql: `ALTER OPERATOR ===(${signature}) SET (RESTRICT = eqsel, JOIN = eqjoinsel)` },
  {
    before: create(", RESTRICT = eqsel, JOIN = eqjoinsel") + ";",
    sql: `ALTER OPERATOR ===(${signature}) SET (RESTRICT = neqsel, JOIN = neqjoinsel)`,
  },
  {
    before: create(", RESTRICT = eqsel, JOIN = eqjoinsel") + ";",
    sql: `ALTER OPERATOR ===(${signature}) SET (RESTRICT = NONE, JOIN = NONE)`,
  },
  { before: op, sql: `ALTER OPERATOR ===(${signature}) SET (RESTRICT = NONE)` },
  { before: op, sql: `ALTER OPERATOR ===(${signature}) SET (COMMUTATOR = ===)` },
  {
    before: op,
    code: "UndeclaredOperator",
    refused: ["42883", "operator does not exist: integer !== integer"],
    sql: `ALTER OPERATOR ===(${signature}) SET (NEGATOR = !==)`,
  },
  {
    before: `${op} ${create("", "!==")};`,
    sql: `ALTER OPERATOR ===(${signature}) SET (NEGATOR = !==)`,
  },
  {
    before: `${op} ${create("", "====")};`,
    sql: `ALTER OPERATOR ===(${signature}) SET (COMMUTATOR = ====)`,
  },
  {
    before: create(", COMMUTATOR = ====") + ";",
    code: "UndeclaredOperator",
    refused: ["42883", "operator is only a shell: integer ==== integer"],
    sql: `ALTER OPERATOR ===(${signature}) SET (COMMUTATOR = ====)`,
  },
  {
    before: create(", NEGATOR = !==") + ";",
    code: "UndeclaredOperator",
    refused: ["42883", "operator is only a shell: integer !== integer"],
    sql: `ALTER OPERATOR ===(${signature}) SET (NEGATOR = !==)`,
  },
  {
    before: `${create(", COMMUTATOR = ====")}; ${create("", "====")};`,
    sql: `ALTER OPERATOR ===(${signature}) SET (COMMUTATOR = ====)`,
  },
  { before: op, sql: `ALTER OPERATOR ===(${signature}) SET (HASHES)` },
  { before: op, sql: `ALTER OPERATOR ===(${signature}) SET (MERGES)` },
  { before: op, sql: `ALTER OPERATOR ===(${signature}) SET (HASHES, MERGES)` },
  {
    before: op,
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(internal, oid, internal, integer) does not exist"],
    sql: `ALTER OPERATOR ===(${signature}) SET (RESTRICT = nosuch)`,
  },
  {
    before: op,
    code: "UndeclaredFunction",
    refused: [
      "42883",
      "function eqsel(internal, oid, internal, smallint, internal) does not exist",
    ],
    sql: `ALTER OPERATOR ===(${signature}) SET (JOIN = eqsel)`,
  },
  {
    before:
      "CREATE FUNCTION badsel(internal, oid, internal, integer) RETURNS integer LANGUAGE internal AS 'int4abs';" +
      op,
    code: "IncompatibleChange",
    refused: ["42P17", "restriction estimator function badsel must return type float8"],
    sql: `ALTER OPERATOR ===(${signature}) SET (RESTRICT = badsel)`,
  },
  {
    before: "CREATE OPERATOR *** (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int);",
    code: "IncompatibleChange",
    refused: ["42P13", "only boolean operators can have restriction selectivity"],
    sql: `ALTER OPERATOR ***(${signature}) SET (RESTRICT = eqsel)`,
  },
  {
    before: "CREATE OPERATOR *** (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int);",
    code: "IncompatibleChange",
    refused: ["42P13", "only boolean operators can hash"],
    sql: `ALTER OPERATOR ***(${signature}) SET (HASHES)`,
  },
  {
    before: `${create(", COMMUTATOR = ====")}; ${create("", "~~~")};`,
    code: "IncompatibleChange",
    refused: [
      "42P13",
      'operator attribute "commutator" cannot be changed if it has already been set',
    ],
    sql: `ALTER OPERATOR ===(${signature}) SET (COMMUTATOR = ~~~)`,
  },
  {
    before: `${create(", NEGATOR = !==")}; ${create("", "~~~")};`,
    code: "IncompatibleChange",
    refused: ["42P13", 'operator attribute "negator" cannot be changed if it has already been set'],
    sql: `ALTER OPERATOR ===(${signature}) SET (NEGATOR = ~~~)`,
  },
  { before: create(", HASHES") + ";", sql: `ALTER OPERATOR ===(${signature}) SET (HASHES)` },
  { before: create(", MERGES") + ";", sql: `ALTER OPERATOR ===(${signature}) SET (MERGES)` },
  // OWNER TO and SET SCHEMA.
  { before: op, sql: `ALTER OPERATOR ===(${signature}) OWNER TO CURRENT_USER` },
  { before: `${op} CREATE SCHEMA s;`, sql: `ALTER OPERATOR ===(${signature}) SET SCHEMA s` },
  { before: op, sql: `ALTER OPERATOR ===(${signature}) SET SCHEMA public` },
  {
    before: op,
    code: "UndeclaredNamespace",
    refused: ["3F000", 'schema "nosch" does not exist'],
    sql: `ALTER OPERATOR ===(${signature}) SET SCHEMA nosch`,
  },
  {
    before: `${create(", COMMUTATOR = ====")}; CREATE SCHEMA s;`,
    sql: `ALTER OPERATOR ===(${signature}) SET SCHEMA s; ALTER OPERATOR ====(${signature}) SET SCHEMA s`,
  },
  {
    code: "UndeclaredOperator",
    refused: ["42883", "operator does not exist: integer === integer"],
    sql: `ALTER OPERATOR ===(${signature}) OWNER TO CURRENT_USER`,
  },
  {
    code: "UndeclaredOperator",
    refused: ["42883", "operator does not exist: integer === integer"],
    sql: `ALTER OPERATOR ===(${signature}) SET (RESTRICT = eqsel)`,
  },
  {
    code: "UndeclaredOperator",
    refused: ["42883", "operator does not exist: === integer"],
    sql: "ALTER OPERATOR ===(NONE, integer) SET SCHEMA public",
  },
  {
    code: "UndeclaredType",
    ours: "Type public.nosuch is not declared",
    refused: ["42704", 'type "nosuch" does not exist'],
    sql: "ALTER OPERATOR ===(nosuch, integer) OWNER TO CURRENT_USER",
  },
  {
    code: "UndeclaredOperator",
    refused: ["42883", "operator does not exist: integer nosch.=== integer"],
    sql: `ALTER OPERATOR nosch.===(${signature}) OWNER TO CURRENT_USER`,
  },
  // A built-in operator is no object of a schema file.
  {
    code: "UndeclaredOperator",
    limit: true,
    ours: "is built in or provided by an extension",
    sql: `ALTER OPERATOR =(${signature}) OWNER TO CURRENT_USER`,
  },
  // DROP OPERATOR.
  { before: op, sql: `DROP OPERATOR ===(${signature})` },
  { before: op, sql: `DROP OPERATOR IF EXISTS public.===(${signature}) RESTRICT` },
  { before: op, sql: `DROP OPERATOR ===(${signature}) CASCADE` },
  { before: `${op} ${prefix};`, sql: `DROP OPERATOR ===(${signature}), !!!(NONE, integer)` },
  { before: `${op}`, sql: `DROP OPERATOR IF EXISTS ~!~(${signature}), ===(${signature})` },
  { sql: `DROP OPERATOR IF EXISTS ===(${signature})` },
  { sql: `DROP OPERATOR IF EXISTS ===(nosuch, integer)` },
  { sql: `DROP OPERATOR IF EXISTS nosch.===(${signature})` },
  {
    code: "UndeclaredOperator",
    refused: ["42883", "operator does not exist: integer === integer"],
    sql: `DROP OPERATOR ===(${signature})`,
  },
  { before: op, sql: `DROP OPERATOR ===(${signature}), ===(${signature})` },
  {
    code: "UndeclaredOperator",
    refused: ["42883", "operator does not exist: integer nosch.=== integer"],
    sql: `DROP OPERATOR nosch.===(${signature})`,
  },
  {
    code: "UndeclaredType",
    ours: "Type public.nosuch is not declared",
    refused: ["42704", 'type "nosuch" does not exist'],
    sql: "DROP OPERATOR ===(nosuch, integer)",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop operator =(integer,integer) because it is required by the database system",
    ],
    sql: `DROP OPERATOR =(${signature})`,
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop operator =(integer,integer) because it is required by the database system",
    ],
    sql: `DROP OPERATOR IF EXISTS pg_catalog.=(${signature}) CASCADE`,
  },
  // Shells can be dropped.
  { before: create(", COMMUTATOR = ====") + ";", sql: `DROP OPERATOR ====(${signature})` },
  // The drops that cascade.
  {
    before: `${beq} CREATE OPERATOR === (FUNCTION = beq, LEFTARG = int, RIGHTARG = int);`,
    code: "DependentObject",
    ours: "operator",
    refused: [
      "2BP01",
      "cannot drop function beq(integer,integer) because other objects depend on it. operator ===(integer,integer) depends on function beq(integer,integer)",
    ],
    sql: `DROP FUNCTION beq(${signature})`,
  },
  {
    before: `${beq} CREATE OPERATOR === (FUNCTION = beq, LEFTARG = int, RIGHTARG = int);`,
    sql: `DROP FUNCTION beq(${signature}) CASCADE`,
  },
  {
    before: `${beq} CREATE OPERATOR === (FUNCTION = beq, LEFTARG = int, RIGHTARG = int);`,
    sql: `DROP OPERATOR ===(${signature}); DROP FUNCTION beq(${signature})`,
  },
  {
    before: `${beq} CREATE OPERATOR === (FUNCTION = beq, LEFTARG = int, RIGHTARG = int);`,
    sql: `ALTER FUNCTION beq(${signature}) RENAME TO beq2; DROP FUNCTION beq2(${signature}) CASCADE`,
  },
  {
    before: `${beq} CREATE SCHEMA s; CREATE OPERATOR === (FUNCTION = beq, LEFTARG = int, RIGHTARG = int);`,
    sql: `ALTER FUNCTION beq(${signature}) SET SCHEMA s; DROP FUNCTION s.beq(${signature}) CASCADE`,
  },
  {
    before:
      "CREATE FUNCTION sel(internal, oid, internal, integer) RETURNS double precision LANGUAGE internal AS 'eqsel';" +
      create(", RESTRICT = sel") +
      ";",
    code: "DependentObject",
    ours: "operator",
    refused: [
      "2BP01",
      "cannot drop function sel(internal,oid,internal,integer) because other objects depend on it. operator ===(integer,integer) depends on function sel(internal,oid,internal,integer)",
    ],
    sql: "DROP FUNCTION sel(internal, oid, internal, integer)",
  },
  {
    before:
      "CREATE TYPE t AS ENUM ('a'); CREATE FUNCTION g(t, t) RETURNS boolean LANGUAGE sql AS 'SELECT true';",
    sql: "CREATE OPERATOR === (FUNCTION = g, LEFTARG = t, RIGHTARG = t)",
  },
  {
    before:
      "CREATE TYPE t AS ENUM ('a'); CREATE FUNCTION g(t, t) RETURNS boolean LANGUAGE sql AS 'SELECT true'; CREATE OPERATOR === (FUNCTION = g, LEFTARG = t, RIGHTARG = t);",
    code: "DependentObject",
    ours: "depends on type",
    refused: [
      "2BP01",
      "cannot drop type t because other objects depend on it. function g(t,t) depends on type t\noperator ===(t,t) depends on type t",
    ],
    sql: "DROP TYPE t",
  },
  {
    before:
      "CREATE TYPE t AS ENUM ('a'); CREATE FUNCTION g(t, t) RETURNS boolean LANGUAGE sql AS 'SELECT true'; CREATE OPERATOR === (FUNCTION = g, LEFTARG = t, RIGHTARG = t);",
    sql: "DROP TYPE t CASCADE",
  },
  {
    before: `CREATE SCHEMA s; ${beq} CREATE OPERATOR s.=== (FUNCTION = beq, LEFTARG = int, RIGHTARG = int);`,
    code: "DependentObject",
    ours: "operator s.===",
    refused: [
      "2BP01",
      "cannot drop schema s because other objects depend on it. operator s.===(integer,integer) depends on schema s",
    ],
    sql: "DROP SCHEMA s",
  },
  {
    before: `CREATE SCHEMA s; ${beq} CREATE OPERATOR s.=== (FUNCTION = beq, LEFTARG = int, RIGHTARG = int);`,
    sql: "DROP SCHEMA s CASCADE",
  },
  {
    before: `CREATE SCHEMA s; ${beq} CREATE OPERATOR s.=== (FUNCTION = beq, LEFTARG = int, RIGHTARG = int);`,
    sql: "ALTER SCHEMA s RENAME TO r; DROP OPERATOR r.===(integer, integer)",
  },
  // PGC-03-3: a call that resolves to a shell (`make_op`), also through an implicit cast and
  // `OPERATOR(schema.op)`; a declared operator resolves as a built-in one does.
  ...[
    "SELECT a ==== a AS x FROM t",
    "SELECT s ==== s AS x FROM t",
    "SELECT a OPERATOR(public.====) a AS x FROM t",
  ].map((select): Case => ({
    before: `${create(", COMMUTATOR = ====")}; CREATE TABLE t (a integer, s smallint);`,
    code: "UndeclaredOperator",
    refused: [
      "42883",
      `operator is only a shell: integer ${select.includes("OPERATOR") ? "public." : ""}==== integer`,
    ],
    sql: `CREATE VIEW v AS ${select}`,
  })),
  {
    before: `${create(", COMMUTATOR = ====")}; ${create("", "====")}; CREATE TABLE t (a integer, s smallint);`,
    sql: "CREATE VIEW v AS SELECT a ==== a AS x, s === s AS y, a OPERATOR(public.===) s AS z FROM t",
  },
];

/** The operators of the catalog: schema, name, operand types, result, flags and links by name. */
const stored = async (
  client: Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0],
): Promise<readonly (readonly unknown[])[]> =>
  values(
    client,
    `SELECT n.nspname || '.' || o.oprname, o.oprleft::regtype::text, o.oprright::regtype::text,
            o.oprcode::oid <> 0, o.oprcanmerge, o.oprcanhash,
            (SELECT c.oprname FROM pg_operator c WHERE c.oid = o.oprcom),
            (SELECT c.oprname FROM pg_operator c WHERE c.oid = o.oprnegate),
            o.oprrest::oid <> 0, o.oprjoin::oid <> 0
     FROM pg_operator o JOIN pg_namespace n ON n.oid = o.oprnamespace
     WHERE n.nspname NOT IN ('pg_catalog') ORDER BY 1, 2, 3`,
  );

/** The same rows from the model. */
const fromModel = (database: DatabaseSchema): readonly (readonly unknown[])[] =>
  (database.operators ?? [])
    .map((item) => {
      const type = (value: unknown) =>
        value === undefined ? "-" : (value as { readonly name: string }).name;
      const link = (key: string) =>
        (item.definition[key] as { readonly name: string } | undefined)?.name ?? null;
      return [
        `${item.identity.schema}.${item.identity.name}`,
        type(item.left),
        type(item.right),
        item.definition["postgresql:function"] !== undefined,
        item.definition["postgresql:merges"] === true,
        item.definition["postgresql:hashes"] === true,
        link("postgresql:commutator"),
        link("postgresql:negator"),
        item.definition["postgresql:restrict"] !== undefined,
        item.definition["postgresql:join"] !== undefined,
      ];
    })
    .toSorted((left, right) => String(left).localeCompare(String(right)));

/** Sequences whose catalog the model has to match, links and shells included. */
const sequences: readonly string[] = [
  create(", COMMUTATOR = ===, NEGATOR = !==, HASHES, MERGES, RESTRICT = eqsel, JOIN = eqjoinsel"),
  `${create(", COMMUTATOR = ====")}; ${create("", "====")}`,
  `${create(", COMMUTATOR = ====")}; ${create(", COMMUTATOR = ===", "====")}`,
  `${create(", NEGATOR = !==")}; ${create(", NEGATOR = ===", "!==")}`,
  `${create(", NEGATOR = !==")}; ${create("", "!==")}`,
  `${create(", COMMUTATOR = ====")}; DROP OPERATOR ====(${signature})`,
  `${create(", COMMUTATOR = ====")}; ${create("", "====")}; DROP OPERATOR ===(${signature})`,
  `${create(", COMMUTATOR = ====")}; ${create("", "====")}; DROP OPERATOR ====(${signature})`,
  `${create(", NEGATOR = !==")}; ${create(", NEGATOR = ===", "!==")}; DROP OPERATOR !==(${signature})`,
  `${create(", COMMUTATOR = ====, NEGATOR = !==")}; CREATE SCHEMA s; ALTER OPERATOR ===(${signature}) SET SCHEMA s`,
  `${create(", COMMUTATOR = ====")}; ${create("", "====")}; CREATE SCHEMA s; ALTER OPERATOR ====(${signature}) SET SCHEMA s`,
  `${create("")}; ${create("", "====")}; ${create("", "!==")}; ALTER OPERATOR ===(${signature}) SET (COMMUTATOR = ====, NEGATOR = !==, HASHES, MERGES, RESTRICT = eqsel, JOIN = eqjoinsel)`,
  `${create("")}; ${create("", "====")}; ALTER OPERATOR ===(${signature}) SET (COMMUTATOR = ====)`,
  `CREATE OPERATOR === (FUNCTION = int48eq, LEFTARG = int, RIGHTARG = bigint, COMMUTATOR = ===)`,
];

// The dependents of an operator (PGC-03-4): what uses `===`, with the text of the dependency.
const eqf =
  "CREATE FUNCTION eqf(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2'";
const declared = `${eqf}; CREATE OPERATOR === (FUNCTION = eqf, LEFTARG = integer, RIGHTARG = integer); CREATE TABLE u (a integer, b integer);`;
const users = [
  "CREATE VIEW v AS SELECT a FROM u WHERE a === b",
  "CREATE MATERIALIZED VIEW v AS SELECT a FROM u WHERE a === b",
  "CREATE TABLE w (x boolean DEFAULT (1 === 1))",
  "CREATE TABLE w (x integer, CONSTRAINT c CHECK (x === 1))",
  "CREATE INDEX i ON u (a) WHERE a === b",
  "CREATE INDEX i ON u ((a === b))",
  "CREATE TABLE w (x integer, y boolean GENERATED ALWAYS AS (x === 1) STORED)",
  "CREATE VIEW v AS SELECT a OPERATOR(public.===) b FROM u",
  "CREATE DOMAIN d AS integer CHECK (VALUE === 1)",
];
const dropOp = "DROP OPERATOR ===(integer, integer)";

/** What is left in `public` of the relations, the columns with defaults and the CHECKs of `w`. */
const remaining = (database: DatabaseSchema) => ({
  checks: (database.tables.find((item) => item.identity.name === "w")?.constraints ?? [])
    .filter((item) => item.kind === "Check")
    .map((item) => String(item.properties["name"])),
  columns: (database.tables.find((item) => item.identity.name === "w")?.columns ?? []).map(
    (column) =>
      column.name + (column.constraints.some((item) => item.kind === "Default") ? " default" : ""),
  ),
  relations: [
    ...database.tables.map((item) => item.identity.name),
    ...database.tables.flatMap((item) => (item.indexes ?? []).map((index) => index.name)),
    ...(database.views ?? []).map((item) => item.identity.name),
  ].sort(),
});

const catalog = async (client: import("pg").Client) => ({
  checks: (
    await client.query(
      "SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid = to_regclass('w') ORDER BY 1",
    )
  ).rows.map((row) => String(row.conname)),
  columns: (
    await client.query(
      "SELECT attname || CASE WHEN atthasdef THEN ' default' ELSE '' END AS c FROM pg_attribute WHERE attrelid = to_regclass('w') AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
    )
  ).rows.map((row) => String(row.c)),
  relations: (
    await client.query(
      "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'i', 'v', 'm') ORDER BY 1",
    )
  ).rows.map((row) => String(row.relname)),
});

const written = (database: DatabaseSchema): string =>
  String(
    Effect.runSync(schemaDocument.encode(Effect.runSync(fromDatabaseSchema(database)) as never)),
  );

export const operatorTests = (native: Native, server: NativeServer): void => {
  native("operators: DROP of an operator that a stored expression uses", async () => {
    const failures: string[] = [];
    for (const use of users) {
      try {
        await server.withDatabase(async (client) => {
          await client.query(`${declared} ${use};`);
          const engine = await outcome(client, dropOp);
          assert.equal(engine?.code, "2BP01", use);
          assert.ok(
            engine!.text.startsWith(
              "cannot drop operator ===(integer,integer) because other objects depend on it",
            ),
            engine!.text,
          );
          const [first] = diagnosticsOf(`${declared} ${use}; ${dropOp};`).refusals;
          assert.equal(first?.[0], "DependentObject", use);
          assert.ok(
            first![1]!.includes(
              "cannot drop operator ===(integer,integer) because other objects depend on it",
            ),
            `${use}: ${first![1]}`,
          );
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 8)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("operators: CASCADE drops what the engine drops", async () => {
    const failures: string[] = [];
    for (const use of users.filter((item) => !item.includes("DOMAIN"))) {
      try {
        await server.withDatabase(async (client) => {
          const sql = `${declared} ${use};`;
          await client.query(sql);
          await client.query(`${dropOp} CASCADE`);
          assert.deepEqual(
            remaining(modelOf(`${sql} ${dropOp} CASCADE;`)),
            await catalog(client),
            use,
          );
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 12)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("operators: DROP FUNCTION CASCADE drops the operator and its users", async () => {
    const sql = `${declared} CREATE VIEW v AS SELECT a FROM u WHERE a === b;`;
    await server.withDatabase(async (client) => {
      const engine = await outcome(client, `${sql} DROP FUNCTION eqf(integer, integer)`);
      assert.equal(engine?.code, "2BP01");
    });
    await server.withDatabase(async (client) => {
      await client.query(sql);
      await client.query("DROP FUNCTION eqf(integer, integer) CASCADE");
      assert.deepEqual(
        remaining(modelOf(`${sql} DROP FUNCTION eqf(integer, integer) CASCADE;`)),
        await catalog(client),
      );
      assert.equal(
        (await client.query("SELECT 1 FROM pg_operator WHERE oprname = '==='")).rowCount,
        0,
      );
    });
  });

  native("operators: SET SCHEMA keeps the uses, printed as the engine prints them", async () => {
    const sql = `${declared} CREATE SCHEMA s; CREATE VIEW v AS SELECT a === b AS r, a OPERATOR(public.===) b AS q FROM u; CREATE TABLE w (x boolean DEFAULT (1 === 1), CONSTRAINT c CHECK (1 === 1));`;
    const shown = async (client: import("pg").Client) => ({
      check: String(
        (
          await client.query(
            "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'c'",
          )
        ).rows[0].d,
      ),
      default: String(
        (await client.query("SELECT pg_get_expr(adbin, adrelid) AS d FROM pg_attrdef")).rows[0].d,
      ),
      view: String((await client.query("SELECT pg_get_viewdef('v'::regclass) AS d")).rows[0].d),
    });
    for (const [move, qualified] of [
      ["ALTER OPERATOR ===(integer, integer) SET SCHEMA s", "s"],
      [
        "ALTER OPERATOR ===(integer, integer) SET SCHEMA s; ALTER OPERATOR s.===(integer, integer) SET SCHEMA public",
        "public",
      ],
    ] as const) {
      await server.withDatabase(async (client) => {
        await client.query(sql);
        await client.query(move);
        const engine = await shown(client);
        const text = written(modelOf(`${sql} ${move};`));
        if (qualified === "s") {
          for (const printed of Object.values(engine)) {
            assert.ok(printed.includes("OPERATOR(s.===)"), printed);
          }
          assert.ok(text.includes("OPERATOR(s.===)"), text);
          assert.ok(!text.includes("OPERATOR(public.===)"), text);
        } else {
          for (const printed of Object.values(engine)) {
            assert.ok(printed.includes("==="), printed);
            assert.ok(!printed.includes("OPERATOR("), printed);
          }
        }
      });
    }
  });

  native("operators: acceptance and messages match the engine", async () => {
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
          if (item.limit === true) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            const [first] = ours.refusals;
            assert.ok(first !== undefined, `model refuses ${item.sql}`);
            assert.equal(first[0], item.code, item.sql);
            assert.ok(first[1]!.includes(item.ours!), `${item.sql}: ${first[1]}`);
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
            .slice(0, 14)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("operators: SET SCHEMA into a schema that has the operator", async () => {
    const sql = `${op} CREATE SCHEMA s; CREATE OPERATOR s.=== (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int);`;
    const move = `ALTER OPERATOR ===(${signature}) SET SCHEMA s`;
    await server.withDatabase(async (client) => {
      await client.query(sql);
      // The engine fails on its unique index, which names the schema by its oid.
      assert.equal((await outcome(client, move))?.code, "23505");
    });
    assert.equal(diagnosticsOf(`${sql} ${move};`).refusals[0]?.[0], "DuplicateOperator");
  });

  native(
    "operators: the model of a sequence is the catalog, shells and links included",
    async () => {
      const failures: string[] = [];
      for (const sql of sequences) {
        try {
          await server.withDatabase(async (client) => {
            await client.query(sql);
            assert.deepEqual(fromModel(modelOf(sql)), await stored(client), sql);
          });
        } catch (error) {
          failures.push(
            String((error as Error).message)
              .split("\n")
              .slice(0, 12)
              .join(" | "),
          );
        }
      }
      assert.deepEqual(failures, []);
    },
  );
};
