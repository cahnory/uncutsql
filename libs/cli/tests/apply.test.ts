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

test(
  "sqlite: apply and up refuse a draft unless --ignore-draft, which never runs it",
  withSqliteDriver,
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "uncutsql-apply-draft-"));
    try {
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
      const path = (name: string) => join(cwd, name);
      const tables = (file: string) => {
        const db = new DatabaseSync(path(file));
        try {
          return (
            db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
              name: string;
            }[]
          ).map((row) => row.name);
        } finally {
          db.close();
        }
      };
      const refusal =
        /A draft exists: .*draft\.up\.sql\. Finalize or discard it, or pass --ignore-draft to skip it\./;
      writeFileSync(
        path("uncutsql.config.json"),
        JSON.stringify({ dialect: sqliteDialect, driver: sqliteDriver, schema: "schema.sql" }),
      );
      writeFileSync(path("schema.sql"), "CREATE TABLE a (id integer);");
      let result = run("generate");
      assert.equal(result.status, 0, result.stderr);
      result = run("apply", "target.sqlite");
      assert.equal(result.status, 0, result.stderr);
      writeFileSync(
        path("schema.sql"),
        "CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);",
      );
      result = run("generate");
      assert.equal(result.status, 0, result.stderr);
      result = run("apply", "target.sqlite");
      assert.equal(result.status, 0, result.stderr);

      writeFileSync(
        path("schema.sql"),
        "CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);\nCREATE TABLE c (id integer);",
      );
      result = run("generate", "--draft");
      assert.equal(result.status, 0, result.stderr);
      const draft = readFileSync(path("migrations/draft.up.sql"), "utf8");

      for (const command of ["apply", "up"]) {
        result = run(command, "target.sqlite");
        assert.equal(result.status, 1);
        assert.match(result.stderr, refusal);
        assert.equal(tables("target.sqlite").includes("c"), false);
      }

      result = run("apply", "target.sqlite", "--ignore-draft");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "Database is up to date.\n");
      assert.equal(tables("target.sqlite").includes("c"), false);

      // Rollback, adoption and compaction ignore the draft, which stays untouched.
      result = run("down", "target.sqlite");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "Rolled back 000002.down.sql.\n");
      const adopted = new DatabaseSync(path("adopted.sqlite"));
      try {
        adopted.exec("CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);");
      } finally {
        adopted.close();
      }
      result = run("adopt", "adopted.sqlite", "2");
      assert.equal(result.status, 0, result.stderr);
      result = run("compact", "2", "--yes");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(path("migrations/draft.up.sql"), "utf8"), draft);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);

