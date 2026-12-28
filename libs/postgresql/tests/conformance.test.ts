// Conformance checks of ADR 0003 Decision 7 for the PostgreSQL grammar: every rule has accepted
// and rejected fixtures, round-trip symmetry, formatting stability, JSON restoration of the AST,
// the model chain, and independence of grammar instances.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import {
  assertIndependent,
  captureIsolation,
  grammarConformance,
  modelConformance,
  replayConformance,
} from "@uncutsql/conformance";
import type { RuleCorpus, TextRule } from "@uncutsql/conformance";
import type { SemanticSubject } from "@uncutsql/core";
import { differences, equivalences, schemas } from "@uncutsql/postgresql/conformance";

import { conditionalFunctions, sqlValueFunctions } from "../src/codecs/expression/types.ts";
import { typeNames } from "../src/codecs/type-name.ts";
import {
  binaryPrecedence,
  dialect,
  fromDatabaseSchema,
  grammar,
  languageService,
  logicalPrecedence,
  postgresqlGrammar,
  precedence,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import {
  columnNameKeywords,
  reservedKeywords,
  typeFunctionNameKeywords,
  unreservedKeywords,
} from "../src/lexer/keywords.ts";
import { postgresLexicon, trivia } from "../src/tokens.ts";

// ---------------------------------------------------------------------------
// Fixtures and the snapshot taken before any other grammar exists in this process.

const fixtures = new URL("./fixtures/schema/", import.meta.url);
// `valid-triggers` stays out of `valid`, which holds only what migrations and the driver support.
const directories = [
  "valid",
  "valid-triggers",
  "valid-enums",
  "valid-concurrent",
  "valid-functions",
  "rejected/invalid",
  "rejected/out-of-scope",
] as const;

/** The `.sql` files of a fixture directory, as paths relative to `fixtures/schema/`. */
const filesOf = (directory: string): readonly string[] =>
  globSync("*.sql", { cwd: new URL(`${directory}/`, fixtures) })
    .filter((file) => !file.endsWith(".setup.sql"))
    .map((file) => `${directory}/${file}`)
    .toSorted();

const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const textRule = <A>(codec: Codec<A>): TextRule => document(codec, trivia) as unknown as TextRule;

/** Decodes and re-encodes `text`, or describes the rejection. */
const format = (rule: TextRule, text: string): string => {
  const result = run(Effect.result(rule.decode(text)));
  return Result.isSuccess(result)
    ? run(rule.encode(result.success))
    : `rejected: ${String(result.failure)}`;
};

/** The output of the default schema codec for every fixture file. */
const formatCorpus = (rule: TextRule = textRule(schema)): ReadonlyMap<string, string> =>
  new Map(
    directories.flatMap((directory) =>
      filesOf(directory).map((file) => [file, format(rule, source(file))] as const),
    ),
  );

/** The exported module-level word lists and tables that grammars read. */
const sharedState = () => ({
  binaryPrecedence: Object.entries(binaryPrecedence),
  columnNameKeywords: [...columnNameKeywords],
  conditionalFunctions: [...conditionalFunctions],
  lexicon: Object.entries(postgresLexicon).map(([category, words]) => [category, [...words]]),
  logicalPrecedence: Object.entries(logicalPrecedence),
  precedence: Object.entries(precedence),
  reservedKeywords: [...reservedKeywords],
  sqlValueFunctions: [...sqlValueFunctions],
  typeFunctionNameKeywords: [...typeFunctionNameKeywords],
  typeNames: [...typeNames],
  unreservedKeywords: [...unreservedKeywords],
});

const isolation = captureIsolation({ corpus: () => formatCorpus(), sharedState });

// ---------------------------------------------------------------------------
// The corpus: inputs for every rule of the grammar.

// `valid-concurrent` stays out of `valid` too: migrations refuse the `CONCURRENTLY` opt-in.
// `valid-functions` too: the driver does not read SQL-standard function bodies or composite types yet.
const valid = [
  ...filesOf("valid"),
  ...filesOf("valid-triggers"),
  ...filesOf("valid-enums"),
  ...filesOf("valid-concurrent"),
  ...filesOf("valid-functions"),
];
const rejected = [...filesOf("rejected/invalid"), ...filesOf("rejected/out-of-scope")];

// Fixtures the grammar parses and the model rejects (toDatabaseSchema), confirmed by PostgreSQL.
const parsesButInvalid = new Set([
  "rejected/invalid/alter-default-generated.sql",
  "rejected/invalid/alter-default-identity.sql",
  "rejected/invalid/alter-sequence-undeclared.sql",
  "rejected/invalid/alter-sequence-owner-schema.sql",
  "rejected/invalid/references-undeclared-table.sql",
  "rejected/invalid/references-undeclared-column.sql",
  "rejected/invalid/view-undeclared-relation.sql",
  "rejected/out-of-scope/alter-sequence-duplicate-owner.sql",
  "rejected/invalid/sequence-increment-zero.sql",
  "rejected/invalid/sequence-as-type.sql",
  "rejected/invalid/sequence-min-max.sql",
  "rejected/invalid/sequence-bound-type.sql",
  "rejected/invalid/sequence-start-bounds.sql",
  "rejected/invalid/sequence-cache-zero.sql",
  "rejected/invalid/sequence-owner-schema.sql",
  "rejected/invalid/sequence-owner-table.sql",
  "rejected/invalid/sequence-owner-column.sql",
  "rejected/invalid/sequence-name-collision.sql",
  "rejected/invalid/function-argument-default-undeclared.sql",
  "rejected/invalid/function-declared-later.sql",
  "rejected/invalid/function-not-immutable-generated.sql",
  "rejected/invalid/function-not-immutable-index.sql",
  "rejected/invalid/function-not-immutable-predicate.sql",
  "rejected/invalid/function-set-returning-check.sql",
  "rejected/invalid/function-set-returning-default.sql",
  "rejected/invalid/function-set-returning-generated.sql",
  "rejected/invalid/function-set-returning-index.sql",
  "rejected/invalid/function-undeclared-qualified.sql",
  "rejected/invalid/function-undeclared.sql",
  "rejected/invalid/function-virtual-user.sql",
  "rejected/invalid/function-wrong-arity.sql",
  "rejected/invalid/index-qualified-operator-class.sql",
  "rejected/invalid/index-unknown-method.sql",
  "rejected/invalid/index-unknown-operator-class.sql",
  "rejected/out-of-scope/function-ambiguous-builtin.sql",
  "rejected/out-of-scope/function-trigger-check.sql",
  "rejected/invalid/nextval-undeclared.sql",
  "rejected/invalid/nextval-generated.sql",
  "rejected/out-of-scope/sequence-owner-view.sql",
  "rejected/out-of-scope/regclass-cast.sql",
  "rejected/out-of-scope/nextval-text-argument.sql",
  "rejected/out-of-scope/nextval-nested.sql",
  "rejected/out-of-scope/nextval-check.sql",
  "rejected/out-of-scope/currval-default.sql",
  "rejected/out-of-scope/nextval-not-a-sequence.sql",
]);

const table = `CREATE TABLE IF NOT EXISTS app.t (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, a text NOT NULL DEFAULT 'x', CONSTRAINT ck CHECK (a <> ''))`;

const createCollation = {
  accepted: [
    "CREATE COLLATION c (LOCALE = 'C')",
    "create collation if not exists s.c (provider = icu, locale = 'und', deterministic = false)",
    "CREATE COLLATION c (LC_COLLATE = 'C', LC_CTYPE = 'C', RULES = '&a < g', VERSION = '1')",
    'CREATE COLLATION c FROM pg_catalog."POSIX"',
  ],
  rejected: [
    "CREATE COLLATION c",
    "CREATE COLLATION c ()",
    "CREATE COLLATION c (what = 1)",
    "CREATE COLLATION c (locale = 'C', locale = 'D')",
    "CREATE TABLE t ()",
  ],
};
const alterCollation = {
  accepted: [
    "ALTER COLLATION c REFRESH VERSION",
    "alter collation s.c rename to d",
    "ALTER COLLATION c OWNER TO CURRENT_ROLE",
    "ALTER COLLATION c SET SCHEMA s",
  ],
  rejected: ["ALTER COLLATION c", "ALTER COLLATION c RENAME d", "ALTER TYPE c REFRESH VERSION"],
};
const alterSchema = {
  accepted: [
    "ALTER SCHEMA a RENAME TO b",
    `alter schema "A" rename to "B"`,
    "ALTER SCHEMA a OWNER TO alice",
    "ALTER SCHEMA a OWNER TO SESSION_USER",
  ],
  rejected: [
    "ALTER SCHEMA",
    "ALTER SCHEMA a",
    "ALTER SCHEMA a RENAME b",
    "ALTER SCHEMA a SET SCHEMA b",
    "ALTER SCHEMA s.a RENAME TO b",
  ],
};
const alterView = {
  accepted: [
    "ALTER VIEW v ALTER COLUMN a SET DEFAULT 0",
    "alter view if exists s.v alter a drop default",
    "ALTER VIEW v OWNER TO CURRENT_USER",
    "ALTER VIEW v RENAME a TO b",
    "ALTER VIEW v RENAME TO w",
    "ALTER VIEW v SET SCHEMA s",
    "ALTER VIEW v SET (security_barrier = true, check_option = local)",
    "ALTER VIEW v RESET (check_option)",
  ],
  rejected: [
    "ALTER VIEW v",
    "ALTER VIEW v RENAME w",
    "ALTER VIEW v ALTER a SET DEFAULT",
    "ALTER VIEW v SET SCHEMA",
    "ALTER VIEW v OWNER TO a, SET (security_barrier)",
    "ALTER TABLE v RENAME TO w",
  ],
};
const alterMaterializedView = {
  accepted: [
    "ALTER MATERIALIZED VIEW v SET (fillfactor = 70), CLUSTER ON i",
    "alter materialized view if exists s.v set without cluster",
    "ALTER MATERIALIZED VIEW v ALTER COLUMN a SET STATISTICS 100, ALTER b SET STORAGE EXTERNAL, ALTER b SET COMPRESSION pglz",
    "ALTER MATERIALIZED VIEW v ALTER a SET (n_distinct = 10), ALTER a RESET (n_distinct)",
    "ALTER MATERIALIZED VIEW v SET ACCESS METHOD DEFAULT, SET TABLESPACE t, RESET (fillfactor), OWNER TO CURRENT_USER",
    "ALTER MATERIALIZED VIEW v RENAME a TO b",
    "ALTER MATERIALIZED VIEW v RENAME TO w",
    "ALTER MATERIALIZED VIEW v SET SCHEMA s",
    "ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION e",
    "ALTER MATERIALIZED VIEW s.v NO DEPENDS ON EXTENSION e",
    "ALTER MATERIALIZED VIEW ALL IN TABLESPACE a OWNED BY u, CURRENT_USER SET TABLESPACE b NOWAIT",
  ],
  rejected: [
    "ALTER MATERIALIZED VIEW v",
    "ALTER MATERIALIZED VIEW v RENAME w",
    "ALTER MATERIALIZED VIEW v RENAME TO w, SET SCHEMA s",
    "ALTER MATERIALIZED VIEW v SET (fillfactor = 70), RENAME TO w",
    "ALTER MATERIALIZED VIEW IF EXISTS v DEPENDS ON EXTENSION e",
    "ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION e, CLUSTER ON i",
    "ALTER MATERIALIZED VIEW v ADD COLUMN a integer",
    "ALTER VIEW v RENAME TO w",
  ],
};
const dropCollation = {
  accepted: [
    "DROP COLLATION c",
    "drop collation if exists a, s.b cascade",
    "DROP COLLATION c RESTRICT",
  ],
  rejected: ["DROP COLLATION", "DROP COLLATION a,", "DROP COLLATION IF c", "DROP TYPE c"],
};
const createDomain = {
  accepted: [
    "CREATE DOMAIN d AS integer",
    "create domain s.d text collate \"C\" default 'x' not null check (value <> '') constraint c check (length(value) < 10) null",
    "CREATE DOMAIN d integer[]",
  ],
  rejected: [
    "CREATE DOMAIN d",
    "CREATE DOMAIN d AS integer CHECK (VALUE > 0) NOT VALID",
    "CREATE DOMAIN d AS integer DEFAULT (SELECT 1)",
    "CREATE DOMAIN d AS integer CONSTRAINT c",
    "CREATE TABLE t ()",
  ],
};
const alterDomain = {
  accepted: [
    "ALTER DOMAIN d SET DEFAULT 0",
    "alter domain s.d drop default",
    "ALTER DOMAIN d SET NOT NULL",
    "ALTER DOMAIN d DROP NOT NULL",
    "ALTER DOMAIN d ADD CONSTRAINT c CHECK (VALUE > 0) NOT VALID",
    "ALTER DOMAIN d ADD NOT NULL",
    "ALTER DOMAIN d DROP CONSTRAINT IF EXISTS c CASCADE",
    "ALTER DOMAIN d RENAME CONSTRAINT c TO e",
    "ALTER DOMAIN d VALIDATE CONSTRAINT c",
    "ALTER DOMAIN d OWNER TO CURRENT_ROLE",
    "ALTER DOMAIN d RENAME TO e",
    "ALTER DOMAIN d SET SCHEMA s",
  ],
  rejected: [
    "ALTER DOMAIN d",
    "ALTER DOMAIN d ADD NULL",
    "ALTER DOMAIN d ADD NOT NULL NOT VALID",
    "ALTER DOMAIN d RENAME CONSTRAINT c e",
    "ALTER TYPE d SET DEFAULT 0",
  ],
};
const dropDomain = {
  accepted: ["DROP DOMAIN d", "drop domain if exists a, s.b cascade", "DROP DOMAIN d RESTRICT"],
  rejected: ["DROP DOMAIN", "DROP DOMAIN a,", "DROP DOMAIN IF d", "DROP TYPE"],
};
const alterType = {
  accepted: [
    "ALTER TYPE s.t ADD VALUE 'a'",
    "alter type t add value 'a' before 'b'",
    `ALTER TYPE s.t RENAME TO "U"`,
    "alter type t rename value 'a' to 'b'",
    "ALTER TYPE t ADD VALUE IF NOT EXISTS 'a'",
    "ALTER TYPE t SET SCHEMA s",
    "alter type t owner to current_user",
    "ALTER TYPE t RENAME ATTRIBUTE a TO b CASCADE",
    "ALTER TYPE t ADD ATTRIBUTE a integer, DROP ATTRIBUTE IF EXISTS b, ALTER ATTRIBUTE c SET DATA TYPE text",
    "ALTER TYPE t SET (receive = f, send = none, storage = main)",
  ],
  rejected: [
    "ALTER TYPE t DROP VALUE 'a'",
    "ALTER TYPE t SET (input = f)",
    "ALTER TYPE t SET ()",
    "ALTER TYPE t ADD ATTRIBUTE a integer, ADD VALUE 'x'",
    "CREATE TABLE t ()",
  ],
};
const dropType = {
  accepted: [
    "DROP TYPE t",
    `drop type s."T"`,
    "DROP TYPE IF EXISTS a, s.b CASCADE",
    "DROP TYPE t RESTRICT",
  ],
  rejected: ["DROP TYPE", "DROP TYPE a,", "DROP TYPE IF t", "DROP VIEW v"],
};
const dropSchema = {
  accepted: [
    "DROP SCHEMA s",
    `drop schema "S"`,
    "DROP SCHEMA IF EXISTS a, s CASCADE",
    "DROP SCHEMA a RESTRICT",
  ],
  rejected: [
    "DROP SCHEMA",
    "DROP SCHEMA a,",
    "DROP SCHEMA IF s",
    "DROP SCHEMA s CASCADE RESTRICT",
    "DROP TYPE s",
  ],
};
const dropExtension = {
  accepted: [
    "DROP EXTENSION citext",
    `drop extension "uuid-ossp"`,
    "DROP EXTENSION IF EXISTS a, b CASCADE",
    "DROP EXTENSION a RESTRICT",
  ],
  rejected: ["DROP EXTENSION", "DROP EXTENSION a,", "DROP TYPE e"],
};
const alterExtension = {
  accepted: [
    "ALTER EXTENSION citext UPDATE TO '1.8'",
    `alter extension "uuid-ossp" update to v2`,
    "ALTER EXTENSION e UPDATE",
    "ALTER EXTENSION e SET SCHEMA s",
    "ALTER EXTENSION e ADD TABLE t",
    "ALTER EXTENSION e DROP FUNCTION s.f(int, VARIADIC text[])",
    "ALTER EXTENSION e ADD AGGREGATE a(*)",
    "ALTER EXTENSION e ADD CAST (int AS text)",
    "ALTER EXTENSION e DROP OPERATOR s.=== (NONE, int)",
    "ALTER EXTENSION e ADD OPERATOR CLASS c USING btree",
    "ALTER EXTENSION e ADD PROCEDURAL LANGUAGE l",
    "ALTER EXTENSION e ADD TRANSFORM FOR int LANGUAGE plpgsql",
    "ALTER EXTENSION e ADD TEXT SEARCH CONFIGURATION s.c",
  ],
  rejected: [
    "ALTER EXTENSION e ADD",
    "ALTER EXTENSION e ADD INDEX i",
    "ALTER EXTENSION e ADD AGGREGATE a",
    "ALTER EXTENSION e UPDATE TO",
    "ALTER TABLE e",
  ],
};
const dropSequence = {
  accepted: [
    "DROP SEQUENCE s RESTRICT",
    `drop sequence a."S", t restrict`,
    "DROP SEQUENCE s",
    "DROP SEQUENCE s CASCADE",
    "DROP SEQUENCE IF EXISTS s RESTRICT",
  ],
  rejected: ["DROP SEQUENCE", "DROP SEQUENCE s CASCADE RESTRICT", "DROP VIEW v"],
};
const dropRoutine = (word: string) => ({
  accepted: [
    `DROP ${word} f() RESTRICT`,
    `drop ${word.toLowerCase()} s.f(int, character varying), g(public.e[]) restrict`,
    `DROP ${word} f`,
    `DROP ${word} f() CASCADE`,
    `DROP ${word} IF EXISTS f(IN a int, OUT b text), g`,
  ],
  rejected: [
    `DROP ${word}`,
    `DROP ${word} f() CASCADE RESTRICT`,
    `DROP ${word} IF f`,
    `DROP ${word} f(`,
    "DROP VIEW v",
  ],
});
const dropFunction = dropRoutine("FUNCTION");
const dropIndex = {
  accepted: [
    "DROP INDEX i",
    `drop index concurrently s."I"`,
    "DROP INDEX IF EXISTS i",
    "DROP INDEX i, j",
    "DROP INDEX CONCURRENTLY IF EXISTS i",
    "DROP INDEX i RESTRICT",
    "DROP INDEX IF EXISTS i, j CASCADE",
  ],
  rejected: ["DROP INDEX", "DROP INDEX i CASCADE RESTRICT", "DROP INDEX IF i", "DROP VIEW v"],
};
const dropTrigger = {
  accepted: [
    "DROP TRIGGER x ON t",
    `drop trigger "X" on s.t`,
    "DROP TRIGGER IF EXISTS x ON t",
    "DROP TRIGGER x ON t CASCADE",
    "DROP TRIGGER IF EXISTS x ON s.t RESTRICT",
  ],
  rejected: [
    "DROP TRIGGER x",
    "DROP TRIGGER IF x ON t",
    "DROP TRIGGER x ON t CASCADE RESTRICT",
    "DROP TRIGGER x, y ON t",
    "DROP TRIGGER ON t",
  ],
};
const alterEventTrigger = {
  accepted: [
    "ALTER EVENT TRIGGER x DISABLE",
    "alter event trigger x enable",
    "ALTER EVENT TRIGGER x ENABLE REPLICA",
    "ALTER EVENT TRIGGER x ENABLE ALWAYS",
    "ALTER EVENT TRIGGER x OWNER TO u",
    "ALTER EVENT TRIGGER x OWNER TO CURRENT_USER",
    `ALTER EVENT TRIGGER "X" RENAME TO "Y"`,
  ],
  rejected: [
    "ALTER EVENT TRIGGER x",
    "ALTER EVENT TRIGGER x ENABLE REPLICA ALWAYS",
    "ALTER EVENT TRIGGER x RENAME y",
    "ALTER EVENT TRIGGER x OWNER TO",
    "ALTER EVENT TRIGGER IF EXISTS x DISABLE",
    "ALTER EVENT TRIGGER s.x DISABLE",
  ],
};
const createPolicy = {
  accepted: [
    "CREATE POLICY p ON t",
    "create policy p on s.t as restrictive for update to a, public using (a > 1) with check (b)",
    "CREATE POLICY p ON t AS PERMISSIVE FOR ALL TO current_role, session_user USING (true)",
    "CREATE POLICY p ON t FOR INSERT WITH CHECK (true)",
  ],
  rejected: [
    "CREATE POLICY p",
    "CREATE POLICY p ON t AS",
    "CREATE POLICY p ON t FOR TRUNCATE",
    "CREATE POLICY p ON t TO",
    "CREATE POLICY p ON t USING true",
    "CREATE POLICY p ON t WITH CHECK",
    "CREATE POLICY p ON t USING (a) TO r",
    "CREATE POLICY p ON t FOR INSERT USING (true)",
    "CREATE POLICY p ON t FOR SELECT WITH CHECK (true)",
    "CREATE POLICY p ON t FOR DELETE WITH CHECK (true)",
  ],
};
const alterPolicy = {
  accepted: [
    "ALTER POLICY p ON t RENAME TO q",
    'alter policy "P" on s.t rename to "Q"',
    "ALTER POLICY p ON t",
    "ALTER POLICY p ON t TO PUBLIC USING (a > 1) WITH CHECK (a > 2)",
  ],
  rejected: [
    "ALTER POLICY p RENAME TO q",
    "ALTER POLICY p ON t RENAME q",
    "ALTER POLICY p ON t USING true",
    "ALTER POLICY p ON t RENAME TO q USING (true)",
  ],
};
const dropPolicy = {
  accepted: [
    "DROP POLICY p ON t",
    "DROP POLICY IF EXISTS p ON s.t CASCADE",
    "DROP POLICY p ON t RESTRICT",
  ],
  rejected: [
    "DROP POLICY p",
    "DROP POLICY IF p ON t",
    "DROP POLICY p ON t CASCADE RESTRICT",
    "DROP POLICY p, q ON t",
  ],
};
const createStatistics = {
  accepted: [
    "CREATE STATISTICS st ON a, b FROM t",
    "create statistics if not exists s.st (ndistinct, mcv) on a, (b + 1) from only s.t",
    "CREATE STATISTICS ON (a + b) FROM t",
    "CREATE STATISTICS (dependencies) ON lower(a), b FROM t",
  ],
  rejected: [
    "CREATE STATISTICS",
    "CREATE STATISTICS st ON FROM t",
    "CREATE STATISTICS st ON a, b",
    "CREATE STATISTICS st (foo) ON a, b FROM t",
    "CREATE STATISTICS st () ON a, b FROM t",
    "CREATE STATISTICS st ON a, b + 1 FROM t",
    "CREATE STATISTICS st ON t.a, b FROM t",
    "CREATE STATISTICS st ON a, b FROM t, u",
  ],
};
const alterStatistics = {
  accepted: [
    "ALTER STATISTICS st RENAME TO q",
    "alter statistics s.st owner to current_user",
    "ALTER STATISTICS st SET SCHEMA s",
    "ALTER STATISTICS st SET STATISTICS 100",
    "ALTER STATISTICS IF EXISTS st SET STATISTICS DEFAULT",
  ],
  rejected: [
    "ALTER STATISTICS",
    "ALTER STATISTICS st",
    "ALTER STATISTICS st RENAME q",
    "ALTER STATISTICS IF EXISTS st RENAME TO q",
    "ALTER STATISTICS st SET STATISTICS",
    "ALTER STATISTICS st SET STATISTICS 3000000000",
  ],
};
const dropStatistics = {
  accepted: [
    "DROP STATISTICS st",
    "DROP STATISTICS IF EXISTS st, s.q CASCADE",
    "DROP STATISTICS st RESTRICT",
  ],
  rejected: ["DROP STATISTICS", "DROP STATISTICS IF st", "DROP STATISTICS st CASCADE RESTRICT"],
};
const createRule = {
  accepted: [
    "CREATE RULE r AS ON INSERT TO t DO NOTHING",
    "create or replace rule r as on update to s.t where new.a > old.a do instead nothing",
    "CREATE RULE r AS ON DELETE TO t DO ALSO INSERT INTO l VALUES (old.a)",
    "CREATE RULE r AS ON INSERT TO t DO ALSO (NOTIFY c, 'p'; SELECT 1;)",
    "CREATE RULE r AS ON INSERT TO t DO (;)",
  ],
  rejected: [
    "CREATE RULE r ON INSERT TO t DO NOTHING",
    "CREATE RULE r AS ON TRUNCATE TO t DO NOTHING",
    "CREATE RULE r AS ON INSERT TO t DO",
    "CREATE RULE r AS ON INSERT TO t DO ALSO MERGE INTO l USING u ON true WHEN MATCHED THEN DELETE",
    "CREATE RULE r AS ON INSERT TO t DO ALSO CREATE TABLE z (a int)",
    "CREATE RULE r AS ON INSERT TO t DO NOTIFY",
    "NOTIFY c",
  ],
};
const alterRule = {
  accepted: ["ALTER RULE r ON t RENAME TO q", 'alter rule "R" on s.t rename to "Q"'],
  rejected: ["ALTER RULE r ON t", "ALTER RULE r RENAME TO q", "ALTER RULE r ON t RENAME q"],
};
const dropRule = {
  accepted: [
    "DROP RULE r ON t",
    "DROP RULE IF EXISTS r ON s.t CASCADE",
    "DROP RULE r ON t RESTRICT",
  ],
  rejected: [
    "DROP RULE r",
    "DROP RULE IF r ON t",
    "DROP RULE r ON t CASCADE RESTRICT",
    "DROP RULE r, q ON t",
  ],
};
const createAccessMethod = {
  accepted: [
    "CREATE ACCESS METHOD m TYPE INDEX HANDLER h",
    'create access method "M" type table handler s.h',
  ],
  rejected: [
    "CREATE ACCESS METHOD",
    "CREATE ACCESS METHOD m",
    "CREATE ACCESS METHOD m TYPE HANDLER h",
    "CREATE ACCESS METHOD m TYPE SEQUENCE HANDLER h",
    "CREATE ACCESS METHOD m TYPE INDEX",
    "CREATE ACCESS METHOD m HANDLER h TYPE INDEX",
    "CREATE ACCESS METHOD s.m TYPE INDEX HANDLER h",
    "CREATE OR REPLACE ACCESS METHOD m TYPE INDEX HANDLER h",
  ],
};
const dropAccessMethod = {
  accepted: [
    "DROP ACCESS METHOD m",
    "drop access method if exists m cascade",
    "DROP ACCESS METHOD m RESTRICT",
  ],
  rejected: [
    "DROP ACCESS METHOD",
    "DROP ACCESS METHOD m CASCADE RESTRICT",
    "DROP ACCESS METHOD m, n",
    "DROP ACCESS METHOD IF m",
    "DROP ACCESS METHOD s.m",
  ],
};
const createCast = {
  accepted: [
    "CREATE CAST (a AS b) WITH FUNCTION f(a)",
    "create cast (s.a as b[]) with function s.f as assignment",
    "CREATE CAST (a AS b) WITH FUNCTION f(a, int, bool) AS IMPLICIT",
    "CREATE CAST (a AS b) WITHOUT FUNCTION",
    "CREATE CAST (a AS b) WITH INOUT AS ASSIGNMENT",
  ],
  rejected: [
    "CREATE CAST",
    "CREATE CAST (a AS b)",
    "CREATE CAST (a b) WITH INOUT",
    "CREATE CAST a AS b WITH INOUT",
    "CREATE CAST (a AS b) WITH FUNCTION",
    "CREATE CAST (a AS b) WITH FUNCTION f WITHOUT FUNCTION",
    "CREATE CAST (a AS b) WITH INOUT AS EXPLICIT",
    "CREATE CAST (a AS b) WITH INOUT AS ASSIGNMENT AS IMPLICIT",
    "CREATE OR REPLACE CAST (a AS b) WITH INOUT",
  ],
};
const dropCast = {
  accepted: [
    "DROP CAST (a AS b)",
    "drop cast if exists (s.a as b[]) cascade",
    "DROP CAST (a AS b) RESTRICT",
  ],
  rejected: [
    "DROP CAST",
    "DROP CAST a AS b",
    "DROP CAST (a)",
    "DROP CAST (a AS b) CASCADE RESTRICT",
    "DROP CAST (a AS b), (c AS d)",
    "DROP CAST IF (a AS b)",
  ],
};
const createTransform = {
  accepted: [
    "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal))",
    "create or replace transform for s.t[] language l (to sql with function s.g)",
    "CREATE TRANSFORM FOR int LANGUAGE l (TO SQL WITH FUNCTION g(internal), FROM SQL WITH FUNCTION f(internal))",
    "CREATE TRANSFORM FOR int LANGUAGE l (FROM SQL WITH FUNCTION f(internal), TO SQL WITH FUNCTION g(internal))",
  ],
  rejected: [
    "CREATE TRANSFORM",
    "CREATE TRANSFORM FOR int LANGUAGE l",
    "CREATE TRANSFORM FOR int LANGUAGE l ()",
    "CREATE TRANSFORM FOR int LANGUAGE l (FROM SQL WITH FUNCTION f, FROM SQL WITH FUNCTION g)",
    "CREATE TRANSFORM FOR int LANGUAGE l (FROM SQL FUNCTION f)",
    "CREATE TRANSFORM FOR int (FROM SQL WITH FUNCTION f)",
    "CREATE TRANSFORM int LANGUAGE l (FROM SQL WITH FUNCTION f)",
    "CREATE TRANSFORM FOR int LANGUAGE l (FROM SQL WITH FUNCTION f,)",
    "CREATE TRANSFORM IF NOT EXISTS FOR int LANGUAGE l (FROM SQL WITH FUNCTION f)",
  ],
};
const dropTransform = {
  accepted: [
    "DROP TRANSFORM FOR int LANGUAGE l",
    "drop transform if exists for s.t[] language l cascade",
    "DROP TRANSFORM FOR int LANGUAGE l RESTRICT",
  ],
  rejected: [
    "DROP TRANSFORM",
    "DROP TRANSFORM FOR int",
    "DROP TRANSFORM int LANGUAGE l",
    "DROP TRANSFORM FOR int LANGUAGE l CASCADE RESTRICT",
    "DROP TRANSFORM FOR int LANGUAGE l, FOR text LANGUAGE l",
    "DROP TRANSFORM IF FOR int LANGUAGE l",
  ],
};
const createForeignDataWrapper = {
  accepted: [
    "CREATE FOREIGN DATA WRAPPER w",
    "create foreign data wrapper w validator s.v handler h options (a '1', set 'x')",
    "CREATE FOREIGN DATA WRAPPER w NO HANDLER NO VALIDATOR",
  ],
  rejected: [
    "CREATE FOREIGN DATA WRAPPER",
    "CREATE FOREIGN DATA WRAPPER w HANDLER",
    "CREATE FOREIGN DATA WRAPPER w HANDLER a NO HANDLER",
    "CREATE FOREIGN DATA WRAPPER w VALIDATOR a VALIDATOR b",
    "CREATE FOREIGN DATA WRAPPER w OPTIONS ()",
    "CREATE FOREIGN DATA WRAPPER w OPTIONS (a)",
    "CREATE FOREIGN DATA WRAPPER w OPTIONS (ADD a '1')",
    "CREATE FOREIGN DATA WRAPPER IF NOT EXISTS w",
    "CREATE FOREIGN DATA WRAPPER s.w",
  ],
};
const alterForeignDataWrapper = {
  accepted: [
    "ALTER FOREIGN DATA WRAPPER w HANDLER h",
    "alter foreign data wrapper w no validator options (add a '1', set b '2', drop c, d '3')",
    "ALTER FOREIGN DATA WRAPPER w OWNER TO CURRENT_USER",
    "ALTER FOREIGN DATA WRAPPER w RENAME TO x",
  ],
  rejected: [
    "ALTER FOREIGN DATA WRAPPER w",
    "ALTER FOREIGN DATA WRAPPER w OPTIONS ()",
    "ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a 'x')",
    "ALTER FOREIGN DATA WRAPPER w OPTIONS (SET a)",
    "ALTER FOREIGN DATA WRAPPER w OWNER TO",
    "ALTER FOREIGN DATA WRAPPER w RENAME x",
    "ALTER FOREIGN DATA WRAPPER w SET SCHEMA s",
  ],
};
const alterForeignTable = {
  accepted: [
    "ALTER FOREIGN TABLE ft ADD COLUMN c int OPTIONS (o 'x')",
    "alter foreign table if exists s.ft * drop column if exists c cascade, alter a set default 1",
    "ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (ADD o 'x', SET p 'y', DROP q)",
    "ALTER FOREIGN TABLE ft OPTIONS (ADD o 'x'), OWNER TO CURRENT_USER",
    "ALTER FOREIGN TABLE ft RENAME COLUMN a TO b",
    "ALTER FOREIGN TABLE ft SET SCHEMA s",
  ],
  rejected: [
    "ALTER FOREIGN TABLE ft",
    "ALTER FOREIGN TABLE ft OPTIONS ()",
    "ALTER FOREIGN TABLE ft ATTACH PARTITION p FOR VALUES IN (1)",
    "ALTER FOREIGN TABLE ft DETACH PARTITION p",
    "ALTER FOREIGN TABLE ft RENAME CONSTRAINT a TO b",
  ],
};
const dropForeignDataWrapper = {
  accepted: [
    "DROP FOREIGN DATA WRAPPER w",
    "drop foreign data wrapper if exists w, x cascade",
    "DROP FOREIGN DATA WRAPPER w RESTRICT",
  ],
  rejected: [
    "DROP FOREIGN DATA WRAPPER",
    "DROP FOREIGN DATA WRAPPER w CASCADE RESTRICT",
    "DROP FOREIGN DATA WRAPPER IF w",
    "DROP FOREIGN DATA WRAPPER s.w",
  ],
};
const createServer = {
  accepted: [
    "CREATE SERVER s FOREIGN DATA WRAPPER w",
    "create server if not exists s type 't' version '1' foreign data wrapper w options (a '1')",
    "CREATE SERVER s VERSION NULL FOREIGN DATA WRAPPER w",
  ],
  rejected: [
    "CREATE SERVER",
    "CREATE SERVER s",
    "CREATE SERVER s FOREIGN DATA WRAPPER",
    "CREATE SERVER s VERSION '1' TYPE 't' FOREIGN DATA WRAPPER w",
    "CREATE SERVER s TYPE FOREIGN DATA WRAPPER w",
    "CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS ()",
    "CREATE SERVER s FOREIGN DATA WRAPPER s.w",
  ],
};
const alterServer = {
  accepted: [
    "ALTER SERVER s VERSION '2'",
    "alter server s version null options (set a '1')",
    "ALTER SERVER s OPTIONS (ADD a '1')",
    "ALTER SERVER s OWNER TO r",
    "ALTER SERVER s RENAME TO t",
  ],
  rejected: [
    "ALTER SERVER",
    "ALTER SERVER s",
    "ALTER SERVER s VERSION",
    "ALTER SERVER s OPTIONS ()",
    "ALTER SERVER s OWNER TO",
    "ALTER SERVER s SET SCHEMA t",
  ],
};
const dropServer = {
  accepted: ["DROP SERVER s", "drop server if exists s, t cascade", "DROP SERVER s RESTRICT"],
  rejected: [
    "DROP SERVER",
    "DROP SERVER s CASCADE RESTRICT",
    "DROP SERVER IF s",
    "DROP SERVER s.t",
  ],
};
const createUserMapping = {
  accepted: [
    "CREATE USER MAPPING FOR r SERVER s",
    "create user mapping if not exists for public server s options (a '1')",
    "CREATE USER MAPPING FOR USER SERVER s",
    "CREATE USER MAPPING FOR session_user SERVER s",
  ],
  rejected: [
    "CREATE USER MAPPING",
    "CREATE USER MAPPING r SERVER s",
    "CREATE USER MAPPING FOR r",
    "CREATE USER MAPPING FOR r SERVER",
    "CREATE USER MAPPING FOR r SERVER s OPTIONS ()",
    "CREATE USER MAPPING FOR r SERVER s OPTIONS (SET a '1')",
    "CREATE USER bob",
  ],
};
const alterUserMapping = {
  accepted: [
    "ALTER USER MAPPING FOR r SERVER s OPTIONS (ADD a '1')",
    "alter user mapping for current_user server s options (set a '1', drop b)",
  ],
  rejected: [
    "ALTER USER MAPPING",
    "ALTER USER MAPPING FOR r SERVER s",
    "ALTER USER MAPPING FOR r SERVER s OPTIONS ()",
    "ALTER USER MAPPING r SERVER s OPTIONS (a '1')",
    "ALTER USER bob",
  ],
};
const dropUserMapping = {
  accepted: ["DROP USER MAPPING FOR r SERVER s", "drop user mapping if exists for public server s"],
  rejected: [
    "DROP USER MAPPING",
    "DROP USER MAPPING FOR r",
    "DROP USER MAPPING FOR r SERVER s CASCADE",
    "DROP USER MAPPING IF FOR r SERVER s",
    "DROP USER bob",
  ],
};
const createRole = {
  accepted: [
    "CREATE ROLE r",
    "create user r with login nocreatedb connection limit -1",
    "CREATE GROUP g IN ROLE a, b ADMIN c USER d SYSID 1",
    "CREATE ROLE r IN GROUP a ROLE b",
    "CREATE ROLE r ENCRYPTED PASSWORD 'p' VALID UNTIL 'infinity'",
    "CREATE ROLE r PASSWORD NULL",
    "CREATE ROLE r LOGIN NOLOGIN",
  ],
  rejected: [
    "CREATE ROLE",
    "CREATE ROLE r IN",
    "CREATE ROLE r CONNECTION LIMIT",
    "CREATE ROLE r ENCRYPTED PASSWORD NULL",
    "CREATE ROLE r NO LOGIN",
    "CREATE ROLE r SYSID x",
    "CREATE ROLE CURRENT_USER",
    "CREATE USER MAPPING FOR r SERVER s",
  ],
};
const alterRole = {
  accepted: [
    "ALTER ROLE r",
    "alter user current_user with nologin connection limit 2 valid until 'infinity'",
    "ALTER ROLE r RENAME TO s",
    "ALTER GROUP g RENAME TO h",
    "ALTER ROLE r SET work_mem = '4MB'",
    "ALTER ROLE ALL IN DATABASE d SET work_mem TO DEFAULT",
    "ALTER ROLE r SET p FROM CURRENT",
    "ALTER USER session_user RESET ALL",
    "ALTER ROLE ALL RESET work_mem",
    "ALTER GROUP g ADD USER a, b",
    "ALTER GROUP current_role DROP USER a",
  ],
  rejected: [
    "ALTER ROLE",
    "ALTER ROLE IF EXISTS r",
    "ALTER ROLE r SYSID 1",
    "ALTER ROLE r IN ROLE a",
    "ALTER ROLE r ADMIN a",
    "ALTER ROLE ALL LOGIN",
    "ALTER ROLE ALL RENAME TO s",
    "ALTER ROLE r IN DATABASE d LOGIN",
    "ALTER GROUP g LOGIN",
    "ALTER GROUP g SET p TO 1",
    "ALTER GROUP g ADD",
    "ALTER USER MAPPING FOR r SERVER s OPTIONS (a '1')",
  ],
};
const dropRole = {
  accepted: ["DROP ROLE r", "drop user if exists a, b", "DROP GROUP current_user"],
  rejected: [
    "DROP ROLE",
    "DROP ROLE IF EXISTS",
    "DROP ROLE r CASCADE",
    "DROP USER MAPPING FOR r SERVER s",
  ],
};
const alterDatabase = {
  accepted: [
    "ALTER DATABASE d",
    "ALTER DATABASE d IS_TEMPLATE true",
    "ALTER DATABASE d RENAME TO e",
    "ALTER DATABASE d OWNER TO CURRENT_USER",
    "ALTER DATABASE d SET TABLESPACE t",
    "ALTER DATABASE d REFRESH COLLATION VERSION",
    "ALTER DATABASE d SET work_mem TO DEFAULT",
  ],
  rejected: ["ALTER DATABASE", "ALTER DATABASE d OWNER o"],
};
const alterLargeObject = {
  accepted: ["ALTER LARGE OBJECT 16400 OWNER TO r", "alter large object +1 owner to current_user"],
  rejected: ["ALTER LARGE OBJECT OWNER TO r", "ALTER LARGE OBJECT 1 OWNER r"],
};
const reassignOwned = {
  accepted: ["REASSIGN OWNED BY a TO b", "reassign owned by current_user, a to session_user"],
  rejected: ["REASSIGN OWNED BY a", "REASSIGN OWNED a TO b", "REASSIGN OWNED BY a TO b, c"],
};
const dropOwned = {
  accepted: [
    "DROP OWNED BY a",
    "drop owned by a, current_role cascade",
    "DROP OWNED BY a RESTRICT",
  ],
  rejected: ["DROP OWNED BY", "DROP OWNED a", "DROP OWNED BY a CASCADE RESTRICT"],
};
const setSetting = {
  accepted: [
    "SET ROLE r",
    "set local role none",
    "SET role TO r",
    "SET SESSION AUTHORIZATION 'r'",
    "SET SESSION SESSION AUTHORIZATION DEFAULT",
    "SET work_mem = 1",
    "SET LOCAL TIME ZONE INTERVAL '1' HOUR",
  ],
  rejected: ["SET ROLE", "SET ROLE CURRENT_USER", "SET x", "SET x TO"],
};
const resetSetting = {
  accepted: ["RESET ROLE", "reset session authorization", "RESET ALL", "RESET TIME ZONE"],
  rejected: ["RESET", "RESET ROLE r", "RESET a."],
};
const showSetting = {
  accepted: ["SHOW work_mem", "SHOW ALL", "show session authorization"],
  rejected: ["SHOW", "SHOW a b"],
};
const alterDefaultPrivileges = {
  accepted: [
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r",
    "ALTER DEFAULT PRIVILEGES FOR USER a, b IN SCHEMA s, t GRANT ALL PRIVILEGES ON SEQUENCES TO GROUP g, PUBLIC",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA s FOR ROLE CURRENT_USER IN SCHEMA t GRANT USAGE ON TYPES TO r WITH GRANT OPTION",
    "alter default privileges revoke grant option for execute on routines from r cascade",
    "ALTER DEFAULT PRIVILEGES REVOKE ALL ON LARGE OBJECTS FROM PUBLIC RESTRICT",
    "ALTER DEFAULT PRIVILEGES REVOKE CREATE ON SCHEMAS FROM r",
  ],
  rejected: [
    "ALTER DEFAULT PRIVILEGES",
    "ALTER DEFAULT PRIVILEGES FOR r GRANT SELECT ON TABLES TO r",
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLE TO r",
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r GRANTED BY r",
    "ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES TO r",
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON t TO r",
  ],
};
const alterSystem = {
  accepted: ["ALTER SYSTEM SET a.b = 1, 'c'", "ALTER SYSTEM RESET ALL"],
  rejected: ["ALTER SYSTEM", "ALTER SYSTEM SET x FROM CURRENT"],
};
const alterTablespace = {
  accepted: [
    "ALTER TABLESPACE t RENAME TO u",
    "ALTER TABLESPACE t OWNER TO o",
    "ALTER TABLESPACE t SET (seq_page_cost = 2)",
    "ALTER TABLESPACE t RESET (seq_page_cost)",
  ],
  rejected: ["ALTER TABLESPACE t", "ALTER TABLESPACE t SET ()"],
};
const createDatabase = {
  accepted: ["CREATE DATABASE d", "CREATE DATABASE d OWNER o CONNECTION LIMIT -1"],
  rejected: ["CREATE DATABASE", "CREATE DATABASE d colour 'red'"],
};
const createTablespace = {
  accepted: ["CREATE TABLESPACE t OWNER o LOCATION '/d' WITH (seq_page_cost = 1)"],
  rejected: ["CREATE TABLESPACE t", "CREATE TABLESPACE t LOCATION d"],
};
const dropDatabase = {
  accepted: ["DROP DATABASE d", "DROP DATABASE IF EXISTS d WITH (FORCE)"],
  rejected: ["DROP DATABASE", "DROP DATABASE d FORCE"],
};
const dropTablespace = {
  accepted: ["DROP TABLESPACE t", "DROP TABLESPACE IF EXISTS t"],
  rejected: ["DROP TABLESPACE", "DROP TABLESPACE t CASCADE"],
};
const grantPrivileges = {
  accepted: [
    "GRANT CONNECT, TEMP ON DATABASE d TO PUBLIC, GROUP g WITH GRANT OPTION",
    "GRANT ALL ON PARAMETER a.b TO r GRANTED BY CURRENT_USER",
    "GRANT SELECT (a), UPDATE ON TABLE s.t TO r",
    "GRANT EXECUTE ON FUNCTION f(integer), g TO r",
    "GRANT USAGE ON ALL SEQUENCES IN SCHEMA s TO r",
  ],
  rejected: ["GRANT CONNECT ON DATABASE d", "GRANT SELECT ON TO r"],
};
const revokePrivileges = {
  accepted: [
    "REVOKE CREATE ON TABLESPACE t FROM r CASCADE",
    "REVOKE GRANT OPTION FOR SET ON PARAMETER x FROM r",
  ],
  rejected: ["REVOKE CREATE ON TABLESPACE t", "REVOKE USAGE ON ALL TYPES IN SCHEMA s FROM r"],
};
const grantRole = {
  accepted: [
    "GRANT a TO b",
    "grant a, select TO public, current_user",
    "GRANT a TO b WITH ADMIN OPTION, INHERIT FALSE, SET TRUE GRANTED BY c",
  ],
  rejected: [
    "GRANT a",
    "GRANT a TO",
    "GRANT a TO GROUP g",
    "GRANT a TO b WITH",
    "GRANT a TO b WITH GRANT OPTION",
    "GRANT a TO b WITH CREATEDB OPTION",
    "GRANT SELECT ON t TO r",
    "GRANT ALL ON t TO r",
  ],
};
const revokeRole = {
  accepted: [
    "REVOKE a FROM b",
    "revoke admin option for a, b from c, current_user granted by d cascade",
    "REVOKE SET OPTION FOR a FROM b",
  ],
  rejected: [
    "REVOKE a",
    "REVOKE a FROM",
    "REVOKE a FROM GROUP g",
    "REVOKE CREATEDB OPTION FOR a FROM b",
    "REVOKE GRANT OPTION FOR a FROM b",
    "REVOKE SELECT ON t FROM r",
  ],
};
/** A key shared with the user mappings accepts both. */
const sharedKey = (
  mapping: typeof createUserMapping,
  role: typeof createRole,
  rejected: string[],
) => ({
  accepted: [...mapping.accepted, ...role.accepted],
  rejected,
});
const sharedCreate = sharedKey(createUserMapping, createRole, [
  "CREATE ROLE",
  "CREATE USER MAPPING FOR r",
]);
const sharedAlter = {
  accepted: [...alterUserMapping.accepted, ...alterRole.accepted],
  rejected: ["ALTER ROLE", "ALTER USER MAPPING FOR r SERVER s"],
};
const sharedDrop = {
  accepted: [...dropUserMapping.accepted, ...dropRole.accepted],
  rejected: ["DROP ROLE", "DROP USER MAPPING FOR r"],
};
const createForeignTable = {
  accepted: [
    "CREATE FOREIGN TABLE ft () SERVER s",
    "create foreign table if not exists s.ft (a int options (x 'y') not null, b text collate \"C\", check (a > 0), primary key (a)) inherits (p) server s options (o '1')",
    "CREATE FOREIGN TABLE ft PARTITION OF p (a WITH OPTIONS NOT NULL) FOR VALUES IN (1) SERVER s",
    "CREATE FOREIGN TABLE ft PARTITION OF p DEFAULT SERVER s OPTIONS (o '1')",
  ],
  rejected: [
    "CREATE FOREIGN TABLE",
    "CREATE FOREIGN TABLE ft ()",
    "CREATE FOREIGN TABLE ft () SERVER",
    "CREATE FOREIGN TABLE ft (a int) PARTITION BY LIST (a) SERVER s",
    "CREATE FOREIGN TABLE ft (a int) SERVER s OPTIONS ()",
    "CREATE FOREIGN TABLE ft (a int OPTIONS ()) SERVER s",
    "CREATE FOREIGN TABLE ft PARTITION OF p SERVER s",
    "CREATE FOREIGN TABLE ft PARTITION OF p FOR VALUES IN (1) INHERITS (q) SERVER s",
    "CREATE FOREIGN TABLE ft OF t SERVER s",
    "CREATE FOREIGN TABLE ft () SERVER s.t",
  ],
};
const dropForeignTable = {
  accepted: [
    "DROP FOREIGN TABLE ft",
    "drop foreign table if exists s.ft, g cascade",
    "DROP FOREIGN TABLE ft RESTRICT",
  ],
  rejected: [
    "DROP FOREIGN TABLE",
    "DROP FOREIGN TABLE ft CASCADE RESTRICT",
    "DROP FOREIGN TABLE IF ft",
    "DROP FOREIGN TABLE ft,",
  ],
};
const importForeignSchema = {
  accepted: [
    "IMPORT FOREIGN SCHEMA r FROM SERVER s INTO l",
    "import foreign schema r limit to (a, t.b) from server s into l options (x 'y')",
    "IMPORT FOREIGN SCHEMA r EXCEPT (a) FROM SERVER s INTO l",
  ],
  rejected: [
    "IMPORT FOREIGN SCHEMA",
    "IMPORT FOREIGN SCHEMA r",
    "IMPORT FOREIGN SCHEMA r FROM SERVER s",
    "IMPORT FOREIGN SCHEMA r LIMIT TO () FROM SERVER s INTO l",
    "IMPORT FOREIGN SCHEMA r LIMIT TO (a) EXCEPT (b) FROM SERVER s INTO l",
    "IMPORT FOREIGN SCHEMA r FROM SERVER s INTO l OPTIONS ()",
    "IMPORT SCHEMA r FROM SERVER s INTO l",
  ],
};
const createLanguage = {
  accepted: [
    "CREATE LANGUAGE l HANDLER h",
    "create or replace trusted procedural language l handler s.h inline i validator v",
    "CREATE LANGUAGE l HANDLER h INLINE i NO VALIDATOR",
    "CREATE LANGUAGE l",
  ],
  rejected: [
    "CREATE LANGUAGE",
    "CREATE LANGUAGE l INLINE i",
    "CREATE LANGUAGE l VALIDATOR v",
    "CREATE LANGUAGE l HANDLER",
    "CREATE LANGUAGE l HANDLER h VALIDATOR v INLINE i",
    "CREATE LANGUAGE l HANDLER h VALIDATOR v NO VALIDATOR",
    "CREATE LANGUAGE 'l' HANDLER h",
    "CREATE TRUSTED OR REPLACE LANGUAGE l HANDLER h",
  ],
};
const alterLanguage = {
  accepted: [
    "ALTER LANGUAGE l RENAME TO m",
    "alter procedural language l owner to CURRENT_USER",
    "ALTER LANGUAGE l OWNER TO r",
  ],
  rejected: [
    "ALTER LANGUAGE l",
    "ALTER LANGUAGE l RENAME m",
    "ALTER LANGUAGE l SET SCHEMA s",
    "ALTER LANGUAGE l OWNER TO",
    "ALTER PROCEDURAL l RENAME TO m",
  ],
};
const dropLanguage = {
  accepted: [
    "DROP LANGUAGE l",
    "drop procedural language if exists l cascade",
    "DROP LANGUAGE l RESTRICT",
  ],
  rejected: [
    "DROP LANGUAGE",
    "DROP LANGUAGE l CASCADE RESTRICT",
    "DROP LANGUAGE l, m",
    "DROP LANGUAGE IF l",
    "DROP LANGUAGE s.l",
  ],
};
const createConversion = {
  accepted: [
    "CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM f",
    "create default conversion s.c for 'latin1' to 'utf8' from t.f",
    "CREATE DEFAULT CONVERSION \"C\" FOR 'a''b' TO 'c' FROM \"F\"",
  ],
  rejected: [
    "CREATE CONVERSION",
    "CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8'",
    "CREATE CONVERSION c FOR LATIN1 TO UTF8 FROM f",
    "CREATE CONVERSION c TO 'UTF8' FOR 'LATIN1' FROM f",
    "CREATE OR REPLACE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM f",
    "CREATE CONVERSION IF NOT EXISTS c FOR 'LATIN1' TO 'UTF8' FROM f",
    "CREATE DEFAULT DEFAULT CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM f",
    "CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM f(integer)",
  ],
};
const alterConversion = {
  accepted: [
    "ALTER CONVERSION c RENAME TO d",
    "alter conversion s.c owner to CURRENT_USER",
    "ALTER CONVERSION s.c SET SCHEMA t",
  ],
  rejected: [
    "ALTER CONVERSION c",
    "ALTER CONVERSION c RENAME d",
    "ALTER CONVERSION c OWNER TO",
    "ALTER CONVERSION c SET SCHEMA s.t",
    "ALTER CONVERSION IF EXISTS c RENAME TO d",
  ],
};
const dropConversion = {
  accepted: [
    "DROP CONVERSION c",
    "drop conversion if exists s.c cascade",
    "DROP CONVERSION c RESTRICT",
  ],
  rejected: [
    "DROP CONVERSION",
    "DROP CONVERSION c CASCADE RESTRICT",
    "DROP CONVERSION c, d",
    "DROP CONVERSION IF c",
  ],
};
const createOperator = {
  accepted: [
    "CREATE OPERATOR === (FUNCTION = f, LEFTARG = integer, RIGHTARG = integer)",
    "create operator s.=== (procedure = s.f, rightarg = int, commutator = OPERATOR(t.!==), negator = !==, restrict = r, join = j, hashes, merges)",
    "CREATE OPERATOR === (FUNCTION = f, LEFTARG = int, RIGHTARG = int, SORT1 = <, GTCMP = >)",
    "CREATE OPERATOR FAMILY f USING btree",
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS STORAGE int",
  ],
  rejected: [
    "CREATE OPERATOR",
    "CREATE OPERATOR === ()",
    "CREATE OPERATOR === (FUNCTION = f, UNKNOWN = int)",
    "CREATE OPERATOR === (FUNCTION f)",
    "CREATE OPERATOR === (FUNCTION = f, HASHES = true)",
    "CREATE OPERATOR === (FUNCTION = f, COMMUTATOR = OPERATOR(a.b.c))",
    "CREATE OPERATOR === FUNCTION = f",
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree",
    "CREATE OPERATOR FAMILY f",
  ],
};
const alterOperator = {
  accepted: [
    "ALTER OPERATOR ===(int, int) OWNER TO r",
    "alter operator s.!!!(none, int) set schema t",
    "ALTER OPERATOR ===(int, int) SET (RESTRICT = NONE, JOIN = s.j, COMMUTATOR = ===, NEGATOR = OPERATOR(s.!==), HASHES, MERGES)",
  ],
  rejected: [
    "ALTER OPERATOR ===(int, int)",
    "ALTER OPERATOR ===(int, int) SET ()",
    "ALTER OPERATOR ===(int, int) SET (FUNCTION = f)",
    "ALTER OPERATOR ===(int, int) RENAME TO !==",
    "ALTER OPERATOR ===(int) OWNER TO r",
    "ALTER OPERATOR ===(int, NONE) OWNER TO r",
  ],
};
const dropOperator = {
  accepted: [
    "DROP OPERATOR ===(int, int)",
    "drop operator if exists s.===(none, int), !==(int, int) cascade",
    "DROP OPERATOR ===(int, int) RESTRICT",
  ],
  rejected: [
    "DROP OPERATOR",
    "DROP OPERATOR ===(int, NONE)",
    "DROP OPERATOR ===(int)",
    "DROP OPERATOR ===(int, int) CASCADE RESTRICT",
    "DROP OPERATOR IF ===(int, int)",
  ],
};
const createTextSearch = {
  accepted: [
    "CREATE TEXT SEARCH PARSER p (START = f, GETTOKEN = f, END = f, LEXTYPES = f)",
    "create text search parser s.p (lextypes = f, end = f, gettoken = g.f, start = f, headline = h)",
    "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = l)",
    "CREATE TEXT SEARCH TEMPLATE s.t (lexize = l, init = i)",
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple)",
    "CREATE TEXT SEARCH DICTIONARY s.d (Accept = false, TEMPLATE = pg_catalog.simple, n = -3, m = 'x''y', q = a.b)",
    "CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)",
    "CREATE TEXT SEARCH CONFIGURATION s.c (COPY = pg_catalog.english)",
    'CREATE TEXT SEARCH CONFIGURATION c (PARSER = "default")',
  ],
  rejected: [
    "CREATE TEXT SEARCH",
    "CREATE TEXT SEARCH PARSER p",
    "CREATE TEXT SEARCH PARSER p ()",
    "CREATE TEXT SEARCH PARSER p (START = f, FOO = f)",
    "CREATE TEXT SEARCH PARSER p (START = f, START = g)",
    "CREATE TEXT SEARCH PARSER p (START)",
    "CREATE TEXT SEARCH TEMPLATE t (LEXIZE = l, LEXIZE = m)",
    "CREATE TEXT SEARCH TEMPLATE t (FOO = l)",
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, TEMPLATE = u)",
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, a)",
    "CREATE TEXT SEARCH DICTIONARY d ()",
    "CREATE TEXT SEARCH CONFIGURATION c ()",
    "CREATE TEXT SEARCH CONFIGURATION c (FOO = p)",
    "CREATE TEXT SEARCH CONFIGURATION c (PARSER = p, PARSER = q)",
    "CREATE OR REPLACE TEXT SEARCH PARSER p (START = f)",
    "CREATE TEXT SEARCH PARSER IF NOT EXISTS p (START = f)",
    "CREATE TEXT SEARCH PARSER default (START = f)",
  ],
};
const alterTextSearch = {
  accepted: [
    "ALTER TEXT SEARCH DICTIONARY d (a = 1, b, c = 'x')",
    "ALTER TEXT SEARCH DICTIONARY s.d RENAME TO e",
    "ALTER TEXT SEARCH DICTIONARY d OWNER TO CURRENT_USER",
    "alter text search dictionary d set schema s",
    "ALTER TEXT SEARCH PARSER p RENAME TO q",
    "ALTER TEXT SEARCH PARSER s.p SET SCHEMA t",
    "ALTER TEXT SEARCH TEMPLATE t RENAME TO u",
    "ALTER TEXT SEARCH TEMPLATE t SET SCHEMA s",
    "ALTER TEXT SEARCH CONFIGURATION c RENAME TO d",
    "ALTER TEXT SEARCH CONFIGURATION c OWNER TO r",
    "ALTER TEXT SEARCH CONFIGURATION c SET SCHEMA s",
    "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word, asciiword WITH english_stem, s.simple",
    "alter text search configuration c alter mapping for word with simple",
    "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING REPLACE simple WITH english_stem",
    "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING FOR word, email REPLACE simple WITH english_stem",
    "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR word",
    "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING IF EXISTS FOR word, email",
  ],
  rejected: [
    "ALTER TEXT SEARCH",
    "ALTER TEXT SEARCH DICTIONARY d",
    "ALTER TEXT SEARCH DICTIONARY d ()",
    "ALTER TEXT SEARCH DICTIONARY d RENAME e",
    "ALTER TEXT SEARCH DICTIONARY d SET SCHEMA s.t",
    "ALTER TEXT SEARCH PARSER p OWNER TO r",
    "ALTER TEXT SEARCH TEMPLATE t OWNER TO r",
    "ALTER TEXT SEARCH PARSER p (START = f)",
    "ALTER TEXT SEARCH DICTIONARY IF EXISTS d RENAME TO e",
    "ALTER TEXT SEARCH CONFIGURATION c",
    "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR word",
    "ALTER TEXT SEARCH CONFIGURATION c ALTER MAPPING WITH simple",
    "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING",
    "ALTER TEXT SEARCH CONFIGURATION c RENAME d",
    "ALTER TEXT SEARCH CONFIGURATION c OWNER TO",
  ],
};
const dropTextSearch = {
  accepted: [
    "DROP TEXT SEARCH PARSER p",
    "drop text search template if exists s.t, u cascade",
    "DROP TEXT SEARCH DICTIONARY d RESTRICT",
    "DROP TEXT SEARCH CONFIGURATION IF EXISTS c, s.d CASCADE",
  ],
  rejected: [
    "DROP TEXT SEARCH",
    "DROP TEXT SEARCH PARSER",
    "DROP TEXT SEARCH DICTIONARY d CASCADE RESTRICT",
    "DROP TEXT SEARCH DICTIONARY IF d",
    "DROP TEXT SEARCH CONFIGURATION c CASCADE RESTRICT",
  ],
};
const createPublication = {
  accepted: [
    "CREATE PUBLICATION p",
    "create publication p for all tables",
    "CREATE PUBLICATION p FOR TABLE t, ONLY s.u, s.x *, v (a, b) WHERE (a > 0)",
    "CREATE PUBLICATION p FOR TABLE t, TABLES IN SCHEMA a, CURRENT_SCHEMA",
    "CREATE PUBLICATION p FOR TABLES IN SCHEMA s WITH (publish = 'insert, update', publish_via_partition_root, publish_generated_columns = stored)",
  ],
  rejected: [
    "CREATE PUBLICATION",
    "CREATE PUBLICATION p FOR",
    "CREATE PUBLICATION p FOR t",
    "CREATE PUBLICATION p FOR ALL",
    "CREATE PUBLICATION p FOR TABLE",
    "CREATE PUBLICATION p FOR TABLE t WHERE a > 0",
    "CREATE PUBLICATION p FOR TABLE t (a,)",
    "CREATE PUBLICATION p FOR TABLES IN SCHEMA",
    "CREATE PUBLICATION p FOR TABLE t, CURRENT_SCHEMA",
    "CREATE PUBLICATION p WITH ()",
    "CREATE PUBLICATION p WITH (bogus = 1)",
    "CREATE PUBLICATION p WITH (publish = 'insert', publish = 'update')",
    "CREATE PUBLICATION p WITH (publish = 'delete, other')",
    "CREATE PUBLICATION p WITH (publish_generated_columns = other)",
    "CREATE OR REPLACE PUBLICATION p",
  ],
};
const alterPublication = {
  accepted: [
    "ALTER PUBLICATION p ADD TABLE t, ONLY u (a) WHERE (a > 0)",
    "alter publication p set tables in schema s, current_schema",
    "ALTER PUBLICATION p DROP TABLE t, ONLY u, w *, TABLES IN SCHEMA s",
    "ALTER PUBLICATION p SET (publish = '', publish_via_partition_root = false)",
    "ALTER PUBLICATION p OWNER TO CURRENT_ROLE",
    "ALTER PUBLICATION p RENAME TO q",
  ],
  rejected: [
    "ALTER PUBLICATION p",
    "ALTER PUBLICATION p ADD",
    "ALTER PUBLICATION p ADD t",
    "ALTER PUBLICATION p DROP TABLE t (a)",
    "ALTER PUBLICATION p DROP TABLE t WHERE (a > 0)",
    "ALTER PUBLICATION p SET ()",
    "ALTER PUBLICATION p SET (bogus)",
    "ALTER PUBLICATION p OWNER",
    "ALTER PUBLICATION p RENAME q",
    "ALTER PUBLICATION IF EXISTS p RENAME TO q",
  ],
};
const createSubscription = {
  accepted: [
    "CREATE SUBSCRIPTION s CONNECTION 'dbname=x' PUBLICATION p",
    "create subscription s connection 'c' publication p, q",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (connect = false, slot_name = NONE, binary, streaming = parallel, origin = 'none')",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (enabled = false, create_slot = false, copy_data = false, two_phase = 1)",
  ],
  rejected: [
    "CREATE SUBSCRIPTION",
    "CREATE SUBSCRIPTION s",
    "CREATE SUBSCRIPTION s CONNECTION c PUBLICATION p",
    "CREATE SUBSCRIPTION s CONNECTION 'c'",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH ()",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (bogus = 1)",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (binary, binary = false)",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (slot_name)",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (binary = yes)",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (connect = false, enabled = true)",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (slot_name = NONE)",
    "CREATE OR REPLACE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p",
  ],
};
const alterSubscription = {
  accepted: [
    "ALTER SUBSCRIPTION s CONNECTION 'c'",
    "alter subscription s set publication p, q with (refresh = false, copy_data = false)",
    "ALTER SUBSCRIPTION s ADD PUBLICATION p",
    "ALTER SUBSCRIPTION s DROP PUBLICATION p WITH (refresh = false)",
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION WITH (copy_data = false)",
    "ALTER SUBSCRIPTION s ENABLE",
    "ALTER SUBSCRIPTION s DISABLE",
    "ALTER SUBSCRIPTION s SET (slot_name = NONE, failover, synchronous_commit = 'off')",
    "ALTER SUBSCRIPTION s SKIP (lsn = '0/1')",
    "ALTER SUBSCRIPTION s SKIP (lsn = NONE)",
    "ALTER SUBSCRIPTION s OWNER TO CURRENT_ROLE",
    "ALTER SUBSCRIPTION s RENAME TO q",
  ],
  rejected: [
    "ALTER SUBSCRIPTION s",
    "ALTER SUBSCRIPTION s CONNECTION c",
    "ALTER SUBSCRIPTION s ADD",
    "ALTER SUBSCRIPTION s SET PUBLICATION",
    "ALTER SUBSCRIPTION s SET ()",
    "ALTER SUBSCRIPTION s SET (connect = false)",
    "ALTER SUBSCRIPTION s SET PUBLICATION p WITH (slot_name = 'x')",
    "ALTER SUBSCRIPTION s REFRESH",
    "ALTER SUBSCRIPTION s SKIP ()",
    "ALTER SUBSCRIPTION s SKIP (lsn)",
    "ALTER SUBSCRIPTION s OWNER",
    "ALTER SUBSCRIPTION s RENAME q",
    "ALTER SUBSCRIPTION IF EXISTS s RENAME TO q",
  ],
};
const dropSubscription = {
  accepted: [
    "DROP SUBSCRIPTION s",
    "drop subscription if exists s cascade",
    "DROP SUBSCRIPTION s RESTRICT",
  ],
  rejected: [
    "DROP SUBSCRIPTION",
    "DROP SUBSCRIPTION s, t",
    "DROP SUBSCRIPTION s CASCADE RESTRICT",
    "DROP SUBSCRIPTION IF s",
    "DROP SUBSCRIPTION s.t",
  ],
};
const dropPublication = {
  accepted: [
    "DROP PUBLICATION p",
    "drop publication if exists p, q cascade",
    "DROP PUBLICATION p RESTRICT",
  ],
  rejected: [
    "DROP PUBLICATION",
    "DROP PUBLICATION p CASCADE RESTRICT",
    "DROP PUBLICATION IF p",
    "DROP PUBLICATION s.p",
    "DROP PUBLICATION p,",
  ],
};
const dropEventTrigger = {
  accepted: [
    "DROP EVENT TRIGGER x",
    "drop event trigger if exists x cascade",
    "DROP EVENT TRIGGER x RESTRICT",
  ],
  rejected: [
    "DROP EVENT TRIGGER",
    "DROP EVENT TRIGGER x CASCADE RESTRICT",
    "DROP EVENT TRIGGER x, y",
    "DROP EVENT TRIGGER s.x",
    "DROP TRIGGER x",
  ],
};
const createEventTrigger = {
  accepted: [
    "CREATE EVENT TRIGGER t ON ddl_command_start EXECUTE FUNCTION f()",
    "create event trigger t on login execute procedure s.f()",
    "CREATE EVENT TRIGGER t ON ddl_command_end WHEN TAG IN ('CREATE TABLE', 'DROP TABLE') EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER t ON sql_drop WHEN tag IN ('x') EXECUTE FUNCTION f()",
  ],
  rejected: [
    "CREATE EVENT TRIGGER t ON ddl_command_start",
    "CREATE EVENT TRIGGER t ON ddl_command_start EXECUTE FUNCTION f(1)",
    "CREATE EVENT TRIGGER t ON ddl_command_start EXECUTE FUNCTION f",
    "CREATE EVENT TRIGGER t ON ddl_command_start WHEN TAG IN () EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER t ON ddl_command_start WHEN TAG IN (x) EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER t ON ddl_command_start WHEN TAG IN ('x') AND EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER t EXECUTE FUNCTION f()",
    "CREATE OR REPLACE EVENT TRIGGER t ON login EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER t ON nope EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER t ON login WHEN other IN ('a') EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER t ON login WHEN tag IN ('a') AND tag IN ('b') EXECUTE FUNCTION f()",
  ],
};
const alterTrigger = {
  accepted: [
    "ALTER TRIGGER x ON t RENAME TO y",
    `alter trigger "X" on s."T" rename to "Y"`,
    "ALTER TRIGGER x ON s.t DEPENDS ON EXTENSION e",
    "ALTER TRIGGER x ON t NO DEPENDS ON EXTENSION e",
  ],
  rejected: [
    "ALTER TRIGGER x",
    "ALTER TRIGGER x ON t",
    "ALTER TRIGGER x ON t RENAME y",
    "ALTER TRIGGER x ON t RENAME TO",
    "ALTER TRIGGER x ON t DEPENDS ON EXTENSION",
    "ALTER TRIGGER IF EXISTS x ON t RENAME TO y",
    "ALTER TRIGGER x ON t OWNER TO u",
  ],
};
const dropView = {
  accepted: [
    "DROP VIEW v",
    "drop materialized view s.m",
    "DROP VIEW IF EXISTS v, s.w CASCADE",
    "DROP VIEW v RESTRICT",
  ],
  rejected: [
    "DROP VIEW",
    "DROP VIEW IF v",
    "DROP VIEW v,",
    "DROP VIEW v CASCADE RESTRICT",
    "DROP INDEX i",
  ],
};
const dropTable = {
  accepted: [
    "DROP TABLE t",
    `drop table s.a, "B"`,
    "DROP TABLE IF EXISTS t",
    "DROP TABLE t RESTRICT",
    "DROP TABLE IF EXISTS s.a, b CASCADE",
  ],
  rejected: ["DROP TABLE", "DROP TABLE IF t", "DROP TABLE t CASCADE RESTRICT", "CREATE TABLE t ()"],
};
const begin = {
  accepted: [
    "BEGIN",
    "begin work",
    "BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE, READ ONLY NOT DEFERRABLE",
    "START TRANSACTION READ WRITE",
  ],
  rejected: ["BEGIN ATOMIC", "BEGIN READ ONLY,", "START", "COMMIT"],
};
const commit = {
  accepted: ["COMMIT", "END WORK AND CHAIN", "commit and no chain", "COMMIT PREPARED 'g'"],
  rejected: ["COMMIT AND", "COMMIT PREPARED g", "BEGIN"],
};
const rollback = {
  accepted: [
    "ROLLBACK",
    "ABORT TRANSACTION AND CHAIN",
    "ROLLBACK WORK TO SAVEPOINT a",
    "ROLLBACK PREPARED 'g'",
  ],
  rejected: ["ROLLBACK TO", "ABORT TO a", "COMMIT"],
};
const savepoint = { accepted: ["SAVEPOINT a"], rejected: ["SAVEPOINT", "RELEASE a"] };
const release = { accepted: ["RELEASE a", "release savepoint a"], rejected: ["RELEASE", "COMMIT"] };
const createTemporaryTable = {
  accepted: [
    "CREATE TEMPORARY TABLE t (a integer)",
    `create temp table pg_temp."__g" (a integer check (a = 0)) on commit drop`,
    "CREATE GLOBAL TEMPORARY TABLE t (a integer) ON COMMIT PRESERVE ROWS",
    "CREATE LOCAL TEMP TABLE t (a integer) ON COMMIT DELETE ROWS",
    "CREATE TEMP TABLE t (a integer) USING heap WITH (fillfactor = 70) ON COMMIT DELETE ROWS TABLESPACE pg_default",
  ],
  rejected: [
    "CREATE TABLE t (a integer)",
    "CREATE TEMPORARY TABLE IF NOT EXISTS t (a integer)",
    "CREATE TEMPORARY TABLE t (a integer) ON COMMIT",
    "CREATE TEMPORARY TABLE t (a integer) ON COMMIT DELETE ROWS USING heap",
    "CREATE GLOBAL TABLE t (a integer)",
    "CREATE TEMPORARY TABLE t AS SELECT 1",
  ],
};
const insert = {
  accepted: [
    "INSERT INTO t SELECT 1",
    `insert into pg_temp."g" (a, b) select x, 1 from s.t where c is not null limit 1`,
    "INSERT INTO t VALUES (1)",
    "INSERT INTO s.t (a, b) VALUES (1, DEFAULT), ('x', 2 + 3)",
    "INSERT INTO t DEFAULT VALUES",
    "INSERT INTO t OVERRIDING SYSTEM VALUE VALUES (1)",
    "INSERT INTO t (a) OVERRIDING USER VALUE SELECT 1",
    "INSERT INTO t (a) SELECT 1 ON CONFLICT DO NOTHING",
    "INSERT INTO t VALUES (1) ON CONFLICT (a) WHERE a > 0 DO NOTHING",
    "INSERT INTO t VALUES (1) ON CONFLICT (a, b) DO UPDATE SET a = 2, b = DEFAULT WHERE t.a < 3",
    "INSERT INTO t AS x (p.f) VALUES (1) ON CONFLICT ON CONSTRAINT c DO NOTHING",
    "INSERT INTO t SELECT 1 RETURNING a",
    "INSERT INTO t VALUES (1) ON CONFLICT DO NOTHING RETURNING *, s.t.*, new.a AS x, a + 1 y",
  ],
  rejected: [
    "INSERT INTO t",
    "INSERT INTO t (a) DEFAULT",
    "INSERT INTO t VALUES (1) RETURNING",
    "INSERT INTO t VALUES (1) RETURNING a ON CONFLICT DO NOTHING",
    "INSERT INTO t VALUES (1) RETURNING WITH () a",
    "INSERT INTO t VALUES (1) RETURNING WITH (OLD o) a",
    "INSERT INTO t VALUES (1) RETURNING WITH (OLD AS o, OLD AS p) a",
    "INSERT INTO t VALUES (1) RETURNING WITH (NEW AS n, NEW AS m) a",
    "INSERT INTO t VALUES (1) RETURNING WITH (OLD AS o)",
    "INSERT INTO t OVERRIDING VALUE VALUES (1)",
    "INSERT INTO t OVERRIDING SYSTEM VALUES (1)",
    "INSERT INTO t OVERRIDING SYSTEM VALUE DEFAULT VALUES",
    "INSERT INTO t VALUES (1) ON CONFLICT DO UPDATE SET a = 1",
    "INSERT INTO t VALUES (1) ON CONFLICT (a DESC) DO NOTHING",
    "INSERT INTO t VALUES (1) ON CONFLICT (a) DO UPDATE SET (a, b) = (1)",
    "INSERT INTO t VALUES ()",
    "INSERT INTO t x VALUES (1)",
  ],
};
const deleteStatement = {
  accepted: [
    "DELETE FROM t",
    "DELETE FROM ONLY s.t AS x USING u WHERE x.a = u.a",
    "DELETE FROM t RETURNING WITH (NEW AS n, OLD AS o) o.*, n.a",
  ],
  rejected: ["DELETE t", "DELETE FROM t RETURNING", "DELETE FROM t USING a,", "DELETE FROM"],
};
const refreshMaterializedView = {
  accepted: [
    "REFRESH MATERIALIZED VIEW v",
    "REFRESH MATERIALIZED VIEW s.v WITH NO DATA",
    "REFRESH MATERIALIZED VIEW CONCURRENTLY v WITH DATA",
  ],
  rejected: [
    "REFRESH MATERIALIZED VIEW",
    "REFRESH MATERIALIZED VIEW CONCURRENTLY v WITH NO DATA",
    "REFRESH VIEW v",
    "REFRESH MATERIALIZED VIEW v WITH",
    "REFRESH MATERIALIZED VIEW a, b",
  ],
};
const truncate = {
  accepted: [
    "TRUNCATE a",
    "TRUNCATE TABLE a, s.b",
    "TRUNCATE ONLY a, b *",
    "TRUNCATE ONLY (a)",
    "TRUNCATE a RESTART IDENTITY CASCADE",
    "TRUNCATE a CONTINUE IDENTITY RESTRICT",
  ],
  rejected: [
    "TRUNCATE",
    "TRUNCATE ONLY a *",
    "TRUNCATE a RESTART",
    "TRUNCATE a CASCADE RESTRICT",
    "TRUNCATE a CASCADE RESTART IDENTITY",
  ],
};
const merge = {
  accepted: [
    "MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DELETE",
    "MERGE INTO ONLY s.t x USING (SELECT a FROM u) AS q ON x.a = q.a WHEN MATCHED AND q.a > 0 THEN UPDATE SET b = DEFAULT WHEN NOT MATCHED BY SOURCE THEN DO NOTHING",
    "MERGE INTO t USING u ON t.a = u.a WHEN NOT MATCHED AND u.a > 0 THEN INSERT (a) OVERRIDING SYSTEM VALUE VALUES (u.a) WHEN NOT MATCHED BY TARGET THEN INSERT DEFAULT VALUES",
    "MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DELETE RETURNING merge_action(), old.*",
  ],
  rejected: [
    "MERGE INTO t USING u ON t.a = u.a",
    "MERGE t USING u ON TRUE WHEN MATCHED THEN DELETE",
    "MERGE INTO t USING u, v ON TRUE WHEN MATCHED THEN DELETE",
    "MERGE INTO t USING u ON TRUE WHEN MATCHED THEN INSERT VALUES (1)",
    "MERGE INTO t USING u ON TRUE WHEN NOT MATCHED THEN DELETE",
    "MERGE INTO t USING u ON TRUE WHEN NOT MATCHED THEN INSERT (a) DEFAULT VALUES",
    "MERGE INTO t USING u ON TRUE WHEN MATCHED THEN DELETE WHEN MATCHED AND TRUE THEN DELETE",
  ],
};
const update = {
  accepted: [
    "UPDATE t SET a = 1",
    "UPDATE ONLY s.t AS x SET a = DEFAULT, b = x.b + 1 FROM u WHERE x.a = u.a",
    "UPDATE t x SET a = (SELECT max(b) FROM u) FROM u JOIN v ON u.a = v.a",
    "UPDATE t * SET (a, b) = (1, DEFAULT), c[1:2] = '{1}' WHERE CURRENT OF c",
    "UPDATE t SET a = 1 WHERE a = 2 RETURNING old.*, new.a",
  ],
  rejected: [
    "UPDATE t",
    "UPDATE t SET",
    "UPDATE t SET a = 1 RETURNING a WHERE a = 2",
    "UPDATE t SET (a) = (1)",
    "UPDATE t SET a = 1 FROM u,",
    "UPDATE t SET a = 1 WHERE CURRENT OF",
  ],
};
const doStatement = {
  accepted: ["DO $$ $$", "DO LANGUAGE plpgsql 'x'", "DO E'x' LANGUAGE 'C'"],
  rejected: ["DO", "DO LANGUAGE plpgsql", "DO $$ $$ $$ $$"],
};

