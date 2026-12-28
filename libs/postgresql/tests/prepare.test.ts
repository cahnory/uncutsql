// `PREPARE`, positional parameters in replay, and the refusals of typed subscripts and field
// selection (ADR 0057 Settled question 2, PGE-04-3). The syntax of `EXECUTE` and `DEALLOCATE` (ADR
// 0075 Decision 6, PGS-04-2); their replay is in `prepared-statements.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, query, schema } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { analyseQuery } from "../src/model/query-result-types.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf, resultLabels, structure } from "./fixtures/query-result-cases.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const documentCodec = document(schema, trivia);

const roundTrip = (sql: string, expected = sql) => {
  const value = run(documentCodec.decode(sql));
  const printed = run(documentCodec.encode(value)).trim().replace(/;$/, "");
  assert.equal(printed, expected);
  assert.deepEqual(run(documentCodec.decode(printed)), value);
  return value[0]!;
};

const replay = (sql: string) =>
  run(Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))));

const diagnostics = (sql: string) => {
  const result = replay(sql);
  return Result.isFailure(result)
    ? (
        result.failure as { diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => `${code}: ${message}`)
    : [];
};

const setup = "CREATE TABLE t (a integer, b integer[]);";

test("PREPARE parses every preparable statement and prints it canonically", () => {
  const prepared = roundTrip("PREPARE p (INTEGER, TEXT) AS SELECT $1 AS x WHERE $2 = 'a'");
  assert.equal(prepared._tag, "Prepare");
  roundTrip("PREPARE p AS SELECT 1");
  roundTrip("PREPARE p (INTEGER[]) AS SELECT $1[1] AS x");
  roundTrip("PREPARE p (INTEGER) AS VALUES ($1)");
  roundTrip("PREPARE p (INTEGER) AS INSERT INTO t (a) VALUES ($1)");
  roundTrip("PREPARE p (INTEGER) AS UPDATE t SET a = $1");
  roundTrip("PREPARE p (INTEGER) AS DELETE FROM t WHERE a = $1");
  roundTrip("PREPARE p (INTEGER) AS WITH c AS (SELECT $1 AS n) SELECT n FROM c");
  roundTrip("PREPARE p (INTEGER) AS WITH c AS (SELECT $1 AS n) INSERT INTO t (a) SELECT n FROM c");
  roundTrip(
    "PREPARE p (INTEGER) AS MERGE INTO t USING (SELECT $1 AS a) AS s ON t.a = s.a WHEN MATCHED THEN DELETE",
  );
  const failure = run(Effect.result(documentCodec.decode("PREPARE p () AS SELECT 1")));
  assert.ok(Result.isFailure(failure));
  assert.ok(
    Result.isFailure(run(Effect.result(documentCodec.decode("PREPARE p AS CREATE TABLE x ()")))),
  );
});

test("PREPARE checks the names of its statement and changes nothing", () => {
  const without = replay(setup);
  const withPrepare = replay(`${setup} PREPARE p (INTEGER) AS SELECT a FROM t WHERE a = $1;`);
  assert.ok(Result.isSuccess(without) && Result.isSuccess(withPrepare));
  assert.deepEqual(withPrepare.success, without.success);
  assert.deepEqual(
    diagnostics(`${setup} PREPARE p AS SELECT a FROM missing;`).map((item) => item.split(":")[0]),
    ["UndeclaredTable"],
  );
  assert.deepEqual(
    diagnostics(`${setup} PREPARE p (INTEGER) AS UPDATE t SET zz = $1;`).map(
      (item) => item.split(":")[0],
    ),
    ["UndeclaredColumn"],
  );
  assert.deepEqual(
    diagnostics(`${setup} PREPARE p (INTEGER) AS INSERT INTO t (a) VALUES ($1);`),
    [],
  );
});

test("PREPARE has no data flow of its own", () => {
  const flows = (sql: string) =>
    run(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));
  const prepared = flows(`${setup} PREPARE p (INTEGER) AS DELETE FROM t WHERE a = $1;`);
  // One flow per statement, and the prepared one is structural with no step: it runs nothing.
  assert.equal(prepared.length, flows(setup).length + 1);
  const last = prepared.at(-1)!;
  assert.equal(last._tag, "StructureFlow");
  assert.deepEqual(last._tag === "StructureFlow" ? last.steps : undefined, []);
});

test("$n is refused outside a function body and PREPARE", () => {
  const no = (n: number) => [`IncompatibleChange: there is no parameter $${n}`];
  assert.deepEqual(diagnostics(`${setup} SELECT $1;`), no(1));
  assert.deepEqual(diagnostics(`${setup} CREATE VIEW v AS SELECT $2 AS x;`), no(2));
  assert.deepEqual(diagnostics("CREATE TABLE d (a integer DEFAULT $1);"), no(1));
  assert.deepEqual(diagnostics(`${setup} INSERT INTO t (a) VALUES ($1);`), no(1));
  assert.deepEqual(
    diagnostics("CREATE FUNCTION f(integer DEFAULT $1) RETURNS integer LANGUAGE sql RETURN 1;"),
    no(1),
  );
});

