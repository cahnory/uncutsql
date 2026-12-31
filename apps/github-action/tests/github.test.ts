import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ciSituations } from "@uncutsql/cli";
import type { CiReport } from "@uncutsql/cli";

import {
  annotations,
  ciArguments,
  labelPlan,
  outputEntry,
  parseLabels,
  readInputs,
  shellQuote,
  situations,
} from "../src/github.ts";

const report: CiReport = {
  checks: [
    {
      messages: [
        { file: "schema.sql", line: 3, message: "bad: 100%\nnext", severity: "error" },
        { message: "replay stopped", severity: "warning" },
      ],
      name: "drift",
      status: "fail",
    },
    { messages: [], name: "verify", status: "pass" },
  ],
  situations: ["destructive"],
  status: "fail",
  version: 1,
};

test("the action knows the CLI's situations", () => {
  assert.deepEqual(situations, ciSituations);
});

test("annotations locate messages from the repository root and escape them", () => {
  assert.deepEqual(annotations(report, "db/app"), [
    "::error file=db/app/schema.sql,line=3,title=uncutsql drift::bad: 100%25%0Anext",
    "::warning title=uncutsql drift::replay stopped",
  ]);
  assert.equal(
    annotations(report, ".")[0],
    "::error file=schema.sql,line=3,title=uncutsql drift::bad: 100%25%0Anext",
  );
});

test("labels: none, defaults, a mapping, and errors", () => {
  assert.deepEqual(parseLabels(""), new Map());
  assert.deepEqual(parseLabels("false"), new Map());
  assert.equal(
    (parseLabels("true") as Map<string, string>).get("destructive"),
    "uncutsql:destructive",
  );
  assert.deepEqual(
    parseLabels(`
      # comment
      destructive: needs-dba-review
      data-migration: "needs-dba-review"
      codegen-stale:
      schema-change: area/db:schema
    `),
    new Map([
      ["destructive", "needs-dba-review"],
      ["data-migration", "needs-dba-review"],
      ["schema-change", "area/db:schema"],
    ]),
  );
  assert.match((parseLabels("lint: x") as { error: string }).error, /got "lint: x"/);
  assert.match((parseLabels("destructive") as { error: string }).error, /situation: label/);
});

test("labelPlan adds the situations' labels and removes only managed ones", () => {
  const mapping = new Map([
    ["destructive", "dba"],
    ["data-migration", "dba"],
    ["needs-rebase", "rebase"],
  ] as const);
  assert.deepEqual(labelPlan(mapping, ["data-migration"], ["bug", "rebase"]), {
    add: ["dba"],
    remove: ["rebase"],
  });
  assert.deepEqual(labelPlan(mapping, ["destructive", "data-migration"], ["dba"]), {
    add: [],
    remove: [],
  });
  assert.deepEqual(labelPlan(new Map(), ["destructive"], ["dba"]), { add: [], remove: [] });
});

test("outputs, quoting, inputs and arguments", () => {
  assert.equal(outputEntry("status", "pass"), "status<<UNCUTSQL_EOF\npass\nUNCUTSQL_EOF\n");
  assert.equal(outputEntry("x", "UNCUTSQL_EOF"), "x<<UNCUTSQL_EOF_\nUNCUTSQL_EOF\nUNCUTSQL_EOF_\n");
  assert.equal(shellQuote("check,verify"), "check,verify");
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  const inputs = readInputs({ UNCUTSQL_ANNOTATIONS: "true", UNCUTSQL_SUMMARY: "TRUE" });
  assert.deepEqual(inputs, {
    annotations: true,
    base: "",
    checks: "check,verify,drift",
    command: "npx --no-install uncutsql",
    comment: false,
    failOn: "error",
    labels: "",
    summary: true,
    token: "",
    workingDirectory: ".",
  });
  assert.deepEqual(ciArguments(inputs, "abc", "/tmp/r.json"), [
    "ci",
    "--format",
    "markdown",
    "--output",
    "/tmp/r.json",
    "--checks",
    "check,verify,drift",
    "--fail-on",
    "error",
    "--base",
    "abc",
  ]);
});

test("the root action.yml runs main.ts and passes every input readInputs reads", () => {
  const metadata = readFileSync(new URL("../../../action.yml", import.meta.url), "utf8");
  assert.match(metadata, /run: node "\$GITHUB_ACTION_PATH\/apps\/github-action\/src\/main\.ts"/);
  const passed = [...metadata.matchAll(/^\s+(UNCUTSQL_\w+): \$\{\{ inputs\.([\w-]+) \}\}$/gm)];
  const read = readFileSync(new URL("../src/github.ts", import.meta.url), "utf8");
  const names = [...read.matchAll(/env\.(UNCUTSQL_\w+)/g)].map(([, name]) => name);
  assert.deepEqual(passed.map(([, name]) => name).sort(), [...new Set(names)].sort());
  for (const [, , input] of passed) {
    assert.match(metadata, new RegExp(`^  ${input}:$`, "m"), `input ${input} is declared`);
  }
});

test("main runs the CLI once and writes the summary, outputs and annotations", () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-action-test-"));
  try {
    const cli = fileURLToPath(new URL("../../../libs/cli/src/index.ts", import.meta.url));
    const dialect = new URL("../../../libs/sqlite/src/index.ts", import.meta.url).href;
    const path = (name: string) => join(cwd, name);
    writeFileSync(path("uncutsql.config.json"), JSON.stringify({ dialect, schema: "schema.sql" }));
    writeFileSync(path("schema.sql"), "CREATE TABLE t (id INTEGER PRIMARY KEY);\n");
    writeFileSync(path("summary.md"), "");
    writeFileSync(path("output.txt"), "");
    const run = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/main.ts", import.meta.url))],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_EVENT_PATH: "",
          GITHUB_OUTPUT: path("output.txt"),
          GITHUB_STEP_SUMMARY: path("summary.md"),
          GITHUB_WORKSPACE: cwd,
          UNCUTSQL_ANNOTATIONS: "true",
          UNCUTSQL_COMMAND: `${shellQuote(process.execPath)} ${shellQuote(cli)}`,
          UNCUTSQL_SUMMARY: "true",
        },
      },
    );
    // No migration holds the table yet: drift fails, and so does the step.
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /^::error file=schema\.sql,title=uncutsql drift::/m);
    const summary = readFileSync(path("summary.md"), "utf8");
    assert.match(summary, /^<!-- uncutsql-ci -->\n## uncutsql\n/);
    assert.match(summary, /\| drift \| failed \|/);
    const output = readFileSync(path("output.txt"), "utf8");
    assert.match(output, /^status<<UNCUTSQL_EOF\nfail\nUNCUTSQL_EOF$/m);
    assert.match(output, /^report<<UNCUTSQL_EOF\n\{"checks":/m);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
