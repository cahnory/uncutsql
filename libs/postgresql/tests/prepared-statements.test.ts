// `EXECUTE`, `DEALLOCATE` and `CREATE TABLE … AS EXECUTE` in replay and data flows (ADR 0075
// Decision 6, planner decisions E2 to E7 of PGS-04).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { combineDocuments } from "../src/documents.ts";
import { dialect } from "../src/index.ts";
import { scriptDiagnostics } from "../src/script-diagnostics.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (sql: string) => run(dialect.parse(sql));

type Failure = { diagnostics: readonly { code: string; message: string }[] };

const failures = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result)
    ? (result.failure as Failure).diagnostics.map(({ code, message }) => `${code}: ${message}`)
    : [];

const replay = (sql: string) => run(Effect.result(dialect.toDatabaseSchema(parse(sql))));
const diagnostics = (sql: string) => failures(replay(sql));
const model = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), JSON.stringify(failures(result)));
  return result.success;
};

const flows = (sql: string) => run(dialect.toDataFlow!(parse(sql)));

/** The flows from the statement at `from`, without their positions. */
const flowsFrom = (sql: string, from: number) =>
  flows(sql)
    .filter((flow) => flow.statement >= from)
    .map(({ statement: _, ...flow }) => flow);

const setup = "CREATE TABLE t (a integer PRIMARY KEY, b text); CREATE TABLE s (a integer, b text);";

test("EXECUTE has the flows of its statement written in place, the parameters opaque", () => {
  for (const [types, prepared] of [
    ["(integer, text)", "INSERT INTO t (a, b) VALUES ($1, $2)"],
    ["(integer, text)", "UPDATE t SET b = $2 WHERE a = $1"],
    ["(integer, text)", "DELETE FROM t WHERE a = $1 AND b = $2"],
    [
      "(integer, text)",
      "MERGE INTO t USING s ON t.a = s.a AND s.a = $1 WHEN MATCHED THEN UPDATE SET b = $2",
    ],
    ["(integer, text)", "SELECT a FROM t WHERE a = $1 AND b = $2"],
  ] as const) {
    const executed = `${setup} PREPARE p ${types} AS ${prepared}; EXECUTE p(1, 'x');`;
    assert.deepEqual(diagnostics(executed), [], prepared);
    // In a function body `$n` is opaque too; written in place, `$n` itself is refused.
    const found = flowsFrom(executed, 3);
    assert.equal(found.length > 0, true, prepared);
    assert.equal(JSON.stringify(found).includes('"Literal"'), false, prepared);
    const literal = prepared.replace("$1", "1").replace("$2", "'x'");
    const written = flowsFrom(`${setup} SELECT 1; ${literal};`, 3);
    assert.deepEqual(
      found.map((flow) => flow._tag),
      written.map((flow) => flow._tag),
      prepared,
    );
  }
});

test("an executed statement is read under the settings at the EXECUTE", () => {
  const found = flows(
    "CREATE TABLE t (a integer); CREATE SCHEMA o; CREATE TABLE o.t (a integer);" +
      " PREPARE p AS DELETE FROM t; SET search_path = o; EXECUTE p;",
  ).at(-1)!;
  assert.equal(found._tag, "DataFlow");
  assert.equal(found._tag === "DataFlow" && found.target?.schema, "o");
  assert.deepEqual(
    diagnostics(
      `${setup} PREPARE p AS DELETE FROM t; BEGIN; SET TRANSACTION READ ONLY; EXECUTE p; COMMIT;`,
    ).map((item) => item.split(":")[0]),
    ["ReadOnlyTransaction"],
  );
  assert.deepEqual(
    diagnostics(`${setup} PREPARE p AS DELETE FROM t; BEGIN; COMMIT; EXECUTE p;`).map(
      (item) => item.split(":")[0],
    ),
    ["StatementAfterCommit"],
  );
});

