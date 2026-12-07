import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema, Dialect, MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { compactGenerated } from "../src/compact.ts";
import { generateMigration, readBaseline } from "../src/generate.ts";

// Strict replay must understand the SQL: it carries the schema that it reaches.
const dialect: Dialect<DatabaseSchema, unknown, never> = {
  combineSchemas: (parts) => parts.at(-1)!,
  encodeMigration: (plan) =>
    Effect.succeed(`SELECT 1;\n-- schema ${JSON.stringify((plan as { after: unknown }).after)}\n`),
  format: () => Effect.succeed(""),
  lowerMigration: (logical, _before, after) => Effect.succeed({ ...logical, after }),
  name: "fixture",
  parse: (source) =>
    Effect.sync(
      () => JSON.parse(/^-- schema (.*)$/m.exec(source)?.[1] ?? source) as DatabaseSchema,
    ),
  toDatabaseSchema: (ast) => Effect.succeed(ast),
};
const model = (names: readonly string[]): DatabaseSchema => ({
  enums: names.map((name) => ({ identity: { name, schema: "app" }, name, values: ["a"] })),
  tables: [],
});
const executor = {
  compact: () => Effect.succeed("SELECT 'baseline';\n"),
  dialect: "fixture",
} as unknown as MigrationExecutor;

const lockName = "uncutsql.lock.json";
const downMarker = "-- uncutsql-down unavailable: Compacted baseline.\n";

/** A directory of three generated migrations. */
const project = async (t: TestContext) => {
  const directory = await fs.mkdtemp(join(tmpdir(), "uncutsql-compact-"));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  for (const names of [["a"], ["a", "b"], ["a", "b", "c"]]) {
    await Effect.runPromise(
      generateMigration(dialect, model(names), directory, undefined, undefined, () =>
        Effect.succeed(true),
      ),
    );
  }
  const read = (name: string) => fs.readFile(join(directory, name), "utf8");
  return {
    compact: (id: number) =>
      Effect.runPromise(compactGenerated(executor, directory, id, () => Effect.succeed(true))),
    directory,
    lock: async () => JSON.parse(await read(lockName)),
    names: async () => (await fs.readdir(directory)).sort(),
    read,
  };
};

test("compact leaves one baseline pair, the surviving pairs and the checkpoint", async (t) => {
  const f = await project(t);
  const second = hashMigrationPair(await f.read("000002.up.sql"), await f.read("000002.down.sql"));
  const third = [await f.read("000003.up.sql"), await f.read("000003.down.sql")] as const;

  await f.compact(2);
  assert.deepEqual(await f.names(), [
    "000003.down.sql",
    "000003.up.sql",
    "baseline-000002.down.sql",
    "baseline-000002.up.sql",
    lockName,
  ]);
  assert.deepEqual([await f.read("000003.up.sql"), await f.read("000003.down.sql")], third);
  const up = await f.read("baseline-000002.up.sql");
  assert.match(up, /^-- uncutsql-chain v1 root \S+\nSELECT 'baseline';\n$/);
  assert.equal(await f.read("baseline-000002.down.sql"), downMarker);
  assert.deepEqual((await f.lock()).baseline, {
    checkpoint: second,
    id: 2,
    sha256: hashMigrationPair(up, downMarker),
  });

  await f.compact(3);
  assert.deepEqual(await f.names(), [
    "baseline-000003.down.sql",
    "baseline-000003.up.sql",
    lockName,
  ]);
  assert.equal((await f.lock()).baseline.checkpoint, hashMigrationPair(...third));
});

test("compact keeps the stage when a removal fails after the commit", async (t) => {
  const f = await project(t);
  const unlink = fs.unlink;
  const mock = t.mock.method(fs, "unlink", async (path: string) => {
    if (basename(path) === "000001.down.sql") {
      throw new Error("Injected removal failure");
    }
    await unlink(path);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      f.compact(2),
      /Injected removal failure\. Interrupted migration publication \(.*\.uncutsql-publication\)/,
    );
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await f.names(), [
    ".uncutsql-publication",
    "000001.down.sql",
    "000002.down.sql",
    "000002.up.sql",
    "000003.down.sql",
    "000003.up.sql",
    "baseline-000002.down.sql",
    "baseline-000002.up.sql",
    lockName,
  ]);
  assert.equal((await f.lock()).baseline.id, 2);
  await assert.rejects(
    Effect.runPromise(readBaseline(f.directory, dialect)),
    /publication is in progress or was interrupted/,
  );
  await assert.rejects(f.compact(3), /Interrupted migration publication/);
});
