// Transaction modes and SET CONSTRAINTS (ADR 0075 Decisions 3.5 and 3.6).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import type { DiffDiagnostic } from "@uncutsql/core";
import { dialect, languageService } from "@uncutsql/postgresql";

const diagnostics = (text: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(text), dialect.toDatabaseSchema)),
  );
  if (result._tag === "Success") {
    return [];
  }
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  return result.failure.diagnostics;
};

const codes = (text: string) =>
  diagnostics(text).map(({ code, statement }) => `${code}@${statement}`);

/** The code and message of each diagnostic of the last statement. */
const last = (before: string, sql: string) => {
  const text = `${before}\n${sql};`;
  const at = Effect.runSync(dialect.parse(text)).length - 1;
  return diagnostics(text)
    .filter((item) => item.statement === at)
    .map(({ code, message }) => `${code}: ${message}`);
};

const readOnly = (what: string) => [
  `ReadOnlyTransaction: cannot execute ${what} in a read-only transaction`,
];

const schema = `CREATE TABLE public.t (a integer);
CREATE TEMP TABLE tt (a integer);
CREATE SEQUENCE public.q;
CREATE VIEW public.v AS SELECT a FROM public.t;
CREATE TEMP VIEW tv AS SELECT a FROM tt;
CREATE MATERIALIZED VIEW public.m AS SELECT 1 AS a;`;

test("a structural statement or a write to a permanent table is refused when read-only", () => {
  const before = `${schema}\nBEGIN READ ONLY;`;
  for (const [sql, what] of [
    ["CREATE TABLE public.u (a integer)", "CREATE TABLE"],
    ["CREATE TEMP TABLE u (a integer)", "CREATE TABLE"],
    ["DROP TABLE tt", "DROP TABLE"],
    ["TRUNCATE public.t", "TRUNCATE TABLE"],
    ["TRUNCATE tt", "TRUNCATE TABLE"],
    ["COMMENT ON TABLE public.t IS 'x'", "COMMENT"],
    ["GRANT SELECT ON public.t TO PUBLIC", "GRANT"],
    ["ALTER SEQUENCE public.q INCREMENT BY 2", "ALTER SEQUENCE"],
    ["REFRESH MATERIALIZED VIEW public.m", "REFRESH MATERIALIZED VIEW"],
    ["SELECT 1 AS a INTO public.u", "SELECT INTO"],
    ["CREATE DATABASE d", "CREATE DATABASE"],
    ["INSERT INTO public.t VALUES (1)", "INSERT"],
    ["UPDATE public.v SET a = 1", "UPDATE"],
    ["DELETE FROM public.t", "DELETE"],
    ["WITH w AS (DELETE FROM public.t RETURNING a) INSERT INTO tt SELECT a FROM w", "INSERT"],
    ["WITH w AS (DELETE FROM public.t RETURNING a) SELECT a FROM w", "SELECT"],
    ["SELECT a FROM public.t FOR UPDATE", "SELECT FOR UPDATE"],
    ["SELECT a FROM (SELECT a FROM public.t) AS s FOR SHARE OF s", "SELECT FOR SHARE"],
    ["SELECT a FROM public.v FOR KEY SHARE", "SELECT FOR KEY SHARE"],
    ["INSERT INTO tt SELECT a FROM public.t FOR UPDATE", "INSERT"],
  ] as const) {
    assert.deepEqual(last(before, sql), readOnly(what), sql);
  }
});

test("temporary writes, locks, queries and session statements are accepted when read-only", () => {
  const before = `${schema}\nBEGIN READ ONLY;`;
  for (const sql of [
    "INSERT INTO tt VALUES (1)",
    "UPDATE tt SET a = 1",
    "DELETE FROM tt WHERE a IN (SELECT a FROM public.t)",
    "SELECT a FROM public.t",
    "SELECT a FROM tt FOR UPDATE",
    "SELECT tt.a FROM public.t, tt FOR UPDATE OF tt",
    "SELECT nextval('public.q')",
    "LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE",
    "PREPARE p AS INSERT INTO public.t VALUES (1)",
    "SAVEPOINT s",
    "SET CONSTRAINTS ALL DEFERRED",
    "SET TRANSACTION READ ONLY",
    "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
    "COMMIT",
  ]) {
    assert.deepEqual(last(before, sql), [], sql);
  }
});

test("the refusal replaces the block one and gives way to the statement's own for a write", () => {
  assert.deepEqual(last("BEGIN READ ONLY;", "CREATE DATABASE d"), readOnly("CREATE DATABASE"));
  assert.deepEqual(
    last("BEGIN READ ONLY;", "INSERT INTO public.nothing VALUES (1)").map(
      (item) => item.split(":")[0],
    ),
    ["UndeclaredTable"],
  );
});