const explain = {
  accepted: [
    "EXPLAIN SELECT 1",
    "EXPLAIN ANALYZE VERBOSE DELETE FROM t",
    "EXPLAIN (COSTS false, FORMAT json) CREATE TABLE x AS SELECT 1",
    "EXPLAIN CREATE MATERIALIZED VIEW x AS SELECT 1",
    "EXPLAIN DECLARE c CURSOR FOR SELECT 1",
    "EXPLAIN EXECUTE q(1)",
    "EXPLAIN REFRESH MATERIALIZED VIEW m",
  ],
  rejected: ["EXPLAIN", "EXPLAIN VACUUM", "EXPLAIN (nothing) SELECT 1"],
};

const call = {
  accepted: ["CALL p()", "CALL s.p(1, a => NULL)", "CALL p(VARIADIC ARRAY[1])"],
  rejected: ["CALL p", "CALL p(*)", "CALL p(DISTINCT 1)"],
};

const lockTable = {
  accepted: [
    "LOCK TABLE t IN ACCESS EXCLUSIVE MODE",
    "lock table s.t in access exclusive mode",
    "LOCK t",
    "LOCK TABLE ONLY t",
    "LOCK TABLE ONLY (s.t), u *",
    "LOCK TABLE a, b IN SHARE UPDATE EXCLUSIVE MODE",
    "LOCK TABLE t IN ACCESS SHARE MODE",
    "LOCK TABLE t IN ROW SHARE MODE",
    "LOCK TABLE t IN ROW EXCLUSIVE MODE",
    "LOCK TABLE t IN SHARE MODE NOWAIT",
    "LOCK TABLE t IN SHARE ROW EXCLUSIVE MODE",
    "LOCK TABLE t IN EXCLUSIVE MODE",
    "LOCK t NOWAIT",
  ],
  rejected: [
    "LOCK TABLE",
    "LOCK TABLE IN SHARE MODE",
    "LOCK TABLE a, IN SHARE MODE",
    "LOCK TABLE t IN SHARE UPDATE MODE",
    "LOCK TABLE t IN SHARE",
    "LOCK TABLE t NOWAIT IN SHARE MODE",
    "LOCK TABLE ONLY t *",
  ],
};
const prepare = {
  accepted: [
    "PREPARE p AS SELECT 1",
    "prepare p (int, text) as select $1, $2",
    "PREPARE p (int[]) AS SELECT $1[1]",
    "PREPARE p (int) AS INSERT INTO t (a) VALUES ($1)",
    "PREPARE p (int) AS DELETE FROM t WHERE a = $1",
    "PREPARE p (int) AS WITH c AS (SELECT $1 AS n) SELECT n FROM c",
  ],
  rejected: [
    "PREPARE AS SELECT 1",
    "PREPARE p () AS SELECT 1",
    "PREPARE p SELECT 1",
    "PREPARE p AS",
    "PREPARE p AS CREATE TABLE t (a int)",
    "PREPARE p (int,) AS SELECT 1",
  ],
};
const execute = {
  accepted: ["EXECUTE p", "execute p (1, 'x')"],
  rejected: ["EXECUTE", "EXECUTE p ()", "EXECUTE p (1,)"],
};
const deallocate = {
  accepted: ["DEALLOCATE p", "deallocate prepare all", "DEALLOCATE prepare"],
  rejected: ["DEALLOCATE", "DEALLOCATE PREPARE select"],
};
const declareCursor = {
  accepted: [
    "DECLARE c CURSOR FOR SELECT 1",
    "declare c binary insensitive no scroll cursor with hold for table t",
  ],
  rejected: [
    "DECLARE c CURSOR SELECT 1",
    "DECLARE c SCROLL NO SCROLL CURSOR FOR SELECT 1",
    "DECLARE c CURSOR FOR DELETE FROM t",
  ],
};
const fetch = {
  accepted: ["FETCH c", "fetch backward all in c", "MOVE ABSOLUTE -2 FROM c"],
  rejected: ["FETCH", "FETCH 1.5 c", "MOVE ALL"],
};
const closeCursor = { accepted: ["CLOSE c", "close all"], rejected: ["CLOSE", "CLOSE select"] };
const copy = {
  accepted: [
    "COPY t FROM STDIN",
    "copy s.t (a) to program 'c' using delimiters '|' with csv force quote *",
    "COPY (SELECT 1) TO STDOUT (FORMAT csv, HEADER)",
  ],
  rejected: ["COPY t", "COPY t TO STDOUT WHERE a", "COPY (SELECT 1) FROM STDIN"],
};
const analyze = {
  accepted: ["ANALYZE", "analyse verbose t (a)", "ANALYZE (SKIP_LOCKED false) ONLY s.t"],
  rejected: ["ANALYZE (full) t", "ANALYZE ()", "ANALYZE FULL t"],
};
const checkpoint = {
  accepted: ["CHECKPOINT", "checkpoint"],
  rejected: ["CHECK", "SELECT 1"],
};
const cluster = {
  accepted: ["CLUSTER", "cluster verbose t using i", "CLUSTER i ON s.t"],
  rejected: ["CLUSTER (nope) t", "CLUSTER ONLY t", "CLUSTER t USING"],
};
const discard = {
  accepted: ["DISCARD ALL", "discard temporary"],
  rejected: ["DISCARD", "DISCARD CURSORS"],
};
const listen = {
  accepted: ["LISTEN c"],
  rejected: ["LISTEN", "LISTEN *"],
};
const load = {
  accepted: ["LOAD 'auto_explain'"],
  rejected: ["LOAD", "LOAD auto_explain"],
};
const notify = {
  accepted: ["NOTIFY c", "notify c, 'p'"],
  rejected: ["NOTIFY", "NOTIFY c, 1"],
};
const reindex = {
  accepted: ["REINDEX TABLE t", "reindex (verbose) database concurrently"],
  rejected: ["REINDEX", "REINDEX TABLE", "REINDEX (nope) TABLE t"],
};
const unlisten = {
  accepted: ["UNLISTEN c", "UNLISTEN *"],
  rejected: ["UNLISTEN"],
};
const vacuum = {
  accepted: ["VACUUM", "vacuum full analyze t (a)", "VACUUM (PARALLEL 2) ONLY t"],
  rejected: ["VACUUM ()", "VACUUM (nope) t", "VACUUM VERBOSE FULL t"],
};
const sequencePositionCopy = {
  accepted: [
    "SELECT setval('t_c_seq', last_value, is_called) FROM old",
    `select setval('s."T"', last_value, is_called) from s."T"`,
  ],
  rejected: [
    "SELECT 1",
    "SELECT setval('a', 1, true) FROM b",
    "SELECT setval('a', last_value, is_called) FROM b WHERE true",
  ],
};
const commentOn = {
  accepted: [
    "COMMENT ON TABLE s.t IS 'x'",
    "COMMENT ON TABLE s.t IS NULL",
    "comment on function f(in a int) is $$x$$",
  ],
  rejected: ["COMMENT ON TABLE t IS ''", "COMMENT ON THING t IS 'x'", "CREATE TABLE t ()"],
};
const securityLabel = {
  accepted: [
    "SECURITY LABEL ON TABLE s.t IS 'x'",
    "SECURITY LABEL FOR 'p' ON COLUMN s.t.a IS NULL",
    "security label for sepgsql on procedural language plpgsql is ''",
    "SECURITY LABEL ON AGGREGATE s.ag(*) IS 'x'",
  ],
  rejected: [
    "SECURITY LABEL ON TABLE t",
    "SECURITY LABEL ON CAST (int AS text) IS 'x'",
    "SECURITY LABEL FOR ON TABLE t IS 'x'",
    "COMMENT ON TABLE t IS 'x'",
  ],
};
const createType = {
  accepted: [
    "CREATE TYPE s.t AS ENUM ('a', 'b')",
    "create type t as enum ()",
    "CREATE TYPE t",
    "CREATE TYPE s.t AS ()",
    'CREATE TYPE t AS (a integer, "B" text COLLATE "C")',
  ],
  rejected: [
    "CREATE TYPE t AS ENUM ('a', 'a')",
    "CREATE TABLE t ()",
    "CREATE TYPE t AS (a)",
    "CREATE TYPE t AS (a integer,)",
  ],
};
const declareExternalPublication = {
  accepted: ["DECLARE EXTERNAL PUBLICATION supabase_realtime"],
  rejected: [
    "DECLARE EXTERNAL PUBLICATION",
    "DECLARE EXTERNAL PUBLICATION p FOR ALL TABLES",
    "CREATE PUBLICATION p",
  ],
};
const declareExternalForeignDataWrapper = {
  accepted: ["DECLARE EXTERNAL FOREIGN DATA WRAPPER w"],
  rejected: [
    "DECLARE EXTERNAL FOREIGN DATA WRAPPER",
    "DECLARE EXTERNAL FOREIGN DATA WRAPPER w HANDLER h",
    "DECLARE EXTERNAL FOREIGN TABLE t",
  ],
};
const declareExternalServer = {
  accepted: ["DECLARE EXTERNAL SERVER s"],
  rejected: ["DECLARE EXTERNAL SERVER", "DECLARE EXTERNAL SERVER s TYPE 'x'", "CREATE SERVER s"],
};
const declareExternalRole = {
  accepted: ["DECLARE EXTERNAL ROLE r"],
  rejected: ["DECLARE EXTERNAL ROLE", "DECLARE EXTERNAL ROLE r LOGIN", "CREATE ROLE r"],
};
const declareExternalDatabase = {
  accepted: ["DECLARE EXTERNAL DATABASE d"],
  rejected: [
    "DECLARE EXTERNAL DATABASE",
    "DECLARE EXTERNAL DATABASE d OWNER o",
    "CREATE DATABASE d",
  ],
};
const declareExternalTablespace = {
  accepted: ["DECLARE EXTERNAL TABLESPACE t"],
  rejected: [
    "DECLARE EXTERNAL TABLESPACE",
    "DECLARE EXTERNAL TABLESPACE t LOCATION '/x'",
    "CREATE TABLESPACE t",
  ],
};
const declareExternalType = {
  accepted: ["DECLARE EXTERNAL TYPE s.t AS ENUM ('a')"],
  rejected: ["DECLARE EXTERNAL TYPE t AS ENUM ()", "CREATE TYPE s.t AS ENUM ()"],
};

