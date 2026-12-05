import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  mkdirSync,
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
import type { TestContext } from "node:test";

import { Effect } from "effect";

import { generatedFileHeader } from "@uncutsql/core";

import { publishCodegen } from "../src/codegen-output.ts";
import { resolveConfig } from "../src/config.ts";

const content = generatedFileHeader + "\nexport interface DB {}\n";
const fixture = async (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "uncutsql-publish-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, "schema"));
  writeFileSync(join(root, "uncutsql.config.json"), JSON.stringify({ schema: "schema" }));
  const config = await Effect.runPromise(resolveConfig({}, root));
  return {
    root,
    run: (paths: string[], check = false) =>
      Effect.runPromise(
        publishCodegen(
          paths.map((path) => ({
            artifacts: [{ content, path }],
            generator: "test",
            output: root,
          })),
          config,
          check,
          root,
        ),
      ),
  };
};

test("preflights every destination before creating any output", async (t) => {
  const { root, run } = await fixture(t);
  writeFileSync(join(root, "notes"), "unowned");
  writeFileSync(join(root, "owned"), content);
  symlinkSync(join(root, "schema"), join(root, "alias"));
  symlinkSync(join(root, "owned"), join(root, "file-alias"));
  linkSync(join(root, "owned"), join(root, "hardlink"));
  for (const paths of [
    ["../bad"],
    ["/bad"],
    ["nested/../bad"],
    ["a\\b"],
    ["a", "a"],
    ["a", "a/b"],
    ["a/b", "a"],
    ["schema/new.uncut.sql"],
    ["uncutsql.config.json"],
    ["uncutsql.decisions.json"],
    ["migrations/000001.up.sql"],
    ["migrations/000001.down.sql"],
    ["notes"],
    ["alias/other"],
    ["file-alias"],
    ["hardlink"],
  ]) {
    await assert.rejects(run(["fresh/first.ts", ...paths]));
    assert.equal(existsSync(join(root, "fresh")), false);
  }
  assert.equal(readFileSync(join(root, "notes"), "utf8"), "unowned");
});

test("check compares exact bytes and never creates, updates or deletes a file", async (t) => {
  const { root, run } = await fixture(t);
  const paths = ["out/db.ts"];
  const file = join(root, paths[0]!);
  await assert.rejects(run(paths, true), /Missing generated file: .*db.ts/);
  assert.equal(existsSync(join(root, "out")), false);
  await run(paths);
  const before = statSync(file, { bigint: true });
  await run(paths, true);
  await run(paths);
  assert.equal(statSync(file, { bigint: true }).mtimeNs, before.mtimeNs);
  writeFileSync(file, content.replaceAll("\n", "\r\n"));
  writeFileSync(join(root, "out/old.ts"), content);
  await assert.rejects(run(paths, true), /Changed generated file: .*db.ts/);
  assert.ok(readFileSync(file, "utf8").includes("\r\n"));
  await run(paths);
  assert.equal(readFileSync(file, "utf8"), content);
  assert.deepEqual(readdirSync(join(root, "out")).sort(), ["db.ts", "old.ts"]);
});

test("migration overrides also protect the configured history and its missing parent directories", async (t) => {
  const { root } = await fixture(t);
  writeFileSync(join(root, "uncutsql.config.json"), JSON.stringify({ migrations: "db/history" }));
  const config = await Effect.runPromise(resolveConfig({ migrations: "alternate/history" }, root));
  for (const path of ["db/history/result", "alternate/history/result", "db", "alternate"]) {
    await assert.rejects(
      Effect.runPromise(
        publishCodegen(
          [{ artifacts: [{ content, path }], generator: "test", output: root }],
          config,
          false,
          root,
        ),
      ),
      /Protected input or migration location/,
    );
  }
});
