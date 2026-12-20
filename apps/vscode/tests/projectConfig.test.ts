import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as installation from "@uncutsql/cli";

import { findProjectConfig } from "../src/projectConfig.ts";
import type { ConfigInstallation } from "../src/projectConfig.ts";

// The bundled installation's public API is the extension's only contract (ADR 0044 Decision 4),
// so these tests run the real API against temporary projects. The walk is the documented editor
// exception: it resolves structurally and performs no dialect-dependent managed-schema validation.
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

test("the structural walk validates no defined list: the documented editor exception", async (t) => {
  // A defined list that the dialect would refuse: the walk resolves structurally and does not
  // load or validate anything. Validation happens only where a path consumes the dialect through
  // loadDialectModule (see providers.test.ts for that boundary).
  const cwd = project(t, {
    "dialect.mjs": "export const languageService = {}; export const dialect = {};",
    "uncutsql.config.json": JSON.stringify({ dialect: "./dialect.mjs", managedSchemas: [] }),
  });
  const nested = join(cwd, "nested");
  mkdirSync(nested);
  const config = await resolve(cwd, nested);
  assert.equal(config?.configured, true);
  assert.deepEqual(config?.config.managedSchemas, []);
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({ dialect: "./dialect.mjs", managedSchemas: ["app"] }),
  );
  const again = await resolve(cwd, nested);
  assert.equal(again?.configured, true);
  assert.deepEqual(again?.config.managedSchemas, ["app"]);
});

test("an absent managedSchemas list stays lazy and loads no dialect", async (t) => {
  // The configured dialect module does not exist: a resolution that loaded it would fail.
  const cwd = project(t, {
    "uncutsql.config.json": JSON.stringify({ dialect: "./missing.mjs" }),
  });
  const config = await resolve(cwd);
  assert.equal(config?.configured, true);
  assert.equal(config?.config.managedSchemas, undefined);
});

test("a defined list with a missing dialect module still resolves structurally", async (t) => {
  // The list is defined AND the configured dialect module does not exist: a walk that loaded
  // plugins would fail here. The structural editor walk performs no plugin load for defined lists
  // either; malformed structural lists would still fail early inside resolveStructuralConfig.
  const cwd = project(t, {
    "uncutsql.config.json": JSON.stringify({
      dialect: "./missing.mjs",
      managedSchemas: ["public"],
    }),
  });
  const config = await resolve(cwd);
  assert.equal(config?.configured, true);
  assert.deepEqual(config?.config.managedSchemas, ["public"]);
});

test("a malformed structural list still fails early in the walk", async (t) => {
  // The editor exception is only about DIALECT-DEPENDENT validation: a structurally malformed
  // list is refused by resolveStructuralConfig itself, before any dialect would be consulted.
  const cwd = project(t, {
    "uncutsql.config.json": JSON.stringify({ managedSchemas: "public" }),
  });
  await assert.rejects(resolve(cwd), /managedSchemas/);
});

test("no configuration in the walk gives undefined", async (t) => {
  const cwd = project(t, {});
  assert.equal(await resolve(cwd), undefined);
});
