// `generate` for casts (ADR 0073 Decision 2.5, PGC-03-8): created after the functions and types they
// name and before the column work that may use them, dropped before their functions, changed by a
// drop and a create (PostgreSQL has no `ALTER CAST`); the native runs are the `casts-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { canonicalDatabaseSchema } from "../src/index.ts";
import { modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const base = `
  CREATE TYPE e AS ENUM ('a', 'b');
  CREATE FUNCTION ef(e) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
  CREATE FUNCTION ef2(e) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 2';`;

const generated = (before: string, after: string, resolutions?: Resolutions): string[] =>
  Effect.runSync(
    script(
      upMigration(modelOf(before), modelOf(after), resolutions),
      modelOf(before),
      modelOf(after),
    ),
  )
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line))
    .map((line) => (line.startsWith("CREATE FUNCTION") ? line.replace(/\(.*$/, "") : line));

test("a cast is created after its function and type, with its method and context", () => {
  const lines = generated(
    "",
    `${base}
     CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS ASSIGNMENT;
     CREATE CAST (e AS bigint) WITH INOUT AS IMPLICIT;
     CREATE CAST (xid8 AS bigint) WITHOUT FUNCTION;`,
  );
  const first = lines.findIndex((line) => line.startsWith("CREATE CAST"));
  assert.ok(first > lines.findLastIndex((line) => line.startsWith("CREATE FUNCTION")));
  assert.ok(first > lines.findIndex((line) => line.startsWith("CREATE TYPE")));
  assert.deepEqual(
    lines.filter((line) => line.includes("CAST")),
    [
      "CREATE CAST (public.e AS BIGINT) WITH INOUT AS IMPLICIT;",
      "CREATE CAST (public.e AS INTEGER) WITH FUNCTION public.ef(public.e) AS ASSIGNMENT;",
      "CREATE CAST (XID8 AS BIGINT) WITHOUT FUNCTION;",
    ],
  );
});

test("a cast is dropped before its function and type, without IF EXISTS or CASCADE", () => {
  const lines = generated(`${base} CREATE CAST (e AS integer) WITH FUNCTION ef(e);`, "");
  assert.equal(lines[0], "DROP CAST (public.e AS INTEGER);");
  assert.ok(lines.slice(1).every((line) => /^DROP (FUNCTION|TYPE)/.test(line)));
  assert.ok(lines.every((line) => !/IF EXISTS|CASCADE/.test(line)));
});

test("a changed function or context is a drop and a create", () => {
  const lines = generated(
    `${base} CREATE CAST (e AS integer) WITH FUNCTION ef(e);`,
    `${base} CREATE CAST (e AS integer) WITH FUNCTION ef2(e) AS IMPLICIT;`,
  );
  assert.deepEqual(lines, [
    "DROP CAST (public.e AS INTEGER);",
    "CREATE CAST (public.e AS INTEGER) WITH FUNCTION public.ef2(public.e) AS IMPLICIT;",
  ]);
});

test("a retype through a declared assignment cast follows the cast it creates", () => {
  const lines = generated(
    `CREATE TYPE e AS ENUM ('a', 'b');
     CREATE FUNCTION fe(integer) RETURNS e LANGUAGE sql IMMUTABLE AS 'SELECT ''a''::e';
     CREATE TABLE t (id integer PRIMARY KEY, v integer);`,
    `CREATE TYPE e AS ENUM ('a', 'b');
     CREATE FUNCTION fe(integer) RETURNS e LANGUAGE sql IMMUTABLE AS 'SELECT ''a''::e';
     CREATE CAST (integer AS e) WITH FUNCTION fe(integer) AS ASSIGNMENT;
     CREATE TABLE t (id integer PRIMARY KEY, v e);`,
    {
      "type_change_failure:public.t.v": { action: "accept_failure" },
      "type_change_loss:public.t.v": { action: "accept_loss" },
    },
  );
  const cast = lines.findIndex((line) => line.startsWith("CREATE CAST"));
  assert.ok(cast >= 0);
  assert.ok(lines.findIndex((line) => line.startsWith("ALTER TABLE")) > cast);
});

test("a kept cast whose function is recreated is UnsupportedFunction", () => {
  const before = modelOf(`${base} CREATE CAST (e AS integer) WITH FUNCTION ef(e);`);
  const after = modelOf(`
    CREATE TYPE e AS ENUM ('a', 'b');
    CREATE DOMAIN d AS integer;
    CREATE FUNCTION ef(e) RETURNS d LANGUAGE sql IMMUTABLE AS 'SELECT 1';
    CREATE FUNCTION ef2(e) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 2';
    CREATE CAST (e AS integer) WITH FUNCTION ef(e);`);
  assert.throws(
    () => Effect.runSync(script(upMigration(before, after) as never, before, after)),
    (error: unknown) => /change them in separate migrations/.test(JSON.stringify(error)),
  );
});

test("the canonical model keeps casts, and models without casts have none", () => {
  const kept = Effect.runSync(
    canonicalDatabaseSchema(modelOf(`${base} CREATE CAST (e AS integer) WITH FUNCTION ef(e);`)),
  );
  assert.equal(kept.casts?.length, 1);
  const none = Effect.runSync(canonicalDatabaseSchema(modelOf(base)));
  assert.equal("casts" in none, false);
});
