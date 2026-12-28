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

test("devDependencies are tsdown, the conformance suite and the exact native test server and client pins", () => {
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
    "@types/pg",
    "@uncutsql/conformance",
    "embedded-postgres",
    "pg",
    "tsdown",
  ]);
  // ADR 0003 Decision 6: PostgreSQL 18.7, upgraded together with `pinnedVersionNum`.
  assert.equal(manifest.devDependencies["embedded-postgres"], "18.7.0-beta.19");
  assert.equal(manifest.devDependencies.pg, "8.23.1");
  assert.equal(manifest.devDependencies["@uncutsql/conformance"], "workspace:*");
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

test("the root entry point exports resolveSemanticSchema", async () => {
  const root = await import("@uncutsql/postgresql");
  const { resolveSemanticSchema } = await import("../src/semantic/schema.ts");
  assert.equal(typeof root.resolveSemanticSchema, "function");
  assert.equal(root.resolveSemanticSchema, resolveSemanticSchema);
});

test("the dialect record exposes migration hooks and the semantic resolver", async () => {
  const { dialect, encodeMigration, lowerMigration, resolveSemanticSchema, toDatabaseSchema } =
    await import("@uncutsql/postgresql");
  assert.deepEqual(Object.keys(dialect).toSorted(), [
    "carryStatements",
    "combineSchemas",
    "editStatements",
    "emptyDatabaseSchema",
    "encodeMigration",
    "fitGuard",
    "format",
    "lowerMigration",
    "managedSchemaRules",
    "name",
    "normalizeSchema",
    "parse",
    "replayAfter",
    "resolveSemanticSchema",
    "schemaDependencies",
    "supportsDropGuards",
    "supportsExternals",
    "supportsManagedSchemas",
    "toDataFlow",
    "toDatabaseSchema",
    "typeChange",
  ]);
  assert.equal(dialect.name, "postgresql");
  assert.equal(dialect.supportsDropGuards, true);
  assert.equal(dialect.supportsManagedSchemas, true);
  assert.deepEqual(dialect.managedSchemaRules, { noun: "Schema", predefined: ["public"] });
  assert.equal(dialect.resolveSemanticSchema, resolveSemanticSchema);
  assert.equal(dialect.encodeMigration, encodeMigration);
  assert.equal(dialect.lowerMigration, lowerMigration);
  assert.equal(dialect.toDatabaseSchema, toDatabaseSchema);
  assert.equal(typeof dialect.typeChange.classify, "function");
  assert.deepEqual(dialect.combineSchemas?.([[1], [2, 3]] as never), [1, 2, 3]);
  const { Effect } = await import("effect");
  // The empty baseline is the model of an empty schema document, so migration 1 creates nothing for `public`.
  const emptyAst = Effect.runSync(dialect.parse(""));
  assert.deepEqual(dialect.emptyDatabaseSchema, Effect.runSync(dialect.toDatabaseSchema(emptyAst)));
  // The schema document skips comments and whitespace around statements.
  const statements = Effect.runSync(dialect.parse("-- accounts\n CREATE TABLE t (a integer);\n"));
  assert.equal(Effect.runSync(dialect.format(statements)), "CREATE TABLE t (\n  a INTEGER\n);");
});

test("the language-service entry point imports through its subpath and the root", async () => {
  const subpath = await import("@uncutsql/postgresql/language-service");
  const root = await import("@uncutsql/postgresql");
  assert.equal(typeof subpath.languageService.analyze, "function");
  assert.equal(root.languageService, subpath.languageService);
  assert.equal(subpath.languageService.analyze("CREATE SCHEMA app;").symbols[0]?.kind, "namespace");
  for (const exports of [manifest.exports, manifest.publishConfig.exports]) {
    assert.ok(exports["./language-service"], "./language-service is exported");
  }
});

test("the tokens entry point imports through its subpath", async () => {
  const tokens = await import("@uncutsql/postgresql/tokens");
  assert.equal(typeof tokens.trivia, "object");
  assert.equal(tokens.skipPostgresTrivia("  x", 0), 2);
});
