// Operator families and classes on PostgreSQL 18.7 (ADR 0073 Decisions 4.1, 4.2 and 14.4, PGC-04-3):
// `CREATE | ALTER | DROP OPERATOR FAMILY | CLASS`, the checks of `DefineOpFamily`, `DefineOpClass`
// and `AlterOpFamily`, each with the engine's SQLSTATE and message. The model of a sequence is
// compared with `pg_opfamily`, `pg_opclass`, `pg_amop` and `pg_amproc`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import type { Native } from "./expand-contract.ts";
import { values } from "./expand-contract.ts";
import { diagnosticsOf, outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  readonly before?: string;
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

const modelOf = (sql: string): DatabaseSchema => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(sql)))),
  );
  assert.ok(Result.isSuccess(result), `model accepts ${sql}`);
  return result.success;
};

const opc = (items: string, using = "btree", type = "int", family = "") =>
  `CREATE OPERATOR CLASS c FOR TYPE ${type} USING ${using}${family === "" ? "" : ` FAMILY ${family}`} AS ${items}`;
const fam = "CREATE OPERATOR FAMILY f USING btree;";
const clazz = `${opc("OPERATOR 1 <")};`;
const loose = `${fam} ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 < (int, int);`;
const gistFam = "CREATE OPERATOR FAMILY f USING gist;";
const gistLoose = `${gistFam} ALTER OPERATOR FAMILY f USING gist ADD OPERATOR 1 << (point, point);`;

const cmp = "CREATE FUNCTION cmp(int, int) RETURNS int LANGUAGE sql AS 'select 0';";
const lt = `CREATE FUNCTION lt(int, int) RETURNS bool LANGUAGE sql AS 'select true';
  CREATE OPERATOR <<< (LEFTARG = int, RIGHTARG = int, FUNCTION = lt);`;
const withFunction = `${cmp} ${opc("OPERATOR 1 <, FUNCTION 1 cmp(int, int)")};`;
const withOperator = `${lt} ${opc("OPERATOR 1 <<<")};`;
const looseFunction = `${cmp} ${fam} ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 (int, int) cmp(int, int);`;
const looseOperator = `${lt} ${fam} ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 <<< (int, int);`;
const enumClass = "CREATE TYPE t AS ENUM ('a');";
const enumMember = `${enumClass} CREATE OPERATOR CLASS c DEFAULT FOR TYPE t USING btree AS OPERATOR 1 = (anyenum, anyenum), FUNCTION 1 (t, t) btint4cmp(int, int);`;
const storageType = `${enumClass} CREATE OPERATOR CLASS c FOR TYPE point USING gist AS OPERATOR 1 <<, STORAGE t;`;
const inSchema =
  "CREATE SCHEMA s; CREATE OPERATOR FAMILY s.f USING btree; CREATE OPERATOR CLASS s.c FOR TYPE int USING btree AS OPERATOR 1 <;";
const method =
  "CREATE ACCESS METHOD am TYPE INDEX HANDLER bthandler; CREATE OPERATOR FAMILY f USING am; CREATE OPERATOR CLASS c FOR TYPE int USING am AS OPERATOR 1 <;";
const sortFamily =
  "CREATE OPERATOR FAMILY s USING btree; CREATE OPERATOR CLASS c FOR TYPE point USING gist AS OPERATOR 15 <-> (point, point) FOR ORDER BY s;";

const citextClass =
  "CREATE EXTENSION citext; CREATE OPERATOR CLASS c FOR TYPE citext USING btree AS FUNCTION 1 citext_cmp(citext, citext);";
const citextLoose = `CREATE EXTENSION citext; ${fam} ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 (int, int) citext_cmp(citext, citext);`;

// Index checks (PGC-04-5, ADR 0073 Decision 4.3): classes resolve in indexes, exclusion constraints,
// partition keys and range types.
const btreeItems =
  "OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 btint4cmp(int, int)";
const table = "CREATE TABLE tb (n int, p point);";
/** A class `c` for `int` that is not the default, and one for `point` that is. */
const intClass = `${table} ${opc(btreeItems)};`;
const pointClass = `${table} CREATE OPERATOR CLASS c DEFAULT FOR TYPE point USING btree AS FUNCTION 1 (point, point) btint4cmp(int, int);`;
const intIndex = `${intClass} CREATE INDEX i ON tb (n c);`;
const pointIndex = `${pointClass} CREATE INDEX i ON tb (p);`;
const exclusion = `${intClass} ALTER TABLE tb ADD CONSTRAINT x EXCLUDE USING btree (n c WITH =);`;
const partitioned = `${intClass} CREATE TABLE pt (n int) PARTITION BY RANGE (n c);`;
const rangeType = `${intClass} CREATE TYPE r AS RANGE (SUBTYPE = int, SUBTYPE_OPCLASS = c);`;
const customMethod = `${table} CREATE ACCESS METHOD am TYPE INDEX HANDLER bthandler; ${opc(btreeItems, "am", "int").replace("CLASS c", "CLASS c DEFAULT")};`;
const dependsOn = "other objects depend on it";

