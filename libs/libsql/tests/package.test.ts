import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("dependencies are exactly codec, core, sqlite and effect, with no libSQL client", () => {
  assert.deepEqual(manifest.dependencies, {
    "@uncutsql/codec": "workspace:*",
    "@uncutsql/core": "workspace:*",
    "@uncutsql/sqlite": "workspace:*",
    effect: "4.1.4",
  });
  assert.deepEqual(manifest.devDependencies, {
    "@uncutsql/conformance": "workspace:*",
    libsql: "0.5.29",
    tsdown: "^0.23.2",
  });
});

test("the native tests run with the unit tests", () => {
  assert.match(manifest.scripts["check:test"], / tests\/\*\.test\.ts tests\/native\/\*\.test\.ts$/);
});

test("the root entry point exports the grammar, its codecs, the model and the dialect", async () => {
  const root = await import("@uncutsql/libsql");
  assert.deepEqual(Object.keys(root).sort(), [
    "createTable",
    "dialect",
    "encodeMigration",
    "expression",
    "fromDatabaseSchema",
    "grammar",
    "isVectorIndex",
    "isVectorType",
    "libsqlDiagnostics",
    "libsqlGrammar",
    "lowerMigration",
    "model",
    "resolveSemanticSchema",
    "schema",
    "toDatabaseSchema",
    "vectorTypeNames",
  ]);
  assert.equal(root.dialect.name, "libsql");
  assert.equal(root.createTable, root.grammar.createTable);
  assert.equal(root.expression, root.grammar.expression);
  assert.equal(root.schema, root.grammar.schema);
  assert.ok(Object.isFrozen(root.grammar));
});

test("the published entry point is the root only; native-testing is development only", () => {
  assert.deepEqual(Object.keys(manifest.exports).sort(), [
    ".",
    "./native-testing",
    "./package.json",
  ]);
  assert.equal(manifest.exports["./native-testing"], "./tests/native/engine.ts");
  assert.deepEqual(Object.keys(manifest.publishConfig.exports).sort(), [".", "./package.json"]);
  assert.deepEqual(manifest.files, ["dist"]);
});
