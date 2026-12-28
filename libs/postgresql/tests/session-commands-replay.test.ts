// Replay of DISCARD, LOAD, LISTEN, NOTIFY and UNLISTEN (ADR 0075 Decision 11, planner decisions M4,
// M8 and M9 of PGS-06). Compared with PostgreSQL in `native/session-commands.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DiffDiagnostic, StatementFlow } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const run = (sql: string) =>
  Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql), "after")));
const flows = (sql: string): readonly StatementFlow[] =>
  Effect.runSync(dialect.toDataFlow!(parse(sql)));

const model = (sql: string) => {
  const result = run(sql);
  if (Result.isFailure(result)) {
    assert.fail(`${sql}: ${JSON.stringify(result.failure, null, 2)}`);
  }
  return result.success;
};

const diagnostics = (sql: string): readonly string[] => {
  const result = run(sql);
  return Result.isSuccess(result)
    ? []
    : (result.failure as unknown as { diagnostics: readonly DiffDiagnostic[] }).diagnostics
        .filter(({ code }) => code !== "StatementAfterCommit")
        .map(({ code, message }) => `${code}: ${message}`);
};

const codes = (sql: string) => diagnostics(sql).map((item) => item.split(":")[0]);

const table = "CREATE TABLE t (a integer)";
const temporary = "CREATE TEMPORARY TABLE u (a integer)";

test("LOAD, the notifications, DISCARD PLANS and SEQUENCES change nothing", () => {
  const sql = "LOAD 'auto_explain'; LISTEN c; NOTIFY c, 'p'; UNLISTEN *; DISCARD PLANS";
  assert.deepEqual(model(`${table}; ${sql}; DISCARD SEQUENCES;`), model(`${table};`));
  assert.deepEqual(
    flows(`${sql}; DISCARD SEQUENCES;`).map((flow) => [flow._tag, "steps" in flow && flow.steps]),
    Array.from({ length: 6 }, () => ["StructureFlow", []]),
  );
});

test("DISCARD ALL removes prepared statements, cursors and temporary objects", () => {
  for (const [before, after, code] of [
    ["PREPARE p AS SELECT 1", "EXECUTE p", "UndeclaredPreparedStatement"],
    [`${table}; DECLARE c CURSOR WITH HOLD FOR SELECT a FROM t`, "FETCH c", "UndeclaredCursor"],
    [temporary, "INSERT INTO u VALUES (1)", "UndeclaredTable"],
    ["CREATE TEMPORARY SEQUENCE q", "DROP SEQUENCE q", "UndeclaredSequence"],
    ["CREATE TEMPORARY VIEW v AS SELECT 1 AS a", "DROP VIEW v", "UndeclaredView"],
  ]) {
    assert.deepEqual(codes(`${before}; ${after};`), [], after);
    assert.deepEqual(codes(`${before}; DISCARD ALL; ${after};`), [code], after);
  }
  // The names are free again.
  model(`PREPARE p AS SELECT 1; ${temporary}; DISCARD ALL; PREPARE p AS SELECT 2; ${temporary};`);
});

test("DISCARD ALL gives every setting its start value and resets the role", () => {
  const schemas = "CREATE SCHEMA s; CREATE ROLE r";
  model(`${schemas}; SET search_path = s; DISCARD ALL; ${table}; INSERT INTO public.t VALUES (1);`);
  const [created] = model(`${schemas}; SET ROLE r; DISCARD ALL; ${table};`).tables;
  assert.deepEqual(created, model(`${table};`).tables[0]);
  assert.deepEqual(
    model(`${schemas}; SET SESSION AUTHORIZATION r; DISCARD ALL; ${table};`).tables,
    model(`${table};`).tables,
  );
  model(`${table}; SET default_transaction_read_only = on; DISCARD ALL; INSERT INTO t VALUES (1);`);
});

test("DISCARD ALL in a transaction block is refused and changes no session state", () => {
  assert.deepEqual(
    diagnostics(`CREATE SCHEMA s; PREPARE p AS SELECT 1; ${temporary};
      DECLARE c CURSOR WITH HOLD FOR SELECT 1; SET search_path = s; SET default_transaction_read_only = on;
      BEGIN READ WRITE; DISCARD ALL; EXECUTE p; FETCH c; INSERT INTO u VALUES (1);
      CREATE TABLE t (a integer); INSERT INTO s.t VALUES (1); COMMIT;
      INSERT INTO s.t VALUES (2);`),
    [
      "InTransactionBlock: DISCARD ALL cannot run inside a transaction block",
      "ReadOnlyTransaction: cannot execute INSERT in a read-only transaction",
    ],
  );
});