const cases: readonly Case[] = [
  // Index checks.
  { before: pointClass, sql: "CREATE INDEX i ON tb (p)" },
  { before: pointClass, sql: "CREATE INDEX i ON tb (p c)" },
  { before: intClass, sql: "CREATE INDEX i ON tb (n c)" },
  { before: intClass, sql: "CREATE INDEX i ON tb (n public.c)" },
  { before: intClass, sql: "ALTER TABLE tb ADD EXCLUDE USING btree (n c WITH =)" },
  { before: intClass, sql: "CREATE TABLE pt (n int) PARTITION BY RANGE (n c)" },
  { before: intClass, sql: "CREATE TYPE r AS RANGE (SUBTYPE = int, SUBTYPE_OPCLASS = c)" },
  { before: customMethod, sql: "CREATE INDEX i ON tb USING am (n)" },
  { before: customMethod, sql: "CREATE INDEX i ON tb USING am (n c)" },
  {
    before: pointClass,
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'operator class "nope" does not exist for access method "btree"'],
    sql: "CREATE INDEX i ON tb (p nope)",
  },
  {
    before: `${intClass} CREATE SCHEMA s;`,
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'operator class "s.c" does not exist for access method "btree"'],
    sql: "CREATE INDEX i ON tb (n s.c)",
  },
  {
    before: intClass,
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'operator class "nope" does not exist for access method "btree"'],
    sql: "ALTER TABLE tb ADD EXCLUDE USING btree (n nope WITH =)",
  },
  {
    before: intClass,
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'operator class "nope" does not exist for access method "btree"'],
    sql: "CREATE TABLE pt (n int) PARTITION BY RANGE (n nope)",
  },
  {
    before: intClass,
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'operator class "nope" does not exist for access method "btree"'],
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = int, SUBTYPE_OPCLASS = nope)",
  },
  {
    before: pointClass,
    code: "UnsupportedIndexMethodOption",
    refused: ["42804", 'operator class "c" does not accept data type integer'],
    sql: "CREATE INDEX i ON tb (n c)",
  },
  {
    before: customMethod,
    code: "UndeclaredOperatorClass",
    ours: "has no default operator class for access method",
    refused: ["42704", 'data type point has no default operator class for access method "am"'],
    sql: "CREATE INDEX i ON tb USING am (p)",
  },
  // What depends on a class.
  ...(
    [
      ["btree", intIndex],
      ["btree", pointIndex],
      ["btree", exclusion],
      ["btree", partitioned],
      ["btree", rangeType],
      ["am", `${customMethod} CREATE INDEX i ON tb USING am (n);`],
    ] as const
  ).flatMap(([using, before]): readonly Case[] => [
    ...(["CLASS", "FAMILY"] as const).map((kind): Case => ({
      before,
      code: "DependentObject",
      ours: `cannot drop operator ${kind.toLowerCase()} c for access method ${using} because ${dependsOn}`,
      refused: [
        "2BP01",
        `cannot drop operator ${kind.toLowerCase()} c for access method ${using} because ${dependsOn}`,
      ],
      sql: `DROP OPERATOR ${kind} c USING ${using}`,
    })),
    { before, sql: `DROP OPERATOR CLASS c USING ${using} CASCADE` },
    { before, sql: `DROP OPERATOR FAMILY c USING ${using} CASCADE` },
    { before, sql: `ALTER OPERATOR CLASS c USING ${using} RENAME TO d` },
    {
      before: `${before} CREATE SCHEMA s;`,
      sql: `ALTER OPERATOR CLASS c USING ${using} SET SCHEMA s`,
    },
  ]),
  // Accepted.
  { sql: opc("OPERATOR 1 <") },
  { sql: opc("OPERATOR 1 < (int, bigint)") },
  { sql: opc("STORAGE int") },
  { sql: opc("FUNCTION 1 int4pl(int, int)") },
  {
    sql: opc(
      "FUNCTION 1 (int, int) btint4cmp(int, int), FUNCTION 3 (int, bigint) in_range(int, int, int, bool, bool)",
    ),
  },
  { sql: opc("FUNCTION 1 hashint4(int), FUNCTION 2 hashint4extended(int, bigint)", "hash") },
  {
    sql: opc(
      "OPERATOR 1 << FOR SEARCH, OPERATOR 15 <-> (point, point) FOR ORDER BY float_ops, STORAGE box",
      "gist",
      "point",
    ),
  },
  { before: fam, sql: opc("OPERATOR 1 <", "btree", "int", "f") },
  {
    before: gistFam,
    sql: "ALTER OPERATOR FAMILY f USING gist ADD FUNCTION 1 (point, point) gist_point_consistent(internal, point, smallint, oid, internal)",
  },
  { before: fam, sql: "ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 (int, int) btint4cmp" },
  { before: loose, sql: "ALTER OPERATOR FAMILY f USING btree DROP OPERATOR 1 (int, int)" },
  { before: loose, sql: "ALTER OPERATOR FAMILY f USING btree DROP OPERATOR 1 (int)" },
  { before: clazz, sql: "DROP OPERATOR CLASS c USING btree; DROP OPERATOR FAMILY c USING btree" },
  { before: clazz, sql: "DROP OPERATOR FAMILY c USING btree" },
  { before: clazz, sql: "ALTER OPERATOR CLASS c USING btree RENAME TO d" },
  { before: `${fam} CREATE SCHEMA s;`, sql: "ALTER OPERATOR FAMILY f USING btree SET SCHEMA s" },
  { sql: "DROP OPERATOR CLASS IF EXISTS nosuch USING btree" },
  // CREATE OPERATOR FAMILY | CLASS: the method, the schema, the names.
  {
    code: "WrongObjectKind",
    refused: ["55000", 'access method "heap" is not of type INDEX'],
    sql: opc("OPERATOR 1 <", "heap"),
  },
  {
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: opc("OPERATOR 1 <", "nosuch"),
  },
  {
    code: "UndeclaredNamespace",
    ours: "Operator class c is in schema nosch",
    refused: ["3F000", 'schema "nosch" does not exist'],
    sql: "CREATE OPERATOR CLASS nosch.c FOR TYPE int USING btree AS OPERATOR 1 <",
  },
  {
    before: clazz,
    code: "DuplicateOperatorClass",
    refused: ["42710", 'operator class "c" for access method "btree" already exists'],
    sql: opc("OPERATOR 1 <"),
  },
  {
    before: fam,
    code: "DuplicateOperatorFamily",
    refused: ["42710", 'operator family "f" for access method "btree" already exists'],
    sql: "CREATE OPERATOR FAMILY f USING btree",
  },
  {
    code: "UndeclaredOperatorFamily",
    refused: ["42704", 'operator family "nof" does not exist for access method "btree"'],
    sql: opc("OPERATOR 1 <", "btree", "int", "nof"),
  },
  {
    code: "UndeclaredOperatorFamily",
    limit: true,
    ours: "operator family integer_ops is built in, which no schema file declares",
    sql: "CREATE OPERATOR CLASS c FOR TYPE point USING btree FAMILY integer_ops AS STORAGE point",
  },
  {
    code: "DuplicateOperatorClass",
    ours: 'could not make operator class "c" be default for type pg_catalog.int4. Operator class "int4_ops" already is the default.',
    refused: [
      "42710",
      'could not make operator class "c" be default for type pg_catalog.int4. Operator class "int4_ops" already is the default.',
    ],
    sql: "CREATE OPERATOR CLASS c DEFAULT FOR TYPE int USING btree AS OPERATOR 1 <",
  },
  {
    before:
      "CREATE OPERATOR CLASS c DEFAULT FOR TYPE point USING btree AS FUNCTION 1 btint4cmp(int, int);",
    code: "DuplicateOperatorClass",
    refused: [
      "42710",
      'could not make operator class "d" be default for type point. Operator class "c" already is the default.',
    ],
    sql: "CREATE OPERATOR CLASS d DEFAULT FOR TYPE point USING btree AS FUNCTION 1 btint4cmp(int, int)",
  },
  // Members.
  {
    code: "IncompatibleChange",
    refused: ["42P17", "invalid operator number 6, must be between 1 and 5"],
    sql: opc("OPERATOR 6 <"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "invalid operator number 0, must be between 1 and 5"],
    sql: opc("OPERATOR 0 <"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "invalid function number 7, must be between 1 and 6"],
    sql: opc("FUNCTION 7 btint4cmp(int, int)"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "invalid function number 4, must be between 1 and 3"],
    sql: opc("FUNCTION 4 hashint4(int)", "hash"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "index search operators must return boolean"],
    sql: opc("OPERATOR 1 +"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "index search operators must return boolean"],
    sql: opc("OPERATOR 1 <-> (point, point)", "gist", "point"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", 'access method "btree" does not support ordering operators'],
    sql: opc("OPERATOR 1 < (int, int) FOR ORDER BY float_ops"),
  },
  {
    code: "UndeclaredOperatorFamily",
    refused: ["42704", 'operator family "nof" does not exist for access method "btree"'],
    sql: opc("OPERATOR 15 <-> (point, point) FOR ORDER BY nof", "gist", "point"),
  },
  {
    code: "UndeclaredOperator",
    refused: ["42883", "operator does not exist: point < point"],
    sql: opc("OPERATOR 1 <", "btree", "point"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", 'storage type cannot be different from data type for access method "btree"'],
    sql: opc("STORAGE bigint"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "storage type specified more than once"],
    sql: opc("STORAGE box, STORAGE box", "gist", "point"),
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(integer, integer) does not exist"],
    sql: opc("FUNCTION 1 nosuch(int, int)"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "ordering comparison functions must have two arguments"],
    sql: opc("FUNCTION 1 int4abs(int)"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", 'ordering sort support functions must accept type "internal"'],
    sql: opc("FUNCTION 2 btint4cmp(int, int)"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "ordering in_range functions must have five arguments"],
    sql: opc("FUNCTION 3 btint4cmp(int, int)"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "ordering equal image functions must have one argument"],
    sql: opc("FUNCTION 4 btint4cmp(int, int)"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "invalid operator class options parsing function"],
    sql: opc("FUNCTION 5 btint4cmp(int, int)"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", 'btree skip support functions must accept type "internal"'],
    sql: opc("FUNCTION 6 btint4cmp(int, int)"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "hash function 1 must have one argument"],
    sql: opc("FUNCTION 1 btint4cmp(int, int)", "hash"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "hash function 2 must have two arguments"],
    sql: opc("FUNCTION 2 hashint4(int)", "hash"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "invalid operator class options parsing function"],
    sql: opc("FUNCTION 3 hashint4(int)", "hash"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "operator number 1 for (integer,integer) appears more than once"],
    sql: opc("OPERATOR 1 <, OPERATOR 1 <="),
  },
  {
    code: "IncompatibleChange",
    ours: "already exists in operator family",
    refused: ["23505", 'duplicate key value violates unique constraint "pg_amop_opr_fam_index"'],
    sql: opc("OPERATOR 1 <, OPERATOR 2 <"),
  },
  // ALTER OPERATOR FAMILY … ADD | DROP.
  {
    before: fam,
    code: "IncompatibleChange",
    refused: ["42601", "operator argument types must be specified in ALTER OPERATOR FAMILY"],
    sql: "ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 <",
  },
  {
    before: gistFam,
    code: "IncompatibleChange",
    refused: ["42P17", "associated data types must be specified for index support function"],
    sql: "ALTER OPERATOR FAMILY f USING gist ADD FUNCTION 3 pg_catalog.btint4cmp(int, int)",
  },
  {
    before: fam,
    code: "IncompatibleChange",
    refused: ["42601", "STORAGE cannot be specified in ALTER OPERATOR FAMILY"],
    sql: "ALTER OPERATOR FAMILY f USING btree ADD STORAGE int",
  },
  {
    before: loose,
    code: "DuplicateOperatorFamily",
    refused: ["42710", 'operator 1(integer,integer) already exists in operator family "f"'],
    sql: "ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 < (int, int)",
  },
  {
    before: gistLoose,
    code: "DuplicateOperatorFamily",
    refused: ["42710", 'operator 1(point,point) already exists in operator family "f"'],
    sql: "ALTER OPERATOR FAMILY f USING gist ADD OPERATOR 1 >> (point, point)",
  },
  {
    before: loose,
    code: "IncompatibleChange",
    ours: "already exists in operator family",
    refused: ["23505", 'duplicate key value violates unique constraint "pg_amop_opr_fam_index"'],
    sql: "ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 2 < (int, int)",
  },
  {
    before: `${fam} ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 btint4cmp(int, int);`,
    code: "DuplicateOperatorFamily",
    refused: ["42710", 'function 1(integer,integer) already exists in operator family "f"'],
    sql: "ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 btint4cmp(int, int)",
  },
  {
    before: fam,
    code: "UndeclaredOperator",
    refused: ["42704", 'operator 1(integer,integer) does not exist in operator family "f"'],
    sql: "ALTER OPERATOR FAMILY f USING btree DROP OPERATOR 1 (int, int)",
  },
  {
    before: fam,
    code: "UndeclaredFunction",
    refused: ["42704", 'function 1(integer,integer) does not exist in operator family "f"'],
    sql: "ALTER OPERATOR FAMILY f USING btree DROP FUNCTION 1 (int, int)",
  },
  {
    before: fam,
    code: "IncompatibleChange",
    refused: ["42601", "one or two argument types must be specified"],
    sql: "ALTER OPERATOR FAMILY f USING btree DROP OPERATOR 1 (int, int, int)",
  },
  {
    before: fam,
    code: "UndeclaredOperatorFamily",
    refused: ["42704", 'operator family "nof" does not exist for access method "btree"'],
    sql: "ALTER OPERATOR FAMILY nof USING btree ADD OPERATOR 1 < (int, int)",
  },
  {
    before: fam,
    code: "UndeclaredOperatorFamily",
    refused: ["42704", 'operator family "f" does not exist for access method "hash"'],
    sql: "ALTER OPERATOR FAMILY f USING hash ADD OPERATOR 1 = (int, int)",
  },
  // RENAME, SET SCHEMA, DROP.
  {
    before: `${fam} CREATE OPERATOR FAMILY g USING btree;`,
    code: "DuplicateOperatorFamily",
    refused: [
      "42710",
      'operator family "g" for access method "btree" already exists in schema "public"',
    ],
    sql: "ALTER OPERATOR FAMILY f USING btree RENAME TO g",
  },
  {
    before: `${fam} CREATE SCHEMA s; CREATE OPERATOR FAMILY s.f USING btree;`,
    code: "DuplicateOperatorFamily",
    refused: [
      "42710",
      'operator family "f" for access method "btree" already exists in schema "s"',
    ],
    sql: "ALTER OPERATOR FAMILY f USING btree SET SCHEMA s",
  },
  {
    before: `${clazz} ${opc("OPERATOR 1 <").replace("CLASS c", "CLASS d")};`,
    code: "DuplicateOperatorClass",
    refused: [
      "42710",
      'operator class "d" for access method "btree" already exists in schema "public"',
    ],
    sql: "ALTER OPERATOR CLASS c USING btree RENAME TO d",
  },
  {
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'operator class "nosuch" does not exist for access method "btree"'],
    sql: "ALTER OPERATOR CLASS nosuch USING btree RENAME TO d",
  },
  {
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'operator class "nosuch" does not exist for access method "btree"'],
    sql: "DROP OPERATOR CLASS nosuch USING btree",
  },
  {
    code: "UndeclaredOperatorFamily",
    refused: ["42704", 'operator family "nosuch" does not exist for access method "btree"'],
    sql: "DROP OPERATOR FAMILY nosuch USING btree",
  },
  {
    before: clazz,
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'operator class "c" does not exist for access method "hash"'],
    sql: "DROP OPERATOR CLASS c USING hash",
  },
  // Decision 14.4: built-in and extension classes and families.
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop operator class int4_ops for access method btree because it is required by the database system",
    ],
    sql: "DROP OPERATOR CLASS int4_ops USING btree",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop operator family integer_ops for access method btree because it is required by the database system",
    ],
    sql: "DROP OPERATOR FAMILY integer_ops USING btree",
  },
  {
    before: "CREATE EXTENSION btree_gist;",
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop operator class gist_int4_ops for access method gist because extension btree_gist requires it",
    ],
    sql: "DROP OPERATOR CLASS gist_int4_ops USING gist",
  },
  {
    before: "CREATE EXTENSION btree_gist;",
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop operator family gist_int4_ops for access method gist because extension btree_gist requires it",
    ],
    sql: "DROP OPERATOR FAMILY gist_int4_ops USING gist",
  },
  // What other statements do to classes and families (Decision 2.6): a class owns the members it
  // creates for its own type, and the other members of a family go with what they name.
  {
    before: withFunction,
    code: "DependentObject",
    ours: "operator class c for access method btree depends on function",
    refused: [
      "2BP01",
      "cannot drop function cmp(integer,integer) because other objects depend on it. operator class c for access method btree depends on function cmp(integer,integer)",
    ],
    sql: "DROP FUNCTION cmp(int, int)",
  },
  { before: withFunction, sql: "DROP FUNCTION cmp(int, int) CASCADE" },
  { before: looseFunction, sql: "DROP FUNCTION cmp(int, int)" },
  { before: looseFunction, sql: "DROP FUNCTION cmp(int, int) CASCADE" },
  {
    before: withOperator,
    code: "DependentObject",
    ours: "operator class c for access method btree depends on operator",
    refused: [
      "2BP01",
      "cannot drop operator <<<(integer,integer) because other objects depend on it. operator class c for access method btree depends on operator <<<(integer,integer)",
    ],
    sql: "DROP OPERATOR <<< (int, int)",
  },
  { before: withOperator, sql: "DROP OPERATOR <<< (int, int) CASCADE" },
  { before: looseOperator, sql: "DROP OPERATOR <<< (int, int)" },
  { before: looseOperator, sql: "DROP OPERATOR <<< (int, int) CASCADE" },
  { before: sortFamily, sql: "DROP OPERATOR FAMILY s USING btree" },
  { before: sortFamily, sql: "DROP OPERATOR FAMILY s USING btree CASCADE" },
  {
    before: enumMember,
    code: "DependentObject",
    ours: "operator class c for access method btree depends on type",
    refused: [
      "2BP01",
      "cannot drop type t because other objects depend on it. operator class c for access method btree depends on type t",
    ],
    sql: "DROP TYPE t",
  },
  { before: enumMember, sql: "DROP TYPE t CASCADE" },
  {
    before: storageType,
    code: "DependentObject",
    ours: "operator class c for access method gist depends on type",
    refused: [
      "2BP01",
      "cannot drop type t because other objects depend on it. operator class c for access method gist depends on type t",
    ],
    sql: "DROP TYPE t",
  },
  { before: storageType, sql: "DROP TYPE t CASCADE" },
  {
    before: `${enumClass} ${fam} ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 (t, t) btint4cmp(int, int);`,
    sql: "DROP TYPE t",
  },
  {
    before: inSchema,
    code: "DependentObject",
    ours: "operator family s.f for access method btree depends on schema s",
    refused: [
      "2BP01",
      "cannot drop schema s because other objects depend on it. operator family s.f for access method btree depends on schema s",
    ],
    sql: "DROP SCHEMA s",
  },
  { before: inSchema, sql: "DROP SCHEMA s CASCADE" },
  { before: method, sql: "DROP ACCESS METHOD am" },
  { before: method, sql: "DROP ACCESS METHOD am CASCADE" },
  {
    before: citextClass,
    code: "DependentObject",
    ours: "operator class c for access method btree",
    refused: [
      "2BP01",
      "cannot drop extension citext because other objects depend on it. operator class c for access method btree depends on",
    ],
    sql: "DROP EXTENSION citext",
  },
  { before: citextClass, sql: "DROP EXTENSION citext CASCADE" },
  { before: citextLoose, sql: "DROP EXTENSION citext" },
  // PostgreSQL accepts the changes of built-in and extension objects: a stated limit.
  {
    code: "UndeclaredOperatorClass",
    limit: true,
    ours: "operator class int4_ops is built in, which no schema file declares",
    sql: "ALTER OPERATOR CLASS int4_ops USING btree RENAME TO d",
  },
  {
    code: "UndeclaredOperatorFamily",
    limit: true,
    ours: "operator family integer_ops is built in, which no schema file declares",
    sql: "ALTER OPERATOR FAMILY integer_ops USING btree RENAME TO d",
  },
  {
    before: "CREATE EXTENSION btree_gist;",
    code: "UndeclaredOperatorClass",
    limit: true,
    ours: "operator class gist_int4_ops is provided by extension btree_gist, which no schema file declares",
    sql: "ALTER OPERATOR CLASS gist_int4_ops USING gist RENAME TO d",
  },
  {
    before: "CREATE EXTENSION btree_gist;",
    code: "UndeclaredOperatorFamily",
    limit: true,
    ours: "operator family gist_int4_ops is provided by extension btree_gist, which no schema file declares",
    sql: "ALTER OPERATOR FAMILY gist_int4_ops USING gist ADD FUNCTION 1 (bigint, bigint) btint8cmp",
  },
  {
    before: "CREATE EXTENSION btree_gist;",
    code: "UndeclaredOperatorFamily",
    limit: true,
    ours: "operator family gist_int4_ops is provided by extension btree_gist, which no schema file declares",
    sql: "CREATE OPERATOR CLASS c FOR TYPE point USING gist FAMILY gist_int4_ops AS STORAGE point",
  },
];

