import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect } from "effect";

import { scriptBody, splitScript } from "@uncutsql/postgresql-driver";

import { excerpt, parseScript, transactionalStep } from "../src/script.ts";
import { replayedModel } from "./migrations.ts";

const split = (sql: string) => Effect.runSync(splitScript(sql)).map(({ sql }) => sql);
const body = (sql: string) => Effect.runSync(scriptBody(sql));
const failure = (sql: string): string => {
  const error = Effect.runSync(Effect.flip(scriptBody(sql)));
  assert.equal(error._tag, "PostgresExecutionError");
  return error.message;
};
const wrap = (...statements: string[]) => ["BEGIN;", ...statements, "COMMIT;"].join("\n");

test("splitting keeps semicolons inside strings, identifiers and comments", () => {
  assert.deepEqual(
    split(
      `SELECT 'a;b', 'it''s;' ; SELECT "x;""y" FROM t -- c;\n; /* a; /* nested; */ still; */ SELECT 1`,
    ),
    [`SELECT 'a;b', 'it''s;'`, `SELECT "x;""y" FROM t`, "SELECT 1"],
  );
});

test("splitting recognizes E'' strings with backslash escapes", () => {
  assert.deepEqual(split(`SELECT E'a\\';b' ; SELECT e'\\\\'; SELECT 'a\\'; SELECT 2`), [
    `SELECT E'a\\';b'`,
    `SELECT e'\\\\'`,
    `SELECT 'a\\'`,
    "SELECT 2",
  ]);
  // A word ending in e is not an escape-string prefix.
  assert.deepEqual(split(`SELECT note'x;y'`), [`SELECT note'x;y'`]);
});

test("splitting recognizes dollar-quoted strings with and without tags", () => {
  assert.deepEqual(
    split("SELECT $$a;'b$$; SELECT $tag$ $$; $other$ $tag$; SELECT $1; SELECT a$b; SELECT 3"),
    ["SELECT $$a;'b$$", "SELECT $tag$ $$; $other$ $tag$", "SELECT $1", "SELECT a$b", "SELECT 3"],
  );
});

// ADR 0023 Decision 6: function bodies are dollar-quoted constants.
test("splitting keeps function bodies whole", () => {
  const withSemicolons =
    "CREATE FUNCTION public.f(a integer) RETURNS integer LANGUAGE plpgsql AS $$ BEGIN RETURN a; END; $$";
  const innerDollars =
    "CREATE FUNCTION public.g() RETURNS text LANGUAGE plpgsql AS $function$ BEGIN RETURN $$a;b$$; END $function$";
  const caseTag =
    "CREATE FUNCTION public.h() RETURNS text LANGUAGE sql AS $Tag$ SELECT '$tag$;' $Tag$";
  assert.deepEqual(split(`${withSemicolons}; ${innerDollars};\n${caseTag}; SELECT 1`), [
    withSemicolons,
    innerDollars,
    caseTag,
    "SELECT 1",
  ]);
});

// psql reads the semicolons inside parentheses as part of the statement (multi-action rules).
test("splitting keeps the semicolons of a multi-action rule inside its statement", () => {
  const rule =
    "CREATE RULE r AS ON UPDATE TO app.t DO ALSO (INSERT INTO app.log VALUES (old.a); NOTIFY c)";
  const script = `BEGIN; CREATE TABLE app.t (a integer); CREATE TABLE app.log (a integer); ${rule}; COMMIT;`;
  assert.deepEqual(split(script), [
    "BEGIN",
    "CREATE TABLE app.t (a integer)",
    "CREATE TABLE app.log (a integer)",
    rule,
    "COMMIT",
  ]);
  assert.deepEqual(
    parsed(script).body.map(({ sql }) => sql),
    ["CREATE TABLE app.t (a integer)", "CREATE TABLE app.log (a integer)", rule],
  );
});

test("splitting numbers statements and skips empty ones", () => {
  assert.deepEqual(Effect.runSync(splitScript(";; BEGIN ;; COMMIT")), [
    { number: 1, sql: "BEGIN" },
    { number: 2, sql: "COMMIT" },
  ]);
  assert.deepEqual(Effect.runSync(splitScript("  -- only a comment\n")), []);
});

test("scriptBody skips the CLI header lines and returns only the body statements", () => {
  const down = wrap("DROP TABLE public.t;");
  const file = [
    `-- uncutsql-chain v1 root ${"a".repeat(64)}`,
    '-- uncutsql-decisions: {"decisions":[]}',
    "-- WARNING: Dropping public.t loses its rows.",
    wrap("CREATE TABLE public.t (id integer);", "CREATE INDEX t_id ON public.t (id);"),
  ].join("\n");
  assert.deepEqual(
    body(file).map(({ sql }) => sql),
    ["CREATE TABLE public.t (id integer)", "CREATE INDEX t_id ON public.t (id)"],
  );
  assert.deepEqual(body(down), [{ number: 2, sql: "DROP TABLE public.t" }]);
});

test("unterminated tokens are errors", () => {
  for (const [sql, reason] of [
    ["BEGIN; SELECT 'a; COMMIT;", "unterminated string literal"],
    ["BEGIN; SELECT E'a\\'; COMMIT;", "unterminated string literal"],
    ['BEGIN; SELECT "a; COMMIT;', "unterminated quoted identifier"],
    ["BEGIN; SELECT $x$ a $$; COMMIT;", "unterminated dollar-quoted string"],
    ["BEGIN; /* a /* b */ COMMIT;", "unterminated block comment"],
  ] as const) {
    assert.match(failure(sql), new RegExp(`Invalid migration script: ${reason}`), sql);
    assert.match(Effect.runSync(Effect.flip(splitScript(sql))).message, new RegExp(reason));
  }
});

test("the body is the statements between BEGIN and COMMIT, with trivia around them", () => {
  assert.deepEqual(
    body(
      "-- WARNING: Dropping table public.audit removes all its data.\nbegin;\nCREATE SCHEMA app;\n/* x */ DROP TABLE public.audit;\ncommit;\n-- end\n",
    ),
    [
      { number: 2, sql: "CREATE SCHEMA app" },
      { number: 3, sql: "DROP TABLE public.audit" },
    ],
  );
  assert.deepEqual(body("BEGIN;\nCOMMIT"), []);
});

test("the envelope is exactly BEGIN first and the first exact COMMIT", () => {
  for (const sql of [
    "",
    "CREATE SCHEMA app;",
    "CREATE SCHEMA app; BEGIN; COMMIT;",
    "BEGIN TRANSACTION; COMMIT;",
    "BEGIN ISOLATION LEVEL SERIALIZABLE; COMMIT;",
    "START TRANSACTION; COMMIT;",
  ]) {
    assert.match(failure(sql), /must start with exactly BEGIN/, sql);
  }
  for (const sql of [
    "BEGIN;",
    "BEGIN; CREATE SCHEMA app;",
    "BEGIN; COMMIT AND CHAIN;",
    "BEGIN; END;",
    "BEGIN; ROLLBACK;",
  ]) {
    assert.match(failure(sql), /must end with exactly COMMIT/, sql);
  }
});

