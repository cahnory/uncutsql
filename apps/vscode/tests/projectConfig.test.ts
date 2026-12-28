import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as installation from "@uncutsql/cli";

import { findProjectConfig } from "../src/projectConfig.ts";
import type { ConfigInstallation } from "../src/projectConfig.ts";

// The bundled installation's public API is the extension's only contract (ADR 0044 Decision 4),
// so these tests run the real API against temporary projects.
const project = (t: test.TestContext, files: Record<string, string>) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-vscode-config-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(cwd, name), content);
  }
  return cwd;
};

/** The walk findConfig makes for a document in `from`, rooted at the project directory. */
const resolve = (cwd: string, from = cwd) => {
  const installationFor = (): Promise<ConfigInstallation> => Promise.resolve(installation);
  return findProjectConfig(installationFor, from, cwd);
};

test("the walk finds the configuration above a directory and loads no dialect", async (t) => {
  // The configured dialect module does not exist: a walk that loaded it would fail.
  const cwd = project(t, {
    "uncutsql.config.json": JSON.stringify({ dialect: "./missing.mjs", managedSchemas: [] }),
  });
  const nested = join(cwd, "nested");
  mkdirSync(nested);
  const config = await resolve(cwd, nested);
  assert.equal(config?.configured, true);
  assert.deepEqual(config?.config.managedSchemas, []);
});

test("a malformed list fails in the walk", async (t) => {
  const cwd = project(t, {
    "uncutsql.config.json": JSON.stringify({ managedSchemas: "public" }),
  });
  await assert.rejects(resolve(cwd), /managedSchemas/);
});

test("no configuration in the walk gives undefined", async (t) => {
  const cwd = project(t, {});
  assert.equal(await resolve(cwd), undefined);
});
