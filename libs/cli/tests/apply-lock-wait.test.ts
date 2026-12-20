import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect, Result } from "effect";

import type { ExecutionOptions, MigrationCheckpoint, MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { applyGenerated } from "../src/apply.ts";
import type { ApplyOptions } from "../src/apply.ts";
import { resolveConfig } from "../src/config.ts";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
// The CLI does not depend on the dialects, so this one is loaded from its source.
const dialectUrl = new URL("../../postgresql/src/index.ts", import.meta.url).href;
const effect = JSON.stringify(import.meta.resolve("effect"));

const stop = "Nothing is applied while waiting; press Ctrl-C to stop.";
const empty: MigrationCheckpoint = { id: 0, sha256: null };

const project = (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-apply-lock-wait-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const put = (name: string, content: string) => writeFileSync(join(cwd, name), content);
  const configure = (config: object) =>
    put("uncutsql.config.json", JSON.stringify({ dialect: dialectUrl, ...config }));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  const generate = (sql: string) => {
    put("schema.sql", sql);
    const result = run("generate", "--confirm-externals");
    assert.equal(result.status, 0, result.stderr);
  };
  configure({ schema: "schema.sql" });
  generate("CREATE TABLE a (id integer);");
  const directory = join(cwd, "migrations");
  const writer = join(directory, ".uncutsql-generation.lock");
  /** Selects a fake driver whose `checkpoint` and runs execute the given effect bodies. */
  const driver = (checkpoint: string, execute: string, config: object = {}) => {
    put(
      "driver.mjs",
      `import { Effect } from ${effect};
const run = (_target, _migrations, _desired, _verify, _checkpoint, options) =>
  Effect.gen(function* () {
    ${execute}
  });
export const executor = {
  dialect: "postgresql",
  checkpoint: (_target, options) =>
    Effect.gen(function* () {
      ${checkpoint}
    }),
  apply: run,
  rollback: run,
};
`,
    );
    configure({ driver: "./driver.mjs", schema: "schema.sql", ...config });
  };
  return { cwd, directory, driver, generate, put, run, writer };
};

/** An executor that records the options and the migration IDs it receives. */
const recorder = (wait: boolean, checkpoint: MigrationCheckpoint = empty) => {
  const calls: { call: string; options: ExecutionOptions | undefined }[] = [];
  let ids: readonly number[] = [];
  const report = (call: string, options: ExecutionOptions | undefined) =>
    Effect.suspend(() => {
      calls.push({ call, options });
      return (wait && options?.onLockWait?.(`${call} waits`)) || Effect.void;
    });
  const execute =
    (call: string): MigrationExecutor["apply"] =>
    (_target, migrations, _desired, _verify, _checkpoint, options) => {
      ids = migrations.map(({ id }) => id);
      return Effect.as(report(call, options), { appliedIds: [], lastAppliedId: 0 });
    };
  const executor: MigrationExecutor = {
    apply: execute("apply"),
    checkpoint: (_target, options) => Effect.as(report("checkpoint", options), checkpoint),
    dialect: "postgresql",
    rollback: execute("rollback"),
  };
  return { calls, executor, ids: () => ids };
};

for (const direction of ["up", "down"] as const) {
  test(`${direction}: checkpoint and the run get the options; the first wait is reported`, async (t) => {
    const { directory } = project(t);
    const tip = direction === "up" ? empty : tipOf(directory);
    const { calls, executor } = recorder(true, tip);
    const messages: string[] = [];
    const options: ApplyOptions<never, never, never, never, never> = {
      onLockWait: (message) => Effect.sync(() => void messages.push(message)),
    };
    const command = applyGenerated(executor, "target", directory, direction, options);
    await Effect.runPromise(command);
    const run = direction === "up" ? "apply" : "rollback";
    assert.deepEqual(
      calls.map(({ call }) => call),
      ["checkpoint", run],
    );
    assert.ok(calls.every(({ options }) => options?.onLockWait));
    assert.deepEqual(messages, ["checkpoint waits"]);
    // Each execution of the command reports again.
    await Effect.runPromise(command);
    assert.deepEqual(messages, ["checkpoint waits", "checkpoint waits"]);
  });
}

const tipOf = (directory: string): MigrationCheckpoint => ({
  id: 1,
  sha256: hashMigrationPair(
    readFileSync(join(directory, "000001.up.sql")),
    readFileSync(join(directory, "000001.down.sql")),
  ),
});

test("without onLockWait the driver gets no callback", async (t) => {
  const { directory } = project(t);
  const { calls, executor } = recorder(true);
  await Effect.runPromise(applyGenerated(executor, "target", directory));
  assert.deepEqual(
    calls.map(({ options }) => options?.onLockWait),
    [undefined, undefined],
  );
});

test("checkpoint runs without the directory lock, and migrations are read after it", async (t) => {
  const { directory, generate, writer } = project(t);
  const { executor, ids } = recorder(false);
  await Effect.runPromise(
    applyGenerated(
      {
        ...executor,
        checkpoint: () =>
          Effect.sync(() => {
            assert.ok(!existsSync(writer));
            generate("CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);");
            return empty;
          }),
      },
      "target",
      directory,
    ),
  );
  assert.deepEqual(ids(), [1, 2]);
  assert.ok(!existsSync(writer));
});

test("the checks before checkpoint fail without calling it", async (t) => {
  const { cwd, directory, generate, put, writer } = project(t);
  const fails = async (executor: MigrationExecutor, from: string, message: RegExp) => {
    const result = await Effect.runPromise(Effect.result(applyGenerated(executor, "target", from)));
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, message);
  };
  const { calls, executor } = recorder(false);
  await fails(executor, join(cwd, "absent"), /absent/);
  await fails({ ...executor, dialect: "sqlite" }, directory, /dialect/i);
  put("migrations/.uncutsql-generation.lock", "");
  await fails(executor, directory, /Another command/);
  rmSync(writer);
  generate(
    "DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY);\nCREATE TABLE a (id integer);\nCREATE TABLE b (owner uuid REFERENCES auth.users (id));",
  );
  await fails(executor, directory, /select a dialect/);
  assert.deepEqual(calls, []);
});