test("the allowlist accepts the forms of Decision 3 and the guard forms of Decision 4", () => {
  const statements = [
    "CREATE SCHEMA app",
    "CREATE TABLE app.account (id bigint CONSTRAINT account_id_not_null NOT NULL GENERATED ALWAYS AS IDENTITY, CONSTRAINT account_pkey PRIMARY KEY (id))",
    "CREATE INDEX account_name_idx ON app.account (name)",
    "CREATE UNIQUE INDEX account_mail_key ON app.account (mail)",
    "CREATE VIEW app.names AS SELECT name FROM app.account",
    "DROP SCHEMA app",
    "DROP TABLE app.account",
    "DROP INDEX app.account_name_idx",
    "DROP VIEW app.names",
    "ALTER TABLE app.account ADD CONSTRAINT account_owner_fkey FOREIGN KEY (owner) REFERENCES app.person (id)",
    // ADR 0022 Decision 5: sequences, a contract change of the script format.
    "CREATE SEQUENCE app.account_id_seq AS integer START WITH 5",
    "ALTER SEQUENCE app.account_id_seq AS bigint NO MAXVALUE",
    "ALTER SEQUENCE app.account_id_seq OWNED BY app.account.id",
    "ALTER SEQUENCE app.account_id_seq RENAME TO account_key_seq",
    "DROP SEQUENCE app.a_seq, app.b_seq RESTRICT",
    // ADR 0023 Decision 6: functions, a contract change of the script format.
    "CREATE FUNCTION app.f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a; $$",
    "CREATE OR REPLACE FUNCTION app.f(a integer) RETURNS integer LANGUAGE plpgsql AS $function$ BEGIN RETURN a; END $function$",
    "DROP FUNCTION app.f(integer), app.g() RESTRICT",
    "LOCK TABLE public.audit IN ACCESS EXCLUSIVE MODE",
    // ADR 0028 Decision 4: enum types, a contract change of the script format.
    "CREATE TYPE app.status AS ENUM ('a;b', 'c')",
    "ALTER TYPE app.status RENAME TO state",
    "ALTER TYPE app.state RENAME VALUE 'c' TO 'd'",
    "ALTER TYPE app.state ADD VALUE 'e' BEFORE 'd'",
    "DROP TYPE app.state",
    // ADR 0027 Decision 4: triggers, a contract change of the script format.
    "CREATE TRIGGER t BEFORE INSERT ON app.account FOR EACH ROW EXECUTE FUNCTION app.f()",
    "CREATE CONSTRAINT TRIGGER c AFTER INSERT ON app.account DEFERRABLE FOR EACH ROW EXECUTE FUNCTION app.f()",
    "DROP TRIGGER t ON app.account",
    // ADR 0061 Decision 14.2: extended statistics.
    "CREATE STATISTICS app.s (ndistinct) ON a, b FROM app.account",
    "ALTER STATISTICS app.s SET STATISTICS 100",
    "ALTER STATISTICS app.s OWNER TO CURRENT_USER",
    "DROP STATISTICS IF EXISTS app.s",
    // ADR 0073 Decision 6.1: languages, created, replaced, altered and dropped.
    "CREATE LANGUAGE pl HANDLER app.h",
    "CREATE OR REPLACE TRUSTED PROCEDURAL LANGUAGE pl HANDLER app.h INLINE app.i VALIDATOR app.v",
    "ALTER LANGUAGE pl OWNER TO CURRENT_USER",
    "ALTER PROCEDURAL LANGUAGE pl OWNER TO owner",
    "DROP LANGUAGE pl",
    "DROP PROCEDURAL LANGUAGE IF EXISTS pl",
    // ADR 0073 Decision 6.3: access methods, created and dropped.
    "CREATE ACCESS METHOD am TYPE TABLE HANDLER app.h",
    "CREATE ACCESS METHOD am TYPE INDEX HANDLER pg_catalog.bthandler",
    "DROP ACCESS METHOD am",
    "DROP ACCESS METHOD IF EXISTS am",
    // ADR 0073 Decision 5.4: conversions, created, owned and dropped.
    "CREATE CONVERSION app.cv FOR 'LATIN1' TO 'UTF8' FROM app.f",
    "CREATE DEFAULT CONVERSION app.cv FOR 'LATIN1' TO 'UTF8' FROM app.f",
    "ALTER CONVERSION app.cv OWNER TO CURRENT_USER",
    "DROP CONVERSION app.cv",
    // ADR 0073 Decision 8: foreign data wrappers, servers and user mappings.
    "CREATE FOREIGN DATA WRAPPER w HANDLER public.h VALIDATOR public.v OPTIONS (a '1')",
    "ALTER FOREIGN DATA WRAPPER w NO HANDLER OPTIONS (DROP a)",
    "ALTER FOREIGN DATA WRAPPER w OWNER TO CURRENT_USER",
    "DROP FOREIGN DATA WRAPPER w",
    "CREATE SERVER s TYPE 't' VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (a '1')",
    "ALTER SERVER s VERSION NULL OPTIONS (SET a '2')",
    "DROP SERVER s",
    "CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (u '1')",
    "ALTER USER MAPPING FOR CURRENT_USER SERVER s OPTIONS (SET u '2')",
    "DROP USER MAPPING FOR PUBLIC SERVER s",
    // ADR 0073 Decision 11: publications, every form.
    "CREATE PUBLICATION p FOR TABLE public.t (a) WHERE (a > 1), TABLES IN SCHEMA app WITH (publish = 'insert')",
    "ALTER PUBLICATION p ADD TABLE public.u",
    "ALTER PUBLICATION p SET (publish_via_partition_root = true)",
    "ALTER PUBLICATION p OWNER TO CURRENT_USER",
    "ALTER PUBLICATION p RENAME TO q",
    "DROP PUBLICATION q",
    "COMMENT ON PUBLICATION p IS 'text'",
    // ADR 0073 Decision 12: the subscription forms that run in a transaction block.
    "CREATE SUBSCRIPTION s CONNECTION 'host=h dbname=d' PUBLICATION a, b WITH (connect = false, binary = true)",
    "CREATE SUBSCRIPTION s CONNECTION 'host=h' PUBLICATION a WITH (create_slot = false, slot_name = 'x')",
    "ALTER SUBSCRIPTION s CONNECTION 'host=h2'",
    "ALTER SUBSCRIPTION s SET PUBLICATION a WITH (refresh = false)",
    "ALTER SUBSCRIPTION s ADD PUBLICATION b WITH (refresh = false)",
    "ALTER SUBSCRIPTION s DROP PUBLICATION b WITH (refresh = false)",
    "ALTER SUBSCRIPTION s SET (slot_name = NONE, binary = true, two_phase = true)",
    "ALTER SUBSCRIPTION s ENABLE",
    "ALTER SUBSCRIPTION s DISABLE",
    "ALTER SUBSCRIPTION s SKIP (lsn = NONE)",
    "ALTER SUBSCRIPTION s OWNER TO CURRENT_USER",
    "ALTER SUBSCRIPTION s RENAME TO t",
    "COMMENT ON SUBSCRIPTION s IS 'text'",
    // ADR 0073 Decision 9: foreign tables (`IMPORT FOREIGN SCHEMA` is refused, below).
    "CREATE FOREIGN TABLE app.ft (a integer OPTIONS (column_name 'b')) SERVER s OPTIONS (table_name 't')",
    "ALTER FOREIGN TABLE app.ft OPTIONS (SET table_name 'u')",
    "DROP FOREIGN TABLE app.ft",
    // ADR 0073 Decision 6.4: transforms, created, replaced and dropped.
    "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION app.f(internal))",
    "CREATE OR REPLACE TRANSFORM FOR integer LANGUAGE plpgsql (TO SQL WITH FUNCTION app.g(internal))",
    "DROP TRANSFORM FOR integer LANGUAGE plpgsql",
    // ADR 0026 Decision 6: extensions, a contract change of the script format.
    "CREATE EXTENSION citext SCHEMA public VERSION '1.6'",
    "ALTER EXTENSION citext UPDATE TO '1.8'",
    // PGC-09-6: membership of the catalog kinds, added and released.
    "ALTER EXTENSION citext ADD LANGUAGE lng",
    "ALTER EXTENSION citext DROP CAST (public.e AS INTEGER)",
    "ALTER EXTENSION citext ADD OPERATOR public.=== (INTEGER, INTEGER)",
    "ALTER EXTENSION citext DROP OPERATOR CLASS public.cls USING btree",
    "ALTER EXTENSION citext ADD OPERATOR FAMILY public.fam USING btree",
    "ALTER EXTENSION citext ADD TEXT SEARCH CONFIGURATION public.cfg",
    "ALTER EXTENSION citext ADD TRANSFORM FOR INTEGER LANGUAGE plpgsql",
    "ALTER EXTENSION citext ADD CONVERSION public.conv",
    "ALTER EXTENSION citext ADD FOREIGN DATA WRAPPER w",
    "ALTER EXTENSION citext DROP SERVER s",
    "ALTER EXTENSION citext ADD FOREIGN TABLE public.ft",
    "ALTER EXTENSION citext ADD ACCESS METHOD am",
    'DROP EXTENSION "uuid-ossp"',
    'CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP',
    `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.audit contains data', 1 FROM public.audit LIMIT 1`,
    `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.audit.note contains data', 1 FROM public.audit WHERE note IS NOT NULL LIMIT 1`,
    `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'type_change_failure: public.audit.v count=' || count(*), 1 FROM public.audit WHERE v IS NOT NULL AND NOT ((-2147483648 <= ALL (v)) IS NOT FALSE AND (2147483647 >= ALL (v)) IS NOT FALSE) HAVING count(*) > 0`,
    `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'type_change_loss: public.audit.v count=' || count(*), 1 FROM public.audit WHERE v IS NOT NULL AND EXISTS (WITH tcg AS (SELECT unnest(v) AS element) SELECT 1 FROM tcg WHERE element IS NOT NULL AND CASE WHEN -2147483648.5 < element AND 2147483647.5 > element THEN trunc(element) <> element ELSE FALSE END) HAVING count(*) > 0`,
    'DROP TABLE pg_temp."__uncutsql_drop_guard"',
    `ALTER TABLE public.audit ALTER COLUMN v TYPE integer[] USING CASE WHEN v IS NULL THEN NULL WHEN (-2147483648 <= ALL (v)) IS NOT FALSE AND (2147483647 >= ALL (v)) IS NOT FALSE THEN v::integer[] ELSE ARRAY[(7), NULL]::integer[] END`,
  ];
  assert.deepEqual(
    body(wrap(...statements.map((statement) => `${statement};`))).map(({ sql }) => sql),
    statements,
  );
});

test("the body accepts types, domains and collations (ADR 0046 Decision 2.1)", () => {
  const accepted = [
    'CREATE TYPE app.pair AS (a integer, b text COLLATE "C")',
    "CREATE TYPE app.span AS RANGE (subtype = integer)",
    "ALTER TYPE app.pair ADD ATTRIBUTE c integer CASCADE",
    "DROP TYPE IF EXISTS app.pair, app.span CASCADE",
    "CREATE DOMAIN app.positive AS integer CONSTRAINT positive_check CHECK (VALUE > 0)",
    "ALTER DOMAIN app.positive SET DEFAULT 1",
    "ALTER DOMAIN app.positive ADD CONSTRAINT lt CHECK (VALUE < 10) NOT VALID",
    "DROP DOMAIN IF EXISTS app.positive RESTRICT",
    "CREATE COLLATION IF NOT EXISTS app.german (provider = icu, locale = 'de-u-co-phonebk')",
    'CREATE COLLATION app.other FROM "C"',
    "ALTER COLLATION app.german RENAME TO german2",
    "DROP COLLATION IF EXISTS app.german2 CASCADE",
  ];
  assert.deepEqual(
    body(wrap(...accepted.map((statement) => `${statement};`))).map(({ sql }) => sql),
    accepted,
  );
});

test("the allowlist accepts procedures and routines, keeps BEGIN ATOMIC bodies whole and refuses CALL and DO (ADR 0061 Decision 7)", () => {
  const accepted = [
    "CREATE PROCEDURE app.p(v integer) LANGUAGE sql AS $$ SELECT v $$",
    "CREATE OR REPLACE PROCEDURE app.p(v integer) LANGUAGE sql AS $$ SELECT v $$",
    "CREATE FUNCTION app.f(integer) RETURNS integer LANGUAGE sql IMMUTABLE LEAKPROOF SET work_mem = '1MB' AS $$ SELECT $1 $$",
    "ALTER FUNCTION app.f(integer) STABLE RESET ALL",
    "ALTER PROCEDURE app.p(integer) RENAME TO q",
    "ALTER ROUTINE app.q(integer) SET SCHEMA other",
    "ALTER TRIGGER t ON app.account RENAME TO u",
    "ALTER TRIGGER t ON app.account NO DEPENDS ON EXTENSION plpgsql",
    "DROP TRIGGER IF EXISTS t ON app.account CASCADE",
    "DROP FUNCTION IF EXISTS app.f(integer), app.g() CASCADE",
    "DROP PROCEDURE app.q",
    "DROP ROUTINE IF EXISTS app.r(integer) RESTRICT",
    "CREATE PROCEDURE app.a(v integer) LANGUAGE sql BEGIN ATOMIC INSERT INTO app.t VALUES (v); SELECT CASE WHEN v > 0 THEN 1 ELSE 0 END; END",
    "CREATE OR REPLACE FUNCTION app.b() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
  ];
  assert.deepEqual(
    body(wrap(...accepted.map((statement) => `${statement};`))).map(({ sql }) => sql),
    accepted,
  );
  for (const statement of ["CALL app.p(1)", "DO $$ BEGIN NULL; END $$"]) {
    assert.match(failure(wrap(`${statement};`)), /write the statements directly/, statement);
  }
});