/** The fixture of `ALTER FUNCTION`, `ALTER PROCEDURE` and `ALTER ROUTINE`, one codec under three words. */
const alterRoutine = (word: string) => ({
  accepted: [
    `ALTER ${word} f(INTEGER) SECURITY DEFINER RESTRICT`,
    `ALTER ${word} s.f(IN a TEXT, OUT b INTEGER) SET work_mem TO DEFAULT RESET ALL`,
    `ALTER ${word} f RENAME TO g`,
    `ALTER ${word} f(INTEGER) OWNER TO CURRENT_USER`,
    `ALTER ${word} f() SET SCHEMA s`,
    `ALTER ${word} f NO DEPENDS ON EXTENSION e`,
  ],
  rejected: [
    "CREATE FUNCTION f()",
    `ALTER ${word} f`,
    `ALTER ${word} f SECURITY DEFINER EXTERNAL SECURITY INVOKER`,
    `ALTER ${word} IF EXISTS f SECURITY DEFINER`,
    `ALTER ${word} f RENAME TO g RESTRICT`,
  ],
});

const postgresqlCorpus: RuleCorpus = {
  alterCollation,
  alterConversion,
  alterDatabase,
  alterDefaultPrivileges,
  alterDomain,
  alterEventTrigger,
  alterExtension,
  alterForeignDataWrapper,
  alterForeignTable,
  alterLanguage,
  alterLargeObject,
  alterMaterializedView,
  alterOperator,
  alterPolicy,
  alterPublication,
  alterRole,
  alterRule,
  alterSchema,
  alterSequence: {
    accepted: [
      "ALTER SEQUENCE s OWNED BY t.c",
      "alter sequence a.s owned by a.t.c",
      'ALTER SEQUENCE "S" OWNED BY "T"."C"',
      "ALTER SEQUENCE s OWNED BY NONE",
      'alter sequence a.s rename to "R"',
      "ALTER SEQUENCE s AS smallint INCREMENT -2 NO MINVALUE MAXVALUE 5 start 1 CACHE 3 NO CYCLE",
      "ALTER SEQUENCE s RESTART",
      "ALTER SEQUENCE IF EXISTS s OWNED BY t.c",
      "ALTER SEQUENCE s OWNED BY t.c RESTART WITH 3 cache 2",
      "ALTER SEQUENCE IF EXISTS s OWNER TO CURRENT_USER",
      "ALTER SEQUENCE s OWNER TO app",
      "ALTER SEQUENCE IF EXISTS s RENAME TO r",
    ],
    rejected: [
      "ALTER SEQUENCE s",
      "ALTER SEQUENCE s OWNED BY t",
      "ALTER SEQUENCE s RENAME TO r CYCLE",
      "ALTER SEQUENCE s OWNER TO app CYCLE",
      "ALTER SEQUENCE s CYCLE NO CYCLE",
      "ALTER SEQUENCE s RESTART RESTART 3",
      "ALTER SEQUENCE s RESTART WITH",
      "ALTER TABLE t ADD CHECK (a > 0)",
    ],
  },
  alterServer,
  alterStatistics,
  alterSubscription,
  alterSystem,
  alterTable: {
    accepted: [
      "ALTER TABLE t ADD PRIMARY KEY (a)",
      "ALTER TABLE ONLY s.t ADD CONSTRAINT c FOREIGN KEY (a) REFERENCES p (id) ON DELETE CASCADE",
      "alter table t add constraint u unique nulls not distinct (a, b) deferrable",
      "ALTER TABLE t ADD CHECK (a > 0)",
      "ALTER TABLE ONLY s.t ALTER COLUMN c SET DEFAULT 0",
      "alter table t alter c set default a = b",
      "ALTER TABLE t ADD COLUMN c int",
      "alter table only s.t add c text not null default 'x'",
      "ALTER TABLE t DROP COLUMN c",
      "ALTER TABLE IF EXISTS t ADD CHECK (a > 0)",
      "ALTER TABLE t * ADD CHECK (a > 0), ADD UNIQUE (a)",
      "ALTER TABLE ONLY (t) DROP COLUMN a, DROP COLUMN b",
      "ALTER TABLE t DROP c",
      "ALTER TABLE t RENAME COLUMN a TO b",
      "ALTER TABLE t RENAME a TO b",
      "ALTER TABLE s.t RENAME TO u",
      "ALTER TABLE t DROP CONSTRAINT k",
      "ALTER TABLE t ADD COLUMN IF NOT EXISTS c int",
      "ALTER TABLE t DROP COLUMN IF EXISTS c RESTRICT",
      "ALTER TABLE t DROP CONSTRAINT IF EXISTS k RESTRICT",
      "ALTER TABLE t DROP COLUMN c CASCADE",
      "ALTER TABLE t DROP CONSTRAINT k CASCADE",
      "ALTER TABLE t ALTER c SET DATA TYPE text",
      "ALTER TABLE t ALTER c DROP IDENTITY IF EXISTS, ALTER d DROP EXPRESSION IF EXISTS",
      `ALTER TABLE t RENAME CONSTRAINT k TO "K"`,
      "ALTER TABLE t ALTER c DROP DEFAULT",
      "ALTER TABLE t ALTER COLUMN c SET NOT NULL",
      "alter table t alter column c drop not null",
      "ALTER TABLE t ALTER c DROP IDENTITY",
      "ALTER TABLE t ALTER c RESTART",
      "ALTER TABLE t ALTER c RESTART WITH 5",
      "ALTER TABLE t ALTER c RESTART 5 SET INCREMENT BY 2 SET GENERATED ALWAYS",
      "ALTER TABLE t ALTER c SET START 3 RESTART WITH 3",
      "ALTER TABLE t ALTER c SET SEQUENCE NAME x",
      "ALTER TABLE t ALTER c DROP EXPRESSION",
      "ALTER TABLE t ALTER c SET EXPRESSION AS (a + 1)",
      `ALTER TABLE t ALTER c TYPE varchar(10) COLLATE "C" USING a::text`,
      "ALTER TABLE t ALTER c ADD GENERATED BY DEFAULT AS IDENTITY (START WITH 5)",
      "alter table t alter c set generated always set no minvalue",
      "ALTER TABLE t ADD CHECK (a > 0) NO INHERIT NOT VALID",
      "ALTER TABLE t ADD CONSTRAINT n NOT NULL a NO INHERIT NOT VALID",
      "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p NOT DEFERRABLE NOT VALID NOT ENFORCED",
      "ALTER TABLE t VALIDATE CONSTRAINT k",
      "ALTER TABLE t ALTER CONSTRAINT k DEFERRABLE INITIALLY DEFERRED ENFORCED",
      "ALTER TABLE t ALTER CONSTRAINT k NOT ENFORCED",
      "ALTER TABLE t ALTER CONSTRAINT k INHERIT",
      "ALTER TABLE t ALTER CONSTRAINT k NO INHERIT",
      "ALTER TABLE t ADD UNIQUE USING INDEX i",
      "ALTER TABLE t ADD CONSTRAINT k PRIMARY KEY USING INDEX i NOT DEFERRABLE INITIALLY IMMEDIATE",
      "ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i DEFERRABLE INITIALLY DEFERRED",
    ],
    rejected: [
      "ALTER TABLE t",
      "ALTER TABLE t ADD",
      "ALTER TABLE t ADD COLUMN IF NOT EXISTS",
      "ALTER TABLE ONLY t * ADD CHECK (a > 0)",
      "ALTER TABLE t DROP COLUMN a, RENAME b TO c",
      "ALTER TABLE t ADD UNIQUE (a) NOT VALID",
      "ALTER TABLE t ADD UNIQUE USING INDEX i NOT VALID",
      "ALTER TABLE t ADD UNIQUE USING INDEX i INITIALLY DEFERRED NOT DEFERRABLE",
      "ALTER TABLE t ADD UNIQUE USING INDEX s.i",
      "ALTER TABLE t ADD UNIQUE USING INDEX i INCLUDE (a)",
      "ALTER TABLE t ALTER CONSTRAINT c NOT VALID",
      "ALTER TABLE t ALTER CONSTRAINT c",
      "ALTER TABLE t VALIDATE c",
      "ALTER TABLE t DROP COLUMN c RESTRICT CASCADE",
      "ALTER TABLE t RENAME COLUMN a",
      "ALTER TABLE t ALTER c SET DEFAULT",
      "ALTER TABLE t ALTER c SET DATA text",
      "ALTER TABLE t ALTER c SET RESTART",
      "CREATE TABLE t ()",
    ],
  },
  alterTablespace,
  alterTextSearch,
  alterTrigger,
  alterType,
  alterUserMapping,
  alterView,
  analyze,
  begin,
  call,
  checkpoint,
  closeCursor,
  cluster,
  columnConstraint: {
    accepted: [
      "NOT NULL",
      "CONSTRAINT nn NOT NULL",
      "CONSTRAINT d DEFAULT 1",
      `CONSTRAINT "Fk" REFERENCES s.p (id) ON DELETE CASCADE DEFERRABLE`,
    ],
    rejected: ["CONSTRAINT nn", "NOT VALID", "NO INHERIT", "CONSTRAINT c EXCLUDE"],
  },
  "columnConstraints.Check": {
    accepted: [
      "CHECK (a > 0 AND b IN (1, 2))",
      "check (a is not null)",
      "CHECK (a > 0) NO INHERIT NOT ENFORCED",
      "CHECK (a > 0) ENFORCED",
    ],
    rejected: ["CHECK a > 0", "CHECK ()", "CONSTRAINT c CHECK (a)"],
  },
  "columnConstraints.Default": {
    accepted: [
      "DEFAULT 1",
      "DEFAULT -1",
      "DEFAULT 'a' || 'b'",
      "DEFAULT (a IS NULL)",
      "DEFAULT now()",
    ],
    rejected: ["DEFAULT", "DEFAULT 1 NOT NULL", "DEFAULT true AND false"],
  },
  "columnConstraints.Generated": {
    accepted: [
      "GENERATED ALWAYS AS (a + 1) STORED",
      "GENERATED ALWAYS AS (a * 2) VIRTUAL",
      "generated always as (a)",
    ],
    rejected: ["GENERATED ALWAYS AS a", "GENERATED ALWAYS AS ()", "GENERATED BY DEFAULT AS (a)"],
  },
  "columnConstraints.Identity": {
    accepted: [
      "GENERATED ALWAYS AS IDENTITY",
      "GENERATED BY DEFAULT AS IDENTITY (START WITH 1 INCREMENT BY -1 MINVALUE -10 MAXVALUE 10)",
      "GENERATED ALWAYS AS IDENTITY (START 1 INCREMENT 2 NO MINVALUE NO MAXVALUE CACHE 5 NO CYCLE)",
      "GENERATED ALWAYS AS IDENTITY (CYCLE)",
      "GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME s)",
      'GENERATED ALWAYS AS IDENTITY (START 5 SEQUENCE NAME "S s" CYCLE)',
      "GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME s.x)",
      "GENERATED ALWAYS AS IDENTITY (LOGGED)",
      "GENERATED ALWAYS AS IDENTITY (UNLOGGED SEQUENCE NAME x)",
    ],
    rejected: [
      "GENERATED AS IDENTITY",
      "GENERATED ALWAYS AS IDENTITY ()",
      "GENERATED ALWAYS AS IDENTITY (START 1.5)",
      "GENERATED ALWAYS AS IDENTITY (MINVALUE 1 NO MINVALUE)",
      "GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME a SEQUENCE NAME b)",
      "GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME)",
      "GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME a.b.c)",
      "GENERATED ALWAYS AS IDENTITY (LOGGED UNLOGGED)",
      "GENERATED ALWAYS AS IDENTITY (UNLOGGED UNLOGGED)",
    ],
  },
  "columnConstraints.NotNull": {
    accepted: ["NOT NULL", "not null"],
    rejected: ["NOT", "NULL NOT", "NOT DEFERRABLE"],
  },
  "columnConstraints.Null": {
    accepted: ["NULL", "null"],
    rejected: ["NOT NULL", "NULLS"],
  },
  "columnConstraints.PrimaryKey": {
    accepted: [
      "PRIMARY KEY",
      "PRIMARY KEY DEFERRABLE INITIALLY DEFERRED",
      "PRIMARY KEY NOT DEFERRABLE",
      "PRIMARY KEY WITH (fillfactor = 70) USING INDEX TABLESPACE x DEFERRABLE",
    ],
    rejected: [
      "PRIMARY",
      "PRIMARY KEY WITH ()",
      "PRIMARY KEY WITH (toast.fillfactor = 70)",
      "PRIMARY KEY INITIALLY",
    ],
  },
  "columnConstraints.References": {
    accepted: [
      "REFERENCES p",
      "REFERENCES s.p (id) MATCH FULL ON UPDATE CASCADE ON DELETE SET NULL",
      "REFERENCES p MATCH SIMPLE ON DELETE SET DEFAULT INITIALLY DEFERRED",
      "REFERENCES p (id) ON DELETE NO ACTION ON UPDATE RESTRICT NOT DEFERRABLE",
      "REFERENCES p ON DELETE SET NULL (a)",
      "REFERENCES p ON DELETE SET DEFAULT (a, b)",
    ],
    rejected: [
      "REFERENCES",
      "REFERENCES p (a, b)",
      "REFERENCES p MATCH PARTIAL",
      "REFERENCES p ON UPDATE SET NULL (a)",
      "REFERENCES p ON DELETE CASCADE (a)",
      "REFERENCES p ON DELETE SET NULL ()",
      "REFERENCES a.b.c",
    ],
  },
  "columnConstraints.Unique": {
    accepted: ["UNIQUE", "UNIQUE NULLS NOT DISTINCT", "UNIQUE NULLS DISTINCT DEFERRABLE"],
    rejected: ["UNIQUE (a)", "UNIQUE NULLS", "UNIQUE INCLUDE (a)"],
  },
  columnDefinition: {
    accepted: [
      "a integer",
      `"A" int4 COLLATE "C" NOT NULL DEFAULT 0 CHECK ("A" >= 0)`,
      "b text ARRAY[2] UNIQUE REFERENCES p (b)",
      "exclude integer",
      "a serial PRIMARY KEY",
      "a text STORAGE PLAIN",
      `a text STORAGE DEFAULT COMPRESSION pglz COLLATE "C" NOT NULL`,
      "a text COMPRESSION default",
    ],
    rejected: [
      "a",
      "a integer NOT",
      "a text STORAGE",
      "a text STORAGE select",
      "a text COMPRESSION pglz STORAGE PLAIN",
      `a text COLLATE "C" STORAGE PLAIN`,
      "select integer",
      "a serial[]",
    ],
  },
  commentOn,
  commit,
  copy,
  createAccessMethod,
  createAggregate: {
    accepted: [
      "CREATE AGGREGATE a(int) (SFUNC = int4pl, STYPE = int)",
      "create or replace aggregate s.a(x int, in y int) (stype = int, sfunc = s.f, initcond = '0', sortop = OPERATOR(pg_catalog.>), parallel = safe)",
      "CREATE AGGREGATE a(*) (SFUNC = int8inc, STYPE = int8, FINALFUNC_EXTRA = false, SSPACE = -1)",
      "CREATE AGGREGATE a(float8 ORDER BY anyelement) (SFUNC = f, STYPE = internal, FINALFUNC_MODIFY = SHAREABLE, HYPOTHETICAL)",
      "CREATE AGGREGATE a (BASETYPE = ANY, SFUNC = f, STYPE = int, INITCOND = 5)",
    ],
    rejected: [
      "CREATE AGGREGATE a(int)",
      "CREATE AGGREGATE a(int) ()",
      "CREATE AGGREGATE a(int DEFAULT 1) (SFUNC = f, STYPE = int)",
      "CREATE AGGREGATE a(* ORDER BY int) (SFUNC = f, STYPE = int)",
      "CREATE AGGREGATE a(int) (SFUNC = f, STYPE = int, BOGUS = 1)",
      "CREATE AGGREGATE a (SFUNC = f, STYPE = int)",
    ],
  },
  createCast,
  createCollation,
  createConversion,
  createDatabase,
  createDomain,
  createEventTrigger,
  createExtension: {
    accepted: [
      "CREATE EXTENSION citext",
      'create extension if not exists "uuid-ossp" with version "1.1" schema s',
      "CREATE EXTENSION citext CASCADE",
    ],
    rejected: [
      "CREATE EXTENSION citext FROM unpackaged",
      "CREATE EXTENSION s.citext",
      "CREATE TABLE t ()",
    ],
  },
  createForeignDataWrapper,
  createForeignTable,
  createFunction: {
    accepted: [
      "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
      "create or replace function s.f(a int, out b text, c text = 'x') returns record language plpgsql stable strict security definer as $f$ begin end $f$",
      "CREATE FUNCTION f() RETURNS TABLE (a integer, b text) AS E'SELECT 1, 2' LANGUAGE 'sql' ROWS 5 SET search_path TO app, 'x y'",
      "CREATE FUNCTION f(a int) RETURNS integer LANGUAGE sql RETURN a + 1",
      "CREATE FUNCTION f(VARIADIC a int[]) RETURNS integer LANGUAGE sql AS 'x'",
      "CREATE PROCEDURE p() LANGUAGE sql AS 'x'",
      "create or replace procedure s.p(a int, out b text, c text = 'x') language plpgsql security definer set work_mem to '4MB' as $f$ begin end $f$",
    ],
    rejected: [
      "CREATE PROCEDURE p() RETURNS integer LANGUAGE sql AS 'x'",
      "CREATE PROCEDURE p() LANGUAGE sql STRICT AS 'x'",
      "CREATE PROCEDURE p() AS 'x'",
      "CREATE FUNCTION f() RETURNS integer LANGUAGE sql",
      "CREATE FUNCTION f() RETURNS integer AS 'x'",
      "CREATE FUNCTION f() LANGUAGE sql AS 'x'",
      "CREATE FUNCTION f() RETURNS integer LANGUAGE sql IMMUTABLE VOLATILE AS 'x'",
      "CREATE FUNCTION f() RETURNS trigger LANGUAGE sql AS 'x'",
      "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'x' RETURN 1",
      "CREATE FUNCTION f() RETURNS integer LANGUAGE plpgsql RETURN 1",
      "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS $a$ x $b$",
    ],
  },
  createIndex: {
    accepted: [
      "CREATE INDEX i ON t (a)",
      `create unique index if not exists "I" on s.t (a COLLATE "C" DESC NULLS LAST, lower(b), (a + 1)) where a > 0`,
      "CREATE INDEX i ON t (coalesce(a, b) ASC NULLS FIRST, (a))",
      "CREATE INDEX i ON t USING btree (a)",
      "create index i on s.t using GIN (a) where a is not null",
      "CREATE INDEX i ON t (a text_pattern_ops, b pg_catalog.uuid_ops DESC)",
      "CREATE INDEX i ON t USING gin (data jsonb_path_ops)",
      "CREATE INDEX i ON t USING hnsw (a public.vector_cosine_ops)",
      "CREATE INDEX i ON t USING rum (a)",
      'CREATE INDEX i ON t USING "Obj_AM" (a)',
      "CREATE INDEX i ON t USING gin (a gin_trgm_ops, b extensions.gin_trgm_ops)",
      "CREATE UNIQUE INDEX i ON t USING btree (a) INCLUDE (b, c) WHERE a > 0",
      "CREATE INDEX CONCURRENTLY i ON t (a)",
      "CREATE INDEX ON t (a)",
      "CREATE UNIQUE INDEX CONCURRENTLY ON s.t USING btree (a) INCLUDE (b) NULLS NOT DISTINCT WHERE a > 0",
      "CREATE INDEX i ON t (a) NULLS DISTINCT",
      "CREATE INDEX i ON t (a text_ops(siglen = 8), b)",
      "CREATE INDEX i ON t USING gin (a my_ops)",
      "CREATE INDEX i ON t (a public.text_pattern_ops)",
      "CREATE INDEX i ON t (a) INCLUDE (b) NULLS NOT DISTINCT WITH (fillfactor = 70, deduplicate_items) TABLESPACE x WHERE a > 0",
    ],
    rejected: [
      "CREATE INDEX IF NOT EXISTS ON t (a)",
      "CREATE INDEX s.i ON t (a)",
      "CREATE INDEX i ON t USING (a)",
      "CREATE INDEX i ON t (a + 1)",
      "CREATE INDEX i ON t (a text_ops(siglen = 8)",
      "CREATE INDEX i ON t (a) TABLESPACE x WITH (fillfactor = 70)",
      "CREATE INDEX i ON t (a) WITH ()",
      "CREATE INDEX i ON t (a) INCLUDE (lower(b))",
      "CREATE INDEX i ON t (a) NULLS NOT",
      "CREATE INDEX i ON t (a) NULLS NOT DISTINCT INCLUDE (b)",
      "CREATE TABLE t ()",
    ],
  },
  createLanguage,
  createOperator,
  createPolicy,
  createPublication,
  createRole,
  createRule,
  createSchema: {
    accepted: [
      "CREATE SCHEMA s",
      'create schema if not exists "S"',
      "CREATE SCHEMA s AUTHORIZATION r",
      "CREATE SCHEMA AUTHORIZATION CURRENT_USER",
      "CREATE SCHEMA s CREATE TABLE t () CREATE SEQUENCE q GRANT SELECT ON t TO PUBLIC",
    ],
    rejected: [
      "CREATE SCHEMA",
      "CREATE SCHEMA AUTHORIZATION",
      "CREATE SCHEMA IF NOT EXISTS s CREATE TABLE t ()",
      "CREATE SCHEMA s GRANT a TO r",
      "CREATE SCHEMA a.b",
    ],
  },
  createSequence: {
    accepted: [
      "CREATE SEQUENCE s",
      "create sequence if not exists app.s as int increment by -2 minvalue -10 maxvalue -1 start with -1 cache 5 cycle",
      "CREATE SEQUENCE s NO MINVALUE NO MAXVALUE CACHE 1 NO CYCLE OWNED BY app.t.id",
      "CREATE SEQUENCE s OWNED BY NONE",
      "CREATE SEQUENCE s AS numeric",
      "CREATE TEMP SEQUENCE s",
      "create local temporary sequence if not exists pg_temp.s cache 2",
      "CREATE UNLOGGED SEQUENCE s",
    ],
    rejected: [
      "CREATE SEQUENCE",
      "CREATE TEMP UNLOGGED SEQUENCE s",
      "CREATE LOCAL SEQUENCE s",
      "CREATE SEQUENCE s SEQUENCE NAME x",
      "CREATE SEQUENCE s RESTART",
      "CREATE SEQUENCE s LOGGED",
      "CREATE SEQUENCE s INCREMENT 1 INCREMENT BY 2",
      "CREATE SEQUENCE s AS int AS bigint",
      "CREATE SEQUENCE s OWNED BY t",
      "CREATE SEQUENCE s OWNED BY a.b.c.d",
      "CREATE SEQUENCE s MINVALUE",
      "CREATE SEQUENCE s (INCREMENT 1)",
    ],
  },
  createServer,
  createStatistics,
  createSubscription,
  createTable: {
    accepted: [
      table,
      "CREATE TABLE t ()",
      "create table t (a int, b text, unique (a, b))",
      "CREATE TABLE t () INHERITS (p, s.q)",
      "CREATE TABLE t (LIKE p)",
      "create table t (a int, like s.p including all excluding comments, unique (a))",
    ],
    rejected: [
      "CREATE TABLE t",
      "CREATE TABLE t (a int,)",
      "CREATE TEMP TABLE t ()",
      "CREATE TABLE a.b.c ()",
      "CREATE TABLE t () INHERITS ()",
      "CREATE TABLE t (LIKE)",
      "CREATE TABLE t (LIKE p INCLUDING)",
    ],
  },
  createTableAs: {
    accepted: [
      "CREATE TABLE t AS SELECT 1",
      `create global temp table if not exists s."T" (x, y) using heap with (fillfactor = 70, toast.autovacuum_enabled = false) on commit drop tablespace pg_default as select a, b from u with no data`,
      "CREATE UNLOGGED TABLE t WITHOUT OIDS AS TABLE u WITH DATA",
      "CREATE TABLE t AS EXECUTE q (1, 'a')",
      "CREATE TABLE t AS VALUES (1)",
    ],
    rejected: [
      "CREATE TABLE t (a integer)",
      "CREATE TABLE t",
      "CREATE TABLE t () AS SELECT 1",
      "CREATE TABLE t AS",
      "CREATE TABLE t WITH () AS SELECT 1",
      "CREATE TABLE t AS SELECT 1 INTO u",
      "CREATE TABLE t AS EXECUTE",
      "CREATE GLOBAL UNLOGGED TABLE t AS SELECT 1",
    ],
  },
  createTablespace,
  createTemporaryTable,
  createTextSearch,
  createTransform,
  createTrigger: {
    accepted: [
      "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW EXECUTE FUNCTION f()",
      "create or replace trigger t after update of b, a or delete on s.a when (OLD.a <> NEW.a) execute procedure s.f('x', 1, null)",
    ],
    rejected: [
      "CREATE TRIGGER t BEFORE INSERT ON a",
      "CREATE TRIGGER t BEFORE INSERT OR INSERT ON a EXECUTE FUNCTION f()",
      "CREATE TABLE t ()",
    ],
  },
  createType,
  createUserMapping,
  createView: {
    accepted: [
      "CREATE VIEW v AS SELECT 1",
      `create view s."V" (a, b) as select x, y from s.t as u join t on u.id = t.id order by 1 limit 5`,
      "CREATE VIEW v (a) AS SELECT * FROM t UNION SELECT 1 EXCEPT ALL SELECT 2",
      "CREATE MATERIALIZED VIEW v AS SELECT 1",
      "create materialized view if not exists s.v (a) as select 1 with no data",
      "CREATE MATERIALIZED VIEW v USING heap WITH (fillfactor = 70, autovacuum_enabled) TABLESPACE t AS SELECT 1 WITH NO DATA",
      "CREATE OR REPLACE TEMP RECURSIVE VIEW v (n) AS SELECT 1",
      "CREATE GLOBAL TEMPORARY VIEW v WITH (security_barrier, security_invoker = false) AS SELECT 1",
      "CREATE VIEW v AS SELECT a FROM t WITH LOCAL CHECK OPTION",
    ],
    rejected: [
      "CREATE VIEW v",
      "CREATE VIEW v () AS SELECT 1",
      "CREATE VIEW v (a, b) AS SELECT 1",
      "CREATE RECURSIVE VIEW v AS SELECT 1",
      "CREATE OR REPLACE MATERIALIZED VIEW v AS SELECT 1",
      "CREATE MATERIALIZED VIEW v WITH (a) USING heap AS SELECT 1",
      "CREATE MATERIALIZED VIEW v TABLESPACE t WITH (a) AS SELECT 1",
      "CREATE VIEW v USING heap AS SELECT 1",
      "CREATE VIEW v TABLESPACE t AS SELECT 1",
      "CREATE VIEW v AS SELECT 1 WITH NO DATA",
      "CREATE LOCAL VIEW v AS SELECT 1",
      "CREATE MATERIALIZED VIEW v AS SELECT a FROM t WITH CHECK OPTION",
      "CREATE TABLE t ()",
    ],
  },
  deallocate,
  declareCursor,
  declareExternalDatabase,
  declareExternalExtension: {
    accepted: [
      "DECLARE EXTERNAL EXTENSION citext SCHEMA extensions",
      "declare external extension \"uuid-ossp\" with schema s version '1.1'",
    ],
    rejected: ["DECLARE EXTERNAL EXTENSION citext", "CREATE EXTENSION citext"],
  },
  declareExternalForeignDataWrapper,
  declareExternalFunction: {
    accepted: [
      "DECLARE EXTERNAL FUNCTION f() RETURNS void",
      "declare external function s.f(a int, text[]) returns setof uuid stable",
    ],
    rejected: [
      "DECLARE EXTERNAL FUNCTION f()",
      "DECLARE EXTERNAL FUNCTION f(a int DEFAULT 1) RETURNS int",
      "DECLARE EXTERNAL FUNCTION f() RETURNS int LANGUAGE sql",
      "DECLARE EXTERNAL TABLE t ()",
    ],
  },
  declareExternalPublication,
  declareExternalRole,
  declareExternalServer,
  declareExternalTable: {
    accepted: [
      "DECLARE EXTERNAL TABLE t ()",
      "declare external table s.t (a int not null primary key, b text unique, unique (a, b))",
    ],
    rejected: [
      "DECLARE EXTERNAL TABLE t",
      "DECLARE EXTERNAL TABLE t (a int NULL)",
      "DECLARE EXTERNAL TABLE t (CHECK (true))",
      "CREATE TABLE t ()",
    ],
  },
  declareExternalTablespace,
  declareExternalType,
  defaultExpression: {
    accepted: ["1 + 2 * 3", "(a AND b)", "'x'::text"],
    rejected: ["a AND b", "a IS NULL", "1 +", "(SELECT 1)"],
  },
  deleteStatement,
  discard,
  doStatement,
  dropAccessMethod,
  dropCast,
  dropCollation,
  dropConversion,
  dropDatabase,
  dropDomain,
  dropEventTrigger,
  dropExtension,
  dropForeignDataWrapper,
  dropForeignTable,
  dropFunction,
  dropIndex,
  dropLanguage,
  dropOperator,
  dropOwned,
  dropPolicy,
  dropPublication,
  dropRole,
  dropRule,
  dropSchema,
  dropSequence,
  dropServer,
  dropStatistics,
  dropSubscription,
  dropTable,
  dropTablespace,
  dropTextSearch,
  dropTransform,
  dropTrigger,
  dropType,
  dropUserMapping,
  dropView,
  execute,
  explain,
  expression: {
    accepted: [
      "a AND b OR NOT c",
      "a BETWEEN 1 AND 2",
      "CASE WHEN a THEN 1 END",
      "NOT EXISTS (SELECT 1) AND a IN (SELECT b FROM t)",
    ],
    rejected: ["a AND", "(SELECT 1", "1 +", "a = ANY (SELECT 1"],
  },
  fetch,
  grantPrivileges,
  grantRole,
  importForeignSchema,
  insert,
  listen,
  load,
  lockTable,
  merge,
  "names.columnId": {
    accepted: ["a", `"Mixed Case"`, "period", "exclude"],
    rejected: ["select", "1a", `""`],
  },
  "names.columnLabel": {
    accepted: ["a", "select", `"Quoted"`],
    rejected: ["1a", `""`, "+"],
  },
  "names.identifier": {
    accepted: ["a", `"Quoted"`, `"select"`],
    rejected: ["select", "left", "between", "zone", "1a"],
  },
  "names.typeFunctionName": {
    accepted: ["a", "left", `"Quoted"`],
    rejected: ["select", "1a", "between"],
  },
  notify,
  prepare,
  prepareTransaction: {
    accepted: ["PREPARE TRANSACTION 'g'"],
    rejected: ["PREPARE TRANSACTION g", "PREPARE p AS SELECT 1"],
  },
  query: {
    accepted: [
      "SELECT 1",
      "select distinct t.*, a b, c + 1 as select from s.t as x left outer join u using (id)",
      "SELECT a, count(*) FROM t CROSS JOIN u WHERE a > 0 GROUP BY a HAVING count(*) > 1",
      "SELECT a UNION ALL SELECT b INTERSECT SELECT c EXCEPT SELECT d ORDER BY 1 DESC NULLS LAST LIMIT 10 OFFSET 2",
      "SELECT * FROM a FULL JOIN b ON a.x = b.x RIGHT JOIN c ON TRUE OFFSET 1 LIMIT 2",
      "SELECT * FROM a JOIN (b JOIN c ON TRUE) ON TRUE",
      "SELECT * FROM f()",
      "SELECT 1 UNION (SELECT 2 LIMIT 1)",
      "SELECT (SELECT 1), ARRAY(SELECT a FROM t) FROM u WHERE EXISTS (SELECT 1)",
      "WITH x AS (SELECT 1), y (a) AS (SELECT * FROM x) SELECT * FROM y",
      "WITH RECURSIVE x AS (SELECT 1) SELECT 1",
      "WITH x AS (DELETE FROM t RETURNING 1) SELECT 1",
      "SELECT DISTINCT ON (a) public.t.* FROM t GROUP BY DISTINCT ROLLUP (a), () WINDOW w AS (ORDER BY a)",
    ],
    rejected: [
      "SELECT DISTINCT",
      "WITH x AS (DELETE FROM t RETURNING 1)",
      "WITH x AS (SELECT 1), x AS (SELECT 2) SELECT 1",
      "VALUES (1), (1, 2)",
      "SELECT * FROM a,",
      "SELECT a WINDOW w AS (v)",
      "SELECT a FROM t FOR DELETE",
      "SELECT * FROM (a) AS x",
      "SELECT * FROM LATERAL t",
    ],
  },
  reassignOwned,
  refreshMaterializedView,
  reindex,
  release,
  resetSetting,
  revokePrivileges,
  revokeRole,
  rollback,
  savepoint,
  schema: {
    accepted: [
      "",
      "SELECT setval('a', last_value, is_called) FROM b; CREATE SCHEMA s",
      ";;",
      `${table};\nCREATE SCHEMA s`,
      "CREATE TABLE t (a int); CREATE VIEW v AS SELECT a FROM t",
      ...valid.map(source),
    ],
    rejected: [
      "CREATE TABLE a () CREATE TABLE b ()",
      "CREATE VIEW v AS SELECT 1 CREATE VIEW w AS SELECT 2",
      ...rejected.filter((file) => !parsesButInvalid.has(file)).map(source),
    ],
  },
  securityLabel,
  sequencePositionCopy,
  setSetting,
  setTransaction: {
    accepted: [
      "SET TRANSACTION READ ONLY",
      "SET TRANSACTION SNAPSHOT '1'",
      "SET LOCAL SESSION CHARACTERISTICS AS TRANSACTION DEFERRABLE",
      "SET CONSTRAINTS a, s.b IMMEDIATE",
    ],
    rejected: ["SET TRANSACTION", "SET CONSTRAINTS ALL", "SET ROLE r"],
  },
  showSetting,
  statement: {
    accepted: [
      table,
      "CREATE SCHEMA IF NOT EXISTS s",
      "CREATE SEQUENCE s INCREMENT 2",
      "CREATE INDEX i ON t (a)",
      "CREATE UNIQUE INDEX i ON t (a)",
      "ALTER TABLE ONLY t ADD PRIMARY KEY (a)",
      "CREATE VIEW s.v (a) AS SELECT b FROM s.t",
      "CREATE MATERIALIZED VIEW s.v AS SELECT b FROM s.t WITH DATA",
      "CREATE OR REPLACE FUNCTION f () RETURNS integer AS 'SELECT 1' LANGUAGE sql",
      "CREATE OR REPLACE PROCEDURE p (a int, OUT b int) LANGUAGE sql AS 'SELECT 1'",
      "CREATE PROCEDURE p () LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
      "CREATE FUNCTION f () RETURNS integer BEGIN ATOMIC END",
      "CREATE FUNCTION f () RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; RETURN 2; INSERT INTO t VALUES (1); END",
      "DECLARE EXTERNAL TABLE s.t (a integer)",
      "DECLARE EXTERNAL FUNCTION s.f () RETURNS integer",
    ],
    rejected: [
      "CREATE MATERIALIZED VIEW v TABLESPACE AS SELECT 1",
      "CREATE FUNCTION f () RETURNS integer LANGUAGE sql AS 'SELECT 1' BEGIN ATOMIC SELECT 1; END",
      "CREATE",
      "DROP OWNER s",
      "CREATE UNIQUE TABLE t ()",
    ],
  },
  "statements.ACCESS.codec": createAccessMethod,
  "statements.AGGREGATE.codec": {
    accepted: [
      "CREATE AGGREGATE a(int) (SFUNC = f, STYPE = int)",
      "CREATE OR REPLACE AGGREGATE s.a(*) (SFUNC = f, STYPE = int)",
    ],
    rejected: ["CREATE TABLE t ()", "CREATE AGGREGATE a(int)"],
  },
  "statements.ALTER_AGGREGATE.codec": {
    accepted: [
      "ALTER AGGREGATE a(INTEGER) RENAME TO b",
      "ALTER AGGREGATE s.a(*) OWNER TO CURRENT_USER",
      "ALTER AGGREGATE a(IN x INTEGER, VARIADIC y TEXT[] ORDER BY z DOUBLE PRECISION) SET SCHEMA s",
      "ALTER AGGREGATE a(ORDER BY DOUBLE PRECISION) RENAME TO b",
    ],
    rejected: [
      "ALTER AGGREGATE a RENAME TO b",
      "ALTER AGGREGATE a() RENAME TO b",
      "ALTER AGGREGATE a(INTEGER) SECURITY DEFINER",
      "ALTER AGGREGATE a(INTEGER) NO DEPENDS ON EXTENSION e",
      "ALTER AGGREGATE a(*, INTEGER) RENAME TO b",
    ],
  },
  "statements.ALTER_COLLATION.codec": alterCollation,
  "statements.ALTER_CONVERSION.codec": alterConversion,
  "statements.ALTER_DATABASE.codec": alterDatabase,
  "statements.ALTER_DEFAULT.codec": alterDefaultPrivileges,
  "statements.ALTER_DOMAIN.codec": alterDomain,
  "statements.ALTER_EVENT.codec": alterEventTrigger,
  "statements.ALTER_EXTENSION.codec": alterExtension,
  "statements.ALTER_FOREIGN.codec": alterForeignDataWrapper,
  "statements.ALTER_FUNCTION.codec": alterRoutine("FUNCTION"),
  "statements.ALTER_GROUP.codec": sharedAlter,
  "statements.ALTER_INDEX.codec": {
    accepted: [
      "ALTER INDEX i RENAME TO j",
      "ALTER INDEX IF EXISTS s.i SET (fillfactor = 70), ALTER COLUMN 2 SET STATISTICS 10",
      "ALTER INDEX i NO DEPENDS ON EXTENSION e",
      "ALTER INDEX ALL IN TABLESPACE a OWNED BY u SET TABLESPACE b NOWAIT",
      "ALTER INDEX s.i ATTACH PARTITION s.j",
    ],
    rejected: [
      "CREATE INDEX i ON t (a)",
      "ALTER INDEX IF EXISTS i ATTACH PARTITION j",
      "ALTER INDEX i ATTACH PARTITION j, SET TABLESPACE t",
    ],
  },
  "statements.ALTER_LANGUAGE.codec": alterLanguage,
  "statements.ALTER_LARGE.codec": alterLargeObject,
  "statements.ALTER_MATERIALIZED.codec": alterMaterializedView,
  "statements.ALTER_OPERATOR.codec": alterOperator,
  "statements.ALTER_POLICY.codec": alterPolicy,
  "statements.ALTER_PROCEDURAL.codec": alterLanguage,
  "statements.ALTER_PROCEDURE.codec": alterRoutine("PROCEDURE"),
  "statements.ALTER_PUBLICATION.codec": alterPublication,
  "statements.ALTER_ROLE.codec": sharedAlter,
  "statements.ALTER_ROUTINE.codec": alterRoutine("ROUTINE"),
  "statements.ALTER_RULE.codec": alterRule,
  "statements.ALTER_SCHEMA.codec": alterSchema,
  "statements.ALTER_SEQUENCE.codec": {
    accepted: ["ALTER SEQUENCE s OWNED BY t.c", "ALTER SEQUENCE a.s OWNED BY a.t.c"],
    rejected: ["CREATE SEQUENCE s", "ALTER SEQUENCE s RESTART RESTART"],
  },
  "statements.ALTER_SERVER.codec": alterServer,
  "statements.ALTER_STATISTICS.codec": alterStatistics,
  "statements.ALTER_SUBSCRIPTION.codec": alterSubscription,
  "statements.ALTER_SYSTEM.codec": alterSystem,
  "statements.ALTER_TABLE.codec": {
    accepted: [
      "ALTER TABLE ONLY s.t ADD CONSTRAINT k PRIMARY KEY (a)",
      "ALTER TABLE t ADD UNIQUE (a)",
      "ALTER TABLE t OWNER TO u, CLUSTER ON i",
      "ALTER TABLE ALL IN TABLESPACE a OWNED BY u SET TABLESPACE b NOWAIT",
      "ALTER TABLE t SET SCHEMA u",
    ],
    rejected: ["CREATE TABLE t ()", "ALTER TABLE t SET SCHEMA u, OWNER TO v"],
  },
  "statements.ALTER_TABLESPACE.codec": alterTablespace,
  "statements.ALTER_TEXT.codec": alterTextSearch,
  "statements.ALTER_TRIGGER.codec": alterTrigger,
  "statements.ALTER_TYPE.codec": alterType,
  "statements.ALTER_USER.codec": sharedAlter,
  "statements.ALTER_VIEW.codec": alterView,
  "statements.CAST.codec": createCast,
  "statements.COLLATION.codec": createCollation,
  "statements.COMMENT_ON.codec": commentOn,
  "statements.CONVERSION.codec": createConversion,
  "statements.DATABASE.codec": createDatabase,
  "statements.DECLARE_CURSOR.codec": declareCursor,
  "statements.DECLARE_DATABASE.codec": declareExternalDatabase,
  "statements.DECLARE_EXTENSION.codec": {
    accepted: ["DECLARE EXTERNAL EXTENSION citext SCHEMA extensions"],
    rejected: ["CREATE TABLE t ()", "DECLARE EXTERNAL EXTENSION citext"],
  },
  "statements.DECLARE_FOREIGN.codec": declareExternalForeignDataWrapper,
  "statements.DECLARE_FUNCTION.codec": {
    accepted: ["DECLARE EXTERNAL FUNCTION s.f(int) RETURNS int"],
    rejected: ["CREATE TABLE t ()", "DECLARE EXTERNAL FUNCTION f()"],
  },
  "statements.DECLARE_PUBLICATION.codec": declareExternalPublication,
  "statements.DECLARE_ROLE.codec": declareExternalRole,
  "statements.DECLARE_SERVER.codec": declareExternalServer,
  "statements.DECLARE_TABLE.codec": {
    accepted: ["DECLARE EXTERNAL TABLE s.t (a int)"],
    rejected: ["CREATE TABLE t ()", "DECLARE EXTERNAL TABLE t"],
  },
  "statements.DECLARE_TABLESPACE.codec": declareExternalTablespace,
  "statements.DECLARE_TYPE.codec": declareExternalType,
  "statements.DOMAIN.codec": createDomain,
  "statements.DROP_ACCESS.codec": dropAccessMethod,
  "statements.DROP_AGGREGATE.codec": {
    accepted: [
      "DROP AGGREGATE a(INTEGER)",
      "DROP AGGREGATE IF EXISTS s.a(*), b(x INTEGER ORDER BY y TEXT) CASCADE",
      "drop aggregate a(ORDER BY INTEGER) restrict",
    ],
    rejected: [
      "DROP AGGREGATE a",
      "DROP AGGREGATE a()",
      "DROP AGGREGATE a(INTEGER) CASCADE RESTRICT",
      "DROP AGGREGATE",
    ],
  },
  "statements.DROP_CAST.codec": dropCast,
  "statements.DROP_COLLATION.codec": dropCollation,
  "statements.DROP_CONVERSION.codec": dropConversion,
  "statements.DROP_DATABASE.codec": dropDatabase,
  "statements.DROP_DOMAIN.codec": dropDomain,
  "statements.DROP_EVENT.codec": dropEventTrigger,
  "statements.DROP_EXTENSION.codec": dropExtension,
  "statements.DROP_FOREIGN.codec": dropForeignDataWrapper,
  "statements.DROP_FUNCTION.codec": dropFunction,
  "statements.DROP_GROUP.codec": sharedDrop,
  "statements.DROP_INDEX.codec": dropIndex,
  "statements.DROP_LANGUAGE.codec": dropLanguage,
  "statements.DROP_OPERATOR.codec": dropOperator,
  "statements.DROP_OWNED.codec": dropOwned,
  "statements.DROP_POLICY.codec": dropPolicy,
  "statements.DROP_PROCEDURE.codec": dropRoutine("PROCEDURE"),
  "statements.DROP_PUBLICATION.codec": dropPublication,
  "statements.DROP_ROLE.codec": sharedDrop,
  "statements.DROP_ROUTINE.codec": dropRoutine("ROUTINE"),
  "statements.DROP_RULE.codec": dropRule,
  "statements.DROP_SCHEMA.codec": dropSchema,
  "statements.DROP_SEQUENCE.codec": dropSequence,
  "statements.DROP_SERVER.codec": dropServer,
  "statements.DROP_STATISTICS.codec": dropStatistics,
  "statements.DROP_SUBSCRIPTION.codec": dropSubscription,
  "statements.DROP_TABLE.codec": dropTable,
  "statements.DROP_TABLESPACE.codec": dropTablespace,
  "statements.DROP_TEXT.codec": dropTextSearch,
  "statements.DROP_TRANSFORM.codec": dropTransform,
  "statements.DROP_TRIGGER.codec": dropTrigger,
  "statements.DROP_TYPE.codec": dropType,
  "statements.DROP_USER.codec": sharedDrop,
  "statements.DROP_VIEW.codec": dropView,
  "statements.EVENT.codec": createEventTrigger,
  "statements.EXTENSION.codec": {
    accepted: ["CREATE EXTENSION citext", "CREATE EXTENSION citext CASCADE"],
    rejected: ["CREATE TABLE t ()", "CREATE EXTENSION citext FROM unpackaged"],
  },
  "statements.FOREIGN.codec": createForeignDataWrapper,
  "statements.FUNCTION.codec": {
    accepted: [
      "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS ''",
      "CREATE OR REPLACE FUNCTION s.f(int) RETURNS int LANGUAGE sql AS 'x'",
      "CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'x', 'y'",
    ],
    rejected: ["CREATE TABLE t ()", "CREATE FUNCTION f() RETURNS int AS 'x'"],
  },
  "statements.GROUP.codec": sharedCreate,
  "statements.INDEX.codec": {
    accepted: [
      "CREATE INDEX i ON t (a)",
      "CREATE UNIQUE INDEX i ON t (lower(a)) WHERE a <> ''",
      "CREATE INDEX i ON t (a) TABLESPACE x",
    ],
    rejected: ["CREATE TABLE t ()", "CREATE INDEX i ON t (a) TABLESPACE"],
  },
  "statements.LANGUAGE.codec": createLanguage,
  "statements.OPERATOR.codec": createOperator,
  "statements.POLICY.codec": createPolicy,
  "statements.PROCEDURE.codec": {
    accepted: [
      "CREATE PROCEDURE p() LANGUAGE sql AS 'x'",
      "CREATE OR REPLACE PROCEDURE s.p(INOUT a int) LANGUAGE sql AS 'x'",
    ],
    rejected: ["CREATE TABLE t ()", "CREATE PROCEDURE p() RETURNS int LANGUAGE sql AS 'x'"],
  },
  "statements.PUBLICATION.codec": createPublication,
  "statements.ROLE.codec": sharedCreate,
  "statements.RULE.codec": createRule,
  "statements.SCHEMA.codec": {
    accepted: ["CREATE SCHEMA s"],
    rejected: ["CREATE TABLE t ()", "CREATE SCHEMA"],
  },
  "statements.SEQUENCE.codec": {
    accepted: ["CREATE SEQUENCE s", "CREATE SEQUENCE IF NOT EXISTS app.s AS smallint CYCLE"],
    rejected: ["CREATE TABLE t ()", "CREATE SEQUENCE"],
  },
  "statements.SERVER.codec": createServer,
  "statements.STATEMENT_ABORT.codec": rollback,
  "statements.STATEMENT_ANALYSE.codec": analyze,
  "statements.STATEMENT_ANALYZE.codec": analyze,
  "statements.STATEMENT_BEGIN.codec": begin,
  "statements.STATEMENT_CALL.codec": call,
  "statements.STATEMENT_CHECKPOINT.codec": checkpoint,
  "statements.STATEMENT_CLOSE.codec": closeCursor,
  "statements.STATEMENT_CLUSTER.codec": cluster,
  "statements.STATEMENT_COMMIT.codec": commit,
  "statements.STATEMENT_COPY.codec": copy,
  "statements.STATEMENT_DEALLOCATE.codec": deallocate,
  "statements.STATEMENT_DELETE.codec": deleteStatement,
  "statements.STATEMENT_DISCARD.codec": discard,
  "statements.STATEMENT_DO.codec": doStatement,
  "statements.STATEMENT_END.codec": commit,
  "statements.STATEMENT_EXECUTE.codec": execute,
  "statements.STATEMENT_EXPLAIN.codec": explain,
  "statements.STATEMENT_FETCH.codec": fetch,
  "statements.STATEMENT_GRANT.codec": sharedKey(grantPrivileges, grantRole, [
    "GRANT a",
    "GRANT a TO",
  ]),
  "statements.STATEMENT_IMPORT.codec": importForeignSchema,
  "statements.STATEMENT_INSERT.codec": insert,
  "statements.STATEMENT_LISTEN.codec": listen,
  "statements.STATEMENT_LOAD.codec": load,
  "statements.STATEMENT_LOCK.codec": lockTable,
  "statements.STATEMENT_MERGE.codec": merge,
  "statements.STATEMENT_MOVE.codec": fetch,
  "statements.STATEMENT_NOTIFY.codec": notify,
  "statements.STATEMENT_PREPARE.codec": prepare,
  "statements.STATEMENT_REASSIGN.codec": reassignOwned,
  "statements.STATEMENT_REFRESH.codec": refreshMaterializedView,
  "statements.STATEMENT_REINDEX.codec": reindex,
  "statements.STATEMENT_RELEASE.codec": release,
  "statements.STATEMENT_RESET.codec": resetSetting,
  "statements.STATEMENT_REVOKE.codec": sharedKey(revokePrivileges, revokeRole, [
    "REVOKE a",
    "REVOKE a FROM",
  ]),
  "statements.STATEMENT_ROLLBACK.codec": rollback,
  "statements.STATEMENT_SAVEPOINT.codec": savepoint,
  "statements.STATEMENT_SECURITY.codec": securityLabel,
  "statements.STATEMENT_SELECT.codec": {
    accepted: [
      ...sequencePositionCopy.accepted,
      "SELECT 1",
      "VALUES (1)",
      "TABLE t",
      "WITH x AS (SELECT 1) SELECT * FROM x",
      "(SELECT 1) UNION SELECT 2",
      "SELECT a INTO b",
      "SELECT a INTO TEMP TABLE b FROM t",
    ],
    rejected: ["CREATE SCHEMA s", "SELECT a FROM t INTO b", "SELECT 1 UNION SELECT 2 INTO b"],
  },
  "statements.STATEMENT_SET.codec": setSetting,
  "statements.STATEMENT_SHOW.codec": showSetting,
  "statements.STATEMENT_START.codec": begin,
  "statements.STATEMENT_TRUNCATE.codec": truncate,
  "statements.STATEMENT_UNLISTEN.codec": unlisten,
  "statements.STATEMENT_UPDATE.codec": update,
  "statements.STATEMENT_VACUUM.codec": vacuum,
  "statements.STATISTICS.codec": createStatistics,
  "statements.SUBSCRIPTION.codec": createSubscription,
  "statements.TABLE.codec": {
    accepted: [table],
    rejected: ["CREATE SCHEMA s", "CREATE TABLE t (a integer) PARTITION OF p FOR VALUES IN (1)"],
  },
  "statements.TABLESPACE.codec": createTablespace,
  "statements.TEXT.codec": createTextSearch,
  "statements.TRANSFORM.codec": createTransform,
  "statements.TRIGGER.codec": {
    accepted: ["CREATE CONSTRAINT TRIGGER t AFTER INSERT ON a FOR EACH ROW EXECUTE FUNCTION f()"],
    rejected: ["CREATE TABLE t ()", "CREATE TRIGGER t BEFORE INSERT ON a EXECUTE f()"],
  },
  "statements.TYPE.codec": createType,
  "statements.USER.codec": sharedCreate,
  "statements.VIEW.codec": {
    accepted: ["CREATE VIEW v AS SELECT 1", "CREATE VIEW s.v (a) AS SELECT a FROM t ORDER BY a"],
    rejected: ["CREATE TABLE t ()", "CREATE VIEW v AS SELECT a FROM t WITH NO CHECK OPTION"],
  },
  tableConstraint: {
    accepted: [
      "CHECK (a > 0)",
      "CONSTRAINT pk PRIMARY KEY (a, b)",
      "CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (b) DEFERRABLE",
      "NOT NULL a",
      "CHECK (a) NOT VALID",
    ],
    rejected: ["CONSTRAINT c", "UNIQUE (a) NOT VALID"],
  },
  "tableConstraints.Check": {
    accepted: [
      "CHECK (a > 0 OR b IS NULL)",
      "CHECK (a) NO INHERIT NOT VALID NOT ENFORCED",
      "CHECK (a) ENFORCED",
    ],
    rejected: ["CHECK a", "CHECK (a) DEFERRABLE", "CHECK (a) ENFORCED NOT ENFORCED"],
  },
  "tableConstraints.Exclude": {
    accepted: [
      "EXCLUDE (a WITH =)",
      "EXCLUDE USING gist (a WITH &&, (b + 1) WITH OPERATOR(pg_catalog.=))",
      "EXCLUDE (a text_pattern_ops DESC NULLS FIRST WITH =) INCLUDE (b) WITH (fillfactor = 70) USING INDEX TABLESPACE x WHERE (a > 0) DEFERRABLE",
    ],
    rejected: [
      "EXCLUDE",
      "EXCLUDE (a)",
      "EXCLUDE (a WITH =) WHERE a > 0",
      "EXCLUDE (a WITH =) WITH (fillfactor = 70) INCLUDE (b)",
      "EXCLUDE (a WITH =) NOT VALID",
    ],
  },
  "tableConstraints.ForeignKey": {
    accepted: [
      "FOREIGN KEY (a) REFERENCES p",
      "FOREIGN KEY (a) REFERENCES p NOT VALID NOT ENFORCED",
      "FOREIGN KEY (a, b) REFERENCES s.p (x, y) MATCH FULL ON DELETE CASCADE ON UPDATE SET DEFAULT INITIALLY DEFERRED",
      "FOREIGN KEY (a, PERIOD b) REFERENCES p (x, PERIOD y)",
      "FOREIGN KEY (a, PERIOD b) REFERENCES p",
      "FOREIGN KEY (a, b) REFERENCES p ON DELETE SET NULL (a) ON UPDATE CASCADE",
    ],
    rejected: [
      "FOREIGN KEY REFERENCES p",
      "FOREIGN KEY (a)",
      "FOREIGN KEY (PERIOD b) REFERENCES p",
      "FOREIGN KEY (a, PERIOD b) REFERENCES p (x, y)",
      "FOREIGN KEY (a, b) REFERENCES p (x, PERIOD y)",
      "FOREIGN KEY (a, b) REFERENCES p ON UPDATE SET NULL (a)",
      "FOREIGN KEY (a) REFERENCES p NO INHERIT",
    ],
  },
  "tableConstraints.NotNull": {
    accepted: ["NOT NULL a", "NOT NULL a NO INHERIT NOT VALID", "NOT NULL a NO INHERIT"],
    rejected: ["NOT NULL", "NOT NULL a NOT ENFORCED", "NOT NULL a DEFERRABLE"],
  },
  "tableConstraints.PrimaryKey": {
    accepted: [
      "PRIMARY KEY (a)",
      "PRIMARY KEY (a, b) NOT DEFERRABLE INITIALLY IMMEDIATE",
      "PRIMARY KEY (a) INCLUDE (b) WITH (fillfactor = 70) USING INDEX TABLESPACE x DEFERRABLE",
      "PRIMARY KEY (a, b WITHOUT OVERLAPS)",
    ],
    rejected: [
      "PRIMARY KEY",
      "PRIMARY KEY ()",
      "PRIMARY KEY (a WITHOUT OVERLAPS, b)",
      "PRIMARY KEY (a) WITH (fillfactor = 70) INCLUDE (b)",
    ],
  },
  "tableConstraints.Unique": {
    accepted: [
      "UNIQUE (a)",
      "UNIQUE NULLS NOT DISTINCT (a, b) DEFERRABLE",
      "UNIQUE (a) INCLUDE (b)",
      "UNIQUE (a) USING INDEX TABLESPACE x",
      "UNIQUE (a, b WITHOUT OVERLAPS) INCLUDE (c) DEFERRABLE",
    ],
    rejected: [
      "UNIQUE",
      "UNIQUE (a WITHOUT OVERLAPS, b)",
      "UNIQUE (a) INCLUDE ()",
      "UNIQUE (a) USING INDEX TABLESPACE x INCLUDE (b)",
    ],
  },
  truncate,
  typeName: {
    accepted: ["integer", "varchar(10)", "timestamp with time zone[]"],
    rejected: ["serial", "pg_catalog.integer", "pg_catalog.nothing"],
  },
  unlisten,
  update,
  vacuum,
};

