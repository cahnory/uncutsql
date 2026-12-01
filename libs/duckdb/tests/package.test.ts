import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("dependencies are exactly codec, core and effect at the pinned effect version", () => {
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    "@uncutsql/codec",
    "@uncutsql/core",
    "effect",
  ]);
  assert.equal(manifest.dependencies.effect, "4.1.4");
  assert.equal(manifest.dependencies["@uncutsql/codec"], "workspace:*");
  assert.equal(manifest.dependencies["@uncutsql/core"], "workspace:*");
});

test("devDependencies are exactly the conformance suite and tsdown, with no DuckDB client yet", () => {
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
    "@uncutsql/conformance",
    "tsdown",
  ]);
  assert.equal(manifest.devDependencies["@uncutsql/conformance"], "workspace:*");
});

test("no other package, driver or DuckDB client is declared in any dependency field", () => {
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const name of [
      "@duckdb/node-api",
      "duckdb",
      "@uncutsql/mysql",
      "@uncutsql/postgresql",
      "@uncutsql/sqlite",
    ]) {
      assert.equal(manifest[field]?.[name], undefined, `${field} ${name}`);
    }
  }
});

test("the root entry point exports nothing: no grammar and no dialect record yet", async () => {
  const root = await import("@uncutsql/duckdb");
  assert.deepEqual(Object.keys(root), []);
  assert.equal("dialect" in root, false);
});

test("the tokens entry point exports the trivia and its skipper", async () => {
  const tokens = await import("@uncutsql/duckdb/tokens");
  assert.equal(typeof tokens.trivia, "object");
  assert.equal(tokens.skipDuckdbTrivia("  x", 0), 2);
  assert.equal("dialect" in tokens, false);
});

test("exports are the root, the tokens subpath and package.json, with no native or conformance export", () => {
  assert.deepEqual(Object.keys(manifest.exports).sort(), [".", "./package.json", "./tokens"]);
  assert.deepEqual(Object.keys(manifest.publishConfig.exports).sort(), [
    ".",
    "./package.json",
    "./tokens",
  ]);
  assert.equal(manifest.exports["."], "./src/index.ts");
  assert.equal(manifest.exports["./tokens"], "./src/tokens.ts");
});
