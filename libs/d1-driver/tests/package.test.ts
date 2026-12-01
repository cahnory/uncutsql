import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

test("dependencies are core, d1, sqlite and effect; miniflare is an optional peer", () => {
  assert.deepEqual(manifest.dependencies, {
    "@uncutsql/core": "workspace:*",
    "@uncutsql/d1": "workspace:*",
    "@uncutsql/sqlite": "workspace:*",
    effect: "4.1.4",
  });
  assert.deepEqual(manifest.peerDependencies, { miniflare: "^4.20260730.0" });
  assert.deepEqual(manifest.peerDependenciesMeta, { miniflare: { optional: true } });
  // ADR 0016 Decision 6: the local harness pins miniflare exactly.
  assert.deepEqual(manifest.devDependencies, {
    "@uncutsql/conformance": "workspace:*",
    miniflare: "4.20260730.0",
    tsdown: "^0.23.2",
  });
});

test("the driver depends on no other driver, the CLI or Wrangler", () => {
  for (const field of fields) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      assert.doesNotMatch(name, /^(@uncutsql\/(.*-driver|cli)|wrangler)$/, `${field}: ${name}`);
    }
  }
});

test("the entry point exports the executor, the targets, the splitter and the error", async () => {
  const driver = await import("@uncutsql/d1-driver");
  assert.deepEqual(Object.keys(driver).toSorted(), [
    "D1ExecutionError",
    "defaultPersistDirectory",
    "executor",
    "parseTarget",
    "redactTarget",
    "splitScript",
  ]);
});

test("importing the driver does not load miniflare", async () => {
  const source = readFileSync(new URL("../src/transport.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^import[^;]*["']miniflare["']/m);
  assert.match(source, /import\("miniflare"\)/);
});