// ---------------------------------------------------------------------------
// (1), (2) and (3): every rule has fixtures; round trip, formatting and JSON restoration.

// The lexicon is data; trivia surrounds every rule. The `schema` fixture holds every valid file.
grammarConformance("PostgreSQL", grammar, postgresqlCorpus, { data: ["lexicon"], trivia });

test("each fixture directory has five files; rejected ones are rejected, out-of-scope ones name the form", () => {
  const rule = textRule(schema);
  for (const directory of ["valid", "rejected/invalid", "rejected/out-of-scope"]) {
    assert.ok(filesOf(directory).length >= 5, directory);
  }
  for (const file of rejected) {
    const result = run(Effect.result(rule.decode(source(file))));
    // A file that parses can still be invalid for the model (an out-of-line default on an identity column).
    const modelFailure =
      Result.isSuccess(result) &&
      Result.isFailure(
        Effect.runSync(Effect.result(toDatabaseSchema(result.success as readonly Statement[]))),
      );
    assert.ok(Result.isFailure(result) || modelFailure, `${file} is accepted`);
    if (Result.isFailure(result) && file.startsWith("rejected/out-of-scope/")) {
      assert.match(String(result.failure), /is not supported|are not supported/, file);
    }
  }
});

// ---------------------------------------------------------------------------
// (4) Model chain: every valid fixture survives JSON restoration with an empty diff and no
// procedures.

