// CLI end-to-end against a local D1 (Miniflare 4.20260730.0, ADR 0016 Decision 9 slice 7): the
// D1 dialect and driver selected in `uncutsql.config.json` and a `d1-local://` target in a
// temporary directory. The sequence generates, applies, rebuilds a referenced table that has child
// rows, rolls back, adopts, and runs codegen. `UNCUTSQL_D1=off` skips the file with its reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Miniflare } from "miniflare";

const skip = process.env.UNCUTSQL_D1 === "off" ? "UNCUTSQL_D1=off: local D1 checks skipped" : false;
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));

const schema = `CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE CASCADE, note TEXT);`;
// A NOT NULL column cannot be added in place: `parent`, which `child` references, is rebuilt.
const rebuilt = schema.replace("name TEXT", "name TEXT NOT NULL DEFAULT ''");
const grown = `${rebuilt}\nCREATE INDEX child_parent ON child (parent_id);`;

const project = () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "uncutsql-d1-")));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: import.meta.resolve("@uncutsql/d1"),
      driver: import.meta.resolve("@uncutsql/d1-driver"),
      experimentalDialect: "d1",
      experimentalDriver: "d1",
      generators: {
        db: {
          mapper: "application",
          output: "./generated",
          plugin: import.meta.resolve("@uncutsql/generator-kysely"),
        },
      },
      mappers: { application: { plugin: import.meta.resolve("@uncutsql/typescript") } },
      schema: "./schema.sql",
    }),
  );
  return cwd;
};
const run = (cwd: string, args: string[], input = "") =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input });

/** Runs `sql` on the local database `id` in `persist`, closing Miniflare before returning. */
const query = async (persist: string, id: string, sql: string) => {
  const miniflare = new Miniflare({
    d1Databases: { DB: id },
    d1Persist: persist,
    modules: true,
    script: "export default {};",
  });
  try {
    const db = await miniflare.getD1Database("DB");
    return (await db.prepare(sql).all()).results as Record<string, unknown>[];
  } finally {
    await miniflare.dispose();
  }
};

test(
  "CLI generates, applies, rebuilds, rolls back, adopts and generates code on local D1",
  { skip },
  async () => {
    const cwd = project();
    const persist = join(cwd, "d1");
    const target = (id: string) => `d1-local://${id}?persist=${encodeURIComponent(persist)}`;
    const app = target("app");
    const ok = (args: string[], input = "") => {
      const result = run(cwd, args, input);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const rows = (sql: string, id = "app") => query(persist, id, sql);
    const history = async (id = "app") =>
      (await rows('SELECT id FROM "__uncutsql_migrations" ORDER BY id', id)).map((row) => row.id);
    const data = async () => ({
      child: await rows("SELECT * FROM child ORDER BY id"),
      parent: await rows("SELECT * FROM parent ORDER BY id"),
    });
    try {
      ok(["generate", "-"], schema);
      assert.equal(
        JSON.parse(readFileSync(join(cwd, "migrations/uncutsql.lock.json"), "utf8")).dialect,
        "d1",
      );
      assert.equal(ok(["apply", app]), "Applied 000001.up.sql.\n");
      await rows("INSERT INTO parent VALUES (1, 'a'), (2, 'b')");
      await rows("INSERT INTO child VALUES (1, 1, 'x'), (2, 2, 'y'), (3, 1, 'z')");
      const seeded = await data();

      ok(["generate", "-"], rebuilt);
      const second = readFileSync(join(cwd, "migrations/000002.up.sql"), "utf8");
      assert.match(second, /__uncutsql_rebuild/);
      assert.doesNotMatch(second, /\b(BEGIN|COMMIT)\b|foreign_keys\s*=\s*OFF/i);
      assert.equal(ok(["apply", app]), "Applied 000002.up.sql.\n");
      assert.deepEqual(await data(), seeded);
      assert.deepEqual(await rows("SELECT * FROM pragma_foreign_key_check(NULL, 'main')"), []);
      assert.equal(ok(["apply", app]), "Database is up to date.\n");

      ok(["generate", "-"], grown);
      assert.equal(ok(["apply", app]), "Applied 000003.up.sql.\n");
      assert.deepEqual(await history(), [1, 2, 3]);
      assert.match(ok(["down", app]), /Rolled back 000003.down.sql/);
      assert.match(ok(["down", app]), /Rolled back 000002.down.sql/);
      assert.deepEqual(await history(), [1]);
      assert.deepEqual(await data(), seeded);
      assert.match(ok(["up", app]), /Applied 000002.up.sql/);
      assert.deepEqual(await history(), [1, 2, 3]);
      assert.deepEqual(await data(), seeded);
      // The rebuilt foreign key still cascades.
      await rows("DELETE FROM parent WHERE id = 1");
      assert.deepEqual(await rows("SELECT id FROM child ORDER BY id"), [{ id: 2 }]);

      // Adoption: an untracked database at migration 1 is verified, then continues normally.
      const legacy = target("legacy");
      for (const statement of schema.split(";").filter((item) => item.trim())) {
        await rows(statement, "legacy");
      }
      const untracked = run(cwd, ["apply", legacy]);
      assert.equal(untracked.status, 1);
      assert.match(untracked.stderr, /Use adopt <database> <migration-number>/);
      // The generated rebuild of migration 2 holds a data statement, so adopt asks for the flag first.
      assert.match(
        run(cwd, ["adopt", legacy, "2"]).stderr,
        /Migrations hold data statements: 000002\.up\.sql/,
      );
      assert.match(
        run(cwd, ["adopt", legacy, "2", "--confirm-data"]).stderr,
        /schema differs|differs/,
      );
      ok(["adopt", legacy, "1"]);
      assert.deepEqual(await history("legacy"), [1]);
      assert.match(run(cwd, ["adopt", legacy, "1"]).stderr, /already contains/);
      assert.equal(ok(["apply", legacy]), "Applied 000002.up.sql, 000003.up.sql.\n");

      const compact = run(cwd, ["compact", "2", "--yes"]);
      assert.equal(compact.status, 1);
      assert.match(compact.stderr, /Driver does not support compaction/);

      writeFileSync(join(cwd, "schema.sql"), grown);
      ok(["codegen"]);
      const database = readFileSync(join(cwd, "generated/database.ts"), "utf8");
      assert.match(database, /"parent_id": Generated<ParentId \| null>;/);
      assert.match(database, /"name": Generated<string>;/);
      assert.equal(run(cwd, ["codegen", "--check"]).status, 0);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);

test("the CLI package has no D1 dependency", () => {
  const cli = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@uncutsql/cli/package.json")), "utf8"),
  );
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const name of Object.keys(cli[field] ?? {})) {
      assert.doesNotMatch(
        name,
        /\bd1\b|miniflare|wrangler|cloudflare/i,
        `${field} of @uncutsql/cli`,
      );
    }
  }
});
