import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseMigration, DatabaseSchema, Dialect } from "@uncutsql/core";

import { generateMigration, readBaseline } from "../src/generate.ts";

const namespace = (name: string) => ({ identity: { name }, name, options: {} });
const emptyModel: DatabaseSchema = { namespaces: [namespace("app")], tables: [] };

// A dialect whose baseline is configurable. Its diff never reaches rendering in these tests.
const fixture = (
  emptyDatabaseSchema?: DatabaseSchema,
): Dialect<DatabaseSchema, DatabaseMigration, never> => ({
  ...(emptyDatabaseSchema === undefined ? {} : { emptyDatabaseSchema }),
  encodeMigration: () => Effect.succeed(""),
  format: () => Effect.succeed(""),
  lowerMigration: (logical) => Effect.succeed(logical),
  name: "fixture",
  parse: (source) => Effect.sync(() => JSON.parse(source) as DatabaseSchema),
  toDatabaseSchema: (ast) => Effect.succeed(ast),
});

const withDirectory = async (run: (directory: string) => Promise<void>) => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-generate-"));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

test("a dialect without emptyDatabaseSchema starts from the empty table list", async () => {
  await withDirectory(async (directory) => {
    const baseline = await Effect.runPromise(readBaseline(directory, { name: "fixture" }));
    assert.deepEqual(baseline.database, { tables: [] });
    assert.equal(baseline.lastMigrationId, 0);
  });
});

test("a supplied emptyDatabaseSchema is the first baseline when there is no lock", async () => {
  await withDirectory(async (directory) => {
    const baseline = await Effect.runPromise(
      readBaseline(directory, { emptyDatabaseSchema: emptyModel, name: "fixture" }),
    );
    assert.deepEqual(baseline.database, emptyModel);
    assert.equal(baseline.lastMigrationId, 0);
    assert.equal(baseline.lastMigrationSha256, undefined);
  });
});

test("an invalid emptyDatabaseSchema fails with a GenerationError naming the dialect", async () => {
  await withDirectory(async (directory) => {
    const result = await Effect.runPromise(
      Effect.result(
        readBaseline(directory, { emptyDatabaseSchema: { bogus: true }, name: "fixture" }),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "GenerationError");
    assert.match(result.failure.message, /^Dialect "fixture" has an invalid emptyDatabaseSchema: /);
  });
});

test("the first generation diffs against the supplied emptyDatabaseSchema", async () => {
  await withDirectory(async (directory) => {
    // With the supplied baseline equal to the model, nothing changes and nothing is written.
    const result = await Effect.runPromise(
      generateMigration(fixture(emptyModel), emptyModel, directory),
    );
    assert.deepEqual(result, {});
    assert.equal(existsSync(join(directory, "uncutsql.lock.json")), false);
    assert.deepEqual(readdirSync(directory), []);
  });
});
