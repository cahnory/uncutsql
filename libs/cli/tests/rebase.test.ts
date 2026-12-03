import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { DatabaseSchema, MigrationExecutor } from "@uncutsql/core";

import { compactGenerated } from "../src/compact.ts";
import { hashMigration, schemaDigest } from "../src/lock.ts";

// The CLI does not depend on the dialects, so they are loaded from their source.
const dialects = {
  postgresql: new URL("../../postgresql/src/index.ts", import.meta.url).href,
  sqlite: new URL("../../sqlite/src/index.ts", import.meta.url).href,
};

interface Lock {
  baseline?: { id: number };
  database: DatabaseSchema;
  lastMigrationId: number;
  lastMigrationSha256: string;
}

const a = "CREATE TABLE a (id integer);";
const b = "CREATE TABLE b (id integer);";
const c = "CREATE TABLE c (id integer);";
const d = "CREATE TABLE d (id integer);";

/** A project whose `migrations` (the branch) and `target` directories share the first migration. */
const project = (t: TestContext, dialect: keyof typeof dialects) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-rebase-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const path = (...names: string[]) => join(cwd, ...names);
  writeFileSync(
    path("uncutsql.config.json"),
    JSON.stringify({ dialect: dialects[dialect], schema: "schema.sql" }),
  );
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
      { cwd, encoding: "utf8" },
    );
  const writeSchema = (...statements: string[]) =>
    writeFileSync(path("schema.sql"), statements.join("\n"));
  /** One migration per schema, appended to the directory. */
  const generate = (directory: string, ...schemas: string[][]) => {
    for (const statements of schemas) {
      writeSchema(...statements);
      const result = run("generate", "schema.sql", directory, "--confirm-externals");
      assert.equal(result.status, 0, result.stderr);
    }
  };
  const fork = () => cpSync(path("migrations"), path("target"), { recursive: true });
  const read = (directory: string, name: string) => readFileSync(path(directory, name), "utf8");
  const snapshot = (directory: string) =>
    Object.fromEntries(
      readdirSync(path(directory))
        .sort()
        .map((name) => [name, read(directory, name)]),
    );
  const lock = (directory: string) => JSON.parse(read(directory, "uncutsql.lock.json")) as Lock;
  const rebase = () => run("rebase", "--onto", "target");
  /** The rebase exits 1 with `expected` and writes nothing in either directory. */
  const refuses = (...expected: RegExp[]) => {
    const before = [snapshot("migrations"), snapshot("target")];
    const result = rebase();
    assert.equal(result.status, 1, result.stdout);
    for (const pattern of expected) {
      assert.match(result.stderr, pattern);
    }
    assert.deepEqual([snapshot("migrations"), snapshot("target")], before);
  };
  return { fork, generate, lock, path, read, rebase, refuses, run, snapshot, writeSchema };
};

const header = (sql: string) => sql.slice(0, sql.indexOf("\n")).split(" ").slice(3);
const body = (sql: string) => sql.slice(sql.indexOf("\n") + 1);

