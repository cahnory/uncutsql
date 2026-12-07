import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { DatabaseMigration, DatabaseSchema, Dialect } from "@uncutsql/core";

import { generateMigration } from "../src/generate.ts";

const externals: NonNullable<DatabaseSchema["externals"]> = {
  enums: [{ identity: { name: "mood", schema: "auth" }, name: "mood", values: ["ok"] }],
};
const model = (...names: string[]): DatabaseSchema => ({
  enums: names.map((name) => ({ identity: { name, schema: "app" }, name, values: ["a"] })),
  externals,
  tables: [],
});
// Strict replay must understand the SQL: it carries the schema that it reaches.
const dialect: Dialect<DatabaseSchema, DatabaseMigration, never> = {
  combineSchemas: (parts) => parts.at(-1)!,
  encodeMigration: (plan) =>
    Effect.succeed(`SELECT 1;\n-- schema ${JSON.stringify((plan as { after?: unknown }).after)}\n`),
  format: () => Effect.succeed(""),
  lowerMigration: (logical, _before, after) => Effect.succeed({ ...logical, after }),
  name: "fixture",
  parse: (source) =>
    Effect.sync(
      () => JSON.parse(/^-- schema (.*)$/m.exec(source)?.[1] ?? source) as DatabaseSchema,
    ),
  toDatabaseSchema: (ast) => Effect.succeed(ast),
};

// A driver that records what `adopt` and `compact` receive.
const driver = (effect: string) => `
  import { appendFileSync } from 'node:fs';
  import { Effect } from ${effect};
  const record = (value) => Effect.sync(() => appendFileSync('calls.jsonl', JSON.stringify(value) + '\\n'));
  const replay = (options) => ({ externals: options.externals, replayDatabase: options.replayDatabase ?? null });
  export const executor = {
    dialect: 'fixture',
    checkpoint() {},
    apply() {},
    adopt: (target, prefix, verifySchema, desired, options) =>
      record({ ids: prefix.map((file) => file.id), desired: desired !== undefined, ...replay(options) }),
    compact: (migrations, options) =>
      Effect.as(record({ ids: migrations.map((file) => file.id), ...replay(options) }), 'SELECT 1;\\n'),
  };`;

const fixture = async () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-replay-"));
  const migrations = join(cwd, "migrations");
  for (const names of [["a"], ["a", "b"], ["a", "b", "c"]]) {
    await Effect.runPromise(
      generateMigration(dialect, model(...names), migrations, undefined, undefined, () =>
        Effect.succeed(true),
      ),
    );
  }
  writeFileSync(join(cwd, "driver.mjs"), driver(JSON.stringify(import.meta.resolve("effect"))));
  writeFileSync(join(cwd, "uncutsql.config.json"), JSON.stringify({ driver: "./driver.mjs" }));
  return {
    calls: () =>
      readFileSync(join(cwd, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    close: () => rmSync(cwd, { force: true, recursive: true }),
    run: (...args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
        { cwd, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
    },
  };
};

const url = "postgresql://replay@localhost/empty";

// The fixture configures no dialect, so adopt skips the data check with --confirm-data.
test("adopt passes the lock externals and --replay-database at every N", async () => {
  const f = await fixture();
  try {
    f.run("adopt", "target", "2", "--replay-database", url, "--confirm-data");
    f.run("adopt", "target", "3", `--replay-database=${url}`, "--confirm-data");
    f.run("adopt", "target", "2", "--confirm-data");
    assert.deepEqual(f.calls(), [
      { desired: false, externals, ids: [1, 2], replayDatabase: url },
      { desired: true, externals, ids: [1, 2, 3], replayDatabase: url },
      { desired: false, externals, ids: [1, 2], replayDatabase: null },
    ]);
  } finally {
    f.close();
  }
});

for (const id of [2, 3]) {
  test(`compact ${id} of 3 passes the lock externals and --replay-database`, async () => {
    const f = await fixture();
    try {
      f.run("compact", String(id), "--yes", "--replay-database", url);
      assert.deepEqual(f.calls(), [
        { externals, ids: [1, 2, 3].slice(0, id), replayDatabase: url },
      ]);
    } finally {
      f.close();
    }
  });
}

test("compact without --replay-database passes no replay database", async () => {
  const f = await fixture();
  try {
    f.run("compact", "3", "--yes");
    assert.deepEqual(f.calls(), [{ externals, ids: [1, 2, 3], replayDatabase: null }]);
  } finally {
    f.close();
  }
});
