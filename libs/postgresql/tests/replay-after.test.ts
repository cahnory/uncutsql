// ADR 0061 Decision 16: `replayAfter(setup)(probe)` is the combined replay of `[setup, probe]`,
// with the setup walked once.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { replayAfter } from "../src/database.ts";
import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

/** The combined replay as the contract states it: its flows, or its failure. */
const combined = (setup: string, probe: string) => {
  const statements = dialect.combineSchemas!([parse(setup), parse(probe)]);
  return Effect.runSync(
    Effect.result(
      Effect.andThen(
        dialect.toDatabaseSchema(statements, "after", { onDataStatement: () => {} }),
        dialect.toDataFlow!(statements),
      ),
    ),
  );
};

/** `replayAfter` over `probes`, each compared with the combined replay; the walks it made. */
const compare = (setup: string, ...probes: string[]) => {
  const walks: string[] = [];
  const after = replayAfter(parse(setup), (walk) => walks.push(walk));
  const results = probes.map((probe) => {
    const result = Effect.runSync(Effect.result(after(parse(probe))));
    assert.deepStrictEqual(result, combined(setup, probe), probe);
    return result;
  });
  return { results, walks };
};

const failure = (result: Result.Result<unknown, unknown>) => {
  assert.ok(Result.isFailure(result));
  return (result.failure as { readonly diagnostics: readonly { readonly document?: number }[] })
    .diagnostics;
};

test("a probe with data statements has the flows of both documents", () => {
  const { results, walks } = compare(
    "CREATE TABLE t (a integer, b text);\nINSERT INTO t VALUES (1, 'x');",
    "UPDATE t SET b = 'y' WHERE a = 1;\nDELETE FROM t WHERE a = 2;",
  );
  assert.deepStrictEqual(walks, ["setup"]);
  const [result] = results;
  assert.ok(result !== undefined && Result.isSuccess(result));
  assert.deepStrictEqual([...new Set(result.success.map((flow) => flow.document))].sort(), [0, 1]);
});

test("a failing probe reports in document 1", () => {
  const { results, walks } = compare("CREATE TABLE t (a integer);", "ALTER TABLE t DROP COLUMN z;");
  assert.deepStrictEqual(walks, ["setup"]);
  assert.ok(failure(results[0]!).every((item) => item.document === 1));
});

test("an end-of-document check sees the probe: a view reading an undeclared table", () => {
  const { results, walks } = compare(
    "CREATE TABLE t (a integer);",
    "CREATE VIEW v AS SELECT a FROM missing;",
  );
  assert.deepStrictEqual(walks, ["setup"]);
  assert.ok(failure(results[0]!).some((item) => item.document === 1));
});

test("a failing setup replays the combined document", () => {
  const { results, walks } = compare(
    "CREATE TABLE t (a integer);\nALTER TABLE missing ADD COLUMN b integer;",
    "CREATE TABLE u (a integer);",
    "SELECT 1;",
  );
  assert.deepStrictEqual(walks, ["setup", "combined", "combined"]);
  assert.ok(failure(results[0]!).some((item) => item.document === 0));
});

test("probes are isolated: two probes create the same table", () => {
  const { results, walks } = compare(
    "CREATE TABLE t (a integer);",
    "CREATE TABLE u (a integer);",
    "CREATE TABLE u (a integer);",
    "INSERT INTO u VALUES (1);",
  );
  assert.deepStrictEqual(walks, ["setup"]);
  assert.ok(Result.isSuccess(results[0]!) && Result.isSuccess(results[1]!));
  assert.ok(Result.isFailure(results[2]!));
});

test("a setup that calls a function only the probe declares replays the combined document", () => {
  const setup =
    "CREATE FUNCTION f(x integer) RETURNS integer LANGUAGE sql IMMUTABLE RETURN x;\nCREATE TABLE t (a integer CHECK (f(a) > 0));";
  const { walks } = compare(
    setup,
    "CREATE FUNCTION f(x text) RETURNS integer LANGUAGE sql IMMUTABLE RETURN 1;",
    "CREATE FUNCTION g(x text) RETURNS integer LANGUAGE sql IMMUTABLE RETURN 1;",
  );
  assert.deepStrictEqual(walks, ["setup", "combined"]);
});

test("a serial sequence name the probe declares replays the combined document", () => {
  const { results, walks } = compare("CREATE TABLE t (id serial);", "CREATE SEQUENCE t_id_seq;");
  assert.deepStrictEqual(walks, ["setup", "combined"]);
  assert.ok(failure(results[0]!).some((item) => item.document === 0));
});

test("a probe with BEGIN … COMMIT", () => {
  const { results, walks } = compare(
    "CREATE TABLE t (a integer);",
    "BEGIN;\nINSERT INTO t VALUES (1);\nCOMMIT;",
    "BEGIN;\nCOMMIT;\nINSERT INTO t VALUES (2);",
  );
  assert.deepStrictEqual(walks, ["setup"]);
  assert.ok(Result.isSuccess(results[0]!));
  assert.ok(Result.isFailure(results[1]!));
});

test("a probe that drops or alters a setup object leaves the next probe's setup intact", () => {
  const { results, walks } = compare(
    "CREATE TABLE t (a integer);\nCREATE INDEX t_a ON t (a);",
    "DROP TABLE t;",
    "ALTER TABLE t ADD COLUMN b text;\nDROP INDEX t_a;",
    "INSERT INTO t (a) VALUES (1);\nCREATE INDEX t_a ON t (a);",
  );
  assert.deepStrictEqual(walks, ["setup"]);
  assert.ok(Result.isSuccess(results[0]!) && Result.isSuccess(results[1]!));
  assert.ok(Result.isFailure(results[2]!));
});

test("the dialect record has replayAfter", () => {
  assert.equal(typeof dialect.replayAfter, "function");
});