test("the allowlist accepts ALTER and REFRESH MATERIALIZED VIEW inside the transaction only (ADR 0061 Decision 5)", () => {
  const accepted = [
    "ALTER MATERIALIZED VIEW IF EXISTS app.v SET (fillfactor = 80), ALTER COLUMN a SET STATISTICS 200",
    "ALTER MATERIALIZED VIEW app.v CLUSTER ON i",
    "ALTER MATERIALIZED VIEW ALL IN TABLESPACE pg_default OWNED BY r SET TABLESPACE x NOWAIT",
    "ALTER MATERIALIZED VIEW app.v DEPENDS ON EXTENSION pg_trgm",
    "REFRESH MATERIALIZED VIEW app.v",
    "REFRESH MATERIALIZED VIEW CONCURRENTLY app.v",
    "REFRESH MATERIALIZED VIEW app.v WITH NO DATA",
  ];
  assert.deepEqual(
    body(wrap(...accepted.map((statement) => `${statement};`))).map(({ sql }) => sql),
    accepted,
  );
  for (const statement of accepted) {
    assert.match(
      failure(`${wrap("CREATE SCHEMA app;")}\n${statement};`),
      /is not allowed after COMMIT/,
      statement,
    );
  }
  assert.match(failure(wrap("REFRESH app.v;")), /not allowed in a migration/);
});

test("COMMENT ON is accepted for every target kind of ADR 0029 and ADR 0061 Decision 14.1", () => {
  const statements = [
    "ACCESS METHOD am",
    "AGGREGATE app.a(integer)",
    "CAST (integer AS text)",
    "COLLATION app.c",
    "COLUMN app.t.a",
    "CONSTRAINT t_pkey ON app.t",
    "CONSTRAINT c ON DOMAIN app.d",
    "CONVERSION app.c",
    "DOMAIN app.d",
    "EVENT TRIGGER e",
    "EXTENSION citext",
    "FOREIGN DATA WRAPPER w",
    "FOREIGN TABLE app.ft",
    "FUNCTION app.f(integer)",
    "INDEX app.i",
    "LANGUAGE l",
    "MATERIALIZED VIEW app.m",
    "OPERATOR app.===(integer, integer)",
    "OPERATOR CLASS app.c USING btree",
    "OPERATOR FAMILY app.f USING btree",
    "POLICY p ON app.t",
    "PROCEDURAL LANGUAGE l",
    "PROCEDURE app.p()",
    "ROUTINE app.r",
    "RULE r ON app.t",
    "SCHEMA app",
    "SEQUENCE app.s",
    "SERVER s",
    "STATISTICS app.s",
    "TABLE app.t",
    "TEXT SEARCH CONFIGURATION app.c",
    "TEXT SEARCH DICTIONARY app.d",
    "TEXT SEARCH PARSER app.p",
    "TEXT SEARCH TEMPLATE app.t",
    "TRANSFORM FOR integer LANGUAGE plpgsql",
    "TRIGGER r ON app.t",
    "TYPE app.e",
    "VIEW app.v",
  ].map((target) => `COMMENT ON ${target} IS 'a; ''b''\nc'`);
  assert.equal(
    body(wrap(statements.map((statement) => `${statement};`).join("\n"))).length,
    statements.length,
  );
});

// PGO-13-3: the forms the parser and replay model, and the key words they open.
test("the allowlist accepts aggregates, event triggers, rules, policies, OR REPLACE triggers and temporary sequences", () => {
  const statements = [
    "CREATE AGGREGATE app.total(integer) (SFUNC = int4pl, STYPE = integer)",
    "CREATE OR REPLACE AGGREGATE app.total(integer) (SFUNC = int4pl, STYPE = integer)",
    "ALTER AGGREGATE app.total(integer) RENAME TO total2",
    "DROP AGGREGATE app.total2(integer)",
    "CREATE EVENT TRIGGER et ON ddl_command_end EXECUTE FUNCTION app.f()",
    "ALTER EVENT TRIGGER et DISABLE",
    "DROP EVENT TRIGGER et",
    "CREATE RULE r AS ON INSERT TO app.account DO ALSO NOTHING",
    "CREATE OR REPLACE RULE r AS ON INSERT TO app.account DO INSTEAD NOTHING",
    "ALTER RULE r ON app.account RENAME TO r2",
    "DROP RULE r2 ON app.account",
    "CREATE POLICY p ON app.account FOR SELECT USING (true)",
    "ALTER POLICY p ON app.account RENAME TO p2",
    "DROP POLICY p2 ON app.account",
    "CREATE OR REPLACE TRIGGER t BEFORE INSERT ON app.account FOR EACH ROW EXECUTE FUNCTION app.f()",
    "CREATE TEMPORARY SEQUENCE s",
    "CREATE TEMP SEQUENCE s START WITH 2",
    "CREATE GLOBAL TEMPORARY SEQUENCE s",
    "CREATE LOCAL TEMP SEQUENCE s",
  ];
  assert.deepEqual(
    body(wrap(...statements.map((statement) => `${statement};`))).map(({ sql }) => sql),
    statements,
  );
});

test("the allowlist accepts role statements, GRANT, REVOKE and role comments and labels", () => {
  const statements = [
    "CREATE ROLE a",
    "CREATE USER b",
    "CREATE GROUP c",
    "ALTER ROLE a RENAME TO d",
    "ALTER ROLE ALL IN DATABASE x SET work_mem = 1",
    "ALTER USER b NOLOGIN",
    "ALTER GROUP c ADD USER b",
    "DROP ROLE a",
    "DROP USER IF EXISTS b",
    "DROP GROUP c",
    "GRANT a TO b WITH ADMIN OPTION",
    "REVOKE a FROM b CASCADE",
    // The object forms reach the parse, which is the full check.
    "GRANT ALL ON app.account TO PUBLIC",
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO a",
    "ALTER DEFAULT PRIVILEGES FOR ROLE a IN SCHEMA app REVOKE SELECT ON TABLES FROM PUBLIC",
    "COMMENT ON ROLE a IS 'x'",
    "SECURITY LABEL ON ROLE a IS 'x'",
    "SECURITY LABEL FOR p ON ROLE a IS NULL",
  ];
  assert.deepEqual(
    body(wrap(...statements.map((statement) => `${statement};`))).map(({ sql }) => sql),
    statements,
  );
});

test("the allowlist takes every form family of the role, privilege and default privilege sections (ADR 0074 Decision 11.1)", () => {
  const statements = [
    "CREATE ROLE a LOGIN CONNECTION LIMIT 3 PASSWORD 'p' IN ROLE b ADMIN c",
    "ALTER ROLE a WITH NOLOGIN VALID UNTIL 'infinity'",
    "ALTER ROLE CURRENT_USER SET work_mem = 1",
    "ALTER ROLE a RESET work_mem",
    "ALTER ROLE a IN DATABASE d RESET ALL",
    "ALTER USER a SET work_mem FROM CURRENT",
    "ALTER GROUP a DROP USER b",
    "GRANT SELECT, UPDATE ON TABLE app.t TO a WITH GRANT OPTION GRANTED BY CURRENT_USER",
    "GRANT SELECT (a), UPDATE (b) ON app.t TO a",
    "GRANT SELECT ON ALL TABLES IN SCHEMA app TO a",
    "GRANT USAGE ON ALL SEQUENCES IN SCHEMA app TO a",
    "GRANT EXECUTE ON ALL ROUTINES IN SCHEMA app TO a",
    "GRANT USAGE ON SEQUENCE app.s TO a",
    "GRANT EXECUTE ON FUNCTION app.f(int) TO a",
    "GRANT EXECUTE ON PROCEDURE app.p TO a",
    "GRANT EXECUTE ON ROUTINE app.f TO a",
    "GRANT USAGE ON SCHEMA app TO a",
    "GRANT USAGE ON TYPE app.e TO a",
    "GRANT USAGE ON DOMAIN app.d TO a",
    "GRANT USAGE ON LANGUAGE plpgsql TO a",
    "GRANT USAGE ON FOREIGN DATA WRAPPER w TO a",
    "GRANT USAGE ON FOREIGN SERVER s TO a",
    "GRANT SET, ALTER SYSTEM ON PARAMETER work_mem TO a",
    // The verb is taken whole: replay is what refuses a large object (Decision 10.2).
    "GRANT SELECT ON LARGE OBJECT 1 TO a",
    "GRANT b TO a WITH INHERIT FALSE, SET TRUE",
    "REVOKE GRANT OPTION FOR SELECT ON app.t FROM a CASCADE",
    "REVOKE ADMIN OPTION FOR b FROM a",
    "ALTER DEFAULT PRIVILEGES REVOKE GRANT OPTION FOR ALL ON SEQUENCES FROM a RESTRICT",
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON LARGE OBJECTS TO a",
  ];
  assert.deepEqual(
    body(wrap(...statements.map((statement) => `${statement};`))).map(({ sql }) => sql),
    statements,
  );
});

/** One statement of each form of ADR 0075 Decision 13.2 that the body runs. */
const bodyForms = [
  "SAVEPOINT a",
  "RELEASE SAVEPOINT a",
  "ROLLBACK TO SAVEPOINT a",
  "SET CONSTRAINTS ALL DEFERRED",
  "SET LOCAL search_path TO app, public",
  "SET LOCAL lock_timeout = 0",
  "SET LOCAL work_mem TO DEFAULT",
  "SET LOCAL TIME ZONE 'UTC'",
  "SET LOCAL transaction_timeout = '5min'",
  "SELECT set_config('transaction_timeout', '5min', true)",
  "SHOW work_mem",
  "SHOW ALL",
  "PREPARE p AS SELECT 1",
  "PREPARE p (integer) AS INSERT INTO app.t VALUES ($1)",
  "EXECUTE p",
  "DEALLOCATE p",
  "DEALLOCATE ALL",
  "DECLARE c CURSOR FOR SELECT a FROM app.t FOR UPDATE",
  "DECLARE c CURSOR WITHOUT HOLD FOR SELECT 1",
  "FETCH NEXT FROM c",
  "MOVE FORWARD 2 IN c",
  "UPDATE app.t SET a = 1 WHERE CURRENT OF c",
  "DELETE FROM app.t WHERE CURRENT OF c",
  "CLOSE c",
  "CLOSE ALL",
  "NOTIFY channel, 'payload'",
  "LOCK TABLE app.account",
  "LOCK app.account",
  "LOCK ONLY app.account IN SHARE MODE NOWAIT",
  "EXPLAIN SELECT 1",
  "EXPLAIN ANALYZE DELETE FROM app.t",
  "EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE p",
  "ANALYZE",
  "ANALYZE app.t",
  "CLUSTER app.t",
  "CLUSTER app.t USING i",
  "REINDEX INDEX app.i",
  "REINDEX (VERBOSE) TABLE app.t",
  "REINDEX (CONCURRENTLY false) INDEX app.i",
  "DROP SUBSCRIPTION s",
  "DROP SUBSCRIPTION IF EXISTS s CASCADE",
  "SELECT set_config('app.x', 'v', true)",
  "SELECT set_config('search_path', 'app', true)",
  "SELECT set_config('app.x', v, true) FROM app.t",
  "PREPARE p AS SELECT set_config('app.x', 'v', true)",
];