modelConformance("PostgreSQL", { dialect, fromDatabaseSchema, schemas });

const schemaDocuments = [
  ...schemas,
  ...[...equivalences, ...differences].flatMap(({ a, b, name }) => [
    { file: `${name}.a.sql`, text: a },
    { file: `${name}.b.sql`, text: b },
  ]),
];

test("PostgreSQL: language service AST matches dialect parsing", () => {
  for (const { file, text } of schemaDocuments) {
    const parsed = Effect.runSync(Effect.result(dialect.parse(text)));
    const analysis = languageService.analyze(text);
    if (Result.isSuccess(parsed)) {
      assert.deepStrictEqual(analysis.ast, parsed.success, file);
    } else {
      assert.ok(!Object.hasOwn(analysis, "ast"), file);
    }
  }

  const invalid = "CREATE TABLE t (";
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.parse(invalid)))));
  assert.ok(!Object.hasOwn(languageService.analyze(invalid), "ast"));

  const outOfOrder = "DROP TABLE t; CREATE TABLE t (a int);";
  const analysis = languageService.analyze(outOfOrder);
  assert.ok(analysis.diagnostics.length > 0);
  assert.deepStrictEqual(analysis.ast, Effect.runSync(dialect.parse(outOfOrder)));
});

test("PostgreSQL: declaration subjects cover the converted schema", () => {
  for (const { file, text } of schemaDocuments) {
    const parsed = run(Effect.result(dialect.parse(text)));
    if (Result.isFailure(parsed)) {
      continue;
    }
    const { declarations } = languageService.analyze(text);
    for (const { kind, subject } of declarations) {
      if (kind !== "table" && kind !== "column") {
        assert.equal(subject, undefined, file);
      }
    }
    const converted = run(Effect.result(dialect.toDatabaseSchema(parsed.success, "after")));
    if (Result.isFailure(converted)) {
      continue;
    }
    const expected = converted.success.tables.flatMap(
      ({ columns, identity }): SemanticSubject[] => [
        { table: identity },
        ...columns.map(({ key }) => ({ column: { key, table: identity } })),
      ],
    );
    const actual = declarations.flatMap(({ subject }) => (subject === undefined ? [] : [subject]));
    for (const subject of actual) {
      assert.ok(
        expected.some((identity) => isDeepStrictEqual(identity, subject)),
        `${file}: unexpected ${JSON.stringify(subject)}`,
      );
    }
    for (const identity of expected) {
      assert.ok(
        actual.some((subject) => isDeepStrictEqual(subject, identity)),
        `${file}: missing ${JSON.stringify(identity)}`,
      );
    }
  }
});

