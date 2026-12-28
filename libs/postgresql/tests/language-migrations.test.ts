// `generate` for languages (ADR 0073 Decisions 2.5 and 6.1, PGC-02-8): created after the functions
// they name and before the routines written in them, changed in place, dropped after those
// routines and before the functions; the native runs are the `languages-*` migration fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { canonicalDatabaseSchema } from "../src/index.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";

const handlers = `
  CREATE FUNCTION h() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler';
  CREATE FUNCTION h2() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler';
  CREATE FUNCTION v(oid) RETURNS void LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_validator';`;
const routine = "CREATE FUNCTION r() RETURNS integer LANGUAGE pl AS $$ BEGIN RETURN 1; END $$;";

const generated = (before: string, after: string, down = false): string[] => {
  const b = modelOf(before);
  const a = modelOf(after);
  const up = upMigration(b, a);
  const migration = down ? downMigration(up) : up;
  assert.ok(typeof migration !== "string");
  const text = Effect.runSync(down ? script(migration, a, b) : script(migration, b, a));
  return text
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line))
    .map((line) => (line.startsWith("CREATE FUNCTION") ? line.replace(/\(.*$/, "") : line));
};

test("a language is created after its handler and validator and before its routines", () => {
  assert.deepEqual(
    generated("", `${handlers} CREATE LANGUAGE pl HANDLER h VALIDATOR v; ${routine}`),
    [
      "CREATE FUNCTION public.h",
      "CREATE FUNCTION public.h2",
      "CREATE FUNCTION public.v",
      "CREATE LANGUAGE pl HANDLER public.h VALIDATOR public.v;",
      "CREATE FUNCTION public.r",
    ],
  );
});

test("a language is dropped after its routines and before its handler", () => {
  const before = `${handlers} CREATE LANGUAGE pl HANDLER h; ${routine}`;
  assert.deepEqual(generated(before, handlers), [
    "DROP FUNCTION public.r() RESTRICT;",
    "DROP LANGUAGE pl;",
  ]);
  // With its functions gone too: routine, language, then the functions it named.
  assert.deepEqual(generated(before, ""), [
    "DROP FUNCTION public.r() RESTRICT;",
    "DROP LANGUAGE pl;",
    "DROP FUNCTION public.v(OID), public.h2(), public.h() RESTRICT;",
  ]);
});

test("a changed handler, validator or trusted flag is CREATE OR REPLACE; an owner is ALTER", () => {
  const before = `${handlers} CREATE LANGUAGE pl HANDLER h`;
  assert.deepEqual(generated(before, `${handlers} CREATE LANGUAGE pl HANDLER h2 VALIDATOR v`), [
    "CREATE OR REPLACE LANGUAGE pl HANDLER public.h2 VALIDATOR public.v;",
  ]);
  assert.deepEqual(generated(before, `${handlers} CREATE TRUSTED LANGUAGE pl HANDLER h`), [
    "CREATE OR REPLACE TRUSTED LANGUAGE pl HANDLER public.h;",
  ]);
  assert.deepEqual(generated(before, `${before}; ALTER LANGUAGE pl OWNER TO pg_monitor`), [
    "ALTER LANGUAGE pl OWNER TO pg_monitor;",
  ]);
  assert.deepEqual(generated(`${before}; ALTER LANGUAGE pl OWNER TO pg_monitor`, before), [
    "ALTER LANGUAGE pl OWNER TO CURRENT_USER;",
  ]);
});

test("the down migration of a created language drops it", () => {
  assert.deepEqual(generated("", `${handlers} CREATE LANGUAGE pl HANDLER h`, true), [
    "DROP LANGUAGE pl;",
    "DROP FUNCTION public.v(OID), public.h2(), public.h() RESTRICT;",
  ]);
});

test("the canonical model keeps the owner of a language", () => {
  const model = modelOf(
    `${handlers} CREATE LANGUAGE pl HANDLER h; ALTER LANGUAGE pl OWNER TO pg_monitor`,
  );
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.deepEqual(canonical.languages, [
    {
      definition: {
        "postgresql:handler": { name: "h", schema: "public" },
        "postgresql:owner": "pg_monitor",
      },
      name: "pl",
    },
  ]);
});