test("the body runs every form ADR 0075 Decision 13.2 marks body", () => {
  assert.deepEqual(
    body(wrap(...bodyForms.map((statement) => `${statement};`))).map(({ sql }) => sql),
    bodyForms,
  );
});

const owned = /the driver owns the transaction/;
const modes = /the driver runs the migration READ COMMITTED, read-write/;
const twoPhase = /two-phase commit hands the migration's outcome to another session/;
const session = /a session setting outlives the transaction: write SET LOCAL: /;
const reset = /a session setting outlives the transaction: write SET LOCAL name TO DEFAULT/;
const encoding = /the driver sends and reads UTF-8/;
const connection = /session state of the driver's connection/;
const copy =
  /write INSERT \.\.\. VALUES or INSERT \.\.\. SELECT; for pg_dump output, use --inserts/;
const role = /changes the role of the later statements, and a migration runs as one role/;
const block = (form: string, remedy = "") =>
  new RegExp(`: ${form.replaceAll(".", "\\.")} cannot run in a transaction block: ${remedy}`);
const direct = /write the statements directly/;
const large = /large objects are outside the managed schema/;
const external = /DECLARE EXTERNAL declares an object to replay/;

const refusedForms: readonly (readonly [string, RegExp])[] = [
  ["BEGIN", owned],
  ["BEGIN ISOLATION LEVEL SERIALIZABLE", owned],
  ["START TRANSACTION", owned],
  ["COMMIT WORK", owned],
  ["END", owned],
  ["COMMIT AND CHAIN", owned],
  ["ROLLBACK", owned],
  ["ABORT AND CHAIN", owned],
  ["SET TRANSACTION READ ONLY", modes],
  ["SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY", modes],
  ["SET LOCAL transaction_isolation = 'serializable'", modes],
  ["SET LOCAL default_transaction_read_only = on", modes],
  ["SET default_transaction_read_only = on", modes],
  ["RESET transaction_isolation", modes],
  ["PREPARE TRANSACTION 'gid'", twoPhase],
  ["COMMIT PREPARED 'gid'", twoPhase],
  ["ROLLBACK PREPARED 'gid'", twoPhase],
  ["SET work_mem = 1", session],
  ["SET SESSION search_path = app", session],
  ["SET transaction_timeout = '5min'", session],
  ["RESET transaction_timeout", reset],
  ["SET TIME ZONE 'UTC'", session],
  ["RESET work_mem", reset],
  ["RESET ALL", reset],
  ["SET LOCAL NAMES 'LATIN1'", encoding],
  ["SET LOCAL client_encoding = 'LATIN1'", encoding],
  ["DECLARE c CURSOR WITH HOLD FOR SELECT 1", /remove WITH HOLD/],
  ["LISTEN channel", connection],
  ["UNLISTEN *", connection],
  ["LOAD 'auto_explain'", connection],
  ["DISCARD ALL", connection],
  ["DISCARD PLANS", connection],
  ["DISCARD SEQUENCES", connection],
  ["DISCARD TEMP", connection],
  ["COPY app.account FROM STDIN", copy],
  ["COPY app.account TO '/tmp/account'", copy],
  ["COPY (SELECT 1) TO STDOUT", copy],
  ["COPY app.account FROM PROGRAM 'cat'", copy],
  ["CHECKPOINT", /it acts on the whole server|acts on the whole server/],
  ["VACUUM", block("VACUUM")],
  ["VACUUM app.account", block("VACUUM")],
  ["CLUSTER", block("CLUSTER without a table")],
  ["REINDEX SCHEMA app", block("REINDEX SCHEMA")],
  ["REINDEX DATABASE d", block("REINDEX DATABASE")],
  ["REINDEX SYSTEM", block("REINDEX SYSTEM")],
  ["REINDEX INDEX CONCURRENTLY app.i", block("REINDEX ... CONCURRENTLY", "write it after COMMIT")],
  [
    "REINDEX (CONCURRENTLY) TABLE app.t",
    block("REINDEX ... CONCURRENTLY", "write it after COMMIT"),
  ],
  ["REINDEX SYSTEM CONCURRENTLY", /cannot reindex system catalogs concurrently/],
  ["CREATE INDEX CONCURRENTLY i ON app.account (name)", block("CREATE INDEX CONCURRENTLY")],
  ["CREATE UNIQUE INDEX CONCURRENTLY i ON app.t (a)", block("CREATE INDEX CONCURRENTLY")],
  ["DROP INDEX CONCURRENTLY IF EXISTS app.i", block("DROP INDEX CONCURRENTLY")],
  ["DO $$ BEGIN END $$", direct],
  ["CALL app.proc()", direct],
  ["IMPORT FOREIGN SCHEMA remote FROM SERVER s INTO app", /write CREATE FOREIGN TABLE/],
  ["ALTER LARGE OBJECT 1 OWNER TO a", large],
  ["COMMENT ON LARGE OBJECT 1 IS 'x'", large],
  ["SECURITY LABEL ON LARGE OBJECT 1 IS 'x'", large],
  ["DECLARE EXTERNAL ROLE r", external],
  ["SELECT set_config('app.x', 'v', false)", session],
  ["SELECT set_config('app.x', v, false) FROM app.t", session],
  ["SELECT set_config('app.x', 'v', v) FROM app.t", session],
  ["SELECT set_config('role', 'r', true)", role],
  ["SELECT set_config('session_authorization', 'r', true)", role],
  ["SELECT set_config('transaction_read_only', 'on', true)", modes],
  ["SELECT set_config('default_transaction_read_only', 'on', false)", modes],
  ["SELECT set_config('client_encoding', 'LATIN1', true)", encoding],
  ["INSERT INTO app.t SELECT set_config('app.x', 'v', false)", session],
  ["DECLARE c CURSOR FOR SELECT set_config('app.x', 'v', false)", session],
];

test("the body refuses every other form, naming the statement and why", () => {
  for (const [statement, reason] of refusedForms) {
    const message = failure(wrap("SELECT 1;", `${statement};`));
    assert.match(message, /^Invalid migration script: statement 3 is not allowed in a migration: /);
    assert.match(message, reason, statement);
    assert.ok(message.endsWith(`: ${excerpt(statement)}`), message);
  }
});

test("EXPLAIN and PREPARE have the outcome of the statement they hold", () => {
  for (const [statement, reason] of [
    ["EXPLAIN SELECT set_config('app.x', 'v', false)", session],
    ["EXPLAIN ANALYZE SELECT set_config('role', 'r', true)", role],
    ["EXPLAIN DECLARE c CURSOR WITH HOLD FOR SELECT 1", /remove WITH HOLD/],
    [
      "EXPLAIN ANALYZE CREATE MATERIALIZED VIEW app.v AS SELECT set_config('app.x', 'v', false)",
      session,
    ],
    ["PREPARE p AS SELECT set_config('app.x', 'v', false)", session],
    ["EXPLAIN ANALYZE CREATE TABLE app.t AS SELECT set_config('app.x', 'v', false)", session],
  ] as const) {
    assert.match(failure(wrap(`${statement};`)), reason, statement);
  }
});

test("a statement the dialect cannot read is refused without the parser's message or a password", () => {
  for (const statement of [
    "ALTER ROLE app PASSWORD 's3cret' NOT_AN_OPTION",
    "CREATE SUBSCRIPTION",
    "TRUNCATE",
    "REFRESH app.v",
  ]) {
    assert.equal(
      failure(wrap(`${statement};`)),
      `Invalid migration script: statement 2 is not allowed in a migration: the PostgreSQL dialect cannot read it: ${excerpt(statement)}`,
    );
  }
  assert.doesNotMatch(failure(wrap("ALTER ROLE app PASSWORD 's3cret' NOT_AN_OPTION;")), /s3cret/);
  // Not PostgreSQL syntax, whatever their leading words.
  for (const statement of [
    "CREATE OR REPLACE TABLE app.t (a int)",
    "CREATE OR REPLACE CONSTRAINT TRIGGER c AFTER INSERT ON app.t FOR EACH ROW EXECUTE FUNCTION app.f()",
    "INSERT app.account VALUES (1)",
    "DELETE app.account",
    '"CREATE" TABLE app.t (a int)',
    "COMMENT ON FOREIGN app.t IS 'x'",
  ]) {
    assert.match(failure(wrap(`${statement};`)), /dialect cannot read it/, statement);
  }
});

test("the allowlist accepts exactly the data statements the parser reads (ADR 0046 Decision 2.1)", () => {
  const accepted = [
    "INSERT INTO app.account (id) VALUES (1), (DEFAULT)",
    "INSERT INTO app.account DEFAULT VALUES",
    "INSERT INTO app.account (id) SELECT 1 ON CONFLICT (id) DO UPDATE SET name = 'x'",
    "UPDATE ONLY app.account AS a SET name = 'x' FROM app.other WHERE a.id = other.id",
    "DELETE FROM ONLY app.account AS a USING app.other WHERE a.id = other.id",
    "TRUNCATE app.account",
    "TRUNCATE TABLE app.account, public.other",
    // A table named like an option is still a name.
    "TRUNCATE cascade",
    "TRUNCATE TABLE restrict, app.restart",
    "INSERT INTO app.account VALUES (1) RETURNING id",
    "UPDATE app.account SET name = 'x' RETURNING id",
    "DELETE FROM app.account RETURNING id",
    "TRUNCATE ONLY app.account",
    "TRUNCATE app.account CASCADE",
    "TRUNCATE app.account RESTRICT",
    "TRUNCATE app.account RESTART IDENTITY",
    "TRUNCATE app.account CONTINUE IDENTITY",
    "MERGE INTO app.account a USING app.other o ON a.id = o.id WHEN MATCHED THEN DELETE",
    "WITH d AS (DELETE FROM app.account RETURNING id) INSERT INTO app.other SELECT id FROM d",
    "WITH x AS (SELECT 1) DELETE FROM app.account",
    "SELECT id INTO app.copy FROM app.account",
    "(SELECT 1)",
  ];
  assert.deepEqual(
    body(wrap(...accepted.map((statement) => `${statement};`))).map(({ sql }) => sql),
    accepted,
  );
  assert.match(failure(wrap("TRUNCATE app.account,;")), /dialect cannot read it/);
});