for (const dialect of ["sqlite", "postgresql"] as const) {
  test(`${dialect}: rebase renumbers the branch migrations after the target`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    // Both sides generate 000002.
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c], [a, c, d]);
    const target = f.snapshot("target");
    const branch = f.snapshot("migrations");
    f.writeSchema(a, b, c, d);

    const result = f.rebase();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Copied 000002.sql from target\nKept 000002.sql as 000003.sql\nKept 000003.sql as 000004.sql\nUpdated migrations/uncutsql.lock.json\n",
    );
    const rebased = f.snapshot("migrations");
    assert.deepEqual(Object.keys(rebased), [
      "000001.sql",
      "000002.sql",
      "000003.sql",
      "000004.sql",
      "uncutsql.lock.json",
    ]);
    assert.equal(rebased["000001.sql"], target["000001.sql"]);
    assert.equal(rebased["000002.sql"], target["000002.sql"]);
    assert.equal(body(rebased["000003.sql"]!), body(branch["000002.sql"]!));
    assert.equal(body(rebased["000004.sql"]!), body(branch["000003.sql"]!));
    const lock = f.lock("migrations");
    assert.equal(header(rebased["000003.sql"]!)[0], hashMigration(rebased["000002.sql"]!));
    assert.equal(header(rebased["000004.sql"]!)[0], hashMigration(rebased["000003.sql"]!));
    assert.equal(header(rebased["000004.sql"]!)[1], schemaDigest(lock.database));
    assert.notEqual(header(rebased["000003.sql"]!)[1], header(rebased["000004.sql"]!)[1]);
    assert.equal(lock.lastMigrationId, 4);
    assert.equal(lock.lastMigrationSha256, hashMigration(rebased["000004.sql"]!));
    assert.deepEqual(f.snapshot("target"), target);

    const verify = f.run("verify");
    assert.equal(verify.status, 0, verify.stderr);
    const generate = f.run("generate");
    assert.equal(generate.stdout, "No schema changes.\n", generate.stderr);

    // The target is now a prefix of the branch.
    const again = f.rebase();
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /^Nothing to rebase: target is a prefix of migrations/);
    assert.deepEqual(f.snapshot("migrations"), rebased);
  });

  test(`${dialect}: rebase of a branch without own migration writes the target chain`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b], [a, b, c]);
    f.writeSchema(a, b, c);

    const result = f.rebase();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Copied 000002.sql–000003.sql from target\nUpdated migrations/uncutsql.lock.json\n",
    );
    assert.deepEqual(f.snapshot("migrations"), f.snapshot("target"));
  });

  test(`${dialect}: rebase refuses chains without a common prefix`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.generate("target", [b]);
    f.writeSchema(a, b);
    f.refuses(/migrations and target share no migration/);
  });

  test(`${dialect}: rebase lists every failing statement and writes nothing`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    // Both sides create the same tables.
    f.generate("target", [a, b, c]);
    f.generate("migrations", [a, b], [a, b, c]);
    f.refuses(
      /migrations\/000002\.sql statement \d+: .*\bb\b/,
      /migrations\/000003\.sql statement \d+: .*\bc\b/,
    );
  });

  test(`${dialect}: rebase stops when the final check fails`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c]);
    // The schema sources miss the target's table.
    f.writeSchema(a, c);
    f.refuses(/Replayed migrations differ from the schema sources: TableRemoved .*"b"/);
  });

  test(`${dialect}: rebase refuses a target migration that does not replay`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    const sql = `${f.read("target", "000002.sql")}DROP TABLE missing;\n`;
    writeFileSync(f.path("target", "000002.sql"), sql);
    writeFileSync(
      f.path("target", "uncutsql.lock.json"),
      JSON.stringify({ ...f.lock("target"), lastMigrationSha256: hashMigration(sql) }),
    );
    f.writeSchema(a, b);
    f.refuses(/target\/000002\.sql statement \d+: .*missing/);
  });
}

const compact = (directory: string, id: number) =>
  Effect.runPromise(
    compactGenerated(
      {
        compact: () => Effect.succeed(`${a}\n${b}\n`),
        dialect: "postgresql",
      } as unknown as MigrationExecutor,
      directory,
      id,
      () => Effect.succeed(true),
    ),
  );

test("postgresql: rebase matches a branch forked before the target was compacted", async (t) => {
  const f = project(t, "postgresql");
  f.generate("migrations", [a], [a, b]);
  f.fork();
  f.generate("target", [a, b, c]);
  await compact(f.path("target"), 2);
  f.generate("migrations", [a, b, d]);
  f.writeSchema(a, b, c, d);

  const result = f.rebase();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Copied baseline-000002\.sql–000003\.sql from target\n/);
  assert.deepEqual(Object.keys(f.snapshot("migrations")), [
    "000003.sql",
    "000004.sql",
    "baseline-000002.sql",
    "uncutsql.lock.json",
  ]);
  assert.equal(f.lock("migrations").baseline?.id, 2);
  const verify = f.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
});

test("postgresql: rebase refuses own migrations inside a compacted range", async (t) => {
  const f = project(t, "postgresql");
  f.generate("migrations", [a]);
  f.fork();
  f.generate("target", [a, b]);
  await compact(f.path("target"), 2);
  f.generate("migrations", [a, c]);
  f.writeSchema(a, b, c);
  f.refuses(/would start inside a compacted range/);
});

test("postgresql: rebase confirms only externals that neither lock declares", (t) => {
  const f = project(t, "postgresql");
  const external = "DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY);";
  const uses = "CREATE TABLE c (owner integer REFERENCES auth.users (id));";
  f.generate("migrations", [a]);
  f.fork();
  f.generate("target", [a, b]);
  f.generate("migrations", [external, a, uses]);
  f.writeSchema(external, a, b, uses);
  // The branch's lock has the declaration.
  const result = f.rebase();
  assert.equal(result.status, 0, result.stderr);

  const changed = "DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY, name text);";
  rmSync(f.path("target"), { force: true, recursive: true });
  cpSync(f.path("migrations"), f.path("target"), { recursive: true });
  f.generate("target", [changed, a, b, uses, d]);
  f.writeSchema(changed.replace("name text", "mail text"), a, b, uses, d);
  f.generate("migrations", [external, a, b, uses, "CREATE TABLE e (id integer);"]);
  f.writeSchema(
    changed.replace("name text", "mail text"),
    a,
    b,
    uses,
    d,
    "CREATE TABLE e (id integer);",
  );
  f.refuses(/changed table auth\.users/, /--confirm-externals/);
  const confirmed = f.run("rebase", "--onto", "target", "--confirm-externals");
  assert.equal(confirmed.status, 0, confirmed.stderr);
});
