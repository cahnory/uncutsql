import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("dependencies are exactly codec, core, mysql and effect (ADR 0012 Decision 5)", () => {
  assert.deepEqual(manifest.dependencies, {
    "@uncutsql/codec": "workspace:*",
    "@uncutsql/core": "workspace:*",
    "@uncutsql/mysql": "workspace:*",
    effect: "4.1.4",
  });
});

test("devDependencies are exactly the conformance suite, the pinned mysql2 client and tsdown", () => {
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
    "@uncutsql/conformance",
    "mysql2",
    "tsdown",
  ]);
  assert.equal(manifest.devDependencies["@uncutsql/conformance"], "workspace:*");
  assert.equal(manifest.devDependencies.mysql2, "3.24.6");
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    assert.equal(manifest[field]?.mysql2, undefined, `${field} mysql2`);
    assert.equal(manifest[field]?.["@uncutsql/mysql-driver"], undefined, `${field} driver`);
  }
});

test("the root entry point exports the grammar, its codecs, the trivia, the model, lowering and the dialect", async () => {
  const root = await import("@uncutsql/mariadb");
  assert.deepEqual(Object.keys(root).sort(), [
    "canonicalDatabaseSchema",
    "columnAttribute",
    "columnDefinition",
    "createDatabase",
    "createIndex",
    "createTable",
    "createView",
    "dialect",
    "encodeMigration",
    "expression",
    "fromDatabaseSchema",
    "grammar",
    "lowerMigration",
    "mariadbGrammar",
    "query",
    "schema",
    "skipMariadbTrivia",
    "tableElement",
    "toDatabaseSchema",
    "trivia",
  ]);
  assert.equal(root.schema, root.grammar.schema);
  assert.equal(typeof root.mariadbGrammar, "function");
});

test("the dialect record is named mariadb, has drop guards and no semantic resolver", async () => {
  const { dialect, encodeMigration, lowerMigration, toDatabaseSchema } =
    await import("@uncutsql/mariadb");
  assert.equal(dialect.name, "mariadb");
  assert.equal(dialect.supportsDropGuards, true);
  assert.equal(dialect.lowerMigration, lowerMigration);
  assert.equal(dialect.encodeMigration, encodeMigration);
  assert.equal(dialect.toDatabaseSchema, toDatabaseSchema);
  assert.equal("resolveSemanticSchema" in dialect, false);
  assert.equal("emptyDatabaseSchema" in dialect, false);
  assert.equal("supportsManagedSchemas" in dialect, false);
  assert.equal("managedSchemaRules" in dialect, false);
  assert.equal("supportsExternals" in dialect, false);
});

test("the tokens entry point imports through its subpath", async () => {
  const tokens = await import("@uncutsql/mariadb/tokens");
  assert.deepEqual(Object.keys(tokens).sort(), ["mariadbTrivia", "skipMariadbTrivia", "trivia"]);
  assert.ok(tokens.mariadbTrivia.rejected.some((rule) => rule.prefix === "/*M!"));
  assert.equal(typeof tokens.trivia, "object");
  assert.equal(tokens.skipMariadbTrivia("  /*M! x */", 0), 2);
  assert.equal(tokens.skipMariadbTrivia("  /*m! x */", 0), 11);
});

test("the native harness and corpus are exported from the workspace only, not from the published package", () => {
  assert.deepEqual(Object.keys(manifest.exports).sort(), [
    ".",
    "./conformance",
    "./native-testing",
    "./package.json",
    "./tokens",
  ]);
  assert.equal(manifest.exports["./tokens"], "./src/tokens.ts");
  assert.deepEqual(Object.keys(manifest.publishConfig.exports).sort(), [
    ".",
    "./package.json",
    "./tokens",
  ]);
  assert.deepEqual(manifest.publishConfig.exports["./tokens"], {
    import: "./dist/tokens.js",
    require: "./dist/tokens.cjs",
  });
});
