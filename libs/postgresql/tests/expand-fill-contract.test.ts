// The expand, fill and contract layout of removals answered `migrate` (ADR 0047 Decisions 2 to 4).
// Native execution is in `native/expand-fill-contract.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  checkStructuralLoss,
  diffStructures,
  planDatabaseMigration,
  SchemaDiffError,
} from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { expandCases, split } from "./fixtures/expand-cases.ts";
import type { ExpandCase } from "./fixtures/expand-cases.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const draftOf = ({ after, before, resolutions }: Omit<ExpandCase, "fill" | "name" | "seed">) =>
  Effect.runSync(
    script(
      upMigration(modelOf(before), modelOf(after), resolutions),
      modelOf(before),
      modelOf(after),
    ),
  );

const replay = (text: string) => Effect.flatMap(dialect.parse(text), dialect.toDatabaseSchema);

const filled = (draft: string, fill: string) =>
  draft.replace("-- Contract", `${fill}\n-- Contract`);

/** What finalize's structural loss check (ADR 0047 Decision 5) refuses in `up`. */
const losses = ({ before, resolutions }: ExpandCase, up: string) => {
  const parts = [before, up].map((text) => Effect.runSync(dialect.parse(text)));
  const flows = Effect.runSync(dialect.toDataFlow!(dialect.combineSchemas!(parts)));
  return checkStructuralLoss({
    answers: Object.entries(resolutions).map(([key, resolution]) => {
      const [schema, name, column] = key.split(".");
      return {
        ...(column === undefined ? {} : { column }),
        resolution: resolution!,
        table: { name: name!, schema: schema! },
      };
    }),
    before: flows.filter((flow) => flow.document === 0),
    flows: flows.filter((flow) => flow.document === 1),
    schema: modelOf(before),
  });
};

const refusals = (item: Omit<ExpandCase, "fill" | "name" | "seed">) => {
  const before = modelOf(item.before);
  const after = modelOf(item.after);
  const result = Effect.runSync(
    Effect.result(script(upMigration(before, after, item.resolutions), before, after)),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure._tag === "MigrationPlanError", String(result.failure));
  return result.failure.diagnostics.map(({ code, message }) => [code, message]);
};

for (const item of expandCases) {
  test(`the filled draft replays to the desired schema: ${item.name}`, () => {
    const text = `${item.before}\n${filled(draftOf(item), item.fill)}`;
    const replayed = Effect.runSync(replay(text));
    // The comparison finalize makes.
    const diff = Effect.runSync(diffStructures(dialect, replayed, modelOf(item.after)));
    assert.deepEqual(planDatabaseMigration(diff).procedures, []);
  });

  test(`finalize accepts the filled draft and refuses the unfilled one: ${item.name}`, () => {
    assert.deepEqual(losses(item, filled(draftOf(item), item.fill)), []);
    assert.notDeepEqual(losses(item, draftOf(item)), []);
  });
}

test("a split is laid out as expand, fill and contract", () => {
  assert.equal(
    draftOf(split),
    [
      "-- WARNING: Dropping column public.users.full_name removes its data.",
      "-- WARNING: Setting NOT NULL on public.users.first_name fails if a row holds NULL.",
      "BEGIN;",
      "-- Expand",
      "ALTER TABLE public.users ADD COLUMN first_name TEXT;",
      "ALTER TABLE public.users ADD COLUMN last_name TEXT;",
      "-- Fill: write the data step here.",
      "-- public.users.full_name still holds the old values.",
      "-- Contract",
      "ALTER TABLE public.users DROP COLUMN full_name;",
      "ALTER TABLE public.users ALTER COLUMN first_name SET NOT NULL;",
      "COMMIT;",
    ].join("\n"),
  );
});

test("a removed table keeps its name unless the new schema reuses it", () => {
  const draft = draftOf({
    after: "CREATE TABLE people (id integer);",
    before: "CREATE TABLE users (id integer);",
    resolutions: { "public.users": { action: "migrate" } },
  });
  assert.doesNotMatch(draft, /__uncutsql_old_/);
  assert.match(
    draft,
    /-- table public\.users still holds the old values\.\n-- Contract\nDROP TABLE public\.users;/,
  );
});