test("the allowlist accepts the table and index forms the parser reads (ADR 0046 Decision 2.1)", () => {
  const accepted = [
    "CREATE TEMPORARY TABLE scratch (a int)",
    "CREATE TEMP TABLE scratch (a int)",
    "CREATE GLOBAL TEMPORARY TABLE scratch (a int)",
    "CREATE LOCAL TEMP TABLE scratch (a int)",
    "CREATE UNLOGGED TABLE app.t (a int)",
    "CREATE TABLE app.p PARTITION OF app.parent FOR VALUES FROM (1) TO (10)",
    "CREATE TABLE app.c (LIKE app.s INCLUDING ALL)",
    "ALTER TABLE IF EXISTS ONLY app.t ADD COLUMN b int, DROP COLUMN c CASCADE",
    "ALTER TABLE app.t ATTACH PARTITION app.p DEFAULT",
    "ALTER TABLE app.t DETACH PARTITION app.p",
    "ALTER TABLE ALL IN TABLESPACE pg_default SET TABLESPACE x",
    "ALTER TABLE app.t ENABLE ROW LEVEL SECURITY",
    "ALTER TABLE app.t DISABLE TRIGGER ALL",
    "CREATE INDEX ON app.t (a)",
    "CREATE INDEX i ON ONLY app.t (a)",
    "ALTER INDEX app.i ATTACH PARTITION app.j",
    "ALTER INDEX ALL IN TABLESPACE pg_default SET TABLESPACE x",
    "DROP TABLE IF EXISTS app.a, app.b CASCADE",
    "DROP INDEX IF EXISTS app.i, app.j RESTRICT",
    "ALTER SEQUENCE app.s SET UNLOGGED",
    // ADR 0061 Decision 3: the view forms, temporary ones as temporary tables are.
    "CREATE OR REPLACE VIEW app.v AS SELECT 1 AS a",
    "CREATE VIEW app.v WITH (security_barrier = true, check_option = local) AS SELECT 1 AS a",
    "CREATE VIEW app.v AS SELECT 1 AS a WITH CASCADED CHECK OPTION",
    "CREATE TEMP VIEW v AS SELECT 1 AS a",
    "CREATE OR REPLACE LOCAL TEMPORARY VIEW v AS SELECT 1 AS a",
    "CREATE RECURSIVE VIEW app.v (n) AS SELECT 1 UNION ALL SELECT n + 1 FROM v WHERE n < 3",
    "CREATE OR REPLACE TEMP RECURSIVE VIEW v (n) AS SELECT 1",
    "ALTER VIEW IF EXISTS app.v ALTER COLUMN a SET DEFAULT 1",
    "ALTER VIEW app.v ALTER a DROP DEFAULT",
    "ALTER VIEW app.v OWNER TO CURRENT_USER",
    "ALTER VIEW app.v RENAME COLUMN a TO b",
    "ALTER VIEW app.v RENAME TO w",
    "ALTER VIEW app.v SET SCHEMA other",
    "ALTER VIEW app.v SET (security_invoker)",
    "ALTER VIEW app.v RESET (security_barrier, check_option)",
    "DROP VIEW IF EXISTS app.v, app.w CASCADE",
  ];
  assert.deepEqual(
    body(wrap(...accepted.map((statement) => `${statement};`))).map(({ sql }) => sql),
    accepted,
  );
  // PostgreSQL cannot run the CONCURRENTLY index forms in a transaction block: the body refuses them.
  for (const statement of [
    "CREATE INDEX CONCURRENTLY i ON app.t (a)",
    "DROP INDEX CONCURRENTLY IF EXISTS app.i",
  ]) {
    assert.match(failure(wrap(`${statement};`)), /not allowed in a migration/, statement);
  }
});

test("a data statement after COMMIT is refused", () => {
  for (const statement of [
    "INSERT INTO app.account VALUES (1)",
    "UPDATE app.account SET name = 'x'",
    "DELETE FROM app.account",
    "TRUNCATE app.account",
    "MERGE INTO app.account a USING app.other o ON a.id = o.id WHEN MATCHED THEN DELETE",
  ]) {
    assert.match(
      failure(`${wrap("CREATE SCHEMA app;")}\n${statement};`),
      /is not allowed after COMMIT/,
      statement,
    );
  }
});

test("reserved names are refused outside the exact guard forms", () => {
  for (const statement of [
    "CREATE TABLE public.__uncutsql_migrations (id int)",
    'DROP TABLE public."__uncutsql_migrations"',
    "ALTER TABLE __UNCUTSQL_MIGRATIONS ADD COLUMN x int",
    'LOCK TABLE pg_temp."__uncutsql_drop_guard" IN ACCESS EXCLUSIVE MODE',
    `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'x', 1 FROM "__uncutsql_migrations"`,
  ]) {
    assert.match(failure(wrap(`${statement};`)), /history table __uncutsql_migrations|reserved/i);
  }
  for (const statement of [
    "CREATE TABLE app.__uncutsql_other (a int)",
    "ALTER TABLE app.t RENAME TO __uncutsql_progress",
    'CREATE TEMPORARY TABLE "__uncutsql_other" (a int)',
    'CREATE TEMP TABLE "__uncutsql_drop_guard" (a int)',
    'CREATE UNLOGGED TABLE "__uncutsql_other" (a int)',
    'CREATE GLOBAL TEMPORARY TABLE "__uncutsql_other" (a int)',
    "CREATE TEMPORARY TABLE __uncutsql_drop_guard (a int)",
    "INSERT INTO \"__uncutsql_drop_guard\" (reason, violation) VALUES ('x', 1)",
    "INSERT INTO public.\"__uncutsql_drop_guard\" (reason, violation) VALUES ('x', 1)",
    'DROP TABLE "__uncutsql_drop_guard"',
    'DROP TABLE pg_temp."__uncutsql_drop_guard", app.t',
    'ALTER TABLE pg_temp."__uncutsql_drop_guard" ADD COLUMN x int',
    `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'x', 1 FROM pg_temp."__uncutsql_drop_guard"`,
    'CREATE VIEW app.v AS SELECT 1 AS "__Uncutsql_x"',
  ]) {
    assert.match(
      failure(wrap(`${statement};`)),
      /statement 2 uses the reserved identifier/,
      statement,
    );
  }
  // Strings and comments are not identifiers.
  assert.equal(
    body(wrap("CREATE VIEW app.v AS SELECT '__uncutsql_migrations' AS a; -- __uncutsql_x")).length,
    1,
  );
  // The temporary names of ADR 0047 Decision 3.
  assert.equal(
    body(
      wrap(`ALTER TABLE app.users RENAME TO __uncutsql_old_users;
INSERT INTO app.people SELECT name FROM app.__uncutsql_old_users;
DROP TABLE app.__uncutsql_old_users;`),
    ).length,
    3,
  );
});

const parsed = (sql: string) => Effect.runSync(parseScript(sql));

test("a script without steps parses to its body alone", () => {
  assert.deepEqual(parsed(wrap("CREATE SCHEMA app;")), {
    body: [{ number: 2, sql: "CREATE SCHEMA app" }],
    commit: 3,
    steps: [],
  });
});

test("the statements after the first COMMIT are the steps", () => {
  const statements = [
    "CREATE INDEX CONCURRENTLY i ON app.t (a)",
    'create unique index concurrently "I;x" on only app.t using btree (a) where a > 0',
    "CREATE INDEX CONCURRENTLY if ON app.t (a)",
    "DROP INDEX CONCURRENTLY app.i",
    'DROP INDEX CONCURRENTLY "App"."I x"',
    "COMMENT ON INDEX app.i IS 'a; b'",
  ];
  const script = parsed(
    `${wrap("CREATE SCHEMA app;")}\n-- step\n${statements.map((statement) => `${statement};`).join("\n")}`,
  );
  assert.deepEqual(script.body, [{ number: 2, sql: "CREATE SCHEMA app" }]);
  assert.equal(script.commit, 3);
  const i = { name: "i", schema: "app" };
  const t = { name: "t", schema: "app" };
  const targets = [
    { index: i, kind: "create", table: t },
    { index: { name: "I;x", schema: "app" }, kind: "create", table: t },
    { index: { name: "if", schema: "app" }, kind: "create", table: t },
    { index: i, kind: "drop" },
    { index: { name: "I x", schema: "App" }, kind: "drop" },
    { comment: "a; b", index: i, kind: "comment" },
  ];
  assert.deepEqual(
    script.steps,
    statements.map((sql, index) => ({
      number: index + 4,
      sql,
      target: targets[index],
    })),
  );
  // An empty body: only the CONCURRENTLY statements remain.
  assert.equal(parsed("BEGIN; COMMIT; DROP INDEX CONCURRENTLY app.i").steps.length, 1);
});

test("a step in a transaction loses its CONCURRENTLY key word only", () => {
  const inTransaction = (step: string) => {
    const [sql] = Effect.runSync(transactionalStep(parsed(`BEGIN; COMMIT; ${step};`).steps[0]!));
    return sql;
  };
  assert.equal(inTransaction("CREATE INDEX CONCURRENTLY i ON t (a)"), "CREATE INDEX  i ON t (a)");
  assert.equal(
    inTransaction('create unique /* c */ index Concurrently "I" on app.t (a)'),
    'create unique /* c */ index  "I" on app.t (a)',
  );
  assert.equal(inTransaction("DROP INDEX CONCURRENTLY app.i"), "DROP INDEX  app.i");
  const comment = "COMMENT ON INDEX app.i IS 'CONCURRENTLY'";
  assert.equal(inTransaction(comment), comment);
});

test("a step's target: unqualified names are in public, comments are decoded", () => {
  const target = (step: string) => parsed(`BEGIN; COMMIT; ${step};`).steps[0]?.target;
  assert.deepEqual(target("CREATE INDEX CONCURRENTLY i ON t (a)"), {
    index: { name: "i", schema: "public" },
    kind: "create",
    table: { name: "t", schema: "public" },
  });
  const comment = (step: string) => {
    const found = target(step);
    return found?.kind === "comment" ? found.comment : "not a comment";
  };
  assert.equal(comment("COMMENT ON INDEX i IS 'it''s'"), "it's");
  assert.equal(comment("COMMENT ON INDEX app.i IS NULL"), null);
  assert.equal(comment("COMMENT ON INDEX app.i IS E'a\\nb'"), "a\nb");
  assert.equal(comment("COMMENT ON INDEX app.i IS $$a$$"), "a");
});

