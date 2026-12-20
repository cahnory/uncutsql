// `generate` for operator families and classes (ADR 0073 Decisions 2.5 and 6.8, PGC-04-6): created
// after the operators and functions they name and before the indexes that use them, dropped before
// them, the loose members and owners changed in place, any other change a drop and a create with
// the indexes and exclusion constraints that use the class rebuilt around it; the native runs are
// the `operator-classes-*` and `access-methods-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { modelOf, script, upMigration } from "./workflow.ts";

const base = `
  CREATE TABLE t (a integer, b integer);
  CREATE FUNCTION cmp(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1 - $2';
  CREATE FUNCTION lt(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 < $2';
  CREATE FUNCTION eq(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';
  CREATE OPERATOR <<< (LEFTARG = integer, RIGHTARG = integer, FUNCTION = lt);
  CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, COMMUTATOR = ===);`;
const one = `CREATE OPERATOR CLASS my_ops FOR TYPE integer USING btree AS OPERATOR 1 <<<, FUNCTION 1 cmp(integer, integer);`;
const two = `CREATE OPERATOR CLASS my_ops FOR TYPE integer USING btree AS OPERATOR 1 <<<, OPERATOR 3 ===, FUNCTION 1 cmp(integer, integer);`;
const index = "CREATE INDEX t_a ON t (a my_ops);";

const outcome = (before: string, after: string) => {
  const up = upMigration(modelOf(before), modelOf(after));
  assert.ok(typeof up !== "string");
  return Effect.runSync(Effect.result(script(up, modelOf(before), modelOf(after))));
};

const generated = (before: string, after: string): readonly string[] => {
  const result = outcome(before, after);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? String(result.failure) : "");
  return result.success
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line) && !line.startsWith("--"));
};

const refusal = (before: string, after: string) => {
  const result = outcome(before, after);
  assert.ok(Result.isFailure(result));
  return result.failure as unknown as {
    readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
  };
};

const positions = (lines: readonly string[], prefixes: readonly string[]) =>
  prefixes.map((prefix) => {
    const found = lines.findIndex((line) => line.startsWith(prefix));
    assert.ok(found >= 0, `${prefix} in\n${lines.join("\n")}`);
    return found;
  });

test("a class is created after its operators and functions and before the index that uses it", () => {
  const lines = generated("", `${base} ${one} ${index}`);
  const [operator, family, created, made] = positions(lines, [
    "CREATE OPERATOR public.===",
    "CREATE OPERATOR FAMILY public.my_ops",
    "CREATE OPERATOR CLASS public.my_ops",
    "CREATE INDEX t_a",
  ]);
  assert.ok(operator! < family! && family! < created! && created! < made!);
});

test("a class is dropped after its index and before its operators and functions", () => {
  const lines = generated(`${base} ${one} ${index}`, "");
  const [dropIndex, dropClass, dropFamily, dropOperator, dropFunction] = positions(lines, [
    "DROP INDEX public.t_a",
    "DROP OPERATOR CLASS public.my_ops USING btree",
    "DROP OPERATOR FAMILY public.my_ops USING btree",
    "DROP OPERATOR public.<<<",
    "DROP FUNCTION",
  ]);
  assert.ok(
    dropIndex! < dropClass! &&
      dropClass! < dropFamily! &&
      dropFamily! < dropOperator! &&
      dropOperator! < dropFunction!,
  );
  assert.ok(lines.every((line) => !/IF EXISTS|CASCADE/.test(line)));
});

test("a changed class is dropped and created, and its index is rebuilt with a warning", () => {
  const before = `${base} ${one} ${index}`;
  const after = `${base} ${two} ${index}`;
  const lines = generated(before, after);
  assert.deepEqual(
    positions(lines, [
      "DROP INDEX public.t_a",
      "DROP OPERATOR CLASS public.my_ops",
      "CREATE OPERATOR CLASS public.my_ops",
      "CREATE INDEX t_a",
    ]),
    [0, 1, 2, 3],
  );
  const up = upMigration(modelOf(before), modelOf(after));
  assert.ok(typeof up !== "string");
  const text = Effect.runSync(script(up, modelOf(before), modelOf(after)));
  assert.match(
    text,
    /-- WARNING: Operator class public\.my_ops USING btree is dropped and created, so its dependents are rebuilt: index public\.t_a/,
  );
});

