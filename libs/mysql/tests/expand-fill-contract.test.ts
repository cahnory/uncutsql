// The expand, fill and contract layout of removals and type changes answered `migrate`
// (ADR 0047, ADR 0065 Decision 8). Native execution is in `native/expand-fill-contract.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { checkDataFlows, diffStructures, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseMigration } from "@uncutsql/core";

import { dialect, encodeMigration, lowerMigration } from "../src/index.ts";
import {
  enumRemoval,
  expandCases,
  guardedRename,
  keyless,
  split,
} from "./fixtures/expand-cases.ts";
import type { ExpandCase } from "./fixtures/expand-cases.ts";
import { drafts, filled } from "./native/expand-fill-contract.ts";
import { modelOf, upMigration } from "./native/migrations.ts";
import type { Resolutions } from "./native/migrations.ts";

const replay = (text: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), dialect.toDatabaseSchema));

/** Asserts the comparison finalize makes. */
const assertModels = (text: string, desired: string) => {
  const diff = Effect.runSync(diffStructures(dialect, replay(text), modelOf(desired)));
  assert.deepEqual(planDatabaseMigration(diff).procedures, []);
};

/** What finalize's checks on the net flow (ADR 0048 Decision 7) refuse in `up`. */
const losses = (
  { before, resolutions }: ExpandCase,
  up: string,
  fitGuard?: typeof dialect.fitGuard,
) => {
  const parts = [before, up].map((text) => Effect.runSync(dialect.parse(text)));
  const flows = Effect.runSync(dialect.toDataFlow!(dialect.combineSchemas!(parts)));
  return checkDataFlows({
    after: replay(`${before};\n${up}`),
    answers: Object.entries(resolutions).map(([key, resolution]) => {
      const [name, column] = key.replace(/:\w+$/, "").split(".");
      return { ...(column === undefined ? {} : { column }), resolution, table: { name: name! } };
    }),
    before: flows.filter((flow) => flow.document === 0),
    ...(fitGuard === undefined ? {} : { fitGuard }),
    flows: flows.filter((flow) => flow.document === 1),
    schema: modelOf(before),
    typeChange: dialect.typeChange,
  }).refusals;
};

const lowered = (migration: DatabaseMigration, before: string, after: string) =>
  Effect.runSync(
    Effect.result(
      Effect.flatMap(lowerMigration(migration, modelOf(before), modelOf(after)), encodeMigration),
    ),
  );

const refusals = (before: string, after: string, resolutions: Resolutions) => {
  const result = lowered(upMigration(modelOf(before), modelOf(after), resolutions), before, after);
  assert.ok(Result.isFailure(result));
  const { failure } = result;
  assert.ok(failure._tag !== "EncodeError", failure.message);
  return failure.diagnostics.map(({ code, message }) => [code, message]);
};

for (const item of expandCases) {
  test(`the filled drafts replay to the desired schemas: ${item.name}`, () => {
    const { down, up } = drafts(item);
    const applied = `${item.before};\n${filled(up, item.fill)}`;
    assertModels(applied, item.after);
    assert.equal(down === undefined, item.downFill === undefined);
    if (down !== undefined) {
      assertModels(`${applied}\n${filled(down, item.downFill!)}`, item.before);
    }
  });

  if (item.nativeFill === undefined) {
    test(`finalize accepts the filled draft and refuses the unfilled one: ${item.name}`, () => {
      const { up } = drafts(item);
      assert.deepEqual(losses(item, filled(up, item.fill)), []);
      assert.notDeepEqual(losses(item, up), []);
    });
  } else {
    test(`finalize refuses a draft whose removed table nothing reads: ${item.name}`, () => {
      assert.notDeepEqual(losses(item, drafts(item).up), []);
    });
  }

  test(`the counter warnings: ${item.name}`, () => {
    const { down, up } = drafts(item);
    const counted = (draft = "") =>
      [...draft.matchAll(/^-- WARNING: The AUTO_INCREMENT counter of (\S+) restarts/gm)].map(
        (match) => match[1]!,
      );
    assert.deepEqual(counted(up), item.counters?.up ?? []);
    assert.deepEqual(counted(down), item.counters?.down ?? []);
  });
}

test("the remap of a removed ENUM label needs no fit guard", () => {
  const up = filled(drafts(enumRemoval).up, enumRemoval.fill);
  assert.deepEqual(losses(enumRemoval, up, dialect.fitGuard), []);
});

test("a split is laid out as expand, fill and contract", () => {
  assert.equal(
    drafts(split).up,
    [
      "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.",
      "-- WARNING: Dropping column full_name of users removes its data.",
      "-- WARNING: Column first_name of users becomes NOT NULL; the statement fails if a row holds NULL.",
      "-- Expand",
      "ALTER TABLE users ADD COLUMN first_name VARCHAR(20) AFTER id, ADD COLUMN last_name VARCHAR(20) AFTER first_name;",
      "-- Fill: write the data step here.",
      "-- users.full_name still holds the old values.",
      "-- Contract",
      "ALTER TABLE users DROP COLUMN full_name, MODIFY COLUMN first_name VARCHAR(20) NOT NULL;",
    ].join("\n"),
  );
});