/** Fixtures the static replay cannot read yet, with the slice of ADR 0036 expected to fix each. */
const notReplayableYet: Readonly<Record<string, string>> = {};

replayConformance(
  "PostgreSQL",
  { dialect, differences, equivalences, fromDatabaseSchema, schemas },
  notReplayableYet,
);

// Until PGA-03-7 and PGA-03-8, the shared corpus leaves out the fixtures that declare a sequence.
test("the schema corpus is every valid fixture without a sequence or serial column", () => {
  assert.deepEqual(
    schemas.map((fixture) => fixture.file),
    valid
      .filter(
        (file) =>
          !file.startsWith("valid-triggers/") &&
          !file.startsWith("valid-concurrent/") &&
          !/CREATE SEQUENCE|serial|CREATE (OR REPLACE )?FUNCTION/i.test(source(file)),
      )
      .map((file) => `tests/fixtures/schema/${file}`),
  );
});

test("the ./conformance export is development-only", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.exports["./conformance"], "./tests/conformance/corpus.ts");
  assert.equal(manifest.publishConfig.exports["./conformance"], undefined);
  assert.deepEqual(manifest.files, ["dist"]);
});

test("the model chain covers views in public and in a declared namespace", () => {
  const model = run(
    toDatabaseSchema(
      run(textRule(schema).decode(source("valid/views.sql"))) as readonly Statement[],
    ),
  );
  const schemas = new Set(model.views?.map((view) => view.identity.schema));
  assert.deepEqual([...schemas].toSorted(), ["public", "shop"]);
  const restored = run(Effect.flatMap(fromDatabaseSchema(model), (ast) => toDatabaseSchema(ast)));
  assert.deepEqual(restored.views, model.views);
});