test("VACUUM, ANALYZE, CLUSTER and REINDEX are steps in every form", () => {
  const kinds: readonly (readonly [string, string])[] = [
    ["VACUUM", "vacuum"],
    ["VACUUM (FULL, ANALYZE) app.t, app.u", "vacuum"],
    ["VACUUM FULL VERBOSE ANALYZE app.t (a)", "vacuum"],
    ["ANALYSE", "vacuum"],
    ["ANALYZE (VERBOSE) app.t (a)", "vacuum"],
    ["CLUSTER", "cluster"],
    ["CLUSTER (VERBOSE) app.t", "cluster"],
    ["CLUSTER app.t USING i", "cluster"],
    ["REINDEX INDEX app.i", "reindex"],
    ["REINDEX (TABLESPACE s) TABLE app.t", "reindex"],
    ["REINDEX SCHEMA app", "reindex"],
    ["REINDEX DATABASE", "reindex"],
    ["REINDEX SYSTEM", "reindex"],
    ["REINDEX (CONCURRENTLY false) TABLE app.t", "reindex"],
    ["REINDEX INDEX CONCURRENTLY app.i", "reindex"],
    ["REINDEX (CONCURRENTLY) TABLE app.t", "reindex"],
    ["REINDEX SCHEMA CONCURRENTLY app", "reindex"],
    ["REINDEX DATABASE CONCURRENTLY", "reindex"],
    ["DROP INDEX CONCURRENTLY app.i RESTRICT", "drop"],
  ];
  const { steps } = parsed(`BEGIN; COMMIT; ${kinds.map(([step]) => `${step};`).join("\n")}`);
  assert.deepEqual(
    steps.map(({ sql, target }) => [sql, target.kind]),
    kinds,
  );
});

test("DETACH PARTITION … CONCURRENTLY is a step that names the parent and the partition", () => {
  const steps = parsed(`BEGIN; COMMIT;
    ALTER TABLE app.p DETACH PARTITION app.c CONCURRENTLY;
    ALTER TABLE IF EXISTS ONLY p DETACH PARTITION "C" CONCURRENTLY;`).steps;
  assert.deepEqual(
    steps.map(({ target }) => target),
    [
      {
        kind: "detach",
        parent: { name: "p", schema: "app" },
        partition: { name: "c", schema: "app" },
      },
      {
        kind: "detach",
        parent: { name: "p", schema: "public" },
        partition: { name: "C", schema: "public" },
      },
    ],
  );
  const inTransaction = (check?: string) =>
    Effect.runSync(transactionalStep(steps[0]!, undefined, check));
  assert.deepEqual(inTransaction(), ["ALTER TABLE app.p DETACH PARTITION app.c"]);
  assert.deepEqual(inTransaction("(a > 0)"), [
    "ALTER TABLE app.p DETACH PARTITION app.c",
    `ALTER TABLE "app"."c" ADD CHECK ((a > 0))`,
  ]);
});

test("a step is replaced by the statements that leave its catalog", async () => {
  const model = await replayedModel(`CREATE SCHEMA app;
CREATE TABLE app."T" (a integer) PARTITION BY LIST (a);
CREATE TABLE app.c PARTITION OF app."T" FOR VALUES IN (1);
CREATE INDEX i ON app."T" (a);`);
  const replaced = (step: string) =>
    Effect.runSync(transactionalStep(parsed(`BEGIN; COMMIT; ${step};`).steps[0]!, model));
  for (const step of [
    "VACUUM",
    "ANALYZE app.c",
    "CLUSTER",
    "CLUSTER app.c",
    "REINDEX SCHEMA app",
  ]) {
    assert.deepEqual(replaced(step), [], step);
  }
  assert.deepEqual(replaced('CLUSTER app."T" USING i'), [
    'ALTER TABLE "app"."c" CLUSTER ON "c_a_idx"',
  ]);
  assert.deepEqual(replaced('REINDEX (TABLESPACE "Fast") TABLE app."T"'), [
    'ALTER INDEX "app"."c_a_idx" SET TABLESPACE "Fast"',
  ]);
});

test("every other statement is refused after COMMIT, by position", () => {
  for (const statement of [
    "CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON app.t (a)",
    "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS i ON app.t (a)",
    "CREATE INDEX CONCURRENTLY ON app.t (a)",
    "CREATE INDEX i ON app.t (a)",
    "CREATE UNIQUE INDEX i ON app.t (a)",
    "DROP INDEX app.i",
    "DROP INDEX CONCURRENTLY i",
    "DROP INDEX CONCURRENTLY IF EXISTS app.i",
    "DROP INDEX CONCURRENTLY app.i CASCADE",
    "DROP INDEX CONCURRENTLY app.i, app.j",
    "REINDEX SYSTEM CONCURRENTLY",
    "ALTER TABLE app.p DETACH PARTITION app.c FINALIZE",
    "ALTER TABLE app.p DETACH PARTITION app.c",
    "CHECKPOINT",
    "DISCARD ALL",
    "COMMENT ON TABLE app.t IS 'x'",
    "CREATE TABLE app.u (a integer)",
    "ALTER TABLE app.t ADD COLUMN b integer",
    "BEGIN",
    "COMMIT",
    "SET lock_timeout = 0",
  ]) {
    assert.match(
      failure(`${wrap("CREATE SCHEMA app;")}\nDROP INDEX CONCURRENTLY app.a;\n${statement};`),
      /statement 5 is not allowed after COMMIT: /,
      statement,
    );
  }
});

test("a refused step names its reason", () => {
  for (const [statement, reason] of [
    ["REINDEX SYSTEM CONCURRENTLY", /cannot reindex system catalogs concurrently: /],
    [
      "ALTER TABLE app.p DETACH PARTITION app.c FINALIZE",
      /apply completes an interrupted DETACH PARTITION \.\.\. CONCURRENTLY itself: /,
    ],
    ["CREATE INDEX i ON app.t (a)", /only CREATE INDEX CONCURRENTLY runs after COMMIT: /],
    [
      "ALTER ROLE app PASSWORD 'x' NOPE",
      /the PostgreSQL dialect cannot read it: ALTER ROLE app PASSWORD '\*\*\*' NOPE$/,
    ],
  ] as const) {
    assert.match(failure(`BEGIN; COMMIT; ${statement};`), reason, statement);
  }
});

test("reserved names are refused in steps", () => {
  for (const [statement, reason] of [
    ["DROP INDEX CONCURRENTLY public.__uncutsql_progress", /reserved identifier/],
    ["CREATE INDEX CONCURRENTLY i ON public.__uncutsql_progress (id)", /reserved identifier/],
    ["COMMENT ON INDEX public.__uncutsql_migrations IS 'x'", /applied-history table/],
    ["VACUUM public.__uncutsql_progress", /reserved identifier/],
    ["REINDEX TABLE public.__uncutsql_migrations", /applied-history table/],
  ] as const) {
    assert.match(failure(`BEGIN; COMMIT; ${statement};`), reason, statement);
  }
  assert.match(
    failure(wrap("DROP TABLE public.__uncutsql_progress;")),
    /statement 2 uses the reserved identifier "__uncutsql_progress"/,
  );
});

test("every expected migration fixture of the dialect passes the protocol", () => {
  const root = new URL("../../postgresql/tests/fixtures/migrations/", import.meta.url);
  const cases = readdirSync(root, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && entry.name !== "unsupported",
  );
  assert.ok(cases.length > 0);
  for (const entry of cases) {
    const sql = readFileSync(new URL(`${entry.name}/expected.sql`, root), "utf8");
    assert.ok(body(sql).length > 0, entry.name);
  }
});

test("queries and the identity position copy run inside the transaction only", () => {
  const copy = "SELECT setval('t_c_seq', last_value, is_called) FROM public.__uncutsql_old_t_c_seq";
  for (const query of [
    copy,
    "SELECT 1",
    "VALUES (1)",
    "TABLE public.t",
    "(SELECT 1) UNION SELECT 2",
    "WITH x AS (SELECT 1) SELECT * FROM x",
  ]) {
    assert.deepEqual(
      body(wrap(`${query};`)).map(({ sql }) => sql),
      [query],
    );
    assert.match(failure(`BEGIN; COMMIT; ${query};`), /is not allowed after COMMIT/);
  }
});

test("INSERT … OVERRIDING … VALUE runs inside the migration transaction", () => {
  for (const kind of ["SYSTEM", "USER"]) {
    const insert = `INSERT INTO public.t (a) OVERRIDING ${kind} VALUE VALUES (1)`;
    assert.deepEqual(
      Effect.runSync(parseScript(wrap(`${insert};`))).body.map(({ sql }) => sql),
      [insert],
    );
  }
});

test("DETACH PARTITION … CONCURRENTLY and FINALIZE are refused in the body", () => {
  for (const statement of [
    "ALTER TABLE app.p DETACH PARTITION app.c CONCURRENTLY",
    "ALTER TABLE IF EXISTS ONLY p DETACH PARTITION c CONCURRENTLY",
    'ALTER TABLE p DETACH PARTITION "c" FINALIZE',
    "ALTER TABLE p DETACH PARTITION finalize FINALIZE",
    "ALTER TABLE p DETACH PARTITION a.concurrently CONCURRENTLY",
  ]) {
    assert.match(
      failure(wrap("SELECT 1;", `${statement};`)),
      statement.endsWith("FINALIZE")
        ? /statement 3 is not allowed in a migration: apply completes an interrupted DETACH PARTITION \.\.\. CONCURRENTLY itself: /
        : /statement 3 is not allowed in a migration: ALTER TABLE \.\.\. DETACH PARTITION \.\.\. CONCURRENTLY cannot run in a transaction block: write it after COMMIT: /,
      statement,
    );
  }
});

test("the other ATTACH and DETACH forms pass the allowlist", () => {
  for (const statement of [
    "ALTER TABLE app.p DETACH PARTITION app.c",
    "ALTER TABLE p DETACH PARTITION finalize",
    'ALTER TABLE p DETACH PARTITION "concurrently"',
    "ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)",
    "ALTER TABLE p ATTACH PARTITION c DEFAULT",
    "ALTER TABLE detach ADD COLUMN partition integer",
  ]) {
    assert.deepEqual(
      body(wrap(`${statement};`)).map(({ sql }) => sql),
      [statement],
      statement,
    );
  }
});

