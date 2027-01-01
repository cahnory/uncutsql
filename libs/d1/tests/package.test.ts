import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import * as sqlite from "@uncutsql/sqlite";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("dependencies are exactly codec, core, sqlite and effect, with no Cloudflare package", () => {
  assert.deepEqual(manifest.dependencies, {
    "@uncutsql/codec": "workspace:*",
    "@uncutsql/core": "workspace:*",
    "@uncutsql/sqlite": "workspace:*",
    effect: "4.1.4",
  });
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
    "@uncutsql/conformance",
    "tsdown",
  ]);
});

test("the root entry point exports the record, the language service, lowering and the error", async () => {
  const root = await import("@uncutsql/d1");
  assert.deepEqual(Object.keys(root).sort(), [
    "D1PlanError",
    "dialect",
    "encodeMigration",
    "languageService",
    "lowerMigration",
  ]);
  assert.equal(root.languageService, sqlite.languageService);
});

test("the dialect record is named d1 and composes SQLite's members with D1's lowering", async () => {
  const { dialect, encodeMigration, lowerMigration } = await import("@uncutsql/d1");
  assert.equal(dialect.name, "d1");
  // SQLite's flows are inherited, the capability is not.
  assert.equal(typeof dialect.toDataFlow, "function");
  assert.equal(dialect.supportsDataStatements, false);
  assert.equal(dialect.supportsDropGuards, true);
  assert.equal(dialect.lowerMigration, lowerMigration);
  assert.equal(dialect.encodeMigration, encodeMigration);
  assert.notEqual(dialect.lowerMigration, sqlite.lowerMigration);
  assert.notEqual(dialect.encodeMigration, sqlite.encodeMigration);
  for (const member of [
    "combineSchemas",
    "editStatements",
    "format",
    "parse",
    "resolveSemanticSchema",
    "toDatabaseSchema",
  ] as const) {
    assert.equal(dialect[member], sqlite.dialect[member], member);
  }
  assert.equal("emptyDatabaseSchema" in dialect, false);
});

test("the published entry point is the root only", () => {
  assert.deepEqual(Object.keys(manifest.exports).sort(), [".", "./package.json"]);
  assert.deepEqual(Object.keys(manifest.publishConfig.exports).sort(), [".", "./package.json"]);
});