const sequences: readonly string[] = [
  // What other statements leave of classes, families and members.
  `${withFunction} DROP FUNCTION cmp(int, int) CASCADE`,
  `${cmp} ${fam} ${opc("OPERATOR 1 <, FUNCTION 1 cmp(int, int)", "btree", "int", "f")}; ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 < (int, bigint); DROP FUNCTION cmp(int, int) CASCADE`,
  `${withOperator} DROP OPERATOR <<< (int, int) CASCADE`,
  `${withOperator} DROP FUNCTION lt(int, int) CASCADE`,
  `${looseFunction} DROP FUNCTION cmp(int, int)`,
  `${looseOperator} ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 (int, int) btint4cmp; DROP OPERATOR <<< (int, int)`,
  `${fam} ${opc("OPERATOR 1 <, OPERATOR 1 < (int, bigint), FUNCTION 1 btint4cmp(int, int), FUNCTION 1 (int, bigint) btint48cmp(int, bigint)", "btree", "int", "f")}; DROP OPERATOR CLASS c USING btree`,
  `${opc("OPERATOR 1 << FOR SEARCH, FUNCTION 1 gist_point_consistent(internal, point, smallint, oid, internal)", "gist", "point")}; DROP OPERATOR CLASS c USING gist`,
  `${sortFamily} DROP OPERATOR FAMILY s USING btree`,
  `${sortFamily} DROP OPERATOR FAMILY s USING btree CASCADE`,
  `${enumMember} DROP TYPE t CASCADE`,
  `${storageType} DROP TYPE t CASCADE`,
  `${enumClass} ${fam} ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 (t, t) btint4cmp(int, int); DROP TYPE t`,
  `${inSchema} DROP SCHEMA s CASCADE`,
  `CREATE SCHEMA s; ${fam} CREATE OPERATOR CLASS s.c FOR TYPE int USING btree FAMILY f AS OPERATOR 1 <, OPERATOR 1 < (int, bigint); DROP SCHEMA s CASCADE`,
  `${method} DROP ACCESS METHOD am`,
  `${enumMember} ALTER TYPE t RENAME TO u`,
  `${withFunction} ALTER FUNCTION cmp(int, int) RENAME TO cmp2`,
  `CREATE SCHEMA s; ${withFunction} ALTER FUNCTION cmp(int, int) SET SCHEMA s`,
  `CREATE SCHEMA s; ${withOperator} ALTER OPERATOR <<< (int, int) SET SCHEMA s`,
  `${inSchema} ALTER SCHEMA s RENAME TO r`,
  `${citextClass} DROP EXTENSION citext CASCADE`,
  `${citextLoose} DROP EXTENSION citext`,
  opc(
    "OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 btint4cmp(int, int)",
  ),
  opc(
    "OPERATOR 1 < (int, bigint), OPERATOR 2 <= (int, bigint), FUNCTION 1 (int, bigint) btint4cmp(int, int), STORAGE int",
  ),
  "CREATE OPERATOR CLASS c DEFAULT FOR TYPE point USING btree AS FUNCTION 1 btint4cmp(int, int)",
  `${fam} ${opc("OPERATOR 1 <", "btree", "int", "f")}; ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 2 <= (int, int), FUNCTION 1 (int, int) btint4cmp`,
  `${loose} ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 < (int, bigint), FUNCTION 1 btint4cmp(int, int); ALTER OPERATOR FAMILY f USING btree DROP OPERATOR 1 (int, int)`,
  opc("FUNCTION 1 hashint4(int), FUNCTION 2 hashint4extended(int, bigint), OPERATOR 1 =", "hash"),
  opc(
    "OPERATOR 1 << FOR SEARCH, OPERATOR 15 <-> (point, point) FOR ORDER BY float_ops, STORAGE box, FUNCTION 1 gist_point_consistent(internal, point, smallint, oid, internal)",
    "gist",
    "point",
  ),
  `${clazz} DROP OPERATOR CLASS c USING btree`,
  `${clazz} DROP OPERATOR FAMILY c USING btree`,
  `${clazz} ALTER OPERATOR CLASS c USING btree RENAME TO d`,
  `${clazz} CREATE SCHEMA s; ALTER OPERATOR CLASS c USING btree SET SCHEMA s`,
  `${fam} CREATE SCHEMA s; ALTER OPERATOR FAMILY f USING btree SET SCHEMA s; ALTER OPERATOR FAMILY s.f USING btree RENAME TO g`,
];