const report = (message: string) => `yield* options.onLockWait(${JSON.stringify(message)});`;
const applied = "return { appliedIds: [1], lastAppliedId: 1 };";
const none = `return { id: 0, sha256: null };`;

for (const command of ["apply", "up"]) {
  test(`${command} prints a wait once, on stderr`, (t) => {
    const { driver, run } = project(t);
    driver(`${report("first wait")}\n${none}`, `${report("second wait")}\n${applied}`);
    const result = run(command, "target");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, `first wait\n${stop}\n`);
    assert.equal(result.stdout, "Applied 000001.up.sql.\n");
  });
}

test("down prints a wait of the run alone", (t) => {
  const { directory, driver, run } = project(t);
  driver(
    `return ${JSON.stringify(tipOf(directory))};`,
    `${report("run wait")}\nreturn { appliedIds: [], lastAppliedId: 0, rolledBackId: 1 };`,
  );
  const result = run("down", "target");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, `run wait\n${stop}\n`);
  assert.equal(result.stdout, "Rolled back 000001.down.sql.\n");
});

test("a run without a wait prints nothing extra", (t) => {
  const { driver, run } = project(t);
  driver(none, applied);
  const result = run("apply", "target");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "Applied 000001.up.sql.\n");
});

const forever = `yield* Effect.sleep("1 hour");`;
for (const waiting of ["checkpoint", "apply"]) {
  test(`SIGINT ends a process waiting in ${waiting} and leaves no writer file`, async (t) => {
    const { cwd, driver, generate, writer } = project(t);
    const wait = `${report("waiting")}\n${forever}`;
    if (waiting === "checkpoint") {
      driver(`${wait}\n${none}`, applied);
    } else {
      driver(none, `${wait}\n${applied}`);
    }
    const child = spawn(process.execPath, [cli, "apply", "target"], { cwd });
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    const exit = new Promise<NodeJS.Signals | null>((resolve) =>
      child.on("exit", (_code, signal) => resolve(signal)),
    );
    await new Promise<void>((resolve, reject) => {
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
        if (stderr.includes(stop)) {
          resolve();
        }
      });
      child.on("exit", () => reject(new Error(`exited before waiting: ${stderr}`)));
    });
    assert.ok(!existsSync(writer));
    generate("CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);");
    child.kill("SIGINT");
    assert.equal(await exit, "SIGINT");
    assert.ok(!existsSync(writer));
  });
}

// A defined managedSchemas list is validated when the configuration resolves, before
// applyGenerated can return early: with a checkpoint matching the lock and no lock externals,
// readProject never evaluates the lazy dialect option, so without the resolution-time validation
// these commands would reach the driver and report success instead of the configuration error.
for (const [managedSchemas, message] of [
  [[], "Configuration: managedSchemas must be a nonempty list of nonempty schema names"],
  [
    ["app"],
    'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet',
  ],
] as const) {
  for (const command of ["apply", "up", "down"]) {
    test(`${command} with managedSchemas ${JSON.stringify(managedSchemas)} refuses before the driver runs on a matching lock without externals`, (t) => {
      const { directory, driver, run } = project(t);
      driver(
        `return ${JSON.stringify(tipOf(directory))};`,
        `return { appliedIds: [], lastAppliedId: 1 };`,
        { managedSchemas },
      );
      const result = run(command, "target");
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(message), result.stderr);
      assert.ok(!result.stderr.includes("Database is up to date"), result.stderr);
      assert.ok(!result.stderr.includes("No applied migrations"), result.stderr);
      assert.ok(!result.stderr.includes("Rolled back"), result.stderr);
    });
  }
}

// The public resolveConfig is validated by default, so composing it with applyGenerated refuses
// a defined invalid list before applyGenerated (and its lazy dialect option) can reach the
// driver, even on a matching lock without externals.
for (const [managedSchemas, message] of [
  [[], "Configuration: managedSchemas must be a nonempty list of nonempty schema names"],
  [
    ["app"],
    'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet',
  ],
] as const) {
  test(`resolveConfig composed with applyGenerated refuses managedSchemas ${JSON.stringify(managedSchemas)} before the driver runs`, async (t) => {
    const { cwd, directory, put } = project(t);
    put(
      "uncutsql.config.json",
      JSON.stringify({ dialect: dialectUrl, managedSchemas, schema: "schema.sql" }),
    );
    const { calls, executor } = recorder(false);
    const result = await Effect.runPromise(
      Effect.result(
        resolveConfig({}, cwd).pipe(
          Effect.flatMap(() => applyGenerated(executor, "target", directory)),
        ),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure.message, message);
    assert.deepEqual(calls, []);
  });
}