test("the allowlist takes the PGO-03 schema and sequence forms and refuses dropping or renaming public", () => {
  const accepted = [
    "CREATE SCHEMA app AUTHORIZATION pg_monitor CREATE SEQUENCE s",
    "ALTER SCHEMA app RENAME TO other",
    "ALTER SCHEMA app OWNER TO pg_monitor",
    "DROP SCHEMA IF EXISTS app, other CASCADE",
    "CREATE UNLOGGED SEQUENCE app.s",
    "ALTER SEQUENCE app.s RESTART WITH 3 INCREMENT 2",
    "ALTER SEQUENCE app.s OWNER TO pg_monitor",
    "DROP SEQUENCE IF EXISTS a, b RESTRICT",
    "ALTER SCHEMA public OWNER TO pg_monitor",
  ];
  assert.deepEqual(
    body(wrap(...accepted.map((statement) => `${statement};`))).map(({ sql }) => sql),
    accepted,
  );
  for (const statement of [
    "DROP SCHEMA public",
    "DROP SCHEMA IF EXISTS app, PUBLIC CASCADE",
    `DROP SCHEMA "public" RESTRICT`,
    "ALTER SCHEMA public RENAME TO x",
    `ALTER SCHEMA "public" RENAME TO x`,
  ]) {
    assert.match(
      failure(wrap("CREATE SCHEMA app;", `${statement};`)),
      /statement 3 is not allowed in a migration/,
      statement,
    );
  }
  assert.equal(body(wrap(`DROP SCHEMA "Public";`)).length, 1);
});

test("the driver refuses the subscription forms PostgreSQL does not run in a transaction block (ADR 0073 Decision 12.5)", () => {
  const refused: readonly (readonly [string, RegExp])[] = [
    ["CREATE SUBSCRIPTION s CONNECTION 'host=h' PUBLICATION a", /creates a replication slot/],
    [
      "CREATE SUBSCRIPTION s CONNECTION 'host=h' PUBLICATION a WITH (connect = true, enabled = false)",
      /creates a replication slot/,
    ],
    ["ALTER SUBSCRIPTION s REFRESH PUBLICATION", /REFRESH PUBLICATION/],
    ["ALTER SUBSCRIPTION s REFRESH PUBLICATION WITH (copy_data = false)", /REFRESH PUBLICATION/],
    ["ALTER SUBSCRIPTION s SET PUBLICATION a", /write refresh = false/],
    ["ALTER SUBSCRIPTION s ADD PUBLICATION a WITH (refresh = true)", /write refresh = false/],
    ["ALTER SUBSCRIPTION s DROP PUBLICATION a WITH (copy_data = false)", /write refresh = false/],
    ["ALTER SUBSCRIPTION s SET (failover = true)", /SET \(failover\)/],
    ["ALTER SUBSCRIPTION s SET (binary = true, failover = false)", /SET \(failover\)/],
    ["ALTER SUBSCRIPTION s SET (two_phase = false)", /SET \(two_phase = false\)/],
  ];
  for (const [statement, reason] of refused) {
    const message = failure(wrap(`${statement};`));
    assert.match(message, /^Invalid migration script: statement 2 is not allowed in a migration: /);
    assert.match(message, reason, statement);
    assert.ok(message.endsWith(excerpt(statement)), message);
  }
});

// ADR 0073 Decisions 12.5 and 13, ADR 0046 Decision 2.1: the allowlist takes every catalog-object form replay models.
test("the allowlist takes one statement of every catalog-object form family and refuses large objects, IMPORT FOREIGN SCHEMA and the Decision 12.5 forms", () => {
  const security = [
    "AGGREGATE app.a(integer)",
    "COLUMN app.t.c",
    "DOMAIN app.d",
    "EVENT TRIGGER et",
    "FOREIGN TABLE app.ft",
    "FUNCTION app.f(integer)",
    "LANGUAGE pl",
    "PROCEDURAL LANGUAGE pl",
    "MATERIALIZED VIEW app.mv",
    "PROCEDURE app.p()",
    "PUBLICATION p",
    "ROUTINE app.r()",
    "SCHEMA app",
    "SEQUENCE app.s",
    "SUBSCRIPTION s",
    "TABLE app.t",
    "TYPE app.ty",
    "VIEW app.v",
  ].flatMap((target) => [
    `SECURITY LABEL ON ${target} IS 'x'`,
    `SECURITY LABEL FOR p ON ${target} IS NULL`,
  ]);
  const comments = [
    "ACCESS METHOD am",
    "AGGREGATE app.a(integer)",
    "CAST (integer AS text)",
    "COLLATION app.c",
    "COLUMN app.t.c",
    "CONSTRAINT k ON app.t",
    "CONVERSION app.cv",
    "DOMAIN app.d",
    "EVENT TRIGGER et",
    "EXTENSION e",
    "FOREIGN DATA WRAPPER w",
    "FOREIGN TABLE app.ft",
    "FUNCTION app.f(integer)",
    "INDEX app.i",
    "LANGUAGE pl",
    "MATERIALIZED VIEW app.mv",
    "OPERATOR app.+ (integer, integer)",
    "OPERATOR CLASS app.oc USING btree",
    "OPERATOR FAMILY app.of USING btree",
    "POLICY p ON app.t",
    "PROCEDURAL LANGUAGE pl",
    "PROCEDURE app.p()",
    "PUBLICATION p",
    "ROUTINE app.r()",
    "RULE r ON app.t",
    "SCHEMA app",
    "SEQUENCE app.s",
    "SERVER s",
    "STATISTICS app.st",
    "SUBSCRIPTION s",
    "TABLE app.t",
    "TEXT SEARCH CONFIGURATION app.c",
    "TEXT SEARCH DICTIONARY app.d",
    "TEXT SEARCH PARSER app.p",
    "TEXT SEARCH TEMPLATE app.t",
    "TRANSFORM FOR integer LANGUAGE plpgsql",
    "TRIGGER g ON app.t",
    "TYPE app.ty",
    "VIEW app.v",
  ].map((target) => `COMMENT ON ${target} IS 'x'`);
  const members = [
    "ACCESS METHOD am",
    "AGGREGATE app.a(integer)",
    "CAST (integer AS text)",
    "CONVERSION app.cv",
    "EVENT TRIGGER et",
    "FOREIGN DATA WRAPPER w",
    "FOREIGN TABLE app.ft",
    "FUNCTION app.f(integer)",
    "LANGUAGE pl",
    "OPERATOR app.+ (integer, integer)",
    "OPERATOR CLASS app.oc USING btree",
    "OPERATOR FAMILY app.of USING btree",
    "PROCEDURE app.p()",
    "SERVER s",
    "TEXT SEARCH CONFIGURATION app.c",
    "TEXT SEARCH DICTIONARY app.d",
    "TEXT SEARCH PARSER app.p",
    "TEXT SEARCH TEMPLATE app.t",
    "TRANSFORM FOR integer LANGUAGE plpgsql",
  ].flatMap((target) => [`ALTER EXTENSION e ADD ${target}`, `ALTER EXTENSION e DROP ${target}`]);
  const accepted = [
    "CREATE OPERATOR app.+ (LEFTARG = integer, RIGHTARG = integer, FUNCTION = app.f)",
    "ALTER OPERATOR app.+ (integer, integer) SET (RESTRICT = NONE)",
    "DROP OPERATOR IF EXISTS app.+ (integer, integer)",
    "CREATE OPERATOR CLASS app.oc DEFAULT FOR TYPE integer USING btree AS OPERATOR 1 <",
    "ALTER OPERATOR CLASS app.oc USING btree RENAME TO oc2",
    "DROP OPERATOR CLASS app.oc USING btree",
    "CREATE OPERATOR FAMILY app.of USING btree",
    "ALTER OPERATOR FAMILY app.of USING btree ADD OPERATOR 1 <(integer, integer)",
    "DROP OPERATOR FAMILY app.of USING btree",
    "CREATE CAST (integer AS app.d) WITH FUNCTION app.f(integer) AS IMPLICIT",
    "CREATE CAST (integer AS app.d) WITHOUT FUNCTION",
    "DROP CAST (integer AS app.d)",
    "CREATE CONVERSION app.cv FOR 'LATIN1' TO 'UTF8' FROM app.f",
    "CREATE DEFAULT CONVERSION app.cv FOR 'LATIN1' TO 'UTF8' FROM app.f",
    "ALTER CONVERSION app.cv RENAME TO cv2",
    "DROP CONVERSION app.cv",
    "CREATE LANGUAGE pl HANDLER app.h",
    "CREATE OR REPLACE LANGUAGE pl HANDLER app.h",
    "CREATE TRUSTED LANGUAGE pl HANDLER app.h",
    "CREATE OR REPLACE TRUSTED PROCEDURAL LANGUAGE pl HANDLER app.h",
    "ALTER LANGUAGE pl RENAME TO pl2",
    "ALTER PROCEDURAL LANGUAGE pl OWNER TO CURRENT_USER",
    "DROP PROCEDURAL LANGUAGE pl",
    "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION app.f(internal))",
    "CREATE OR REPLACE TRANSFORM FOR integer LANGUAGE plpgsql (TO SQL WITH FUNCTION app.g(internal))",
    "DROP TRANSFORM FOR integer LANGUAGE plpgsql",
    "CREATE FUNCTION app.f(a integer) RETURNS integer TRANSFORM FOR TYPE integer LANGUAGE sql AS 'SELECT 1'",
    "CREATE PROCEDURE app.p() TRANSFORM FOR TYPE integer LANGUAGE sql AS 'SELECT 1'",
    "CREATE ACCESS METHOD am TYPE TABLE HANDLER app.h",
    "DROP ACCESS METHOD am",
    "CREATE TEXT SEARCH PARSER app.p (START = a, GETTOKEN = b, END = c, LEXTYPES = d)",
    "ALTER TEXT SEARCH PARSER app.p RENAME TO p2",
    "DROP TEXT SEARCH PARSER app.p",
    "CREATE TEXT SEARCH TEMPLATE app.t (LEXIZE = a)",
    "DROP TEXT SEARCH TEMPLATE app.t",
    "CREATE TEXT SEARCH DICTIONARY app.d (TEMPLATE = simple)",
    "ALTER TEXT SEARCH DICTIONARY app.d (stopwords = 'x')",
    "DROP TEXT SEARCH DICTIONARY app.d",
    "CREATE TEXT SEARCH CONFIGURATION app.c (COPY = english)",
    "ALTER TEXT SEARCH CONFIGURATION app.c DROP MAPPING FOR asciiword",
    "DROP TEXT SEARCH CONFIGURATION app.c",
    "CREATE FOREIGN DATA WRAPPER w OPTIONS (a '1')",
    "ALTER FOREIGN DATA WRAPPER w NO HANDLER",
    "DROP FOREIGN DATA WRAPPER w",
    "CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS (a '1')",
    "ALTER SERVER s VERSION NULL",
    "DROP SERVER s",
    "CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (u '1')",
    "ALTER USER MAPPING FOR CURRENT_USER SERVER s OPTIONS (SET u '2')",
    "DROP USER MAPPING FOR PUBLIC SERVER s",
    "CREATE FOREIGN TABLE app.ft (a integer) SERVER s",
    "ALTER FOREIGN TABLE app.ft OPTIONS (SET table_name 'u')",
    "DROP FOREIGN TABLE app.ft",
    "CREATE PUBLICATION p FOR TABLE app.t, TABLES IN SCHEMA app",
    "ALTER PUBLICATION p SET (publish = 'insert')",
    "DROP PUBLICATION p",
    "CREATE SUBSCRIPTION s CONNECTION 'host=h' PUBLICATION a WITH (connect = false)",
    "CREATE SUBSCRIPTION s CONNECTION 'host=h' PUBLICATION a WITH (create_slot = false, slot_name = 'x')",
    "ALTER SUBSCRIPTION s SET PUBLICATION a WITH (refresh = false)",
    "ALTER SUBSCRIPTION s ENABLE",
    "DROP SUBSCRIPTION s",
    ...security,
    ...comments,
    ...members,
  ];
  assert.deepEqual(
    body(wrap(...accepted.map((statement) => `${statement};`))).map(({ sql }) => sql),
    accepted,
  );
  const refused = [
    // ADR 0073 Decision 12.5.
    "CREATE SUBSCRIPTION s CONNECTION 'host=h' PUBLICATION a",
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION",
    "ALTER SUBSCRIPTION s SET PUBLICATION a",
    "ALTER SUBSCRIPTION s ADD PUBLICATION a",
    "ALTER SUBSCRIPTION s DROP PUBLICATION a",
    "ALTER SUBSCRIPTION s SET (failover = true)",
    "ALTER SUBSCRIPTION s SET (two_phase = false)",
    // Replay refuses it with `OpaqueStatement`; the allowlist does not take it.
    "IMPORT FOREIGN SCHEMA remote FROM SERVER s INTO app",
    // Large objects, which replay refuses with `OpaqueStatement`.
    "SECURITY LABEL ON LARGE OBJECT 1 IS 'x'",
    "SECURITY LABEL FOR p ON LARGE OBJECT 1 IS 'x'",
    "COMMENT ON LARGE OBJECT 1 IS 'x'",
  ];
  for (const statement of refused) {
    assert.match(
      failure(wrap(`${statement};`)),
      /^Invalid migration script: statement 2 is not allowed in a migration: /,
      statement,
    );
  }
});

