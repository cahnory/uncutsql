import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("dependencies are exactly codec, core and effect at the PostgreSQL-pinned effect version", () => {
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    "@uncutsql/codec",
    "@uncutsql/core",
    "effect",
  ]);
  assert.equal(manifest.dependencies.effect, "4.1.4");
  assert.equal(manifest.dependencies["@uncutsql/codec"], "workspace:*");
  assert.equal(manifest.dependencies["@uncutsql/core"], "workspace:*");
});

test("devDependencies are exactly the conformance suite and tsdown", () => {
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
    "@uncutsql/conformance",
    "tsdown",
  ]);
  assert.equal(manifest.devDependencies["@uncutsql/conformance"], "workspace:*");
});

test("no manifest section depends on a MySQL client or server before the native slice", () => {
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const name of [
      "mysql2",
      "mysql-memory-server",
      "@uncutsql/sqlite",
      "@uncutsql/postgresql",
    ]) {
      assert.equal(manifest[field]?.[name], undefined, `${field} ${name}`);
    }
  }
});

test("the root entry point imports through its package name and exports the trivia", async () => {
  const root = await import("@uncutsql/mysql");
  assert.equal(typeof root.trivia, "object");
  assert.equal(typeof root.skipMysqlTrivia, "function");
});

test("the root entry point exports the grammar and no dialect record", async () => {
  const root = await import("@uncutsql/mysql");
  assert.deepEqual(Object.keys(root).sort(), [
    "createDatabase",
    "createTable",
    "expression",
    "grammar",
    "schema",
    "skipMysqlTrivia",
    "trivia",
  ]);
  assert.equal("dialect" in root, false);
});

test("the tokens entry point imports through its subpath", async () => {
  const tokens = await import("@uncutsql/mysql/tokens");
  assert.equal(typeof tokens.trivia, "object");
  assert.equal(tokens.skipMysqlTrivia("  x", 0), 2);
});

test("the package does not export the native or conformance harnesses yet", () => {
  for (const exports of [manifest.exports, manifest.publishConfig.exports]) {
    assert.deepEqual(Object.keys(exports).sort(), [".", "./package.json", "./tokens"]);
  }
});