test("a guard of a column that expand renames opens contract under the new name", () => {
  assert.equal(
    drafts(guardedRename).up,
    [
      "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.",
      "-- WARNING: Dropping column __uncutsql_old_a of t removes its data.",
      "-- Expand",
      "ALTER TABLE t RENAME COLUMN a TO __uncutsql_old_a, RENAME COLUMN b TO c;",
      "ALTER TABLE t ADD COLUMN a INT AFTER id;",
      "-- Fill: write the data step here.",
      "-- t.__uncutsql_old_a still holds the old values.",
      "-- Contract",
      "ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (c >= -2147483648 AND c <= 2147483647);",
      "ALTER TABLE t DROP CHECK __uncutsql_guard_1, DROP COLUMN __uncutsql_old_a, MODIFY COLUMN c INT;",
    ].join("\n"),
  );
});

test("a temporary name that exists or exceeds 64 characters is refused", () => {
  const migrate = { action: "migrate" } as const;
  assert.deepEqual(
    refusals("CREATE TABLE t (a VARCHAR(5), __uncutsql_old_a INT)", "CREATE TABLE t (a INT)", {
      "t.__uncutsql_old_a": { action: "drop" },
      "t.a": migrate,
    }),
    [
      [
        "TemporaryNameCollision",
        'Cannot rename column t.a out of the way to "__uncutsql_old_a": that name already exists; rename or drop its object first',
      ],
    ],
  );
  // 50 characters fit MySQL's limit, but not behind the prefix.
  const long = "é".repeat(50);
  assert.deepEqual(
    refusals(`CREATE TABLE t (${long} VARCHAR(5))`, `CREATE TABLE t (${long} INT)`, {
      [`t.${long}`]: migrate,
    }).map(([code]) => code),
    ["TemporaryNameTooLong"],
  );
});

test("an order the generator cannot satisfy names both changes", () => {
  assert.deepEqual(
    refusals(
      "CREATE TABLE s (x INT); CREATE VIEW gone AS SELECT x FROM s; CREATE TABLE t (m INT, k INT)",
      "CREATE TABLE s (x INT); CREATE TABLE gone (x INT); CREATE TABLE t (k INT)",
      { "t.m": { action: "migrate" } },
    ),
    [
      [
        "UnsatisfiableOrder",
        "creating table gone runs before the fill, but dropping view gone runs after it and holds the name until then; make the two changes in separate migrations",
      ],
    ],
  );
});

test("a temporary table name that exists is refused", () => {
  assert.deepEqual(
    refusals(
      "CREATE TABLE t (a INT); CREATE TABLE __uncutsql_old_t (a INT)",
      "CREATE TABLE u (a INT); CREATE VIEW t AS SELECT a FROM u",
      { __uncutsql_old_t: { action: "drop" }, t: { action: "migrate" } },
    ).map(([code]) => code),
    ["TemporaryNameCollision"],
  );
});

test("a temporary table name whose derived constraint names exceed 64 characters is refused", () => {
  const name = "n".repeat(45);
  assert.deepEqual(
    refusals(
      `CREATE TABLE ${name} (a INT CHECK (a > 0))`,
      `CREATE TABLE u (a INT); CREATE VIEW ${name} AS SELECT a FROM u`,
      { [name]: { action: "migrate" } },
    ),
    [
      [
        "TemporaryNameTooLong",
        `Cannot rename table ${name} out of the way to "__uncutsql_old_${name}": the server renames its constraint to "__uncutsql_old_${name}_chk_1", longer than MySQL's 64 characters; rename the object in an earlier migration`,
      ],
    ],
  );
});

test("a migration without a migrate answer keeps the ordinary order", () => {
  const up = lowered(
    upMigration(modelOf(keyless.before), modelOf(keyless.after), {
      "notes.body": { action: "drop" },
    }),
    keyless.before,
    keyless.after,
  );
  assert.ok(Result.isSuccess(up));
  assert.doesNotMatch(up.success, /-- Expand/);
});

test("a migration that carries statements is laid out without subject lines", () => {
  const before = "CREATE TABLE t (a INT)";
  const after = "CREATE TABLE t (a INT, b INT)";
  const up = lowered(
    { ...upMigration(modelOf(before), modelOf(after)), carry: true },
    before,
    after,
  );
  assert.ok(Result.isSuccess(up));
  assert.equal(
    up.success.split("\n").slice(1).join("\n"),
    [
      "-- Expand",
      "ALTER TABLE t ADD COLUMN b INT AFTER a;",
      "-- Fill: write the data step here.",
      "-- Contract",
    ].join("\n"),
  );
});

test("a down re-creates what up removed, empty", () => {
  const { down } = drafts(split);
  assert.match(down!, /-- users\.full_name is re-created empty\./);
});
