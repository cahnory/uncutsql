import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect, Result } from "effect";

import type { DatabaseNamespace, DatabaseSchema } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { verifySchema } from "../src/chain.ts";

const namespace = (name: string, options = {}): DatabaseNamespace => ({
  identity: { name },
  name,
  options,
});
const drift = (actual: DatabaseSchema, expected: DatabaseSchema) => {
  const result = Effect.runSync(Effect.result(verifySchema(actual, expected, "generation lock")));
  assert.ok(Result.isFailure(result));
  return result.failure.message;
};

test("schema drift describes added, removed and changed namespaces", () => {
  const expected: DatabaseSchema = { namespaces: [namespace("app")], tables: [] };
  assert.equal(
    drift({ namespaces: [namespace("app"), namespace("audit")], tables: [] }, expected),
    'Database schema differs from the generation lock: NamespaceAdded {"name":"audit"}',
  );
  assert.equal(
    drift({ namespaces: [], tables: [] }, expected),
    'Database schema differs from the generation lock: NamespaceRemoved {"name":"app"}',
  );
  assert.equal(
    drift({ namespaces: [namespace("app", { "vendor:owner": "x" })], tables: [] }, expected),
    'Database schema differs from the generation lock: NamespaceChanged {"name":"app"}',
  );
  assert.ok(Result.isSuccess(Effect.runSync(Effect.result(verifySchema(expected, expected, "")))));
});

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const sqliteDialect = new URL("../../sqlite/src/index.ts", import.meta.url).href;
const sqliteDriver = new URL("../../sqlite-driver/src/index.ts", import.meta.url).href;

// The SQLite driver needs `DatabaseSync.setAuthorizer`, which Node.js has since 24.10.
const withSqliteDriver =
  typeof DatabaseSync.prototype.setAuthorizer === "function"
    ? {}
    : { skip: "the SQLite driver needs Node.js 24.10 or later" };

test(
  "sqlite: a down with a decisions line applies and rolls back under its pair checksum",
  withSqliteDriver,
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "uncutsql-apply-decisions-"));
    try {
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
      const path = (name: string) => join(cwd, name);
      writeFileSync(
        path("uncutsql.config.json"),
        JSON.stringify({ dialect: sqliteDialect, driver: sqliteDriver, schema: "schema.sql" }),
      );
      writeFileSync(path("schema.sql"), "CREATE TABLE a (id integer);");
      let result = run("generate", "--confirm-externals");
      assert.equal(result.status, 0, result.stderr);

      const up = readFileSync(path("migrations/000001.up.sql"), "utf8");
      const generatedDown = readFileSync(path("migrations/000001.down.sql"), "utf8");
      const down = `-- uncutsql-decisions: {"decisions":[],"version":1}\n${generatedDown}`;
      writeFileSync(path("migrations/000001.down.sql"), down);
      const lockPath = path("migrations/uncutsql.lock.json");
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { lastMigrationSha256: string };
      lock.lastMigrationSha256 = hashMigrationPair(up, down);
      writeFileSync(lockPath, JSON.stringify(lock));

      const tableExists = () => {
        const db = new DatabaseSync(path("target.sqlite"));
        try {
          return (
            db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'a'").get() !==
            undefined
          );
        } finally {
          db.close();
        }
      };
      result = run("apply", "target.sqlite");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(tableExists(), true);
      result = run("down", "target.sqlite");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(tableExists(), false);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);