test("a set_config query and a volatile argument take effect at the EXECUTE", () => {
  assert.deepEqual(
    diagnostics(
      "CREATE SCHEMA o; PREPARE p AS SELECT set_config('search_path', 'o', false);" +
        " CREATE TABLE before (a integer); EXECUTE p; CREATE TABLE after (a integer);" +
        " DROP TABLE public.before, o.after;",
    ),
    [],
  );
  const volatile =
    `${setup} CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1';` +
    " PREPARE p (integer) AS SELECT $1 AS x;";
  for (const sql of ["EXECUTE p(f());", "CREATE TABLE r AS EXECUTE p(f()) WITH NO DATA;"]) {
    const last = flows(`${volatile} ${sql}`).at(-1)!;
    assert.equal(last._tag === "DataFlow" && last.sideWrites, "every table", sql);
  }
});

test("names: duplicates, missing ones, and each document its own", () => {
  assert.deepEqual(diagnostics("PREPARE p AS SELECT 1; PREPARE p AS SELECT 2;"), [
    'DuplicatePreparedStatement: PREPARE p: prepared statement "p" already exists',
  ]);
  for (const [sql, label] of [
    ["EXECUTE p;", "EXECUTE"],
    ["DEALLOCATE p;", "DEALLOCATE"],
    ["CREATE TABLE r AS EXECUTE p;", "EXECUTE"],
    ["PREPARE p AS SELECT 1; DEALLOCATE p; EXECUTE p;", "EXECUTE"],
    ["PREPARE p AS SELECT 1; DEALLOCATE ALL; EXECUTE p;", "EXECUTE"],
  ] as const) {
    assert.deepEqual(
      diagnostics(sql),
      [`UndeclaredPreparedStatement: ${label} p: prepared statement "p" does not exist`],
      sql,
    );
  }
  assert.deepEqual(diagnostics("DEALLOCATE ALL; PREPARE p AS SELECT 1; EXECUTE p;"), []);
  const two = combineDocuments([parse("PREPARE p AS SELECT 1;"), parse("EXECUTE p;")]);
  assert.deepEqual(failures(run(Effect.result(dialect.toDatabaseSchema(two)))), [
    'UndeclaredPreparedStatement: EXECUTE p: prepared statement "p" does not exist',
  ]);
  const last = flows("PREPARE p AS SELECT 1; DEALLOCATE p;").at(-1)!;
  assert.deepEqual(last._tag === "StructureFlow" && last.steps, []);
});

test("PREPARE and DEALLOCATE survive rollbacks", () => {
  assert.deepEqual(diagnostics("BEGIN; PREPARE p AS SELECT 1; ROLLBACK; EXECUTE p;"), []);
  assert.deepEqual(
    diagnostics(
      "PREPARE p AS SELECT 1; BEGIN; SAVEPOINT a; DEALLOCATE p; ROLLBACK TO a; EXECUTE p; COMMIT;",
    ),
    ['UndeclaredPreparedStatement: EXECUTE p: prepared statement "p" does not exist'],
  );
});

test("arguments are checked as PostgreSQL checks them", () => {
  const prepared = `${setup} CREATE TYPE mood AS ENUM ('a'); PREPARE p (integer, varchar(3)) AS SELECT $1 AS x, $2 AS y;`;
  const refusal = (args: string) => diagnostics(`${prepared} EXECUTE p${args};`);
  assert.deepEqual(refusal("(1, 'longer')"), []);
  assert.deepEqual(refusal("(1.5, 2)"), []);
  assert.deepEqual(refusal("(NULL, 'a'::mood)"), []);
  for (const [args, message] of [
    ["", 'wrong number of parameters for prepared statement "p"'],
    ["(1)", 'wrong number of parameters for prepared statement "p"'],
    ["(true, 'x')", "parameter $1 of type boolean cannot be coerced to the expected type integer"],
    ["($1, 'x')", "there is no parameter $1"],
    ["((SELECT 1), 'x')", "cannot use subquery in EXECUTE parameter"],
    ["(a, 'x')", 'column "a" does not exist'],
    ["(count(*), 'x')", "aggregate functions are not allowed in EXECUTE parameters"],
    ["(rank() OVER (), 'x')", "window functions are not allowed in EXECUTE parameters"],
    [
      "(generate_series(1, 2), 'x')",
      "set-returning functions are not allowed in EXECUTE parameters",
    ],
  ] as const) {
    assert.deepEqual(refusal(args), [`IncompatibleChange: EXECUTE p: ${message}`], args);
  }
  // Undeclared parameters count, and take any argument.
  assert.deepEqual(diagnostics("PREPARE q AS SELECT $2 = 1; EXECUTE q(true, 2);"), []);
  assert.equal(diagnostics("PREPARE q AS SELECT $2 = 1; EXECUTE q(1);").length, 1);
});