test("DISCARD TEMP drops the temporary objects, and a rollback brings them back", () => {
  const insert = "INSERT INTO u VALUES (1)";
  assert.deepEqual(codes(`${temporary}; DISCARD TEMP; ${insert};`), ["UndeclaredTable"]);
  model(`${temporary}; BEGIN; DISCARD TEMP; ROLLBACK; ${insert};`);
  model(`${temporary}; BEGIN; SAVEPOINT s; DISCARD TEMP; ROLLBACK TO s; ${insert}; COMMIT;`);
  // It keeps the rest of the session.
  model(`PREPARE p AS SELECT 1; DECLARE c CURSOR WITH HOLD FOR SELECT 1; DISCARD TEMP;
    EXECUTE p; FETCH c;`);
  const [, discard] = flows(`${temporary}; DISCARD TEMP;`);
  assert.deepEqual(discard?._tag === "StructureFlow" && discard.steps, [
    { _tag: "TableDropped", table: { name: "u", schema: "pg_temp" } },
  ]);
});

test("PREPARE TRANSACTION after a notification statement is refused", () => {
  const refusal =
    "IncompatibleChange: cannot PREPARE a transaction that has executed LISTEN, UNLISTEN, or NOTIFY";
  for (const notification of ["LISTEN c", "NOTIFY c"]) {
    assert.deepEqual(diagnostics(`BEGIN; ${notification}; PREPARE TRANSACTION 'g';`), [refusal]);
  }
  assert.deepEqual(
    diagnostics("BEGIN; SAVEPOINT s; NOTIFY c; RELEASE s; PREPARE TRANSACTION 'g';"),
    [refusal],
  );
  model("BEGIN; SAVEPOINT s; NOTIFY c; ROLLBACK TO s; PREPARE TRANSACTION 'g';");
  model("NOTIFY c; BEGIN; PREPARE TRANSACTION 'g';");
  model("BEGIN; NOTIFY c; COMMIT AND CHAIN; PREPARE TRANSACTION 'g';");
  assert.match(
    diagnostics(`BEGIN; ${temporary}; NOTIFY c; PREPARE TRANSACTION 'g';`)[0]!,
    /temporary objects/u,
  );
});

test("UNLISTEN stops PREPARE TRANSACTION only after a LISTEN that was not rolled back", () => {
  const prepare = (script: string) => diagnostics(`${script}; PREPARE TRANSACTION 'g';`);
  for (const script of [
    "BEGIN; UNLISTEN c",
    "BEGIN; UNLISTEN *",
    "BEGIN; LISTEN c; ROLLBACK; BEGIN; UNLISTEN c",
    "BEGIN; SAVEPOINT s; LISTEN c; ROLLBACK TO s; UNLISTEN c",
  ]) {
    assert.deepEqual(prepare(script), [], script);
  }
  for (const script of [
    "LISTEN c; BEGIN; UNLISTEN c",
    "BEGIN; LISTEN c; COMMIT; BEGIN; UNLISTEN other",
    "LISTEN c; UNLISTEN *; BEGIN; UNLISTEN c",
    "LISTEN c; DISCARD ALL; BEGIN; UNLISTEN c",
  ]) {
    assert.deepEqual(
      prepare(script),
      [
        "IncompatibleChange: cannot PREPARE a transaction that has executed LISTEN, UNLISTEN, or NOTIFY",
      ],
      script,
    );
  }
});

test("DISCARD TEMP stops PREPARE TRANSACTION only when it drops something", () => {
  const prepare = "BEGIN; DISCARD TEMP; PREPARE TRANSACTION 'g'";
  assert.match(diagnostics(`${temporary}; ${prepare};`)[0]!, /temporary objects/u);
  model(`${prepare};`);
});

test("a NOTIFY payload has fewer than 8000 bytes", () => {
  const notify = (payload: string) => diagnostics(`NOTIFY c, '${payload}';`);
  assert.deepEqual(notify("x".repeat(7999)), []);
  for (const payload of ["x".repeat(8000), "é".repeat(4000)]) {
    assert.deepEqual(notify(payload), ["IncompatibleChange: payload string too long"]);
  }
});

test("the language service forgets the temporary tables of the document", () => {
  const declared = (discard: string) =>
    languageService
      .analyze(
        `${table}; CREATE TEMPORARY TABLE t (a integer); ${discard} ALTER TABLE t ADD COLUMN b integer;`,
      )
      .declarations.map((item) => item.key);
  for (const discard of ["DISCARD TEMP;", "DISCARD ALL;"]) {
    assert.ok(declared(discard).length > declared("").length, discard);
  }
});
