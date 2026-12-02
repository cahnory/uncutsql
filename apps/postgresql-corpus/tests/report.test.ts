import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const cli = join(import.meta.dirname, "../src/report.ts");
const committed = join(import.meta.dirname, "../../../docs/postgresql-corpus-report.md");
const fixtureCorpus = join(import.meta.dirname, "fixtures/corpus");

const report = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

test("the committed report equals the regenerated one", () => {
  const result = report("--check");
  assert.equal(result.status, 0, result.stderr);
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-corpus-"));
  try {
    const output = join(directory, "report.md");
    assert.equal(report("--output", output).status, 0);
    assert.equal(readFileSync(output, "utf8"), readFileSync(committed, "utf8"));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("writes the same report twice and fails --check when the report is stale", () => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-corpus-"));
  try {
    const output = join(directory, "report.md");
    const args = ["--corpus", fixtureCorpus, "--output", output];
    assert.equal(report(...args).status, 0);
    const first = readFileSync(output, "utf8");
    assert.equal(report(...args).status, 0);
    assert.equal(readFileSync(output, "utf8"), first);
    assert.equal(report(...args, "--check").status, 0);

    writeFileSync(output, `${first}stale\n`);
    const stale = report(...args, "--check");
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /is stale; run `pnpm corpus:postgresql`/);
    assert.equal(readFileSync(output, "utf8"), `${first}stale\n`);

    rmSync(output);
    assert.equal(report(...args, "--check").status, 1);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
