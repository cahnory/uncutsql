// CLI end-to-end against native PostgreSQL 18.7 (ADR 0004, Decision 7). The same command sequence
// as `apply.test.ts`, with the PostgreSQL dialect and driver selected in `uncutsql.config.json`
// and a `postgresql://` URI target. `UNCUTSQL_POSTGRES_URL` selects an external server and
// `UNCUTSQL_POSTGRES=off` skips the file with its reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nativeServer, pinnedVersionNum } from "@uncutsql/postgresql/native-testing";

const server = nativeServer();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));

const project = () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-postgresql-"));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: import.meta.resolve("@uncutsql/postgresql"),
      driver: import.meta.resolve("@uncutsql/postgresql-driver"),
    }),
  );
  return cwd;
};
const run = (cwd: string, args: string[], input = "") =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input });

test("the native server is PostgreSQL 18.7", { skip: server.skip }, async () => {
  await server.withDatabase(async (client) => {
    const { rows } = await client.query("SELECT current_setting('server_version_num') AS v");
    assert.equal(rows[0].v, pinnedVersionNum);
  });
});

test(
  "CLI generates, applies, detects drift and rolls back PostgreSQL migrations",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      const url = target.url(client.database!);
      const cwd = project();
      const ok = (args: string[], input = "") => {
        const result = run(cwd, args, input);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const rows = async (sql: string) => (await client.query(sql)).rows;
      const history = async () =>
        (await rows('SELECT id FROM public."__uncutsql_migrations" ORDER BY id')).map(
          (row) => row.id,
        );
      try {
        ok(["generate", "-"], "CREATE TABLE t (id integer PRIMARY KEY, name text);");
        assert.equal(ok(["apply", url]), "Applied 000001.sql.\n");
        await client.query("INSERT INTO t VALUES (7, 'Ada')");

        ok(
          ["generate", "-"],
          "CREATE TABLE t (id integer PRIMARY KEY, name text UNIQUE, email text);",
        );
        const lockPath = join(cwd, "migrations", "uncutsql.lock.json");
        const lock = readFileSync(lockPath, "utf8");
        assert.equal(JSON.parse(lock).dialect, "postgresql");
        assert.equal(ok(["apply", url]), "Applied 000002.sql.\n");
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.deepEqual(await history(), [1, 2]);
        assert.equal(ok(["apply", url]), "Database is up to date.\n");
        assert.equal(readFileSync(lockPath, "utf8"), lock);

        ok(
          ["generate", "-"],
          "CREATE TABLE t (id integer PRIMARY KEY, name text UNIQUE, email text, age integer);",
        );
        await client.query("ALTER TABLE t ADD COLUMN unexpected text");
        const drift = run(cwd, ["apply", url]);
        assert.equal(drift.status, 1);
        assert.equal(drift.stdout, "");
        assert.match(drift.stderr, /last applied snapshot/);
        assert.deepEqual(await history(), [1, 2]);
        await client.query("ALTER TABLE t DROP COLUMN unexpected");
        assert.equal(ok(["apply", url]), "Applied 000003.sql.\n");
        assert.deepEqual(await history(), [1, 2, 3]);

        assert.match(ok(["down", url]), /Rolled back 000003.sql/);
        assert.deepEqual(await history(), [1, 2]);
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.match(ok(["up", url]), /Applied 000003.sql/);

        for (const [args, message] of [
          [["adopt", url, "1"], /Driver does not support adoption/],
          [["compact", "2", "--yes"], /Driver does not support compaction/],
          [["extract", url, "-"], /Driver does not support schema extraction/],
        ] as const) {
          const result = run(cwd, [...args]);
          assert.equal(result.status, 1, `${args[0]}: ${result.stderr}`);
          assert.match(result.stderr, message);
        }
        assert.deepEqual(await history(), [1, 2, 3]);
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

test("the CLI package has no PostgreSQL dependency", () => {
  const cli = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@uncutsql/cli/package.json")), "utf8"),
  );
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const name of Object.keys(cli[field] ?? {})) {
      assert.doesNotMatch(name, /postgres|^pg$/, `${field} of @uncutsql/cli`);
    }
  }
});