test("sqlite: a draft.decisions.json alone does not block apply", withSqliteDriver, () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-apply-decisions-only-"));
  try {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
    writeFileSync(
      join(cwd, "uncutsql.config.json"),
      JSON.stringify({ dialect: sqliteDialect, driver: sqliteDriver, schema: "schema.sql" }),
    );
    writeFileSync(join(cwd, "schema.sql"), "CREATE TABLE a (id integer);");
    let result = run("generate");
    assert.equal(result.status, 0, result.stderr);
    writeFileSync(join(cwd, "migrations/draft.decisions.json"), "{}");
    result = run("apply", "target.sqlite");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "Applied 000001.up.sql.\n");
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

test(
  "sqlite: adopt asks --confirm-data for a migrate fill, not for generated copies",
  withSqliteDriver,
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "uncutsql-adopt-plumbing-"));
    try {
      const path = (file: string) => join(cwd, file);
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
      const ok = (...args: string[]) => {
        const result = run(...args);
        assert.equal(result.status, 0, result.stderr);
      };
      const read = (file: string) => readFileSync(path(file), "utf8");
      const existing = (name: string, sql: string) => {
        const db = new DatabaseSync(path(name));
        try {
          db.exec(sql);
        } finally {
          db.close();
        }
      };
      // Answers every question of the change to `schema`, then generates it.
      const change = (schema: string, answer: (column: string, kind?: string) => object) => {
        writeFileSync(path("schema.sql"), schema);
        ok("generate", "--rewrite-decisions", "choices.json");
        const document = JSON.parse(read("choices.json"));
        for (const item of document.decisions) {
          item.resolution = answer(item.column, item.kind);
        }
        writeFileSync(path("choices.json"), JSON.stringify(document));
        ok("generate", "--decisions", "choices.json");
      };
      writeFileSync(
        path("uncutsql.config.json"),
        JSON.stringify({ dialect: sqliteDialect, driver: sqliteDriver, schema: "schema.sql" }),
      );
      writeFileSync(path("schema.sql"), "CREATE TABLE a (id integer, name text, old text);");
      ok("generate");
      const second = "CREATE TABLE a (id real, title text);";
      change(second, (column, kind) => {
        if (column === "name") {
          return { action: "rename", target: "title" };
        }
        if (column === "old") {
          return { action: "drop" };
        }
        return { action: kind === "type_change_loss" ? "accept_loss" : "accept_failure" };
      });
      assert.match(
        read("migrations/000002.up.sql"),
        /INSERT OR ROLLBACK INTO "main"\."__uncutsql_rebuild"/,
      );
      existing("plumbing.sqlite", second);
      ok("adopt", "plumbing.sqlite", "2");

      const third = "CREATE TABLE a (id real, label text);";
      change(third, () => ({ action: "migrate" }));
      const draft = path("migrations/draft.up.sql");
      writeFileSync(
        draft,
        read("migrations/draft.up.sql").replace(
          /^-- Contract$/m,
          "UPDATE a SET label = title;\n-- Contract",
        ),
      );
      ok("finalize");
      existing("fill.sqlite", third);
      const result = run("adopt", "fill.sqlite", "3");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Migrations hold authored data statements: 000003\.up\.sql\./);
      ok("adopt", "fill.sqlite", "3", "--confirm-data");
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);

test(
  "sqlite: adopt refuses a range holding data statements until --confirm-data",
  withSqliteDriver,
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "uncutsql-adopt-data-"));
    try {
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
      const path = (file: string) => join(cwd, file);
      const existing = (name: string, sql: string) => {
        const db = new DatabaseSync(path(name));
        try {
          db.exec(sql);
        } finally {
          db.close();
        }
      };
      writeFileSync(
        path("uncutsql.config.json"),
        JSON.stringify({ dialect: sqliteDialect, driver: sqliteDriver, schema: "schema.sql" }),
      );
      writeFileSync(path("schema.sql"), "CREATE TABLE a (id integer);");
      let result = run("generate");
      assert.equal(result.status, 0, result.stderr);
      writeFileSync(
        path("schema.sql"),
        "CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);",
      );
      result = run("generate", "--draft");
      assert.equal(result.status, 0, result.stderr);
      const draft = path("migrations/draft.up.sql");
      writeFileSync(
        draft,
        readFileSync(draft, "utf8").replace("COMMIT;", "INSERT INTO a (id) VALUES (1);\nCOMMIT;"),
      );
      result = run("finalize");
      assert.equal(result.status, 0, result.stderr);

      existing("one.sqlite", "CREATE TABLE a (id integer);");
      existing("two.sqlite", "CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);");
      // Migration 1 holds no data statement, so adopting it needs no flag.
      result = run("adopt", "one.sqlite", "1");
      assert.equal(result.status, 0, result.stderr);

      result = run("adopt", "two.sqlite", "2");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Migrations hold authored data statements: 000002\.up\.sql\./);
      assert.match(result.stderr, /replays against empty tables/);
      assert.match(result.stderr, /--confirm-data/);
      result = run("adopt", "two.sqlite", "2", "--confirm-data");
      assert.equal(result.status, 0, result.stderr);

      // The rows of a compacted baseline count too.
      result = run("compact", "2", "--yes");
      assert.equal(result.status, 0, result.stderr);
      existing("three.sqlite", "CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);");
      result = run("adopt", "three.sqlite", "2");
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /Migrations hold authored data statements: \S*000002\S*\.up\.sql\./,
      );
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);
