import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { DatabaseDiff, DatabaseTable } from "@uncutsql/core";

import { diffRisks } from "../src/ci.ts";
import type { CiReport } from "../src/ci.ts";

// ADR 0076: `uncutsql ci` on a git repository holding a SQLite project.
const dialect = new URL("../../sqlite/src/index.ts", import.meta.url).href;
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const users = (columns: string) =>
  `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT${columns});\n`;

let cwd = "";
const path = (name: string) => join(cwd, name);
const run = (...args: string[]) =>
  spawnSync(process.execPath, [entry, ...args], { cwd, encoding: "utf8" });
const git = (...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
const writeSchema = (sql: string) => writeFileSync(path("schema.sql"), sql);
const generate = (...args: string[]) => {
  const result = run("generate", "--confirm-externals", ...args);
  assert.equal(result.status, 0, result.stderr);
};
/** Generates with every pending removal answered by `resolve`. */
const generateAnswering = (resolve: (question: { candidates: string[] }) => object) => {
  run("generate", "--write-decisions");
  const document = JSON.parse(readFileSync(path("uncutsql.decisions.json"), "utf8")) as {
    decisions: { candidates: string[]; resolution: object }[];
  };
  for (const decision of document.decisions) {
    decision.resolution = resolve(decision);
  }
  writeFileSync(path("uncutsql.decisions.json"), JSON.stringify(document));
  generate();
  rmSync(path("uncutsql.decisions.json"));
};
const commit = (message: string) => {
  git("add", "-A");
  git("commit", "-q", "-m", message);
};
const report = (...args: string[]) => {
  const result = run("ci", "--format", "json", ...args);
  return { report: JSON.parse(result.stdout) as CiReport, status: result.status };
};
const check = (value: CiReport, name: string) => value.checks.find((item) => item.name === name);

before(() => {
  cwd = mkdtempSync(join(tmpdir(), "uncutsql-ci-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ci@example.com");
  git("config", "user.name", "ci");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path("uncutsql.config.json"), JSON.stringify({ dialect, schema: "schema.sql" }));
  writeSchema(users(", age INTEGER"));
  generate();
  commit("base");
});

after(() => rmSync(cwd, { force: true, recursive: true }));

test("ci reports a schema no migration holds and fails on errors", () => {
  git("checkout", "-q", "-b", "drift", "main");
  writeSchema(users(", age INTEGER, nick TEXT"));
  const { report: value, status } = report();
  assert.equal(status, 1);
  assert.equal(value.status, "fail");
  assert.deepEqual(
    value.checks.map((item) => [item.name, item.status]),
    [
      ["check", "pass"],
      ["verify", "pass"],
      ["drift", "fail"],
    ],
  );
  const [message] = check(value, "drift")!.messages;
  assert.equal(message!.file, "schema.sql");
  assert.match(message!.message, /column main\.users\.nick added \(TEXT\)/);
  assert.equal(value.migrations, undefined);
  assert.equal(report("--fail-on", "none").status, 0);
  git("checkout", "-q", "--", ".");
  git("checkout", "-q", "main");
});

test("ci classifies a dropped column as destructive and a renamed one as not", () => {
  git("checkout", "-q", "-b", "drop", "main");
  writeSchema(users(""));
  generateAnswering(() => ({ action: "drop" }));
  commit("drop");
  const dropped = report("--base", "main", "--fail-on", "error,destructive");
  assert.equal(dropped.status, 1);
  assert.deepEqual(dropped.report.situations, ["schema-change", "destructive"]);
  assert.deepEqual(dropped.report.migrations, [
    {
      changes: ["column main.users.age removed"],
      file: join("migrations", "000002.up.sql"),
      id: 2,
      risks: [{ kind: "column-removed", level: "destructive", subject: "main.users.age" }],
    },
  ]);
  // The table rebuild SQLite writes for the drop is the generator's, not a data migration.
  assert.equal(report("--base", "main").status, 0);

  git("checkout", "-q", "-b", "rename", "main");
  writeSchema(users(", years INTEGER"));
  generateAnswering(({ candidates }) => ({ action: "rename", target: candidates[0] }));
  commit("rename");
  const renamed = report("--base", "main", "--fail-on", "destructive");
  assert.equal(renamed.status, 0);
  assert.deepEqual(renamed.report.situations, ["schema-change"]);
  assert.deepEqual(renamed.report.migrations![0]!.risks, []);
  assert.deepEqual(renamed.report.migrations![0]!.changes, [
    "column main.users.age renamed to years",
  ]);
  git("checkout", "-q", "main");
});

test("ci finds the data statements a migration's author wrote", () => {
  git("checkout", "-q", "-b", "data", "main");
  writeSchema(users(", age INTEGER, nick TEXT"));
  generate("--draft");
  const draft = path("migrations/draft.up.sql");
  writeFileSync(
    draft,
    readFileSync(draft, "utf8").replace("COMMIT;", "UPDATE users SET nick = name;\nCOMMIT;"),
  );
  assert.equal(run("finalize").status, 0);
  commit("data");
  const { report: value, status } = report("--base", "main", "--fail-on", "data-migration");
  assert.equal(status, 1);
  assert.deepEqual(value.situations, ["schema-change", "data-migration"]);
  assert.deepEqual(value.migrations![0]!.risks, [
    { kind: "data-statement", level: "notice", subject: "update main.users" },
  ]);
  git("checkout", "-q", "main");
});

test("ci asks for a rebase when the base has migrations the branch lacks", () => {
  git("checkout", "-q", "-b", "behind", "main");
  git("checkout", "-q", "-b", "ahead", "main");
  writeSchema(`${users(", age INTEGER")}CREATE TABLE tags (id INTEGER PRIMARY KEY);\n`);
  generate();
  commit("tags");
  git("checkout", "-q", "behind");
  const { report: value, status } = report("--base", "ahead", "--checks", "verify,rebase");
  assert.equal(status, 1);
  assert.deepEqual(value.situations, ["needs-rebase"]);
  assert.match(check(value, "rebase")!.messages[0]!.message, /1 migration\(s\) after migration 1/);
  assert.deepEqual(value.migrations, []);
  // The branch holds the base: nothing to rebase.
  assert.equal(report("--base", "main", "--checks", "rebase").status, 0);
  git("checkout", "-q", "main");
});

test("ci skips what is not configured and renders text, markdown and a JSON file", () => {
  const skipped = report("--checks", "codegen,rebase").report;
  assert.deepEqual(
    skipped.checks.map((item) => [item.name, item.status, item.reason]),
    [
      ["codegen", "skip", "No generator is configured."],
      ["rebase", "skip", "No base revision is given (--base)."],
    ],
  );
  const markdown = run("ci", "--format", "markdown", "--output", "report.json");
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.match(markdown.stdout, /^<!-- uncutsql-ci -->\n## uncutsql\n/);
  assert.match(markdown.stdout, /\| drift \| passed \|/);
  assert.equal((JSON.parse(readFileSync(path("report.json"), "utf8")) as CiReport).version, 1);
  const text = run("ci");
  assert.match(text.stdout, /^check: passed\nverify: passed\ndrift: passed\nstatus: pass\n$/);
});

test("ci refuses unknown checks and reports an unknown base", () => {
  const usage = run("ci", "--checks", "check,lint");
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /--checks: unknown "lint"/);
  const { report: value, status } = report("--base", "no-such-ref");
  assert.equal(status, 1);
  assert.deepEqual(check(value, "base")!.messages, [
    { message: "Unknown base revision: no-such-ref", severity: "error" },
  ]);
});

test("diffRisks: losses, guards, failures and carried data", () => {
  const table = (name: string) =>
    ({
      columns: [],
      constraints: [],
      identity: { name, schema: "app" },
      name,
      options: {},
    }) as DatabaseTable;
  const diff: DatabaseDiff = {
    changes: [
      { _tag: "TableRemoved", definition: table("logs"), table: { name: "logs", schema: "app" } },
      { _tag: "TableRemoved", definition: table("old"), table: { name: "old", schema: "app" } },
      { _tag: "TableRemoved", definition: table("moved"), table: { name: "moved", schema: "app" } },
    ],
    dropGuards: [{ table: { name: "old", schema: "app" } }],
    migrations: [{ table: { name: "moved", schema: "app" } }],
    typeChanges: [
      { classification: "may_lose", column: "a", loss: "accept_loss", table: { name: "t" } },
      { classification: "may_lose", column: "b", loss: "guard", table: { name: "t" } },
      {
        classification: "may_fail",
        column: "c",
        failure: { action: "accept_failure" },
        table: { name: "t" },
      },
      {
        classification: "may_fail",
        column: "d",
        failure: { fallback: { literal: 0 } },
        table: { name: "t" },
      },
      { classification: "both", column: "e", migrate: true, table: { name: "t" } },
    ],
  };
  assert.deepEqual(diffRisks(diff), [
    { kind: "table-removed", level: "destructive", subject: "app.logs" },
    { kind: "table-removed", level: "guarded", subject: "app.old" },
    { kind: "type-change-may-lose", level: "destructive", subject: "t.a" },
    { kind: "type-change-may-lose", level: "guarded", subject: "t.b" },
    { kind: "type-change-may-fail", level: "guarded", subject: "t.c" },
    { kind: "type-change-may-fail", level: "destructive", subject: "t.d" },
    { kind: "migrated", level: "notice", subject: "app.moved" },
  ]);
});