const stored = async (
  client: Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0],
): Promise<readonly (readonly (readonly unknown[])[])[]> => [
  await values(
    client,
    `SELECT n.nspname || '.' || f.opfname, am.amname FROM pg_opfamily f
       JOIN pg_namespace n ON n.oid = f.opfnamespace JOIN pg_am am ON am.oid = f.opfmethod
     WHERE n.nspname <> 'pg_catalog' ORDER BY 1, 2`,
  ),
  await values(
    client,
    `SELECT n.nspname || '.' || c.opcname, am.amname, fn.nspname || '.' || f.opfname,
            c.opcintype::regtype::text, c.opcdefault,
            CASE WHEN c.opckeytype = 0 THEN '-' ELSE c.opckeytype::regtype::text END
     FROM pg_opclass c JOIN pg_namespace n ON n.oid = c.opcnamespace
       JOIN pg_am am ON am.oid = c.opcmethod JOIN pg_opfamily f ON f.oid = c.opcfamily
       JOIN pg_namespace fn ON fn.oid = f.opfnamespace
     WHERE n.nspname <> 'pg_catalog' ORDER BY 1, 2`,
  ),
  await values(
    client,
    `SELECT fn.nspname || '.' || f.opfname, a.amopstrategy, a.amoplefttype::regtype::text,
            a.amoprighttype::regtype::text, o.oprname, a.amoppurpose,
            (SELECT sf.opfname FROM pg_opfamily sf WHERE sf.oid = a.amopsortfamily)
     FROM pg_amop a JOIN pg_opfamily f ON f.oid = a.amopfamily
       JOIN pg_namespace fn ON fn.oid = f.opfnamespace JOIN pg_operator o ON o.oid = a.amopopr
     WHERE fn.nspname <> 'pg_catalog' ORDER BY 1, 2, 3, 4`,
  ),
  await values(
    client,
    `SELECT fn.nspname || '.' || f.opfname, p.amprocnum,
            CASE WHEN p.amproclefttype = 0 THEN '-' ELSE p.amproclefttype::regtype::text END,
            CASE WHEN p.amprocrighttype = 0 THEN '-' ELSE p.amprocrighttype::regtype::text END,
            pr.proname
     FROM pg_amproc p JOIN pg_opfamily f ON f.oid = p.amprocfamily
       JOIN pg_namespace fn ON fn.oid = f.opfnamespace JOIN pg_proc pr ON pr.oid = p.amproc
     WHERE fn.nspname <> 'pg_catalog' ORDER BY 1, 2, 3, 4`,
  ),
];