test("a key constraint of a renamed table moves out of the way of a new relation", () => {
  const draft = draftOf({
    after: "CREATE SEQUENCE users; CREATE TABLE users_pkey (id integer);",
    before: "CREATE TABLE users (id integer PRIMARY KEY);",
    resolutions: { "public.users": { action: "migrate" } },
  });
  assert.match(
    draft,
    /RENAME TO __uncutsql_old_users;\nALTER TABLE public\.__uncutsql_old_users RENAME CONSTRAINT users_pkey TO __uncutsql_old_users_pkey;/,
  );
});

test("an ADD VALUE followed by a backfill is refused with the type-rebuild message", () => {
  const before =
    "CREATE TYPE mood AS ENUM ('ok'); CREATE TABLE t (note text, state mood DEFAULT 'ok');";
  const draft = draftOf({
    after: "CREATE TYPE mood AS ENUM ('ok', 'sad'); CREATE TABLE t (state mood DEFAULT 'ok');",
    before,
    resolutions: { "public.t.note": { action: "migrate" } },
  });
  const result = Effect.runSync(
    Effect.result(replay(`${before}\n${filled(draft, "UPDATE public.t SET state = 'sad';")}`)),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["NewEnumValueUsed"],
  );
  assert.match(result.failure.diagnostics[0]!.message, /Rebuild the type instead/);
});

test("a temporary name that exists or exceeds 63 bytes is refused", () => {
  const migrate = { action: "migrate" } as const;
  assert.deepEqual(
    refusals({
      after: "CREATE SEQUENCE users;",
      before: "CREATE TABLE users (id integer); CREATE TABLE __uncutsql_old_users (id integer);",
      resolutions: {
        "public.__uncutsql_old_users": { action: "drop" },
        "public.users": migrate,
      },
    }),
    [
      [
        "TemporaryNameCollision",
        'Cannot rename table public.users out of the way to "__uncutsql_old_users": that name already exists; rename or drop its object first',
      ],
    ],
  );
  // 49 bytes fit PostgreSQL's limit, but not behind the prefix.
  const long = "é".repeat(24) + "x";
  assert.deepEqual(
    refusals({
      after: `CREATE SEQUENCE ${long};`,
      before: `CREATE TABLE ${long} (id integer);`,
      resolutions: { [`public.${long}`]: migrate },
    }).map(([code]) => code),
    ["TemporaryNameTooLong"],
  );
});

test("an order the generator cannot satisfy names both changes", () => {
  const migrate = { action: "migrate" } as const;
  assert.deepEqual(
    refusals({
      after: "CREATE TABLE t (b text); CREATE TABLE gone (id integer);",
      before: "CREATE TABLE t (a text, b text); CREATE SEQUENCE gone;",
      resolutions: { "public.t.a": migrate },
    }),
    [
      [
        "UnsatisfiableOrder",
        "creating table public.gone runs before the fill, but dropping sequence public.gone runs after it and holds the name until then; make the two changes in separate migrations",
      ],
    ],
  );
  assert.match(
    refusals({
      after: "CREATE TABLE t (b bigint, g bigint GENERATED ALWAYS AS (b) STORED);",
      before: "CREATE TABLE t (a text, b integer);",
      resolutions: { "public.t.a": migrate },
    })[0]![1]!,
    /^Adding generated column g to public\.t runs before the fill, but changing the type of b,/,
  );
  assert.match(
    refusals({
      after: `
        CREATE FUNCTION f() RETURNS bigint LANGUAGE sql AS 'SELECT 1';
        CREATE TABLE t (n bigint DEFAULT f());`,
      before: `
        CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1';
        CREATE TABLE t (a text);`,
      resolutions: { "public.t.a": migrate },
    })[0]![1]!,
    /^Adding column n to public\.t runs before the fill, but dropping and creating function /,
  );
});

test("drop answers alone keep the usual order", () => {
  const draft = draftOf({
    ...split,
    resolutions: { "public.users.full_name": { action: "drop" } },
  });
  assert.doesNotMatch(draft, /-- (Expand|Fill|Contract)/);
  assert.match(draft, /DROP COLUMN full_name;[\s\S]*ADD COLUMN first_name TEXT CONSTRAINT/);
});
