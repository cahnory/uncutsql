import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("dependencies are exactly codec, core and effect at the SQLite-pinned effect version", () => {
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    "@uncutsql/codec",
    "@uncutsql/core",
    "effect",
  ]);
  assert.equal(manifest.dependencies.effect, "4.1.4");
  assert.equal(manifest.dependencies["@uncutsql/codec"], "workspace:*");
  assert.equal(manifest.dependencies["@uncutsql/core"], "workspace:*");
});

test("devDependencies are tsdown and the exact native test server and client pins", () => {
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
    "@types/pg",
    "embedded-postgres",
    "pg",
    "tsdown",
  ]);
  // ADR 0003 Decision 6: PostgreSQL 18.7, upgraded together with `pinnedVersionNum`.
  assert.equal(manifest.devDependencies["embedded-postgres"], "18.7.0-beta.19");
  assert.equal(manifest.devDependencies.pg, "8.23.1");
});

test("no manifest section depends on @uncutsql/sqlite", () => {
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    assert.equal(manifest[field]?.["@uncutsql/sqlite"], undefined, field);
  }
});

test("the root entry point imports through its package name", async () => {
  const root = await import("@uncutsql/postgresql");
  assert.equal(typeof root.trivia, "object");
  assert.equal(typeof root.skipPostgresTrivia, "function");
});

test("the tokens entry point imports through its subpath", async () => {
  const tokens = await import("@uncutsql/postgresql/tokens");
  assert.equal(typeof tokens.trivia, "object");
  assert.equal(tokens.skipPostgresTrivia("  x", 0), 2);
});
