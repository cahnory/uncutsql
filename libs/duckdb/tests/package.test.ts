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

test("devDependencies are the conformance suite, tsdown and the exact @duckdb/node-api pin", () => {
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
    "@duckdb/node-api",
    "@uncutsql/conformance",
    "tsdown",
  ]);
  assert.equal(manifest.devDependencies["@duckdb/node-api"], "2.0.1-r.1");
  assert.equal(manifest.devDependencies["@uncutsql/conformance"], "workspace:*");
});

test("the DuckDB client is a devDependency only", () => {
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    assert.equal(manifest[field]?.["@duckdb/node-api"], undefined, field);
  }
});

test("no other package, driver or DuckDB client is declared in any dependency field", () => {
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const name of ["duckdb", "@uncutsql/mysql", "@uncutsql/postgresql", "@uncutsql/sqlite"]) {
      assert.equal(manifest[field]?.[name], undefined, `${field} ${name}`);
    }
  }
});

test("the root entry point exports the grammar and its type name, and no dialect record yet", async () => {
  const root = await import("@uncutsql/duckdb");
  assert.deepEqual(Object.keys(root).sort(), ["duckdbGrammar", "grammar", "typeName"]);
  assert.equal("dialect" in root, false);
});

test("the tokens entry point exports the trivia and its skipper", async () => {
  const tokens = await import("@uncutsql/duckdb/tokens");
  assert.equal(typeof tokens.trivia, "object");
  assert.equal(tokens.skipDuckdbTrivia("  x", 0), 2);
  assert.equal("dialect" in tokens, false);
});

test("exports are the root, the tokens subpath, package.json and the unpublished native harness", () => {
  assert.deepEqual(Object.keys(manifest.exports).sort(), [
    ".",
    "./native-testing",
    "./package.json",
    "./tokens",
  ]);
  assert.equal(manifest.exports["./native-testing"], "./tests/native/engine.ts");
  assert.deepEqual(Object.keys(manifest.publishConfig.exports).sort(), [
    ".",
    "./package.json",
    "./tokens",
  ]);
  assert.equal(manifest.exports["."], "./src/index.ts");
  assert.equal(manifest.exports["./tokens"], "./src/tokens.ts");
});