test("$n in a SQL-standard function body is the n-th parameter", () => {
  assert.deepEqual(
    diagnostics("CREATE FUNCTION f(INTEGER) RETURNS integer LANGUAGE sql RETURN $1;"),
    [],
  );
  assert.deepEqual(
    diagnostics(
      "CREATE FUNCTION f(a integer, OUT b integer, integer) RETURNS integer LANGUAGE sql RETURN $2 + a;",
    ),
    [],
  );
  assert.deepEqual(
    diagnostics("CREATE FUNCTION f(INTEGER) RETURNS integer LANGUAGE sql RETURN $2;"),
    ["IncompatibleChange: Function public.f: there is no parameter $2"],
  );
  assert.deepEqual(
    diagnostics("CREATE FUNCTION f(INTEGER) RETURNS integer LANGUAGE sql RETURN $0;"),
    ["IncompatibleChange: Function public.f: there is no parameter $0"],
  );
  const model = replay("CREATE FUNCTION f(INTEGER[]) RETURNS integer LANGUAGE sql RETURN $1[1];");
  assert.ok(Result.isSuccess(model));
  const definition = model.success.functions?.[0]?.definition as
    | { returnBodyType?: { name: string } }
    | undefined;
  assert.equal(definition?.returnBodyType?.name, "integer");
});

test("typing: parameters, subscripts and field selection", () => {
  const model = modelOf(structure);
  const typed = (sql: string, parameters?: Parameters<typeof analyseQuery>[2]) =>
    analyseQuery(run(document(query).decode(sql)), model, parameters);
  const labels = (sql: string, parameters?: Parameters<typeof analyseQuery>[2]) =>
    typed(sql, parameters).columns?.map(({ name, type }) =>
      type === "untyped" ? `${name}:untyped` : `${name}:${type.name}${type.dimensions ? "[]" : ""}`,
    );
  const integer = { name: "integer" } as const;
  assert.deepEqual(labels("SELECT $1 AS x", [integer]), ["x:integer"]);
  assert.deepEqual(labels("SELECT $2 AS x", [integer]), ["x:untyped"]);
  assert.deepEqual(labels("SELECT $1[1] AS x", [{ ...integer, dimensions: 1 }]), ["x:integer"]);
  assert.deepEqual(labels("SELECT $1[1:2] AS x", [{ ...integer, dimensions: 1 }]), ["x:integer[]"]);
  assert.deepEqual(labels("SELECT ($1)[0] AS x", [{ name: "point" }]), ["x:double precision"]);
  assert.deepEqual(labels("SELECT $1[1] AS x"), ["x:untyped"]);
  assert.deepEqual(resultLabels("SELECT (ia)[1], ia[1:2] FROM s", model), [
    "ia:integer",
    "ia:integer[]",
  ]);
  // A subscript or a field of a type that has none is PostgreSQL's refusal.
  assert.deepEqual(typed("SELECT n[1] FROM sp").problems, [
    {
      code: "IncompatibleChange",
      message: "cannot subscript type integer because it does not support subscripting",
    },
  ]);
  assert.deepEqual(typed("SELECT (p).z FROM sp").problems, [
    { code: "UndeclaredColumn", message: 'column "z" not found in data type pair' },
  ]);
  assert.deepEqual(typed("SELECT (p).x, ia[1] FROM sp, s").problems, []);
});

test("typing problems are reported where the query is typed", () => {
  assert.deepEqual(diagnostics(`${structure} CREATE TABLE r AS SELECT n[1] AS x FROM sp;`), [
    "IncompatibleChange: CREATE TABLE public.r AS cannot subscript type integer because it does not support subscripting",
  ]);
});

test("EXECUTE and DEALLOCATE parse and print canonically", () => {
  for (const [sql, printed = sql] of [
    ["EXECUTE st_q0"],
    ["EXECUTE st_q2 (1, 'x')", "EXECUTE st_q2(1, 'x')"],
    ["DEALLOCATE st_q0"],
    ["DEALLOCATE PREPARE st_q0", "DEALLOCATE st_q0"],
    ["DEALLOCATE ALL"],
    ["DEALLOCATE PREPARE ALL", "DEALLOCATE ALL"],
    ['DEALLOCATE "all"'],
    ["DEALLOCATE prepare"],
    ["DEALLOCATE PREPARE prepare", "DEALLOCATE prepare"],
  ] as const) {
    roundTrip(sql, printed);
  }
  assert.equal(roundTrip('DEALLOCATE "all"')._tag, "Deallocate");
  assert.equal(roundTrip("DEALLOCATE ALL")._tag, "DeallocateAll");
  for (const sql of ["EXECUTE q ()", "EXECUTE", "DEALLOCATE", "DEALLOCATE PREPARE select"]) {
    assert.ok(Result.isFailure(run(Effect.result(documentCodec.decode(sql)))), sql);
  }
  assert.deepEqual(
    run(documentCodec.decode("EXECUTE q; DEALLOCATE q; DEALLOCATE ALL")).map(commandTag),
    ["EXECUTE", "DEALLOCATE", "DEALLOCATE ALL"],
  );
});
