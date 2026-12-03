import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { DatabaseSchema } from "@uncutsql/core";

import { hashMigration, schemaDigest } from "../src/lock.ts";

// The CLI does not depend on the dialects, so they are loaded from their source.
const dialects = {
  postgresql: new URL("../../postgresql/src/index.ts", import.meta.url).href,
  sqlite: new URL("../../sqlite/src/index.ts", import.meta.url).href,
};

interface Lock {
  database: DatabaseSchema;
  lastMigrationSha256: string;
}

/** A project whose chain is generated from `schemas`, one migration each. */
const project = (dialect: keyof typeof dialects, ...schemas: string[]) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-verify-"));
  const path = (name: string) => join(cwd, name);
  const configure = (config: object) =>
    writeFileSync(path("uncutsql.config.json"), JSON.stringify(config));
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
      { cwd, encoding: "utf8" },
    );
  configure({ dialect: dialects[dialect], schema: "schema.sql" });
  const writeSchema = (sql: string) => writeFileSync(path("schema.sql"), sql);
  for (const sql of schemas) {
    writeSchema(sql);
    const result = run("generate");
    assert.equal(result.status, 0, result.stderr);
  }
  const migration = (id: number) => path(`migrations/00000${id}.sql`);
  const lockPath = path("migrations/uncutsql.lock.json");
  /** Edits migrations or the lock's schema, then recomputes every hash so the chain holds. */
  const rewrite = (edits: Record<number, (sql: string) => string>, database?: DatabaseSchema) => {
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Lock;
    lock.database = database ?? lock.database;
    let parent = "root";
    for (let id = 1; id <= schemas.length; id++) {
      let sql = readFileSync(migration(id), "utf8");
      sql = (edits[id]?.(sql) ?? sql).replace(
        /^(-- uncutsql-chain v1 )\S+ (\S+)/,
        (_line, start: string, digest: string) =>
          `${start}${parent} ${id === schemas.length ? schemaDigest(lock.database) : digest}`,
      );
      writeFileSync(migration(id), sql);
      parent = hashMigration(sql);
    }
    writeFileSync(lockPath, JSON.stringify({ ...lock, lastMigrationSha256: parent }));
  };
  return {
    close: () => rmSync(cwd, { force: true, recursive: true }),
    configure,
    lock: () => JSON.parse(readFileSync(lockPath, "utf8")) as Lock,
    migration,
    rewrite,
    run,
    writeSchema,
  };
};

const append = (statement: string) => (sql: string) => `${sql.trimEnd()}\n${statement}\n`;
/** Keeps the chain header only. */
const replaceBody = (body: string) => (sql: string) =>
  `${sql.slice(0, sql.indexOf("\n"))}\n${body}\n`;
const lineOf = (sql: string, statement: string) => sql.split("\n").indexOf(statement) + 1;

for (const dialect of ["sqlite", "postgresql"] as const) {
  const chain = () =>
    project(
      dialect,
      "CREATE TABLE a (id integer);",
      "CREATE TABLE a (id integer); CREATE TABLE b (id integer);",
      "CREATE TABLE a (id integer, name text); CREATE TABLE b (id integer);",
    );

  test(`${dialect}: verify replays a valid chain`, () => {
    const f = chain();
    try {
      const result = f.run("verify");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, "Verified 3 migration(s).\n");
    } finally {
      f.close();
    }
  });

  test(`${dialect}: verify refuses an edited non-tip migration`, () => {
    const f = chain();
    try {
      const original = readFileSync(f.migration(2), "utf8");
      writeFileSync(f.migration(2), append("CREATE TABLE c (id integer);")(original));
      const edited = f.run("verify");
      assert.equal(edited.status, 1);
      assert.match(edited.stderr, /000003\.sql: parent hash/);

      // With the hashes recomputed, only the replay can see the edit.
      f.rewrite({});
      const structural = f.run("verify");
      assert.equal(structural.status, 1);
      assert.match(structural.stderr, /Replayed migrations differ from the lock's schema: /);
      assert.match(structural.stderr, /TableAdded .*"c"|TableRemoved .*"c"/);

      f.rewrite({ 2: replaceBody("CREATE TABLE b (id integer);\nDROP TABLE missing;") });
      const precondition = f.run("verify");
      assert.equal(precondition.status, 1);
      assert.match(precondition.stderr, /000002\.sql: statement 2: .*missing/);
      assert.equal(precondition.stdout, "");
    } finally {
      f.close();
    }
  });

  test(`${dialect}: verify refuses a lock snapshot that differs from the chain`, () => {
    const f = chain();
    try {
      const { database } = f.lock();
      f.rewrite({}, { ...database, tables: database.tables.filter((table) => table.name !== "b") });
      const result = f.run("verify");
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /Replayed migrations differ from the lock's schema: TableAdded .*"b"/,
      );
    } finally {
      f.close();
    }
  });

  test(`${dialect}: verify warns on a statement not supported yet`, () => {
    const f = chain();
    try {
      const statement = "FROBNICATE;";
      f.rewrite({ 2: append(statement), 3: append("DROP TABLE missing;") });
      const result = f.run("verify");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "Verified 3 migration(s).\n");
      const line = lineOf(readFileSync(f.migration(2), "utf8"), statement);
      assert.match(
        result.stderr,
        new RegExp(`Warning: migrations/000002\\.sql:${line}: .*not supported yet`),
      );
      assert.match(result.stderr, /checked up to migrations\/000001\.sql only/);

      // Preconditions are still checked before the file that does not parse.
      f.rewrite({ 1: replaceBody("CREATE TABLE a (id integer);\nDROP TABLE missing;") });
      const earlier = f.run("verify");
      assert.equal(earlier.status, 1);
      assert.match(earlier.stderr, /000001\.sql: statement 2: /);

      f.rewrite({ 1: append(statement) });
      assert.match(f.run("verify").stderr, /No migration structure is checked/);
    } finally {
      f.close();
    }
  });
}

test("postgresql: verify seeds replay with the externals of the schema files", () => {
  const users = "DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY);";
  const posts = "CREATE TABLE posts (author uuid REFERENCES auth.users (id));";
  const a = "CREATE TABLE a (id integer);";
  const f = project("postgresql", a, `${users}\n${a}\n${posts}`);
  try {
    const valid = f.run("verify");
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.stderr, "");

    for (const schema of [
      posts.replace(" REFERENCES auth.users (id)", ""),
      `DECLARE EXTERNAL TABLE auth.users (key uuid NOT NULL PRIMARY KEY);\n`,
    ]) {
      f.writeSchema(schema);
      const result = f.run("verify");
      assert.equal(result.status, 1, schema);
      assert.match(result.stderr, /000002\.sql: statement \d+: .*auth\.users/);
    }

    // Without the `schema` setting the seed is empty.
    f.writeSchema(users);
    f.configure({ dialect: dialects.postgresql });
    const unseeded = f.run("verify");
    assert.equal(unseeded.status, 1);
    assert.match(unseeded.stderr, /000002\.sql: statement \d+: .*auth\.users/);
  } finally {
    f.close();
  }
});

test("verify needs a dialect", () => {
  const f = project("sqlite", "CREATE TABLE a (id integer);");
  try {
    f.configure({});
    const result = f.run("verify");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Select a dialect with --dialect or configuration/);
  } finally {
    f.close();
  }
});
