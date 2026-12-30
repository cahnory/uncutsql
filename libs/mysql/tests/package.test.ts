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

test("devDependencies are exactly the conformance suite, the pinned mysql2 client, the pinned env-paths of the native cache and tsdown", () => {
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
    "@uncutsql/conformance",
    "env-paths",
    "mysql2",
    "tsdown",
  ]);
  assert.equal(manifest.devDependencies["@uncutsql/conformance"], "workspace:*");
  assert.equal(manifest.devDependencies.mysql2, "3.24.6");
  assert.equal(manifest.devDependencies["env-paths"], "4.0.0");
});

test("the MySQL client is a test-only devDependency and no other driver or server package is used", () => {
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    assert.equal(
      manifest[field]?.["mysql-memory-server"],
      undefined,
      `${field} mysql-memory-server`,
    );
    assert.equal(manifest[field]?.["@uncutsql/sqlite"], undefined, `${field} @uncutsql/sqlite`);
    assert.equal(manifest[field]?.["@uncutsql/postgresql"], undefined, `${field} postgresql`);
    if (field !== "devDependencies") {
      assert.equal(manifest[field]?.mysql2, undefined, `${field} mysql2`);
    }
  }
});

test("the root entry point imports through its package name and exports the trivia", async () => {
  const root = await import("@uncutsql/mysql");
  assert.equal(typeof root.trivia, "object");
  assert.equal(typeof root.skipMysqlTrivia, "function");
});

test("the root entry point exports the grammar and the dialect record", async () => {
  const root = await import("@uncutsql/mysql");
  assert.deepEqual(Object.keys(root).sort(), [
    "MigrationPlanError",
    "baselineMigration",
    "canonicalDatabaseSchema",
    "checkName",
    "columnAttribute",
    "columnDefinition",
    "constraintNames",
    "createDatabase",
    "createIndex",
    "createTable",
    "createView",
    "declareExternalTable",
    "derivedNameCollisions",
    "dialect",
    "encodeMigration",
    "expression",
    "foreignKeyName",
    "foreignKeyNeedsIndex",
    "fromDatabaseSchema",
    "grammar",
    "languageService",
    "longDerivedNames",
    "lowerMigration",
    "maxNameLength",
    "mysqlGrammar",
    "mysqlLowering",
    "mysqlLoweringProfile",
    "mysqlModel",
    "mysqlModelProfile",
    "physicalTable",
    "primaryKeyName",
    "query",
    "rejectingMember",
    "renamedConstraintName",
    "resolveSemanticSchema",
    "restoreDefinitions",
    "schema",
    "schemaParts",
    "skipMysqlTrivia",
    "supportIndexes",
    "tableElement",
    "toDatabaseSchema",
    "trivia",
  ]);
  assert.equal(typeof root.resolveSemanticSchema, "function");
  // ADR 0010 Decision 6: no emptyDatabaseSchema. ADR 0011 Decision 5: resolveSemanticSchema is required.
  const { dialect } = root;
  assert.deepEqual(Object.keys(dialect).sort(), [
    "carryStatements",
    "combineSchemas",
    "editStatements",
    "encodeMigration",
    "experimental",
    "fitGuard",
    "format",
    "lowerMigration",
    "managedSchemaRules",
    "name",
    "normalizeSchema",
    "parse",
    "resolveSemanticSchema",
    "schemaDependencies",
    "supportsDataStatements",
    "supportsDropGuards",
    "supportsExternals",
    "toDataFlow",
    "toDatabaseSchema",
    "typeChange",
  ]);
  assert.equal(typeof dialect.resolveSemanticSchema, "function");
  assert.equal(dialect.resolveSemanticSchema, root.resolveSemanticSchema);
  assert.equal(dialect.name, "mysql");
  assert.equal(dialect.experimental, true);
  assert.equal(dialect.supportsDataStatements, true);
  assert.equal(dialect.supportsDropGuards, true);
  assert.equal(dialect.supportsExternals, true);
  assert.deepEqual(dialect.managedSchemaRules, { noun: "Database", predefined: [] });
  assert.equal(typeof dialect.editStatements, "function");
  assert.equal(typeof dialect.carryStatements, "function");
  assert.equal(dialect.lowerMigration, root.lowerMigration);
  assert.equal(dialect.encodeMigration, root.encodeMigration);
  assert.equal(dialect.toDatabaseSchema, root.toDatabaseSchema);
  assert.deepEqual(dialect.combineSchemas!([[1], [2, 3]] as never), [1, 2, 3]);
});

test("the language-service entry point imports through its subpath and the root with analyze, complete and name", async () => {
  const subpath = await import("@uncutsql/mysql/language-service");
  const root = await import("@uncutsql/mysql");
  assert.equal(root.languageService, subpath.languageService);
  assert.deepEqual(Object.keys(subpath.languageService), ["analyze", "complete", "name"]);
  assert.equal(typeof subpath.languageService.analyze, "function");
  assert.equal(typeof subpath.languageService.complete, "function");
  assert.equal(typeof subpath.languageService.name, "function");
  assert.equal(
    subpath.languageService.analyze("CREATE TABLE t (a INT);").symbols[0]?.kind,
    "table",
  );
});

test("the tokens entry point imports through its subpath", async () => {
  const tokens = await import("@uncutsql/mysql/tokens");
  assert.equal(typeof tokens.trivia, "object");
  assert.equal(tokens.skipMysqlTrivia("  x", 0), 2);
});

test("the native harness and the corpus are exported from the workspace only, not from the published package", () => {
  assert.deepEqual(Object.keys(manifest.exports).sort(), [
    ".",
    "./conformance",
    "./language-service",
    "./native-testing",
    "./package.json",
    "./tokens",
  ]);
  assert.equal(manifest.exports["./language-service"], "./src/language-service.ts");
  assert.equal(manifest.exports["./native-testing"], "./tests/native/server.ts");
  assert.equal(manifest.exports["./conformance"], "./tests/conformance/corpus.ts");
  assert.deepEqual(Object.keys(manifest.publishConfig.exports).sort(), [
    ".",
    "./language-service",
    "./package.json",
    "./tokens",
  ]);
  assert.deepEqual(manifest.publishConfig.exports["./language-service"], {
    import: "./dist/language-service.js",
    require: "./dist/language-service.cjs",
  });
  // The test-only entries exist in the development exports alone.
  for (const entry of ["./conformance", "./native-testing"]) {
    assert.ok(manifest.exports[entry], `${entry} is exported from the workspace`);
    assert.equal(manifest.publishConfig.exports[entry], undefined, `${entry} is not published`);
  }
});
