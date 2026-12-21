// Security label migrations (ADR 0073 Decisions 2.5, 13.5, 13.6): phase 12d, after the comments.
// The fixtures of `fixtures/migrations-reparse-only/` are checked by reparsing, never applied natively:
// PostgreSQL 18.7 ships no label provider, so `SECURITY LABEL` fails there (Decision 13.3).
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { encodeMigration, lowerMigration } from "../src/index.ts";
import { downMigration, modelOf, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const root = new URL("./fixtures/migrations-reparse-only/", import.meta.url);

const encoded = (...[migration, before, after]: Parameters<typeof lowerMigration>) =>
  Effect.runSync(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter((item) => item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"));

const scripts = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const up = upMigration(before, after, resolutions);
  const down = downMigration(up);
  return {
    // Core refuses the down of a migration that drops a table: its data is gone.
    down: typeof down === "string" ? undefined : encoded(down, after, before),
    up: encoded(up, before, after),
  };
};

const upOf = (beforeSql: string, afterSql: string) => statements(scripts(beforeSql, afterSql).up);

const labels = (lines: readonly string[]) => lines.filter((line) => line.startsWith("SECURITY"));

/** The model after `script`, with its envelope removed, applied to `sql`. */
const replayed = (sql: string, script: string): DatabaseSchema =>
  modelOf(`${sql}\n${statements(script).join("\n")}`);

const cases = globSync("*/after.sql", { cwd: root })
  .map((file) => file.slice(0, -"/after.sql".length))
  .toSorted();

test("the label fixtures are found", () => {
  assert.deepEqual(cases, [
    "labels-add",
    "labels-change",
    "labels-language",
    "labels-recreate",
    "labels-remove",
  ]);
});

for (const name of cases) {
  test(`${name}: the up script replays to the after model and the down to the before model`, () => {
    const read = (file: string) => readFileSync(new URL(`${name}/${file}`, root), "utf8");
    const [beforeSql, afterSql] = [read("before.sql"), read("after.sql")];
    const { down, up } = scripts(beforeSql, afterSql);
    const golden = new URL(`${name}/expected.sql`, root);
    if (!existsSync(golden)) {
      writeFileSync(golden, up);
    }
    assert.equal(up, readFileSync(golden, "utf8"));
    assert.deepEqual(replayed(beforeSql, up), modelOf(afterSql));
    if (down !== undefined) {
      assert.deepEqual(replayed(afterSql, down), modelOf(beforeSql));
    }
  });
}

test("labels are written after the comments, in the order of the model", () => {
  const lines = upOf(
    "CREATE TABLE t (a integer);",
    `CREATE TABLE t (a integer); CREATE SCHEMA s;
     COMMENT ON TABLE t IS 'c'; COMMENT ON SCHEMA s IS 'c';
     SECURITY LABEL FOR p ON TABLE t IS 'l'; SECURITY LABEL FOR p ON SCHEMA s IS 'l';`,
  );
  const first = lines.findIndex((line) => line.startsWith("SECURITY"));
  assert.ok(first > lines.findLastIndex((line) => line.startsWith("COMMENT")));
  assert.deepEqual(lines.slice(first), [
    "SECURITY LABEL FOR 'p' ON SCHEMA s IS 'l';",
    "SECURITY LABEL FOR 'p' ON TABLE public.t IS 'l';",
  ]);
});

test("a removed label of a kept object is IS NULL; a label that goes with its object writes nothing", () => {
  const { up } = scripts(
    `CREATE TABLE t (a integer); CREATE TABLE gone (a integer);
     SECURITY LABEL ON TABLE t IS 'x'; SECURITY LABEL ON TABLE gone IS 'y';`,
    "CREATE TABLE t (a integer);",
  );
  assert.deepEqual(labels(statements(up)), ["SECURITY LABEL ON TABLE public.t IS NULL;"]);
});

test("the down migration mirrors the labels", () => {
  const { down } = scripts(
    "CREATE TABLE t (a integer); SECURITY LABEL ON TABLE t IS 'x';",
    "CREATE TABLE t (a integer); SECURITY LABEL ON TABLE t IS 'y';",
  );
  assert.deepEqual(labels(statements(down!)), ["SECURITY LABEL ON TABLE public.t IS 'x';"]);
  const added = scripts(
    "CREATE TABLE t (a integer);",
    "CREATE TABLE t (a integer); SECURITY LABEL ON TABLE t IS 'y';",
  );
  assert.deepEqual(labels(statements(added.down!)), ["SECURITY LABEL ON TABLE public.t IS NULL;"]);
});

test("a recreated object gets its unchanged label again", () => {
  const lines = upOf(
    `CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'select 1';
     SECURITY LABEL FOR p ON FUNCTION f() IS 'l';`,
    `CREATE FUNCTION f() RETURNS bigint LANGUAGE sql AS 'select 1';
     SECURITY LABEL FOR p ON FUNCTION f() IS 'l';`,
  );
  assert.deepEqual(labels(lines), ["SECURITY LABEL FOR 'p' ON FUNCTION public.f() IS 'l';"]);
});

test("a kept object with an unchanged label writes nothing", () => {
  const sql = "CREATE TABLE t (a integer); SECURITY LABEL FOR p ON TABLE t IS 'l';";
  assert.deepEqual(labels(upOf(sql, `${sql} CREATE TABLE u (a integer);`)), []);
});

test("a schema without labels generates no label statement", () => {
  assert.deepEqual(labels(upOf("", "CREATE TABLE t (a integer); COMMENT ON TABLE t IS 'c';")), []);
});

test("the labels of the objects of a created extension are written after it", () => {
  const lines = upOf(
    "",
    "CREATE EXTENSION citext; SECURITY LABEL FOR p ON TYPE citext IS 'l'; SECURITY LABEL FOR p ON LANGUAGE plpgsql IS 'm';",
  );
  assert.deepEqual(labels(lines), [
    "SECURITY LABEL FOR 'p' ON LANGUAGE plpgsql IS 'm';",
    "SECURITY LABEL FOR 'p' ON TYPE public.citext IS 'l';",
  ]);
});

test("the label of an object of a dropped extension writes nothing", () => {
  const lines = upOf("CREATE EXTENSION citext; SECURITY LABEL FOR p ON TYPE citext IS 'l';", "");
  assert.deepEqual(labels(lines), []);
});

const reviewed = (
  beforeSql: string,
  afterSql: string,
  resolutions: Resolutions,
): { readonly down: string; readonly up: string } => {
  const { down, up } = scripts(beforeSql, afterSql, resolutions);
  assert.ok(down !== undefined);
  assert.deepEqual(replayed(beforeSql, up), modelOf(afterSql));
  assert.deepEqual(replayed(afterSql, down), modelOf(beforeSql));
  return { down, up };
};

test("a renamed table whose label is removed gets IS NULL on the new name", () => {
  const { down, up } = reviewed(
    "CREATE TABLE t (a integer); SECURITY LABEL FOR p ON TABLE t IS 'x';",
    "CREATE TABLE t2 (a integer);",
    { "public.t": { action: "rename", target: "t2" } },
  );
  assert.deepEqual(labels(statements(up)), ["SECURITY LABEL FOR 'p' ON TABLE public.t2 IS NULL;"]);
  assert.deepEqual(labels(statements(down)), ["SECURITY LABEL FOR 'p' ON TABLE public.t IS 'x';"]);
});

test("a renamed column keeps its unchanged label without a statement", () => {
  const { down, up } = reviewed(
    "CREATE TABLE t (a integer); SECURITY LABEL FOR p ON COLUMN t.a IS 'x';",
    "CREATE TABLE t (b integer); SECURITY LABEL FOR p ON COLUMN t.b IS 'x';",
    { "public.t.a": { action: "rename", target: "b" } },
  );
  assert.deepEqual(labels(statements(up)), []);
  assert.deepEqual(labels(statements(down)), []);
});

test("a renamed enum keeps its unchanged label without a statement", () => {
  const { down, up } = reviewed(
    "CREATE TYPE e AS ENUM ('a'); SECURITY LABEL FOR p ON TYPE e IS 'x';",
    "CREATE TYPE e2 AS ENUM ('a'); SECURITY LABEL FOR p ON TYPE e2 IS 'x';",
    { "public.e": { action: "rename", target: "e2" } },
  );
  assert.deepEqual(labels(statements(up)), []);
  assert.deepEqual(labels(statements(down)), []);
});
