// CLI end-to-end against native DuckDB 2.0.1 (ADR 0014 Decision 8). The command sequence of
// `postgresql.test.ts`, with the DuckDB dialect and driver selected in `uncutsql.config.json` and a
// database file as the target, then the commands DuckDB does not support.
// `UNCUTSQL_DUCKDB=off` skips the file with its reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { bindings, instanceOptions, nativeEngine } from "@uncutsql/duckdb/native-testing";

const engine = nativeEngine();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));

const project = () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "uncutsql-duckdb-")));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: import.meta.resolve("@uncutsql/duckdb"),
      driver: import.meta.resolve("@uncutsql/duckdb-driver"),
      experimentalDialect: "duckdb",
      experimentalDriver: "duckdb",
    }),
  );
  return cwd;
};
const run = (cwd: string, args: string[], input = "") =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input });

/**
 * Runs `sql` on the database file and returns its rows. The instance is closed before returning,
 * so the file lock is free for the next CLI command.
 */
const query = async (path: string, sql: string): Promise<Record<string, unknown>[]> => {
  const { DuckDBInstance } = await bindings();
  const instance = await DuckDBInstance.create(path, { ...instanceOptions });
  try {
    const connection = await instance.connect();
    try {
      return (await connection.runAndReadAll(sql)).getRowObjectsJS() as Record<string, unknown>[];
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
};

test(
  "CLI generates, applies, rebuilds, detects drift and rolls back DuckDB migrations",
  { skip: engine.skip },
  async () => {
    const cwd = project();
    const target = "app.duckdb";
    const path = join(cwd, target);
    const ok = (args: string[], input = "") => {
      const result = run(cwd, args, input);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const rows = (sql: string) => query(path, sql);
    const history = async () =>
      (await rows('SELECT id FROM main."__uncutsql_migrations" ORDER BY id')).map((row) =>
        Number(row["id"]),
      );
    try {
      ok(["generate", "-"], "CREATE TABLE t (id INTEGER PRIMARY KEY, name VARCHAR);");
      assert.equal(ok(["apply", target]), "Applied 000001.up.sql.\n");
      await rows("INSERT INTO t VALUES (7, 'Ada')");

      // A CHECK cannot be added in place: the seeded table is rebuilt through a temporary copy.
      ok(
        ["generate", "-"],
        "CREATE TABLE t (id INTEGER PRIMARY KEY, name VARCHAR CHECK (name <> ''), email VARCHAR);",
      );
      const lockPath = join(cwd, "migrations", "uncutsql.lock.json");
      const lock = readFileSync(lockPath, "utf8");
      assert.equal(JSON.parse(lock).dialect, "duckdb");
      assert.match(
        readFileSync(join(cwd, "migrations", "000002.up.sql"), "utf8"),
        /Rebuilding table main\.t copies every row/,
      );
      assert.equal(ok(["apply", target]), "Applied 000002.up.sql.\n");
      assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
      assert.deepEqual(await history(), [1, 2]);
      assert.equal(ok(["apply", target]), "Database is up to date.\n");
      assert.equal(readFileSync(lockPath, "utf8"), lock);

      ok(
        ["generate", "-"],
        "CREATE TABLE t (id INTEGER PRIMARY KEY, name VARCHAR CHECK (name <> ''), email VARCHAR, age INTEGER);",
      );
      await rows("ALTER TABLE t ADD COLUMN unexpected VARCHAR");
      const drift = run(cwd, ["apply", target]);
      assert.equal(drift.status, 1);
      assert.equal(drift.stdout, "");
      assert.match(drift.stderr, /last applied snapshot/);
      assert.deepEqual(await history(), [1, 2]);
      await rows("ALTER TABLE t DROP COLUMN unexpected");
      assert.equal(ok(["apply", target]), "Applied 000003.up.sql.\n");
      assert.deepEqual(await history(), [1, 2, 3]);

      assert.match(ok(["down", target]), /Rolled back 000003.down.sql/);
      assert.deepEqual(await history(), [1, 2]);
      assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
      assert.match(ok(["up", target]), /Applied 000003.up.sql/);

      for (const [args, message] of [
        [["adopt", target, "1"], /Driver does not support adoption/],
        [["compact", "2", "--yes"], /Driver does not support compaction/],
        [["extract", target, "-"], /Driver does not support schema extraction/],
      ] as const) {
        const result = run(cwd, [...args]);
        assert.equal(result.status, 1, `${args[0]}: ${result.stderr}`);
        assert.match(result.stderr, message);
      }
      assert.deepEqual(await history(), [1, 2, 3]);
    } finally {
      rmSync(cwd, { recursive: true });
    }
  },
);

test("the CLI package has no DuckDB dependency", () => {
  const cli = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@uncutsql/cli/package.json")), "utf8"),
  );
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const name of Object.keys(cli[field] ?? {})) {
      assert.doesNotMatch(name, /duckdb/i, `${field} of @uncutsql/cli`);
    }
  }
});
