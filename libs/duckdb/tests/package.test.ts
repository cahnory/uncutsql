import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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

test("no source or test file imports another dialect package", () => {
  for (const directory of ["../src/", "../tests/"]) {
    const root = new URL(directory, import.meta.url);
    for (const file of readdirSync(root, { encoding: "utf8", recursive: true })) {
      if (!file.endsWith(".ts")) {
        continue;
      }
      const source = readFileSync(new URL(file, root), "utf8");
      assert.doesNotMatch(source, /from "@uncutsql\/(mysql|postgresql|sqlite)/, file);
    }
  }
});

test("the root entry point exports the grammar, its codecs, the model, lowering, semantic resolution and the dialect record", async () => {
  const root = await import("@uncutsql/duckdb");
  assert.deepEqual(Object.keys(root).sort(), [
    "MigrationPlanError",
    "canonicalDatabaseSchema",
    "createIndex",
    "createSchema",
    "createTable",
    "createView",
    "dialect",
    "duckdbGrammar",
    "encodeMigration",
    "expression",
    "fromDatabaseSchema",
    "grammar",
    "liveDataType",
    "lowerMigration",
    "query",
    "resolveSemanticSchema",
    "schema",
    "statement",
    "toDatabaseSchema",
    "typeName",
  ]);
});

test("the dialect record has the ADR 0014 Decision 6 members and the ADR 0015 resolver", async () => {
  const { dialect, encodeMigration, lowerMigration, resolveSemanticSchema, toDatabaseSchema } =
    await import("@uncutsql/duckdb");
  assert.deepEqual(Object.keys(dialect).sort(), [
    "combineSchemas",
    "emptyDatabaseSchema",
    "encodeMigration",
    "experimental",
    "format",
    "lowerMigration",
    "name",
    "normalizeSchema",
    "parse",
    "resolveSemanticSchema",
    "supportsDropGuards",
    "toDatabaseSchema",
  ]);
  assert.equal(dialect.resolveSemanticSchema, resolveSemanticSchema);
  assert.equal(dialect.name, "duckdb");
  assert.equal(dialect.supportsDropGuards, true);
  assert.equal(dialect.encodeMigration, encodeMigration);
  assert.equal(dialect.lowerMigration, lowerMigration);
  assert.equal(dialect.toDatabaseSchema, toDatabaseSchema);
  assert.deepEqual(dialect.emptyDatabaseSchema, {
    namespaces: [
      { identity: { name: "main" }, name: "main", options: { "duckdb:predefined": true } },
    ],
    tables: [],
  });
  assert.deepEqual(dialect.combineSchemas?.([[1, 2] as never, [3] as never]), [1, 2, 3]);
});

test("the development conformance entry point provides the valid fixtures as the corpus", async () => {
  const { schemas } = await import("@uncutsql/duckdb/conformance");
  const files = readdirSync(new URL("./fixtures/schema/valid/", import.meta.url))
    .filter((file) => file.endsWith(".sql"))
    .map((file) => `tests/fixtures/schema/valid/${file}`)
    .toSorted();
  assert.deepEqual(
    schemas.map((fixture) => fixture.file),
    files,
  );
  assert.ok(schemas.every((fixture) => fixture.text.length > 0));
});

test("the tokens entry point exports the trivia and its skipper", async () => {
  const tokens = await import("@uncutsql/duckdb/tokens");
  assert.equal(typeof tokens.trivia, "object");
  assert.equal(tokens.skipDuckdbTrivia("  x", 0), 2);
  assert.equal("dialect" in tokens, false);
});

test("exports are the root, the tokens subpath, package.json and the unpublished corpus and native harness", () => {
  assert.deepEqual(Object.keys(manifest.exports).sort(), [
    ".",
    "./conformance",
    "./native-testing",
    "./package.json",
    "./tokens",
  ]);
  assert.equal(manifest.exports["./conformance"], "./tests/conformance/corpus.ts");
  assert.equal(manifest.exports["./native-testing"], "./tests/native/engine.ts");
  assert.deepEqual(Object.keys(manifest.publishConfig.exports).sort(), [
    ".",
    "./package.json",
    "./tokens",
  ]);
  assert.equal(manifest.exports["."], "./src/index.ts");
  assert.equal(manifest.exports["./tokens"], "./src/tokens.ts");
});
