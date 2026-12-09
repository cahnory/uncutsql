// The rebase tests are split into several files, so that node --test runs them in parallel: each
// one spawns the CLI hundreds of times. This module holds their shared projects.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { DatabaseSchema } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

// The CLI does not depend on the dialects, so they are loaded from their source.
export const dialects = {
  postgresql: new URL("../../postgresql/src/index.ts", import.meta.url).href,
  sqlite: new URL("../../sqlite/src/index.ts", import.meta.url).href,
};

export interface Lock {
  baseline?: { id: number };
  database: DatabaseSchema;
  lastMigrationId: number;
  lastMigrationSha256: string;
}

export const a = "CREATE TABLE a (id integer);";
export const b = "CREATE TABLE b (id integer);";
export const c = "CREATE TABLE c (id integer);";
export const d = "CREATE TABLE d (id integer);";

/** A project whose `migrations` (the branch) and `target` directories share the first migration. */
export const project = (t: TestContext, dialect: keyof typeof dialects) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-rebase-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const path = (...names: string[]) => join(cwd, ...names);
  writeFileSync(
    path("uncutsql.config.json"),
    JSON.stringify({ dialect: dialects[dialect], schema: "schema.sql" }),
  );
  const spawn = (args: string[], input?: string) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
      { cwd, encoding: "utf8", input },
    );
  const run = (...args: string[]) => spawn(args);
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
  const rebase = (...args: string[]) => run("rebase", "--onto", "target", ...args);
  const interact = (input: string) => spawn(["rebase", "--onto", "target", "--interactive"], input);
  /** The rebase exits 1 with `expected` and writes nothing in either directory. */
  const refusesWith = (execute: () => ReturnType<typeof run>, ...expected: RegExp[]) => {
    const before = [snapshot("migrations"), snapshot("target")];
    const result = execute();
    assert.equal(result.status, 1, result.stdout);
    for (const pattern of expected) {
      assert.match(result.stderr, pattern);
    }
    assert.deepEqual([snapshot("migrations"), snapshot("target")], before);
  };
  const refuses = (...expected: RegExp[]) => refusesWith(() => rebase(), ...expected);
  return {
    fork,
    generate,
    interact,
    lock,
    path,
    read,
    rebase,
    refuses,
    refusesWith,
    run,
    snapshot,
    writeSchema,
  };
};

export const header = (sql: string) => sql.slice(0, sql.indexOf("\n")).split(" ").slice(3);
export const body = (sql: string) => sql.slice(sql.indexOf("\n") + 1);

/** The target renames column x of a to y; the branch adds a table and writes into x. */
export const renamedColumn = (t: TestContext, dialect: keyof typeof dialects) => {
  const f = project(t, dialect);
  const before = "CREATE TABLE a (id integer, x integer);";
  const renamed = "CREATE TABLE a (id integer, y integer);";
  f.generate("migrations", [before]);
  f.fork();
  f.writeSchema(renamed);
  const review = f.run("generate", "schema.sql", "target", "--write-decisions=review.json");
  assert.equal(review.status, 0, review.stderr);
  const question = JSON.parse(f.read(".", "review.json"));
  question.decisions[0].resolution = { action: "rename", target: "y" };
  writeFileSync(f.path("review.json"), JSON.stringify(question));
  const generated = f.run("generate", "schema.sql", "target", "--decisions", "review.json");
  assert.equal(generated.status, 0, generated.stderr);

  /** Adds a branch migration that creates `schemas` and ends with a handwritten statement. */
  const append = (statement: string, ...schemas: string[]) => {
    f.generate("migrations", schemas);
    patch([[f.lock("migrations").lastMigrationId, statement]]);
  };
  /**
   * Adds a handwritten statement to the migrations, after they are generated (generation replays
   * the history strictly), and rechains them. Written inside the transaction, before its last
   * COMMIT, where a data statement belongs.
   */
  const patch = (statements: readonly (readonly [number, string])[]) => {
    const lock = f.lock("migrations");
    let parent: string | undefined;
    for (let id = statements[0]![0]; id <= lock.lastMigrationId; id++) {
      const name = `${String(id).padStart(6, "0")}.up.sql`;
      let sql = f.read("migrations", name);
      const statement = statements.find(([target]) => target === id)?.[1];
      if (statement !== undefined) {
        const commit = sql.lastIndexOf("COMMIT;");
        sql =
          commit < 0
            ? `${sql}\n${statement}\n`
            : `${sql.slice(0, commit)}${statement}\n${sql.slice(commit)}`;
      }
      if (parent !== undefined) {
        sql = sql.replace(/^(-- uncutsql-chain v1 )\S+/, `$1${parent}`);
      }
      writeFileSync(f.path("migrations", name), sql);
      parent = hashMigrationPair(sql, f.read("migrations", name.replace(".up.", ".down.")));
    }
    writeFileSync(
      f.path("migrations", "uncutsql.lock.json"),
      JSON.stringify({ ...lock, lastMigrationSha256: parent }),
    );
  };
  /** The branch adds a table and writes into x; with a cascade it renames a missing table, then drops it. */
  const branch = (cascade = false) => {
    if (cascade) {
      f.generate("migrations", [before, b]);
      f.generate("migrations", [before, b, c]);
      const tip = f.lock("migrations").lastMigrationId;
      patch([
        [tip - 1, "ALTER TABLE gone RENAME TO moved;"],
        [tip, "DROP TABLE moved;"],
      ]);
    } else {
      append("INSERT INTO a (x) SELECT id FROM b;", before, b);
    }
  };
  const decisions = () => JSON.parse(f.read(".", "uncutsql.rebase.json"));
  const resolutions = (): object[] =>
    decisions().decisions.map((item: { resolution: object }) => item.resolution);
  const answer = (...answers: object[]) => {
    const value = decisions();
    answers.forEach((resolution, at) => (value.decisions[at].resolution = resolution));
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(value));
  };
  const write = (flag: string) => {
    const snapshot = f.snapshot("migrations");
    const result = f.rebase(flag);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.snapshot("migrations"), snapshot);
  };
  const apply = () => f.rebase("--decisions", "uncutsql.rebase.json");
  const stops = (...expected: RegExp[]) => f.refusesWith(apply, ...expected);
  /** The rebased branch migration, checked against the lock and the schema sources. */
  const rebased = (result: ReturnType<typeof f.run>, verb: "retargeted" | "skipped") => {
    assert.equal(result.status, 0, result.stderr);
    const summary = /Edited 000002\.up\.sql as 000003\.up\.sql: (\w+) statement (\d+)\n/.exec(
      result.stdout,
    );
    assert.equal(summary?.[1], verb, result.stdout);
    const sql = f.read("migrations", "000003.up.sql");
    assert.equal(
      f.read("migrations", "000003.down.sql"),
      `-- uncutsql-down unavailable: rebase edited statements ${summary![2]} of the up SQL.\n`,
    );
    const verify = f.run("verify");
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(f.run("generate").stdout, "No schema changes.\n");
    return sql;
  };
  return {
    ...f,
    answer,
    append,
    apply,
    before,
    branch,
    decisions,
    rebased,
    renamed,
    resolutions,
    stops,
    write,
  };
};