test("the result of a prepared statement is fixed at its PREPARE", () => {
  const changed = ["IncompatibleChange: EXECUTE p: cached plan must not change result type"];
  for (const prepared of [
    "SELECT * FROM t",
    "DELETE FROM t RETURNING *",
    "UPDATE t SET b = 'x' RETURNING t.*",
  ]) {
    assert.deepEqual(diagnostics(`${setup} PREPARE p AS ${prepared}; EXECUTE p;`), [], prepared);
    assert.deepEqual(
      diagnostics(`${setup} PREPARE p AS ${prepared}; ALTER TABLE t ADD COLUMN c int; EXECUTE p;`),
      changed,
      prepared,
    );
  }
  assert.deepEqual(
    diagnostics(
      `${setup} PREPARE p AS SELECT a FROM t; ALTER TABLE t ADD COLUMN c int; EXECUTE p;`,
    ),
    [],
  );
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE t (a integer); CREATE SCHEMA o; CREATE TABLE o.t (a text); SET search_path = o;" +
        " PREPARE p AS SELECT a FROM t; SET search_path = public; EXECUTE p;",
    ),
    changed,
  );
});

test("CREATE TABLE … AS EXECUTE creates the table of the prepared query", () => {
  const source = `${setup} PREPARE p (integer) AS SELECT a, b, $1 AS c FROM t WHERE a > $1;`;
  const created = model(`${source} CREATE TABLE r AS EXECUTE p(1);`).tables.find(
    (table) => table.name === "r",
  )!;
  assert.deepEqual(
    created.columns.map((column) => [
      column.name,
      (column.dataType as unknown as { name: string }).name,
    ]),
    [
      ["a", "integer"],
      ["b", "text"],
      ["c", "integer"],
    ],
  );
  const tags = flows(`${source} CREATE TABLE r AS EXECUTE p(1);`)
    .slice(-2)
    .map((flow) => flow._tag);
  assert.deepEqual(tags, ["StructureFlow", "DataFlow"]);
  assert.deepEqual(
    diagnostics(`${setup} PREPARE p AS DELETE FROM t; CREATE TABLE r AS EXECUTE p;`),
    ["WrongObjectKind: EXECUTE p: prepared statement is not a SELECT"],
  );
  assert.deepEqual(diagnostics(`${source} CREATE TABLE r AS EXECUTE p;`), [
    'IncompatibleChange: EXECUTE p: wrong number of parameters for prepared statement "p"',
  ]);
});

test("replayAfter reads the setup's prepared statements in one document with the probe's", () => {
  const after = dialect.replayAfter!(parse(`${setup} PREPARE p AS DELETE FROM t;`));
  assert.deepEqual(failures(run(Effect.result(after(parse("EXECUTE p;"))))), [
    'UndeclaredPreparedStatement: EXECUTE p: prepared statement "p" does not exist',
  ]);
  const found = run(after(parse("PREPARE q AS DELETE FROM t; EXECUTE q;"))).at(-1)!;
  assert.equal(found._tag, "DataFlow");
});

test("the editor shows a missing prepared statement, which no other document declares", () => {
  const shown = (sql: string) =>
    [...scriptDiagnostics(parse(sql)).shown.values()].flat().map(({ code }) => code);
  assert.deepEqual(shown("EXECUTE p;"), ["UndeclaredPreparedStatement"]);
  // The table of an executed statement may be declared elsewhere, as when written in place.
  assert.deepEqual(shown("PREPARE p AS DELETE FROM elsewhere; EXECUTE p;"), []);
});