// ADR 0074 Decisions 8.5, 9.2 and 11.1: the database, tablespace and server forms.
for (const statement of [
  "ALTER DATABASE d RENAME TO e",
  "ALTER DATABASE d OWNER TO CURRENT_USER",
  "ALTER DATABASE d REFRESH COLLATION VERSION",
  "ALTER DATABASE d WITH ALLOW_CONNECTIONS true CONNECTION LIMIT 2 IS_TEMPLATE false",
  "ALTER DATABASE d SET work_mem = 1",
  "ALTER DATABASE d SET tablespace.x = 1",
  "ALTER DATABASE d RESET ALL",
  "ALTER TABLESPACE s RENAME TO u",
  "ALTER TABLESPACE s OWNER TO CURRENT_USER",
  "ALTER TABLESPACE s SET (random_page_cost = 2)",
  "ALTER TABLESPACE s RESET (random_page_cost)",
  "COMMENT ON DATABASE d IS 'x'",
  "COMMENT ON TABLESPACE s IS NULL",
  "SECURITY LABEL ON DATABASE d IS 'x'",
  "SECURITY LABEL FOR p ON TABLESPACE s IS NULL",
  "GRANT CONNECT ON DATABASE d TO PUBLIC",
  "REVOKE CREATE ON TABLESPACE s FROM PUBLIC",
]) {
  test(`the allowlist accepts ${statement}`, () => {
    assert.deepEqual(
      body(wrap(`${statement};`)).map(({ sql }) => sql),
      [statement],
    );
  });
}

for (const [statement, form] of [
  ["CREATE DATABASE d", "CREATE DATABASE"],
  ["DROP DATABASE IF EXISTS d WITH (FORCE)", "DROP DATABASE"],
  ["ALTER DATABASE d SET TABLESPACE s", "ALTER DATABASE ... SET TABLESPACE"],
  ["ALTER DATABASE d WITH TABLESPACE = s", "ALTER DATABASE ... SET TABLESPACE"],
  ["CREATE TABLESPACE s LOCATION '/x'", "CREATE TABLESPACE"],
  ["DROP TABLESPACE IF EXISTS s", "DROP TABLESPACE"],
  ["ALTER SYSTEM SET work_mem = '8MB'", "ALTER SYSTEM"],
  ["ALTER SYSTEM RESET ALL", "ALTER SYSTEM"],
] as const) {
  test(`the driver refuses ${statement} before anything runs`, () => {
    const reason = `${form} changes a cluster object around the managed database, which inspection does not see`;
    assert.equal(
      failure(wrap(`${statement};`)),
      `Invalid migration script: statement 2 is not allowed in a migration: ${reason}: ${excerpt(statement)}`,
    );
  });
}

for (const [statement, form] of [
  ["SET ROLE r", "SET ROLE"],
  ["SET LOCAL ROLE NONE", "SET ROLE"],
  ["SET SESSION ROLE 'r'", "SET ROLE"],
  ["RESET ROLE", "RESET ROLE"],
  ["SET SESSION AUTHORIZATION r", "SET SESSION AUTHORIZATION"],
  ["SET LOCAL SESSION AUTHORIZATION DEFAULT", "SET SESSION AUTHORIZATION"],
  ["SET SESSION SESSION AUTHORIZATION r", "SET SESSION AUTHORIZATION"],
  ["RESET SESSION AUTHORIZATION", "RESET SESSION AUTHORIZATION"],
] as const) {
  test(`the driver refuses the role switch ${statement} before anything runs`, () => {
    assert.equal(
      failure(wrap("CREATE TABLE app.t (a int);", `${statement};`)),
      `Invalid migration script: statement 3 is not allowed in a migration: ${form} changes the role of the later statements, and a migration runs as one role: ${statement}`,
    );
  });
}

for (const [statement, form] of [
  ["SET role TO r", "SET ROLE"],
  ["SET LOCAL session_authorization = r", "SET SESSION AUTHORIZATION"],
  ["RESET role", "RESET ROLE"],
  ["RESET session_authorization", "RESET SESSION AUTHORIZATION"],
] as const) {
  test(`the driver refuses the role parameter ${statement} as a role switch`, () => {
    assert.equal(
      failure(wrap(`${statement};`)),
      `Invalid migration script: statement 2 is not allowed in a migration: ${form} changes the role of the later statements, and a migration runs as one role: ${statement}`,
    );
  });
}

test("the allowlist takes REASSIGN OWNED and DROP OWNED (ADR 0074 Decision 11.1)", () => {
  const statements = ["REASSIGN OWNED BY a, b TO CURRENT_USER", "DROP OWNED BY a CASCADE"];
  assert.deepEqual(
    body(wrap(...statements.map((statement) => `${statement};`))).map(({ sql }) => sql),
    statements,
  );
});

test("an excerpt masks passwords and connection strings in every string form", () => {
  for (const [statement, masked] of [
    ["CREATE ROLE app LOGIN PASSWORD 's3cret'", "CREATE ROLE app LOGIN PASSWORD '***'"],
    ["ALTER ROLE app ENCRYPTED PASSWORD 's3cret'", "ALTER ROLE app ENCRYPTED PASSWORD '***'"],
    ["alter role app password 's3cret' login", "alter role app password '***' login"],
    ["ALTER ROLE app PASSWORD 's3''cret' LOGIN", "ALTER ROLE app PASSWORD '***' LOGIN"],
    ["ALTER ROLE app PASSWORD E's3\\'cret' LOGIN", "ALTER ROLE app PASSWORD '***' LOGIN"],
    ["ALTER ROLE app PASSWORD U&'s3cr\\0065t' LOGIN", "ALTER ROLE app PASSWORD '***' LOGIN"],
    ["ALTER ROLE app PASSWORD $$s3'cret$$ LOGIN", "ALTER ROLE app PASSWORD '***' LOGIN"],
    ["ALTER ROLE app PASSWORD $tag$s3$$cret$tag$", "ALTER ROLE app PASSWORD '***'"],
    [
      "ALTER ROLE app PASSWORD -- c\n's3'\n  'cret' LOGIN",
      "ALTER ROLE app PASSWORD -- c '***' LOGIN",
    ],
    ["ALTER ROLE app PASSWORD E's3'\n'cr\\'e\\'t' LOGIN", "ALTER ROLE app PASSWORD '***' LOGIN"],
    [`ALTER ROLE app PASSWORD '${"s3cret".repeat(30)}'`, "ALTER ROLE app PASSWORD '***'"],
    [
      "CREATE USER MAPPING FOR a SERVER s OPTIONS (password 's3cret')",
      "CREATE USER MAPPING FOR a SERVER s OPTIONS (password '***')",
    ],
    [
      `CREATE USER MAPPING FOR a SERVER s OPTIONS ("password" 's3cret')`,
      `CREATE USER MAPPING FOR a SERVER s OPTIONS ("password" '***')`,
    ],
    [
      "CREATE SUBSCRIPTION s CONNECTION 'host=h password=s3cret' PUBLICATION p",
      "CREATE SUBSCRIPTION s CONNECTION '***' PUBLICATION p",
    ],
    [
      "ALTER SYSTEM SET primary_conninfo = 'password=s3cret'",
      "ALTER SYSTEM SET primary_conninfo = '***'",
    ],
    [
      "ALTER SYSTEM SET primary_conninfo TO 'password=s3cret'",
      "ALTER SYSTEM SET primary_conninfo TO '***'",
    ],
  ] as const) {
    assert.equal(excerpt(statement), masked, statement);
  }
});

test("an excerpt is unchanged when no string constant follows PASSWORD", () => {
  for (const statement of ["ALTER ROLE app PASSWORD NULL", "COMMENT ON COLUMN t.password IS 'x'"]) {
    assert.equal(excerpt(statement), statement);
  }
});

test("the message of a refused statement does not hold a password", () => {
  const message = failure(`${wrap()}\nALTER ROLE app PASSWORD 's3cret';`);
  assert.match(message, /is not allowed after COMMIT: ALTER ROLE app PASSWORD '\*\*\*'$/);
  assert.doesNotMatch(message, /s3cret/);
});
