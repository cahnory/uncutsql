// Native checks of the driver against the pinned DuckDB engine (ADR 0014 Decision 7). They use the
// dialect's harness and skip under `UNCUTSQL_DUCKDB=off`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { nativeEngine, withTarget } from "@uncutsql/duckdb/native-testing";

import {
  instanceOptions,
  openInstance,
  serialize,
  supportedVersion,
  withDatabase,
} from "../src/connection.ts";

const engine = nativeEngine();
const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

const bindingsUrl = import.meta.resolve("@duckdb/node-api");

// Opens the file read-write in another process, prints "ready", and closes it after `holdMs`.
const childScript = `const { DuckDBInstance } = await import(process.argv[1]);
const instance = await DuckDBInstance.create(process.argv[2], JSON.parse(process.argv[3]));
console.log("ready");
setTimeout(() => { instance.closeSync(); process.exit(0); }, Number(process.argv[4]));`;

/** Holds `path` from a child process for `holdMs`; resolves once it holds the lock. */
const holdFromChild = async (
  path: string,
  holdMs: number,
): Promise<{ readonly exited: Promise<void> }> => {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      childScript,
      bindingsUrl,
      path,
      JSON.stringify(instanceOptions),
      String(holdMs),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk) => String(chunk).includes("ready") && resolve());
    child.on("exit", () => reject(new Error(`the child process did not open ${path}: ${stderr}`)));
  });
  return { exited };
};

const settings = (path: string) =>
  Effect.runPromise(
    withDatabase(path, {}, (connection) =>
      Effect.promise(async () => ({
        rows: (
          await connection.runAndReadAll(
            "SELECT name, value FROM duckdb_settings() WHERE name IN ('autoinstall_known_extensions', 'autoload_known_extensions', 'enable_external_access', 'preserve_identifier_case', 'enable_legacy_parser') ORDER BY name",
          )
        ).getRowObjectsJson(),
        version: (await connection.runAndReadAll("SELECT version() AS v")).getRowObjectsJson()[0]?.[
          "v"
        ],
      })),
    ),
  );

native(
  "an opened database has the instance options, no legacy parser and DuckDB v2.0.1",
  async () => {
    await withTarget(async (path) => {
      const observed = await settings(path);
      assert.equal(observed.version, supportedVersion);
      assert.deepEqual(
        observed.rows,
        Object.entries(instanceOptions).map(([name, value]) => ({ name, value })),
      );
    });
  },
);

native("a missing directory fails with the path and the engine's message", async () => {
  await withTarget(async (path) => {
    const missing = join(path, "..", "none", "app.duckdb");
    const error = await Effect.runPromise(Effect.flip(openInstance(missing)));
    assert.match(error.message, /^Cannot open the DuckDB database .*none\/app\.duckdb: .+/);
  });
});

native("another process's lock is retried, then reported with the engine's message", async () => {
  await withTarget(async (path) => {
    const { exited } = await holdFromChild(path, 1500);
    const error = await Effect.runPromise(Effect.flip(openInstance(path, { retryFor: 200 })));
    assert.match(
      error.message,
      new RegExp(
        `^Another process holds the DuckDB database ${path.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(DuckDB allows one writing process\\); retry when it has finished: IO Error: Could not set lock on file .*\\(PID \\d+\\)`,
      ),
    );
    // The default 5-second retry outlasts the child's remaining hold.
    const started = Date.now();
    const instance = await Effect.runPromise(openInstance(path));
    instance.closeSync();
    assert.ok(Date.now() - started > 100, "the open waited for the child to release the lock");
    await exited;
  });
});

native("a read-only open is refused while another process writes", async () => {
  await withTarget(async (path) => {
    const { exited } = await holdFromChild(path, 800);
    const error = await Effect.runPromise(
      Effect.flip(openInstance(path, { readOnly: true, retryFor: 100 })),
    );
    assert.match(error.message, /^Another process holds the DuckDB database/);
    await exited;
  });
});

native("two operations on one path in one process run one after the other", async () => {
  await withTarget(async (path) => {
    const events: string[] = [];
    const first = withDatabase(path, {}, (connection) =>
      Effect.promise(async () => {
        events.push("first opened");
        await connection.run("CREATE TABLE main.t (id INTEGER)");
        await new Promise((done) => setTimeout(done, 50));
        events.push("first done");
      }),
    );
    const second = withDatabase(path, {}, (connection) =>
      Effect.promise(async () => {
        events.push("second opened");
        return (
          await connection.runAndReadAll(
            "SELECT count(*)::INTEGER AS n FROM duckdb_tables() WHERE table_name = 't'",
          )
        ).getRowObjectsJson()[0]?.["n"];
      }),
    );
    const [, seen] = await Promise.all([
      Effect.runPromise(serialize(path, first)),
      Effect.runPromise(serialize(path, second)),
    ]);
    assert.deepEqual(events, ["first opened", "first done", "second opened"]);
    // The second operation sees the first one's committed table.
    assert.equal(seen, 1);
  });
});