// ---------------------------------------------------------------------------
// (5) Independence.

test("two grammar instances are independent, frozen and leave shared state untouched", () => {
  const first = postgresqlGrammar();
  const second = postgresqlGrammar();
  assertIndependent({ default: grammar, first, second }, [
    "schema",
    "createTable",
    "columnConstraints",
    "columnConstraint",
  ]);
  const left = textRule(first.schema);
  const right = textRule(second.schema);
  // Interleave parses and formats across instances, in both orders.
  for (const [reader, writer] of [
    [left, right],
    [right, left],
  ] as const) {
    for (const file of valid) {
      const value = run(reader.decode(source(file)));
      const formatted = run(writer.encode(value));
      assert.equal(formatted, isolation.corpus.get(file), file);
      assert.deepEqual(run(writer.decode(formatted)), run(reader.decode(formatted)), file);
    }
  }
  // Each instance formats the whole corpus byte-identically to the snapshot.
  for (const rule of [left, right]) {
    const outputs = formatCorpus(rule);
    assert.deepEqual([...outputs.keys()], [...isolation.corpus.keys()]);
    for (const [file, output] of isolation.corpus) {
      assert.equal(outputs.get(file), output, file);
    }
  }
  isolation.assertUnchanged();
  assert.ok(isolation.corpus.size >= 30, `corpus size ${isolation.corpus.size}`);
});