const defaults = "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;";
const create = "CREATE TABLE public.u (a integer)";

test("the session default holds for later transactions of the document only", () => {
  // Outside a block each statement is its own transaction.
  assert.deepEqual(last(defaults, create), readOnly("CREATE TABLE"));
  assert.deepEqual(last(`${defaults}\nBEGIN;`, create), readOnly("CREATE TABLE"));
  assert.deepEqual(last(`${defaults}\nBEGIN READ WRITE;`, create), []);
  assert.deepEqual(last(`${defaults}\nBEGIN;\nSET TRANSACTION READ WRITE;`, create), []);
  assert.deepEqual(last(`BEGIN;\n${defaults}`, create), [], "not the current transaction");
  assert.deepEqual(
    last(`BEGIN;\n${defaults}\nCOMMIT AND CHAIN;`, create),
    [],
    "a chained transaction keeps its modes",
  );
  assert.deepEqual(last("SET LOCAL SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;", create), []);
});

/** Whether `sql` is refused as read-only after `before`, whatever else it is. */
const isReadOnly = (before: string, sql: string) =>
  last(before, sql).some((item) => item.startsWith("ReadOnlyTransaction"));

test("a rollback undoes the session default", () => {
  assert.deepEqual(last(`BEGIN;\n${defaults}\nROLLBACK;`, create), []);
  const inSavepoint = `BEGIN;\nSAVEPOINT s;\n${defaults}`;
  assert.equal(isReadOnly(`${inSavepoint}\nROLLBACK TO s;\nCOMMIT;`, create), false);
  assert.equal(isReadOnly(`${inSavepoint}\nRELEASE s;\nCOMMIT;`, create), true);
});

test("a savepoint gives its read-only state back, and a chain keeps the modes", () => {
  for (const end of ["ROLLBACK TO s", "RELEASE s"]) {
    assert.deepEqual(last(`BEGIN;\nSAVEPOINT s;\nSET TRANSACTION READ ONLY;\n${end};`, create), []);
  }
  for (const end of ["COMMIT AND CHAIN", "ROLLBACK AND CHAIN"]) {
    assert.deepEqual(last(`BEGIN READ ONLY;\n${end};`, create), readOnly("CREATE TABLE"), end);
  }
  assert.equal(isReadOnly("BEGIN READ ONLY;\nCOMMIT;", create), false);
});

const refused = (message: string) => [`InTransactionBlock: ${message}`];
const queried = "BEGIN;\nSELECT 1;";

test("SET TRANSACTION after a query is refused where PostgreSQL refuses it", () => {
  for (const [before, modes, message] of [
    [
      queried,
      "ISOLATION LEVEL SERIALIZABLE",
      "SET TRANSACTION ISOLATION LEVEL must be called before any query",
    ],
    [
      "BEGIN READ ONLY;\nSELECT 1;",
      "READ WRITE",
      "transaction read-write mode must be set before any query",
    ],
    [queried, "DEFERRABLE", "SET TRANSACTION [NOT] DEFERRABLE must be called before any query"],
    [queried, "NOT DEFERRABLE", "SET TRANSACTION [NOT] DEFERRABLE must be called before any query"],
    [
      "BEGIN;\nSAVEPOINT s;",
      "ISOLATION LEVEL SERIALIZABLE",
      "SET TRANSACTION ISOLATION LEVEL must not be called in a subtransaction",
    ],
    [
      "BEGIN;\nSAVEPOINT s;",
      "DEFERRABLE",
      "SET TRANSACTION [NOT] DEFERRABLE cannot be called within a subtransaction",
    ],
    [
      "BEGIN READ ONLY;\nSAVEPOINT s;",
      "READ WRITE",
      "cannot set transaction read-write mode inside a read-only transaction",
    ],
    [
      "BEGIN;\nSAVEPOINT s;\nSELECT 1;\nROLLBACK TO s;\nRELEASE s;",
      "DEFERRABLE",
      "SET TRANSACTION [NOT] DEFERRABLE must be called before any query",
    ],
  ] as const) {
    assert.deepEqual(last(before, `SET TRANSACTION ${modes}`), refused(message), modes);
  }
});

