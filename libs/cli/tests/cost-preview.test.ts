// The cost preview `finalize` and the direct `generate` path print (ADR 0049 Decision 7).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));

/** A project of `dialect`, which needs no database: neither command opens one. */
const withProject = (dialect: "postgresql" | "sqlite", body: (project: Project) => void) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-cost-"));
  try {
    const read = (file: string) => readFileSync(join(cwd, file), "utf8");
    const write = (file: string, value: string) => writeFileSync(join(cwd, file), value);
    write(
      "uncutsql.config.json",
      JSON.stringify({
        dialect: new URL(`../../${dialect}/src/index.ts`, import.meta.url).href,
        schema: "schema.sql",
      }),
    );
    const run = (...args: string[]) => {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    /** Writes the schema and answers every question by its kind. */
    const decide = (schema: string, resolve: (kind: string) => object) => {
      write("schema.sql", schema);
      run("generate", "--write-decisions", "choices.json");
      const document = JSON.parse(read("choices.json"));
      assert.ok(document.decisions.length);
      for (const item of document.decisions) {
        item.resolution = resolve(item.kind);
      }
      write("choices.json", JSON.stringify(document));
    };
    body({ decide, read, run, write });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
};

interface Project {
  readonly decide: (schema: string, resolve: (kind: string) => object) => void;
  readonly read: (file: string) => string;
  readonly run: (...args: string[]) => string;
  readonly write: (file: string, value: string) => void;
}

/** The lines after `Updated <lock>`. */
const preview = (stdout: string) => stdout.slice(stdout.indexOf("\n", stdout.indexOf("Updated ")));

test("postgresql: finalize prints the preview of an expand, fill and contract", () => {
  const schema = (columns: string) => `CREATE TABLE person (id integer PRIMARY KEY, ${columns});
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TRIGGER seen BEFORE UPDATE ON person FOR EACH ROW EXECUTE FUNCTION touch();`;
  withProject("postgresql", ({ decide, read, run, write }) => {
    write("schema.sql", schema("full_name text"));
    run("generate");
    decide(schema("name text NOT NULL"), () => ({ action: "migrate" }));
    // A draft prints no preview.
    assert.doesNotMatch(run("generate", "--decisions", "choices.json"), /Cost preview|statement/);
    write(
      "migrations/draft.up.sql",
      read("migrations/draft.up.sql").replace(
        /^-- Contract$/m,
        "UPDATE person SET name = full_name;\n-- Contract",
      ),
    );
    // The trigger function is not modeled, so the fill asks about what it may change.
    run("finalize", "--write-decisions");
    write(
      "migrations/draft.decisions.json",
      read("migrations/draft.decisions.json").replaceAll(
        '{"action":"pending"}',
        '{"action":"accept"}',
      ),
    );
    assert.equal(
      preview(run("finalize")),
      `
Cost preview of 000002.up.sql:
  statement 2: ACCESS EXCLUSIVE lock: reads and writes of public.person wait until commit, through statement 3
  statement 3: may update every row of public.person
  statement 3: fires trigger seen on public.person
  statement 5: scans public.person to check NOT NULL
`,
    );
  });
});

test("sqlite: the direct generate path prints the preview of a rebuild", () => {
  const schema = (type: string) => `CREATE TABLE teams (id INTEGER PRIMARY KEY);
CREATE TABLE users (id INTEGER PRIMARY KEY, age ${type}, team INTEGER REFERENCES teams (id));
CREATE INDEX users_age ON users (age);`;
  withProject("sqlite", ({ decide, run, write }) => {
    write("schema.sql", schema("TEXT"));
    run("generate");
    decide(schema("INTEGER"), (kind) => ({
      action: kind === "type_change_loss" ? "guard" : "accept_failure",
    }));
    assert.equal(
      preview(run("generate", "--decisions", "choices.json")),
      `
Cost preview of 000002.up.sql:
  statement 3: write lock: writes of the database wait until commit, through statement 15
  statement 9: scans main.users to check a guard
  statement 12: scans main.users to check a guard
  statement 15: rewrites every row of main.users and rebuilds its indexes
  statement 18: builds index users_age on main.users
  statement 19: scans main.users to check a foreign key
`,
    );
  });
});

test("postgresql: a migration without a cost item prints no preview", () => {
  withProject("postgresql", ({ run, write }) => {
    write("schema.sql", "CREATE TABLE a (b text);");
    assert.match(run("generate"), /^Generated .*\nUpdated .*\n$/);
  });
});