const text = (value: unknown): string =>
  value === undefined ? "-" : (value as { readonly name: string }).name;

/** The same rows from the model. */
const fromModel = (database: DatabaseSchema): readonly (readonly (readonly unknown[])[])[] => {
  const families = database.operatorFamilies ?? [];
  const where = (identity: { readonly name: string; readonly schema?: string }) =>
    `${identity.schema}.${identity.name}`;
  const sorted = (rows: readonly (readonly unknown[])[]) =>
    rows.toSorted((a, b) => String(a).localeCompare(String(b)));
  const operators = families.flatMap((family) =>
    [family.definition, ...(family.classes ?? []).map((item) => item.definition)].flatMap(
      (definition) =>
        (
          (definition["postgresql:operators"] as readonly Record<string, unknown>[] | undefined) ??
          []
        ).map((member) => [
          where(family.identity),
          member["strategy"],
          text(member["left"]),
          text(member["right"]),
          (member["operator"] as { name: string }).name,
          member["orderFamily"] === undefined ? "s" : "o",
          member["orderFamily"] === undefined
            ? null
            : (member["orderFamily"] as { name: string }).name,
        ]),
    ),
  );
  const functions = families.flatMap((family) =>
    [family.definition, ...(family.classes ?? []).map((item) => item.definition)].flatMap(
      (definition) =>
        (
          (definition["postgresql:functions"] as readonly Record<string, unknown>[] | undefined) ??
          []
        ).map((member) => [
          where(family.identity),
          member["support"],
          text(member["left"]),
          text(member["right"]),
          (member["function"] as { name: string }).name,
        ]),
    ),
  );
  return [
    sorted(families.map((family) => [where(family.identity), family.method])),
    sorted(
      families.flatMap((family) =>
        (family.classes ?? []).map((item) => [
          where(item.identity),
          family.method,
          where(family.identity),
          text(item.definition["postgresql:type"]),
          item.definition["postgresql:default"] === true,
          text(item.definition["postgresql:storage"]),
        ]),
      ),
    ),
    sorted(operators),
    sorted(functions),
  ];
};

