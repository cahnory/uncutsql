import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { LanguageService } from "@uncutsql/core";

import { downContext } from "../src/down-context.ts";
import { mysqlDialect, mysqlUrl, preamble, project } from "./mysql-externals-helpers.ts";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const skipped = "Skipped standalone down SQL. Use uncutsql verify to check the migration pair.\n";

for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: check analyzes a down against the schema after its up`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "uncutsql-down-"));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    const put = (file: string, text: string) => writeFileSync(join(cwd, file), text);
    const read = (file: string) => readFileSync(join(cwd, file), "utf8");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
    const ok = (...args: string[]) => {
      const result = run(...args);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const valid = (path: string) =>
      assert.equal(ok("check", path), "Valid supported SQL syntax.\n");
    const skip = (path: string, reason: RegExp) => {
      const output = ok("check", path);
      assert.ok(output.startsWith(`${skipped}Reason: `), output);
      assert.match(output, reason);
    };
    const invalid = (path: string, message: RegExp) => {
      const result = run("check", path);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, message);
    };
    put(
      "uncutsql.config.json",
      JSON.stringify({
        dialect: fileURLToPath(new URL(`../../${name}/src/index.ts`, import.meta.url)),
        migrations: "migrations",
        schema: "schema.sql",
      }),
    );
    put("schema.sql", "CREATE TABLE a (id integer NOT NULL PRIMARY KEY);");
    ok("generate");
    put("schema.sql", "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, label text);");
    ok("generate");

    // The tip's down is the generated one; `label` exists only after up 2.
    valid("migrations/000002.down.sql");
    // Reading through migration 1 does not reach the hash that covers its down.
    const firstDown = read("migrations/000001.down.sql");
    put("migrations/000001.down.sql", "DELETE FROM a WHERE id = 1;\nDROP TABLE a;\n");
    valid("migrations/000001.down.sql");
    put("migrations/000001.down.sql", "DELETE FROM a WHERE label = 'x';\n");
    invalid("migrations/000001.down.sql", /000001\.down\.sql: statement 1: .*label/);
    put("migrations/000001.down.sql", "DELETE FROM;\n");
    invalid("migrations/000001.down.sql", /000001\.down\.sql:1:/);
    put("migrations/000001.down.sql", "-- uncutsql-down unavailable: by hand\n");
    skip("migrations/000001.down.sql", /Reason: the down is unavailable: by hand/);
    put("migrations/000001.down.sql", firstDown);
    const tipDown = read("migrations/000002.down.sql");
    put("migrations/000002.down.sql", `${tipDown}\n`);
    skip("migrations/000002.down.sql", /does not match the lock's migration hash/);
    put("migrations/000002.down.sql", tipDown);

    put("schema.sql", "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, label text, note text);");
    ok("generate", "--draft");
    put("migrations/draft.down.sql", "DELETE FROM a WHERE note = 'x';\n");
    valid("migrations/draft.down.sql");
    put("migrations/draft.down.sql", "");
    valid("migrations/draft.down.sql");
    put("migrations/draft.down.sql", "DELETE FROM a WHERE missing = 'x';\n");
    invalid("migrations/draft.down.sql", /draft\.down\.sql: statement 1: .*missing/);

    const draftUp = read("migrations/draft.up.sql");
    put("migrations/draft.up.sql", `${draftUp}\nDELETE FROM absent;\n`);
    skip("migrations/draft.down.sql", /draft\.up\.sql: statement \d+: .*absent/);
    put("migrations/draft.up.sql", `${draftUp}\nnot sql;\n`);
    skip("migrations/draft.down.sql", /draft\.up\.sql:\d+: /);
    rmSync(join(cwd, "migrations/draft.up.sql"));
    skip("migrations/draft.down.sql", /draft\.up\.sql: ENOENT/);
    rmSync(join(cwd, "migrations/draft.down.sql"));

    put("migrations/000003.down.sql", "DROP TABLE a;\n");
    skip("migrations/000003.down.sql", /Orphan migration half: .*000003\.down\.sql/);
    rmSync(join(cwd, "migrations/000003.down.sql"));
    rmSync(join(cwd, "migrations/000002.up.sql"));
    skip("migrations/000002.down.sql", /Missing migration half: .*000002\.up\.sql/);

    put("migrations/baseline-000002.down.sql", "DROP TABLE absent;\n");
    skip("migrations/baseline-000002.down.sql", /a baseline down is not analyzed/);
  });
}

test("mysql: the context of a down analyzes it against the project's external tables", async (t) => {
  const f = project(t);
  const result = f.generate(
    `${preamble}DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, PRIMARY KEY (id));
CREATE TABLE app.posts (id INT NOT NULL, author INT NOT NULL, PRIMARY KEY (id), FOREIGN KEY (author) REFERENCES auth.users (id));`,
    { confirm: true },
  );
  assert.equal(result.status, 0, result.stderr);
  const down = f.down(1);
  const context = await Effect.runPromise(
    downContext(mysqlDialect, join(f.directory, "000001.down.sql"), down),
  );
  assert.ok("documents" in context, "skip" in context ? context.skip : "");
  const { languageService } = (await import(mysqlUrl)) as { languageService: LanguageService };
  const analysis = languageService.analyze(down, {
    documents: context.documents.map((document) => document.sql),
    ...(context.externals && { externals: context.externals }),
  });
  assert.ok(context.externals?.tables?.length);
  assert.deepEqual(analysis.diagnostics, []);
  assert.ok(analysis.ast);
  assert.notDeepEqual(
    languageService.analyze(down, { documents: context.documents.map(({ sql }) => sql) })
      .diagnostics,
    [],
  );
});
