import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type {
  DatabaseExternals,
  Dialect,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { applyGenerated } from "../src/apply.ts";
import { compactGenerated } from "../src/compact.ts";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
// The CLI does not depend on the dialects, so this one is loaded from its source.
const dialectUrl = new URL("../../postgresql/src/index.ts", import.meta.url).href;
const effect = JSON.stringify(import.meta.resolve("effect"));
const { dialect } = (await import(dialectUrl)) as { dialect: Dialect<unknown, unknown> };

const users = "DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY, email text);";
const session = "DECLARE EXTERNAL FUNCTION auth.session() RETURNS uuid;";
const a = "CREATE TABLE a (id integer);";
const posts = "CREATE TABLE posts (author uuid REFERENCES auth.users (id));";
const logs = "CREATE TABLE logs (session uuid DEFAULT auth.session());";
const plainLogs = "CREATE TABLE logs (session uuid);";
const declared = `${users}\n${session}\n${a}`;

/** A chain generated from `schemas`, one migration each. */
const project = (t: TestContext, ...schemas: string[]) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-apply-externals-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const path = (name: string) => join(cwd, name);
  const put = (name: string, content: string) => writeFileSync(path(name), content);
  const configure = (config: object) => put("uncutsql.config.json", JSON.stringify(config));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  configure({ dialect: dialectUrl, schema: "schema.sql" });
  for (const sql of schemas) {
    put("schema.sql", sql);
    const result = run("generate", "--confirm-externals");
    assert.equal(result.status, 0, result.stderr);
  }
  const directory = path("migrations");
  const migration = (id: number, half = "up") => join(directory, `00000${id}.${half}.sql`);
  const lockPath = join(directory, "uncutsql.lock.json");
  const lock = () =>
    JSON.parse(readFileSync(lockPath, "utf8")) as { database: { externals: DatabaseExternals } };
  /** Appends a statement to a migration, then recomputes every hash so the chain holds. */
  const append = (id: number, statement: string) => {
    let parent = "root";
    for (let current = 1; current <= schemas.length; current++) {
      let sql = readFileSync(migration(current), "utf8");
      if (current === id) {
        sql = `${sql.trimEnd()}\n${statement}\n`;
      }
      sql = sql.replace(/^(-- uncutsql-chain v1 )\S+/, `$1${parent}`);
      writeFileSync(migration(current), sql);
      parent = hashMigrationPair(sql, readFileSync(migration(current, "down")));
    }
    writeFileSync(lockPath, JSON.stringify({ ...lock(), lastMigrationSha256: parent }));
  };
  const at = (id: number): MigrationCheckpoint => ({
    id,
    sha256: id
      ? hashMigrationPair(readFileSync(migration(id)), readFileSync(migration(id, "down")))
      : null,
  });
  /** Runs `applyGenerated` with an executor that records the sources it receives. */
  const record = async (direction: "up" | "down", checkpoint: MigrationCheckpoint) => {
    let sources: readonly MigrationSource[] = [];
    const warnings: string[] = [];
    const execute: MigrationExecutor["apply"] = (_target, migrations) =>
      Effect.sync(() => {
        sources = migrations;
        return { appliedIds: [], lastAppliedId: checkpoint.id };
      });
    await Effect.runPromise(
      applyGenerated(
        {
          apply: execute,
          checkpoint: () => Effect.succeed(checkpoint),
          dialect: "postgresql",
          rollback: execute,
        },
        "target",
        directory,
        direction,
        {
          dialect: Effect.succeed(dialect),
          onWarning: (warning) => Effect.sync(() => void warnings.push(warning)),
        },
      ),
    );
    return { sources, warnings };
  };
  return { append, at, configure, cwd, directory, lock, migration, put, record, run };
};

/** The names used, with the columns and keys of each table. */
const used = (externals: DatabaseExternals | undefined) => {
  assert.ok(externals);
  return [
    ...(externals.tables ?? []).map(
      (table) =>
        `${table.name}(${table.columns.map((column) => column.name).join(",")}) ${table.constraints
          .map((constraint) => constraint.kind)
          .join(",")}`,
    ),
    ...(externals.functions ?? []).map((fn) => `${fn.name}()`),
  ];
};

