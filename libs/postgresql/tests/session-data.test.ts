// Session, data and temporary-table statements of static replay, and the normal form (ADR 0036,
// S5-6).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { diffStructures, SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

const replay = (text: string) => Effect.flatMap(dialect.parse(text), dialect.toDatabaseSchema);

const model = (text: string): DatabaseSchema => Effect.runSync(replay(text));

const diagnostics = (text: string): readonly DiffDiagnostic[] => {
  const error = Effect.runSync(Effect.flip(replay(text)));
  assert.ok(error instanceof SchemaDiffError, String(error));
  return error.diagnostics;
};

const codes = (text: string) =>
  diagnostics(text).map(({ code, statement }) => `${code}@${statement}`);

const changes = (a: string, b: string) =>
  Effect.runSync(diffStructures(dialect, model(a), model(b))).changes.length;

const table = 'CREATE TABLE public.t (a integer, "my note" text);';

const guarded = `BEGIN;
LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.t contains data', 1 FROM public.t LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'x', 1 FROM public.t WHERE "my note" IS NOT NULL LIMIT 1;
DROP TABLE pg_temp."__uncutsql_drop_guard";
COMMIT;`;

test("a drop guard replays and leaves no trace", () => {
  assert.deepEqual(model(`${table}\n${guarded}`), model(table));
});

test("session, data and temporary statements format and read back", () => {
  const text = `${table}\n${guarded}\nCREATE TEMP TABLE x (a integer) ON COMMIT DROP;`;
  const ast = Effect.runSync(dialect.parse(text));
  const formatted = Effect.runSync(dialect.format(ast));
  assert.match(formatted, /^CREATE TEMP TABLE x/m);
  assert.deepEqual(Effect.runSync(dialect.parse(formatted)), ast);
});

test("a temporary table lasts until its DROP, its COMMIT or the end of the script", () => {
  const temporary = "CREATE TEMPORARY TABLE x (a integer)";
  const read = "INSERT INTO x (a) SELECT a FROM pg_temp.x";
  // The read resolves: the only diagnostic is the data statement outside the envelope.
  assert.deepEqual(codes(`BEGIN; ${temporary}; COMMIT; ${read};`), ["DataStatementAfterCommit@3"]);
  assert.deepEqual(model(`${temporary}; COMMIT; ${read};`), model(""));
  assert.deepEqual(codes(`${temporary} ON COMMIT DROP; COMMIT; ${read};`), [
    "UndeclaredTable@2",
    "UndeclaredTable@2",
  ]);
  assert.deepEqual(codes(`${temporary}; DROP TABLE x; DROP TABLE pg_temp.x;`), [
    "UndeclaredTable@2",
  ]);
  assert.deepEqual(codes(`${temporary}; ${temporary};`), ["RelationNameCollision@1"]);
});

test("pg_temp is searched before public", () => {
  const permanent = "CREATE TABLE x (b integer);";
  const result = model(
    `${permanent} CREATE TEMP TABLE x (a integer); INSERT INTO x (a) SELECT b FROM public.x; DROP TABLE x;`,
  );
  assert.deepEqual(result, model(permanent));
});

test("data statements resolve their names at the statement", () => {
  assert.deepEqual(codes(`LOCK TABLE t IN ACCESS EXCLUSIVE MODE; ${table}`), ["UndeclaredTable@0"]);
  assert.deepEqual(codes(`${table} INSERT INTO t (missing) SELECT a FROM t;`), [
    "UndeclaredColumn@1",
  ]);
  assert.deepEqual(codes(`${table} INSERT INTO t SELECT 1 FROM t WHERE missing IS NULL;`), [
    "UndeclaredColumn@1",
  ]);
  assert.deepEqual(codes(`${table} INSERT INTO t SELECT u.a FROM t;`), ["UndeclaredColumn@1"]);
  assert.deepEqual(codes(`${table} INSERT INTO t SELECT 1 FROM gone;`), ["UndeclaredTable@1"]);
  model(`${table} CREATE VIEW v AS SELECT a FROM t;
    INSERT INTO t (a) SELECT v.a AS n FROM v WHERE ctid IS NOT NULL ORDER BY n;
    INSERT INTO t (a) WITH c AS (SELECT a FROM t) SELECT c.a FROM c;
    LOCK TABLE v IN ACCESS EXCLUSIVE MODE;`);
});

test("other statements on temporary tables and other session statements are not supported", () => {
  assert.deepEqual(codes("CREATE TEMP TABLE x (a integer); ALTER TABLE x ADD COLUMN b integer;"), [
    "UnsupportedTemporaryTable@1",
  ]);
  assert.deepEqual(codes("CREATE TEMP TABLE public.x (a integer);"), ["InvalidTemporaryTable@0"]);
  for (const text of ["SAVEPOINT s", "ROLLBACK", "SET search_path = public"]) {
    assert.match(
      String(Effect.runSync(Effect.flip(dialect.parse(text)))),
      /is not supported yet/,
      text,
    );
  }
});

test("the normal form folds constraint forms, derived names and order", () => {
  const written = `CREATE TABLE p (id integer PRIMARY KEY, code text UNIQUE CHECK (code <> ''));
    CREATE TABLE c (p integer REFERENCES p, q integer NULL);`;
  const generated = `CREATE TABLE p (id integer NOT NULL, code text,
      CONSTRAINT p_code_check CHECK (code <> ''), CONSTRAINT p_code_key UNIQUE (code),
      CONSTRAINT p_pkey PRIMARY KEY (id));
    CREATE TABLE c (p integer, q integer);
    ALTER TABLE c ADD CONSTRAINT c_p_fkey FOREIGN KEY (p) REFERENCES p (id);`;
  assert.equal(changes(written, generated), 0);
  for (const other of [
    generated.replace("c_p_fkey", "other"),
    generated.replace("id integer NOT NULL", "id integer CONSTRAINT other NOT NULL"),
    generated.replace("(id));", "(id) DEFERRABLE);"),
    generated.replace("q integer)", "q integer NOT NULL)"),
    generated.replace("code <> ''", "code <> 'x'"),
  ]) {
    assert.notEqual(changes(written, other), 0, other);
  }
});