const sortedRows = (rows: readonly (readonly unknown[])[]) =>
  rows.toSorted((a, b) => String(a).localeCompare(String(b)));

export const operatorClassTests = (native: Native, server: NativeServer): void => {
  native("operator classes: acceptance and messages match the engine", async () => {
    const failures: string[] = [];
    for (const item of cases) {
      try {
        const before = item.before === undefined ? "" : `${item.before} `;
        await server.withDatabase(async (client) => {
          if (before !== "") {
            await client.query(before);
          }
          const engine = await outcome(client, item.sql);
          const ours = diagnosticsOf(`${before}${item.sql};`);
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
          assert.equal(engine?.code, item.refused[0], `engine refuses ${item.sql}`);
          assert.ok(
            engine!.text.startsWith(item.refused[1]),
            `engine message of ${item.sql}: ${engine!.text}`,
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

  native("operator classes: the model of a sequence is the catalog", async () => {
    const failures: string[] = [];
    for (const sql of sequences) {
      try {
        await server.withDatabase(async (client) => {
          await client.query(sql);
          assert.deepEqual(
            fromModel(modelOf(sql)).map(sortedRows),
            (await stored(client)).map(sortedRows),
            sql,
          );
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 16)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("operator classes: index terms match pg_index and pg_get_indexdef", async () => {
    const failures: string[] = [];
    const written = [
      pointIndex,
      `${pointClass} CREATE INDEX i ON tb (p c);`,
      intIndex,
      exclusion,
      `${customMethod} CREATE INDEX i ON tb USING am (n);`,
      `${customMethod} CREATE INDEX i ON tb USING am (n c);`,
      `${intClass} CREATE SCHEMA s; ALTER OPERATOR CLASS c USING btree SET SCHEMA s; CREATE INDEX i ON tb (n s.c);`,
    ];
    for (const sql of written) {
      try {
        await server.withDatabase(async (client) => {
          await client.query(sql);
          // The class of each column, none for the default (`pg_get_indexdef` omits it too).
          const engine = await values(
            client,
            `SELECT c.relname,
                    (SELECT json_agg(CASE WHEN o.opcdefault THEN NULL ELSE o.opcname END ORDER BY u.ord)
                     FROM unnest(i.indclass::oid[]) WITH ORDINALITY AS u(oid, ord)
                       JOIN pg_opclass o ON o.oid = u.oid),
                    pg_get_indexdef(i.indexrelid)
             FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1`,
          );
          const database = modelOf(sql);
          const ours = database.tables.flatMap((item) => [
            ...(item.indexes ?? []).map((index) => [index.name, index.terms] as const),
            ...(item.constraints ?? []).flatMap((entry) =>
              entry.kind === "Exclude"
                ? [[entry.properties["name"], entry.properties["elements"]] as const]
                : [],
            ),
          ]);
          assert.deepEqual(
            ours
              .map(([name, terms]) => [
                name,
                (terms as readonly Record<string, unknown>[]).map(
                  (term) => term["opclass"] ?? null,
                ),
              ])
              .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
            engine.map(([name, classes]) => [name, classes]),
            sql,
          );
          for (const [, classes, definition] of engine) {
            for (const name of classes as readonly (string | null)[]) {
              assert.equal(
                name === null || String(definition).includes(name),
                true,
                `${sql}: ${String(definition)}`,
              );
            }
          }
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 16)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });
};

// What a member of a class depends on (ADR 0073 Decision 2.6): `class` when it has an `INTERNAL`
// dependency on the class, `family` otherwise, per method (`amadjustmembers`).
const options = "gtsvector_options(internal)";
const supports = (numbers: readonly number[], optionsAt: number): string =>
  numbers
    .map((number) => `FUNCTION ${number} ${number === optionsAt ? options : "btint4cmp(int, int)"}`)
    .join(", ");

const depends: readonly {
  readonly expect: readonly string[];
  readonly options?: number;
  readonly sql: string;
}[] = [
  {
    // Required: consistent, union, penalty, picksplit, same. Optional: the others.
    expect: [
      ...[1, 2, 5, 6, 7].map((n) => `function ${n} point>point class`),
      ...[3, 4, 8, 9, 10, 11, 12].map((n) => `function ${n} point>point family`),
      "operator 1 point>point family",
    ],
    options: 10,
    sql: `CREATE OPERATOR CLASS c FOR TYPE point USING gist AS OPERATOR 1 <<, ${supports([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 10)}`,
  },
  {
    // A required function is the class's whatever its types; operators, also ordering ones, are the family's.
    expect: [
      "function 1 point>box class",
      "function 8 point>box family",
      "operator 11 point>box family",
      "operator 15 point>point order family",
    ],
    sql: `CREATE OPERATOR FAMILY s USING btree; CREATE OPERATOR CLASS c FOR TYPE point USING gist AS OPERATOR 15 <->(point, point) FOR ORDER BY s, OPERATOR 11 <@(point, box), FUNCTION 1 (point, box) btint4cmp(int, int), FUNCTION 8 (point, box) btint4cmp(int, int)`,
  },
  {
    // Required: extract value and extract query; compare, consistent, triconsistent and options are soft.
    expect: [
      ...[2, 3].map((n) => `function ${n} integer>integer class`),
      ...[1, 4, 5, 6, 7].map((n) => `function ${n} integer>integer family`),
      "operator 1 integer>integer family",
    ],
    options: 7,
    sql: `CREATE OPERATOR CLASS c FOR TYPE int USING gin AS OPERATOR 1 =, ${supports([1, 2, 3, 4, 5, 6, 7], 7)}`,
  },
  {
    // Required: 1 to 5. Optional: compress and options.
    expect: [
      ...[1, 2, 3, 4, 5].map((n) => `function ${n} integer>integer class`),
      ...[6, 7].map((n) => `function ${n} integer>integer family`),
      "operator 1 integer>integer family",
    ],
    options: 7,
    sql: `CREATE OPERATOR CLASS c FOR TYPE int USING spgist AS OPERATOR 1 <, ${supports([1, 2, 3, 4, 5, 6, 7], 7)}`,
  },
  {
    // Only the same-type operator and comparison function; the cross-type ones and the other
    // support functions are the family's.
    expect: [
      "function 1 integer>bigint family",
      "function 1 integer>integer class",
      "function 2 integer>bigint family",
      "function 2 integer>integer family",
      "function 3 integer>bigint family",
      "function 3 integer>integer family",
      "function 4 integer>integer family",
      "function 5 integer>integer family",
      "operator 1 integer>bigint family",
      "operator 1 integer>integer class",
      "operator 3 integer>bigint family",
    ],
    options: 5,
    sql: `CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 1 <, OPERATOR 1 <(int, bigint), OPERATOR 3 =(int, bigint), FUNCTION 1 btint4cmp(int, int), FUNCTION 2 btint4sortsupport(internal), FUNCTION 3 in_range(int4, int4, int4, bool, bool), FUNCTION 4 btequalimage(oid), FUNCTION 5 ${options}, FUNCTION 1 (int, bigint) btint48cmp(int, bigint), FUNCTION 3 in_range(int4, int4, int8, bool, bool), FUNCTION 2 (int, bigint) btint4sortsupport(internal)`,
  },
  {
    expect: [
      "function 1 integer>integer class",
      "function 2 integer>integer family",
      "function 3 integer>integer family",
      "operator 1 integer>integer class",
    ],
    options: 3,
    sql: `CREATE OPERATOR CLASS c FOR TYPE int USING hash AS OPERATOR 1 =, FUNCTION 1 hashint4(int), FUNCTION 2 hashint4extended(int, bigint), FUNCTION 3 ${options}`,
  },
  {
    expect: [
      "function 1 integer>bigint family",
      "function 2 integer>bigint family",
      "operator 1 integer>bigint family",
    ],
    sql: "CREATE OPERATOR CLASS c FOR TYPE int USING hash AS OPERATOR 1 =(int, bigint), FUNCTION 1 (int, bigint) hashint8(bigint), FUNCTION 2 (int, bigint) hashint8extended(bigint, bigint)",
  },
  {
    // BRIN has no `amadjustmembers`: everything is the class's, cross-type members too.
    expect: [
      "function 1 integer>bigint class",
      ...[1, 2, 3, 4, 5].map((n) => `function ${n} integer>integer class`),
      "operator 1 integer>bigint class",
      "operator 1 integer>integer class",
    ],
    options: 5,
    sql: `CREATE OPERATOR CLASS c FOR TYPE int USING brin AS OPERATOR 1 <, OPERATOR 1 <(int, bigint), ${supports([1, 2, 3, 4, 5], 5)}, FUNCTION 1 (int, bigint) btint48cmp(int, bigint)`,
  },
];

const memberLines = (
  definition: Record<string, unknown>,
  owner: "class" | "family",
): readonly string[] => [
  ...(
    (definition["postgresql:operators"] as readonly Record<string, unknown>[] | undefined) ?? []
  ).map(
    (member) =>
      `operator ${member["strategy"]} ${text(member["left"])}>${text(member["right"])}${member["orderFamily"] === undefined ? "" : " order"} ${owner}`,
  ),
  ...(
    (definition["postgresql:functions"] as readonly Record<string, unknown>[] | undefined) ?? []
  ).map(
    (member) =>
      `function ${member["support"]} ${text(member["left"])}>${text(member["right"])} ${owner}`,
  ),
];

export const operatorClassDependencyTests = (native: Native, server: NativeServer): void => {
  native("operator classes: members depend on the class or on the family", async () => {
    for (const item of depends) {
      await server.withDatabase(async (client) => {
        await client.query(item.sql);
        const rows = await values(
          client,
          `SELECT 'operator ' || a.amopstrategy || ' ' || a.amoplefttype::regtype || '>' || a.amoprighttype::regtype
                  || CASE WHEN a.amoppurpose = 'o' THEN ' order' ELSE '' END
                  || CASE WHEN EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_amop'::regclass
                       AND d.objid = a.oid AND d.refclassid = 'pg_opclass'::regclass AND d.deptype = 'i')
                     THEN ' class' ELSE ' family' END
           FROM pg_amop a JOIN pg_opfamily f ON f.oid = a.amopfamily WHERE f.opfnamespace = 'public'::regnamespace
           UNION ALL
           SELECT 'function ' || p.amprocnum || ' ' || p.amproclefttype::regtype || '>' || p.amprocrighttype::regtype
                  || CASE WHEN EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_amproc'::regclass
                       AND d.objid = p.oid AND d.refclassid = 'pg_opclass'::regclass AND d.deptype = 'i')
                     THEN ' class' ELSE ' family' END
           FROM pg_amproc p JOIN pg_opfamily f ON f.oid = p.amprocfamily WHERE f.opfnamespace = 'public'::regnamespace`,
        );
        const engine = rows.map((row) => String(row[0])).toSorted();
        assert.deepEqual(engine, item.expect.toSorted(), item.sql);
        // The rule `splitClass` applies agrees with the engine: the model of the class, canonical,
        // keeps the members the engine ties to the class and moves the others to the family.
        const canonical = Effect.runSync(canonicalDatabaseSchema(modelOf(item.sql)));
        const family = canonical.operatorFamilies?.find((entry) => entry.classes !== undefined);
        const ours = [
          ...memberLines(family!.definition, "family"),
          ...(family!.classes ?? []).flatMap((own) => memberLines(own.definition, "class")),
        ];
        // The engine gives an options function of CREATE OPERATOR CLASS the class's type, replay none.
        const typed = (line: string) => !line.startsWith(`function ${item.options} `);
        assert.deepEqual(
          ours.filter(typed).toSorted(),
          item.expect.filter(typed).toSorted(),
          `model of ${item.sql}`,
        );
      });
    }
  });
};