test("apply and down set what each migration relies on", async (t) => {
  const f = project(
    t,
    declared,
    `${declared}\n${posts}`,
    `${declared}\n${posts}\n${logs}`,
    `${declared}\n${posts}\n${plainLogs}`,
  );

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  assert.deepEqual(
    up.sources.map((source) => used(source.externals)),
    [[], ["users(id) PrimaryKey"], ["session()"], []],
  );

  const rest = await f.record("up", f.at(2));
  assert.deepEqual(
    rest.sources.map((source) => used(source.externals)),
    [["session()"], []],
  );

  // The down script of migration 4 restores the default.
  const down = await f.record("down", f.at(4));
  assert.deepEqual(down.warnings, []);
  const script = down.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(used(script.externals), ["session()"]);

  const none = await f.record("up", f.at(4));
  assert.deepEqual(none, { sources: [], warnings: [] });
});

test("apply derives externals from a compacted baseline", async (t) => {
  const baselineSchema = `${declared}\n${posts}`;
  const f = project(t, declared, baselineSchema, `${baselineSchema}\n${logs}`);
  // No server here: the driver's rendering is the first migration of the schema at the baseline.
  const fresh = project(t, baselineSchema);
  const rendered = readFileSync(fresh.migration(1), "utf8");
  await Effect.runPromise(
    compactGenerated(
      {
        compact: () => Effect.succeed(rendered.slice(rendered.indexOf("\n") + 1)),
        dialect: "postgresql",
      } as unknown as MigrationExecutor,
      f.directory,
      2,
      () => Effect.succeed(true),
    ),
  );

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  assert.deepEqual(
    up.sources.map((source) => [source.id, used(source.externals)]),
    [
      [2, ["users(id) PrimaryKey"]],
      [3, ["session()"]],
    ],
  );
  const baseline = { id: 2, sha256: up.sources[0]!.baselineCheckpoint! };
  const later = await f.record("up", baseline);
  assert.deepEqual(
    later.sources.map((source) => used(source.externals)),
    [["session()"]],
  );
});

for (const [name, statement, reason] of [
  ["a statement not supported yet", "FROBNICATE;", /000002\.up\.sql:\d+: .*not supported yet/],
  ["a failed precondition", "DROP TABLE missing;", /000002\.up\.sql: statement \d+: .*missing/],
] as const) {
  test(`${name}: that migration and the later ones rely on every external`, async (t) => {
    const f = project(t, declared, `${declared}\n${posts}`, `${declared}\n${posts}\n${logs}`);
    f.append(2, statement);
    const all = f.lock().database.externals;

    const up = await f.record("up", f.at(0));
    assert.deepEqual(used(up.sources[0]!.externals), []);
    assert.deepEqual(up.sources[1]!.externals, all);
    assert.deepEqual(up.sources[2]!.externals, all);
    assert.equal(up.warnings.length, 1);
    assert.match(up.warnings[0]!, reason);
    assert.match(up.warnings[0]!, /Migration 2 and the later ones/);

    const down = await f.record("down", f.at(3));
    const script = down.sources[0]!.down!;
    assert.ok("sql" in script);
    assert.deepEqual(script.externals, all);
    assert.match(down.warnings[0]!, reason);
    assert.match(down.warnings[0]!, /down script of migration 3/);

    // A rollback does not read the files after the tip.
    const before = await f.record("down", f.at(1));
    assert.deepEqual(before.warnings, []);
  });
}

test("apply and down need a dialect only when the lock has externals", (t) => {
  const driver = `import { writeFileSync } from "node:fs";
     import { Effect } from ${effect};
     const execute = (_target, migrations) => Effect.sync(() => {
       writeFileSync("sources.json", JSON.stringify(migrations));
       return { appliedIds: [], lastAppliedId: 0 };
     });
     export const executor = {
       dialect: "postgresql",
       apply: execute,
       rollback: execute,
       checkpoint: () => Effect.succeed({ id: 0, sha256: null }),
     };`;
  for (const [schema, external] of [
    [`${declared}\n${posts}`, true],
    [a, false],
  ] as const) {
    const f = project(t, schema);
    f.put("driver.mjs", driver);
    f.configure({ driver: "./driver.mjs" });
    const sources = join(f.cwd, "sources.json");
    for (const command of ["apply", "up", "down"]) {
      const result = f.run(command, "target");
      if (external) {
        assert.equal(result.status, 1, command);
        assert.match(result.stderr, /Select a dialect with --dialect or configuration/);
        assert.ok(!existsSync(sources));
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(readFileSync(sources, "utf8"), /"externals"/);
      }
    }
    if (external) {
      f.configure({ dialect: dialectUrl, driver: "./driver.mjs" });
      const result = f.run("apply", "target");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.match(readFileSync(sources, "utf8"), /"externals"/);

      f.append(1, "FROBNICATE;");
      assert.match(
        f.run("apply", "target").stderr,
        /Warning: .*000001\.up\.sql:\d+: .*not supported/,
      );
    }
  }
});
