// ADR 0034, slice PGA-14-2: adopt Hoppscotch's database, which UncutSQL did not create, through
// the CLI. The committed files of `examples/postgresql-adoption` are what each step must write.
// `UNCUTSQL_POSTGRES_URL` selects an external PostgreSQL 18.7 server and `UNCUTSQL_POSTGRES=off`
// skips the native test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nativeServer } from "@uncutsql/postgresql/native-testing";

const server = nativeServer();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));
const example = fileURLToPath(new URL("../examples/postgresql-adoption", import.meta.url));
const externals = "3-externals.uncut.sql";
const users = join("6-tables", "public", "user.uncut.sql");

const run = (cwd: string, args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

// A temporary project holding the example's configuration and the given parts of it. The
// configuration names packages, which resolve through the demo's `node_modules`.
const project = (parts: readonly string[]) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-postgresql-adoption-"));
  for (const part of ["uncutsql.config.json", ...parts]) {
    cpSync(join(example, part), join(cwd, part), { recursive: true });
  }
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  return cwd;
};

const read = (...path: string[]) => readFileSync(join(...path), "utf8");

const tree = (root: string) =>
  Object.fromEntries(
    readdirSync(root, { encoding: "utf8", recursive: true })
      .filter((file) => statSync(join(root, file)).isFile())
      .sort()
      .map((file) => [file, read(root, file)]),
  );

test(
  "CLI adopts the Hoppscotch database, references auth.users, and generates code",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      await server.withDatabase(async (replay) => {
        await server.withDatabase(async (fresh) => {
          const url = target.url(client.database!);
          const freshUrl = target.url(fresh.database!);
          const cwd = project(["generated"]);
          const ok = (args: string[]) => {
            const result = run(cwd, args);
            assert.equal(result.status, 0, result.stdout + result.stderr);
            return result;
          };
          const history = async () =>
            (
              await client.query('SELECT id FROM public."__uncutsql_migrations" ORDER BY id')
            ).rows.map((row) => row.id);
          const authCatalog = async () =>
            (
              await client.query(`SELECT c.relname, c.relkind, a.attname,
                  format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull
                FROM pg_class c
                LEFT JOIN pg_attribute a
                  ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                WHERE c.relnamespace = 'auth'::regnamespace
                ORDER BY c.relname, a.attnum`)
            ).rows;
          const committed = (...path: string[]) => read(example, ...path);
          const schema = join(cwd, "schema");
          try {
            const auth = read(example, "auth.sql");
            await client.query(auth);
            await fresh.query(auth);
            const upstream = join(example, "upstream", "migrations");
            const directories = readdirSync(upstream).sort();
            assert.equal(directories.length, 22);
            for (const directory of directories) {
              await client.query(read(upstream, directory, "migration.sql"));
            }
            const unmanaged = await authCatalog();

            // Nothing references auth yet: no declaration and no omission.
            assert.equal(ok(["extract", url, "schema"]).stderr, "");
            assert.equal(existsSync(join(schema, externals)), false);
            const { [externals]: declaration, ...before } = tree(join(example, "schema"));
            assert.ok(declaration);
            const change = [
              '  "authUserId" UUID,\n',
              '  CONSTRAINT "User_authUserId_fkey" FOREIGN KEY ("authUserId") REFERENCES auth.users (id),\n',
            ];
            for (const line of change) {
              assert.ok(before[users]!.includes(line), line);
              before[users] = before[users]!.replace(line, "");
            }
            assert.deepEqual(tree(schema), before);

            ok(["generate", "schema"]);
            for (const file of ["000001.up.sql", "000001.down.sql"]) {
              assert.equal(read(cwd, "migrations", file), committed("migrations", file), file);
            }

            assert.equal(
              ok(["adopt", url, "1"]).stdout,
              "Initialized database history through migration 1.\n",
            );
            assert.deepEqual(await history(), [1]);
            assert.equal(ok(["apply", url]).stdout, "Database is up to date.\n");

            await client.query(`INSERT INTO public."User" (uid) VALUES ('ada')`);
            for (const file of [externals, users]) {
              writeFileSync(join(schema, file), committed("schema", file));
            }
            ok(["generate", "schema", "--confirm-externals"]);
            for (const file of ["000002.down.sql", "000002.up.sql", "uncutsql.lock.json"]) {
              assert.equal(read(cwd, "migrations", file), committed("migrations", file), file);
            }

            assert.equal(ok(["apply", url]).stdout, "Applied 000002.up.sql.\n");
            assert.equal(ok(["apply", url]).stdout, "Database is up to date.\n");
            assert.deepEqual(await history(), [1, 2]);
            assert.deepEqual(
              (await client.query('SELECT uid, "authUserId" FROM public."User"')).rows,
              [{ authUserId: null, uid: "ada" }],
            );

            assert.equal(ok(["extract", url, "after"]).stderr, "");
            assert.deepEqual(tree(join(cwd, "after")), tree(join(example, "schema")));
            ok(["codegen", "--check"]);

            ok(["compact", "2", "--yes", "--replay-database", target.url(replay.database!)]);
            assert.equal(ok(["apply", freshUrl]).stdout, "Applied baseline-000002.up.sql.\n");
            assert.equal(ok(["extract", freshUrl, "rebuilt"]).stderr, "");
            assert.deepEqual(tree(join(cwd, "rebuilt")), tree(join(example, "schema")));

            assert.deepEqual(await authCatalog(), unmanaged);
          } finally {
            rmSync(cwd, { force: true, recursive: true });
          }
        });
      });
    });
  },
);

test("PostgreSQL adoption demo checks its generated code offline and compiles it", (t) => {
  const cwd = project(["schema", "generated"]);
  t.after(() => rmSync(cwd, { force: true, recursive: true }));

  const check = run(cwd, ["codegen", "--check"]);
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(read(cwd, "generated", "database.ts"), /"authUserId": Generated<string \| null>/);

  const compile = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--allowImportingTsExtensions",
      "--strict",
      "--skipLibCheck",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "generated/database.ts",
      "generated/models.ts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
});