test("SET TRANSACTION is accepted before a query, without a change and outside a block", () => {
  for (const [before, modes] of [
    ["BEGIN;", "ISOLATION LEVEL SERIALIZABLE, READ ONLY, DEFERRABLE"],
    [queried, "ISOLATION LEVEL READ COMMITTED"],
    [queried, "READ WRITE"],
    [queried, "READ ONLY"],
    [
      "BEGIN;\nLOCK TABLE public.t IN ACCESS EXCLUSIVE MODE;\nSET CONSTRAINTS ALL DEFERRED;\nSAVEPOINT s;",
      "READ ONLY",
    ],
    [`${queried}\nCOMMIT AND CHAIN;`, "ISOLATION LEVEL SERIALIZABLE"],
    ["SELECT 1;", "ISOLATION LEVEL SERIALIZABLE"],
  ] as const) {
    assert.deepEqual(
      last(`CREATE TABLE public.t (a integer);\n${before}`, `SET TRANSACTION ${modes}`),
      [],
      `${before} ${modes}`,
    );
  }
  assert.deepEqual(last("BEGIN;", "SET TRANSACTION SNAPSHOT '00000003-0000001B-1'"), []);
});

const constraints = `CREATE TABLE public.p (id integer PRIMARY KEY);
CREATE TABLE public.c (a integer CONSTRAINT fk REFERENCES public.p DEFERRABLE, b integer,
  CONSTRAINT positive CHECK (b > 0), CONSTRAINT u UNIQUE (b) INITIALLY DEFERRED);
CREATE FUNCTION public.f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE CONSTRAINT TRIGGER ct AFTER INSERT ON public.c DEFERRABLE FOR EACH ROW EXECUTE FUNCTION public.f();
CREATE CONSTRAINT TRIGGER it AFTER INSERT ON public.c FOR EACH ROW EXECUTE FUNCTION public.f();
CREATE TEMP TABLE tt (a integer CONSTRAINT positive UNIQUE DEFERRABLE);
CREATE DOMAIN public.d AS integer CONSTRAINT dc CHECK (VALUE > 0);
DECLARE EXTERNAL TABLE ext.e (a integer UNIQUE);`;

test("SET CONSTRAINTS resolves constraints and constraint triggers", () => {
  for (const sql of [
    "SET CONSTRAINTS ALL DEFERRED",
    "SET CONSTRAINTS fk, public.u, ct, ext.e_a_key DEFERRED",
    // The temporary schema is searched first. An external declaration cannot state
    // deferrability, so its constraints are not refused.
    "SET CONSTRAINTS positive DEFERRED",
    "SET CONSTRAINTS p_pkey, p_id_not_null, it, dc IMMEDIATE",
  ]) {
    assert.deepEqual(codes(`${constraints}\n${sql};`), [], sql);
  }
});

test("SET CONSTRAINTS refuses a missing or not deferrable constraint as PostgreSQL does", () => {
  for (const [sql, expected] of [
    [
      "SET CONSTRAINTS nothing IMMEDIATE",
      'UndeclaredConstraint: constraint "nothing" does not exist',
    ],
    [
      "SET CONSTRAINTS fk, nothing DEFERRED",
      'UndeclaredConstraint: constraint "nothing" does not exist',
    ],
    ["SET CONSTRAINTS nowhere.fk DEFERRED", 'UndeclaredNamespace: schema "nowhere" does not exist'],
    [
      "SET CONSTRAINTS public.positive DEFERRED",
      'WrongObjectKind: constraint "positive" is not deferrable',
    ],
    ["SET CONSTRAINTS p_pkey DEFERRED", 'WrongObjectKind: constraint "p_pkey" is not deferrable'],
    ["SET CONSTRAINTS it DEFERRED", 'WrongObjectKind: constraint "it" is not deferrable'],
    ["SET CONSTRAINTS dc DEFERRED", 'WrongObjectKind: constraint "dc" is not deferrable'],
  ] as const) {
    assert.deepEqual(last(constraints, sql), [expected], sql);
  }
});

test("the language service shows the refusals, and no constraint another document declares", () => {
  const messages = (source: string) =>
    languageService.analyze(source).diagnostics.map((item) => item.message);
  assert.deepEqual(messages(`BEGIN READ ONLY;\nCREATE TABLE public.u (a integer);`), [
    "cannot execute CREATE TABLE in a read-only transaction",
  ]);
  assert.deepEqual(messages("SET CONSTRAINTS elsewhere, t_pkey DEFERRED;"), []);
  assert.deepEqual(
    messages(
      "CREATE TABLE public.t (a integer CONSTRAINT k UNIQUE);\nALTER TABLE public.t DROP CONSTRAINT k;\nSET CONSTRAINTS k DEFERRED;",
    ),
    ['constraint "k" does not exist'],
  );
});