test("owners and loose members change in place", () => {
  const family = "CREATE OPERATOR FAMILY loose USING btree;";
  const lines = generated(
    `${base} ${one} ${family} ALTER OPERATOR FAMILY loose USING btree ADD OPERATOR 3 === (integer, integer); ALTER OPERATOR CLASS my_ops USING btree OWNER TO pg_read_all_data;`,
    `${base} ${one} ${family} ALTER OPERATOR FAMILY loose USING btree ADD OPERATOR 1 <<< (integer, integer); ALTER OPERATOR FAMILY loose USING btree OWNER TO pg_read_all_data;`,
  );
  assert.deepEqual(lines, [
    "ALTER OPERATOR FAMILY public.loose USING btree DROP OPERATOR 3 (INTEGER, INTEGER);",
    "ALTER OPERATOR FAMILY public.loose USING btree ADD OPERATOR 1 public.<<< (INTEGER, INTEGER);",
    "ALTER OPERATOR FAMILY public.loose USING btree OWNER TO pg_read_all_data;",
    "ALTER OPERATOR CLASS public.my_ops USING btree OWNER TO CURRENT_USER;",
  ]);
});

test("the members a dropped class leaves in its family are dropped before it is created again", () => {
  const before = `${base} ${two}`;
  const after = `${base} ${one}`;
  const lines = generated(before, after);
  assert.deepEqual(
    lines.map((line) => line.split(" (")[0]!.split(" AS ")[0]),
    [
      "DROP OPERATOR CLASS public.my_ops USING btree;",
      "CREATE OPERATOR CLASS public.my_ops FOR TYPE INTEGER USING btree",
    ],
  );
});

test("a kept class whose operator the migration recreates is refused", () => {
  const le =
    "CREATE FUNCTION le(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 <= $2';";
  const withFunction = (name: string) =>
    `${base.replace("CREATE OPERATOR <<<", `${le} CREATE OPERATOR <<<`).replace("FUNCTION = lt", `FUNCTION = ${name}`)} ${one}`;
  const { diagnostics } = refusal(withFunction("lt"), withFunction("le"));
  assert.equal(diagnostics[0]?.code, "UnsupportedFunction");
  assert.match(diagnostics[0]!.message, /Operator class public\.my_ops USING btree.*<<</);
});

test("a partition key that uses a dropped class is refused", () => {
  const functions = base.replace("CREATE TABLE t (a integer, b integer);", "");
  const partitioned = (classes: string) =>
    `${functions} ${classes} CREATE TABLE t (a integer, b integer) PARTITION BY RANGE (a my_ops);`;
  const { diagnostics } = refusal(partitioned(one), partitioned(two));
  assert.equal(diagnostics[0]?.code, "UnsupportedFunction");
  assert.match(diagnostics[0]!.message, /partition key of public\.t/);
});

test("a recreated declared index method drops and writes again its classes and indexes", () => {
  const handler = (name: string) =>
    `CREATE FUNCTION ${name}(internal) RETURNS index_am_handler LANGUAGE internal AS 'bthandler';`;
  const method = (name: string) => `CREATE ACCESS METHOD my_index TYPE INDEX HANDLER ${name};`;
  const classIn = one.replace("USING btree", "USING my_index");
  const before = `${handler("h1")} ${method("h1")} ${base} ${classIn} CREATE INDEX t_a ON t USING my_index (a my_ops);`;
  const after = `${handler("h1")} ${handler("h2")} ${method("h2")} ${base} ${classIn} CREATE INDEX t_a ON t USING my_index (a my_ops);`;
  const lines = generated(before, after);
  assert.deepEqual(
    positions(lines, [
      "DROP INDEX public.t_a",
      "DROP OPERATOR CLASS public.my_ops USING my_index",
      "DROP ACCESS METHOD my_index",
      "CREATE ACCESS METHOD my_index",
      "CREATE OPERATOR FAMILY public.my_ops USING my_index",
      "CREATE OPERATOR CLASS public.my_ops",
      "CREATE INDEX t_a ON public.t USING my_index",
    ]).toSorted((left, right) => left - right),
    positions(lines, [
      "DROP INDEX public.t_a",
      "DROP OPERATOR CLASS public.my_ops USING my_index",
      "DROP ACCESS METHOD my_index",
      "CREATE ACCESS METHOD my_index",
      "CREATE OPERATOR FAMILY public.my_ops USING my_index",
      "CREATE OPERATOR CLASS public.my_ops",
      "CREATE INDEX t_a ON public.t USING my_index",
    ]),
  );
});

test("a model without families gives no family operation", () => {
  assert.ok(
    generated(base, `${base} CREATE INDEX t_a ON t (a);`).every(
      (line) => !/FAMILY|CLASS/.test(line),
    ),
  );
});
