// CLI end-to-end on a libSQL file (libsql 0.5.29, ADR 0017 Decision 9 slice 6): the libSQL
// dialect and driver selected in `uncutsql.config.json` and a database file in a temporary
// directory. The sequence generates, applies, rebuilds a vector-indexed table and the table it
// references, rolls back, and runs codegen. `UNCUTSQL_LIBSQL=off` skips the file with its reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nativeEngine, withDatabase } from "@uncutsql/libsql/native-testing";

const { skip } = nativeEngine();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));

const schema = `CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE item (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE CASCADE, embedding F32_BLOB(3));
CREATE INDEX item_embedding ON item (libsql_vector_idx(embedding));`;
// A NOT NULL column cannot be added in place, and RANDOM ROWID is a table option: both tables are
// rebuilt, `item` with its vector index.
const rebuilt = schema
  .replace("name TEXT", "name TEXT NOT NULL DEFAULT ''")
  .replace("embedding F32_BLOB(3))", "embedding F32_BLOB(3)) RANDOM ROWID");
const grown = `${rebuilt}\nCREATE INDEX item_parent ON item (parent_id);`;

const project = () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "uncutsql-libsql-")));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: import.meta.resolve("@uncutsql/libsql"),
      driver: import.meta.resolve("@uncutsql/libsql-driver"),
      experimentalDialect: "libsql",
      experimentalDriver: "libsql",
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

test(
  "CLI generates, applies, rebuilds, rolls back and generates code on a libSQL file",
  { skip },
  async () => {
    const cwd = project();
    const app = join(cwd, "app.db");
    const ok = (args: string[], input = "") => {
      const result = run(cwd, args, input);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const rows = (sql: string) =>
      withDatabase(app, (database) => {
        try {
          const statement = database.prepare(sql);
          return statement.reader
            ? (statement.all() as Record<string, unknown>[])
            : (statement.run(), []);
        } catch (cause) {
          throw new Error(`${sql}: ${String(cause)}`, { cause });
        }
      });
    const history = async () =>
      (await rows('SELECT id FROM "__uncutsql_migrations" ORDER BY id')).map((row) => row.id);
    const data = async () => ({
      item: await rows("SELECT * FROM item ORDER BY id"),
      parent: await rows("SELECT * FROM parent ORDER BY id"),
    });
    const nearest = async () =>
      (
        await rows(
          "SELECT item.id FROM vector_top_k('item_embedding', vector32('[1, 0, 0]'), 1) AS top JOIN item ON item.rowid = top.id",
        )
      ).length;
    try {
      ok(["generate", "-"], schema);
      assert.equal(
        JSON.parse(readFileSync(join(cwd, "migrations/uncutsql.lock.json"), "utf8")).dialect,
        "libsql",
      );
      assert.equal(ok(["apply", app]), "Applied 000001.up.sql.\n");
      await rows("INSERT INTO parent VALUES (1, 'a'), (2, 'b')");
      await rows(
        "INSERT INTO item VALUES (1, 1, vector32('[1, 0, 0]')), (2, 2, vector32('[0, 1, 0]')), (3, 1, NULL)",
      );
      const seeded = await data();

      ok(["generate", "-"], rebuilt);
      const second = readFileSync(join(cwd, "migrations/000002.up.sql"), "utf8");
      assert.match(second, /__uncutsql_rebuild/);
      assert.match(second, /RANDOM ROWID/);
      assert.equal(ok(["apply", app]), "Applied 000002.up.sql.\n");
      assert.deepEqual(await data(), seeded);
      assert.equal(await nearest(), 1);
      assert.equal(ok(["apply", app]), "Database is up to date.\n");

      ok(["generate", "-"], grown);
      assert.equal(ok(["apply", app]), "Applied 000003.up.sql.\n");
      assert.deepEqual(await history(), [1, 2, 3]);
      assert.match(ok(["down", app]), /Rolled back 000003.down.sql/);
      assert.match(ok(["down", app]), /Rolled back 000002.down.sql/);
      assert.deepEqual(await history(), [1]);
      assert.deepEqual(await data(), seeded);
      assert.equal(await nearest(), 1);
      assert.match(ok(["up", app]), /Applied 000002.up.sql/);
      assert.deepEqual(await history(), [1, 2, 3]);
      assert.deepEqual(await data(), seeded);
      // The rebuilt foreign key still cascades.
      await rows("DELETE FROM parent WHERE id = 1");
      assert.deepEqual(await rows("SELECT id FROM item ORDER BY id"), [{ id: 2 }]);

      writeFileSync(join(cwd, "schema.sql"), grown);
      ok(["codegen"]);
      const database = readFileSync(join(cwd, "generated/database.ts"), "utf8");
      // The vector column is binary data.
      assert.match(database, /"embedding": Generated<Uint8Array \| null>;/);
      assert.match(database, /"name": Generated<string>;/);
      assert.equal(run(cwd, ["codegen", "--check"]).status, 0);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);

test("CLI finalizes and applies a libSQL data migration", { skip }, async () => {
  const cwd = project();
  const app = join(cwd, "app.db");
  const ok = (args: string[], input = "") => {
    const result = run(cwd, args, input);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const path = (name: string) => join(cwd, "migrations", name);
  const people = () =>
    withDatabase(app, (database) =>
      database
        .prepare("SELECT * FROM t ORDER BY id")
        .all()
        .map((row) => ({ ...(row as object) })),
    );
  try {
    ok(["generate", "-"], "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);");
    ok(["apply", app]);
    await withDatabase(app, (database) => database.exec("INSERT INTO t VALUES (1, 'Ada')"));
    ok(
      ["generate", "--draft", "-"],
      "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, email TEXT);",
    );
    const draft = readFileSync(path("draft.up.sql"), "utf8");
    const authored = [
      "UPDATE t SET name = 'Grace' WHERE id = 1;",
      "INSERT INTO t (id, name) VALUES (2, 'Cy');",
    ].join("\n");
    assert.match(draft, /^COMMIT;$/m);
    writeFileSync(
      path("draft.up.sql"),
      draft.replace(/^COMMIT;$/m, () => `${authored}\nCOMMIT;`),
    );
    ok(["finalize", "--write-decisions"]);
    const decisions = readFileSync(path("draft.decisions.json"), "utf8");
    const pending = '"resolution":{"action":"pending"}';
    assert.ok(decisions.includes(pending), decisions);
    writeFileSync(
      path("draft.decisions.json"),
      decisions.replaceAll(pending, '"resolution":{"action":"accept"}'),
    );
    ok(["finalize"]);
    assert.equal(ok(["apply", app]), "Applied 000002.up.sql.\n");
    assert.deepEqual(await people(), [
      { email: null, id: 1, name: "Grace" },
      { email: null, id: 2, name: "Cy" },
    ]);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

test("the CLI package has no libSQL dependency", () => {
  const cli = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@uncutsql/cli/package.json")), "utf8"),
  );
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const name of Object.keys(cli[field] ?? {})) {
      assert.doesNotMatch(name, /libsql|turso/i, `${field} of @uncutsql/cli`);
    }
  }
});
