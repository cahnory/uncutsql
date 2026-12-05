// CLI end-to-end against native MariaDB 12.3.4 (ADR 0010 Decision 8, ADR 0012 Decision 8 slice
// 11). The command sequence of `mysql.test.ts`, with the MariaDB dialect and driver selected in
// `uncutsql.config.json` and a `mariadb://` target, then the commands MariaDB does not support,
// `codegen` included since the dialect has no semantic resolver.
// `UNCUTSQL_MARIADB_URL` selects an external server and `UNCUTSQL_MARIADB=off` skips the file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nativeServer } from "@uncutsql/mariadb/native-testing";

const server = nativeServer();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));

const project = () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-mariadb-"));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: import.meta.resolve("@uncutsql/mariadb"),
      driver: import.meta.resolve("@uncutsql/mariadb-driver"),
      experimentalDialect: "mariadb",
      experimentalDriver: "mariadb",
    }),
  );
  return cwd;
};
const run = (cwd: string, args: string[], input = "") =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input });

const table = (columns: string) =>
  `CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(100)${columns});`;

test(
  "CLI generates, applies, detects drift, resumes and rolls back MariaDB migrations",
  { skip: server.skip },
  async () => {
    await server.withDatabase(async (client) => {
      const rows = async (sql: string) =>
        (await client.query(sql))[0] as unknown as Record<string, unknown>[];
      const [current] = await rows("SELECT DATABASE() AS db");
      const target = await server.target(String(current!["db"]));
      assert.match(target, /^mariadb:\/\//);
      const cwd = project();
      const ok = (args: string[], input = "") => {
        const result = run(cwd, args, input);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const history = async () =>
        (await rows("SELECT id FROM `__uncutsql_migrations` ORDER BY id")).map((row) => row["id"]);
      try {
        ok(["generate", "-"], table(""));
        assert.equal(ok(["apply", target]), "Applied 000001.up.sql.\n");
        await client.query("INSERT INTO t VALUES (7, 'Ada')");

        ok(["generate", "-"], table(" UNIQUE, email VARCHAR(100)"));
        const lockPath = join(cwd, "migrations", "uncutsql.lock.json");
        const lock = readFileSync(lockPath, "utf8");
        assert.equal(JSON.parse(lock).dialect, "mariadb");
        assert.equal(ok(["apply", target]), "Applied 000002.up.sql.\n");
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.deepEqual(await history(), [1, 2]);
        assert.equal(ok(["apply", target]), "Database is up to date.\n");
        assert.equal(readFileSync(lockPath, "utf8"), lock);

        ok(["generate", "-"], table(" UNIQUE, email VARCHAR(100), age INT"));
        await client.query("ALTER TABLE t ADD COLUMN unexpected INT");
        const drift = run(cwd, ["apply", target]);
        assert.equal(drift.status, 1);
        assert.equal(drift.stdout, "");
        assert.match(drift.stderr, /last applied snapshot/);
        assert.deepEqual(await history(), [1, 2]);
        await client.query("ALTER TABLE t DROP COLUMN unexpected");
        assert.equal(ok(["apply", target]), "Applied 000003.up.sql.\n");
        assert.deepEqual(await history(), [1, 2, 3]);

        assert.match(ok(["down", target]), /Rolled back 000003.down.sql/);
        assert.deepEqual(await history(), [1, 2]);
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.match(ok(["up", target]), /Applied 000003.up.sql/);

        // Partial failure: a new table, then a UNIQUE key over seeded duplicates. MariaDB commits
        // each DDL statement, so apply stops at the key and resumes there once the data is fixed.
        await client.query(
          "INSERT INTO t (id, name, email) VALUES (8, 'Bob', 'x'), (9, 'Cy', 'x')",
        );
        ok(
          ["generate", "-"],
          `${table(" UNIQUE, email VARCHAR(100) UNIQUE, age INT")}\nCREATE TABLE u (id INT PRIMARY KEY);`,
        );
        const stopped = run(cwd, ["apply", target]);
        assert.equal(stopped.status, 1, stopped.stdout);
        assert.match(
          stopped.stderr,
          /Migration 4 stopped at statement \d+ of \d+ \(.*\): Duplicate entry 'x'/,
        );
        assert.match(stopped.stderr, /Fix the cause, then run apply again to resume/);
        assert.deepEqual(await history(), [1, 2, 3]);
        await client.query("UPDATE t SET email = 'y' WHERE id = 9");
        assert.equal(ok(["apply", target]), "Applied 000004.up.sql.\n");
        assert.deepEqual(await history(), [1, 2, 3, 4]);
        assert.equal(ok(["apply", target]), "Database is up to date.\n");

        for (const [args, message] of [
          [["adopt", target, "1"], /Driver does not support adoption/],
          [["compact", "2", "--yes"], /Driver does not support compaction/],
          [["extract", target, "-"], /Driver does not support schema extraction/],
        ] as const) {
          const result = run(cwd, [...args]);
          assert.equal(result.status, 1, `${args[0]}: ${result.stderr}`);
          assert.match(result.stderr, message);
        }
        assert.deepEqual(await history(), [1, 2, 3, 4]);
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

test("CLI codegen refuses MariaDB, which has no semantic resolver", () => {
  const cwd = project();
  try {
    writeFileSync(join(cwd, "schema.uncut.sql"), table(""));
    writeFileSync(
      join(cwd, "codegen.json"),
      JSON.stringify({
        dialect: import.meta.resolve("@uncutsql/mariadb"),
        experimentalDialect: "mariadb",
        generators: {
          db: {
            mapper: "application",
            output: "./generated",
            plugin: import.meta.resolve("@uncutsql/generator-kysely"),
          },
        },
        mappers: { application: { plugin: import.meta.resolve("@uncutsql/typescript") } },
        schema: "./schema.uncut.sql",
      }),
    );
    const result = run(cwd, ["codegen", "--config", "codegen.json"]);
    assert.equal(result.status, 1, result.stdout);
    assert.match(
      result.stderr,
      /Dialect "mariadb" does not support semantic schema resolution\. Select a dialect with resolveSemanticSchema\(\)\./,
    );
  } finally {
    rmSync(cwd, { recursive: true });
  }
});

test("the CLI package has no MariaDB dependency", () => {
  const cli = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@uncutsql/cli/package.json")), "utf8"),
  );
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const name of Object.keys(cli[field] ?? {})) {
      assert.doesNotMatch(name, /mariadb|mysql/, `${field} of @uncutsql/cli`);
    }
  }
});
