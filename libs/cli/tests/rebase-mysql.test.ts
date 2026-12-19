import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { hashMigrationPair } from "@uncutsql/core";

import { schemaDigest } from "../src/lock.ts";
import { body, project } from "./rebase-fixtures.ts";

// MYF-04: the static DDL end-to-end slice of the MySQL editStatements/carryStatements hooks. The
// MySQL Statement union is DDL only in this slice, so no data statement is carried or regenerated.

/** The fixed first comment line of a MySQL migration script. */
const H =
  "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

const baseSchema = "CREATE TABLE a (id INT);";

const targetSchema = "CREATE TABLE z (id INT);";

const branchSchema = ["CREATE TABLE a (id INT, x INT);", "CREATE TABLE b (id INT);"];

/**
 * The fixture graph: the base creates a, the target renames a to z, and the branch adds column x
 * of a and creates b. Rebasing the branch onto the target leaves its `ALTER TABLE a` undeclared.
 */
const graph = (t: TestContext, after: string[]) => {
  const f = project(t, "mysql");
  f.generate("migrations", [baseSchema]);
  f.fork();
  // The target renames a to z; the review file holds exactly that one decision.
  f.writeSchema(targetSchema);
  const generate = ["generate", "schema.sql", "target", "--confirm-externals"];
  const review = f.run(...generate, "--write-decisions=review.json");
  assert.equal(review.status, 0, review.stderr);
  const asked = JSON.parse(f.read(".", "review.json"));
  assert.equal(asked.decisions.length, 1);
  asked.decisions[0].resolution = { action: "rename", target: "z" };
  writeFileSync(f.path("review.json"), JSON.stringify(asked));
  // The unchanged id column raises no nested column decision.
  const merged = f.run(...generate, "--merge-decisions=review.json");
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(JSON.parse(f.read(".", "review.json")).decisions.length, 1);
  const generated = f.run(...generate, "--decisions", "review.json");
  assert.equal(generated.status, 0, generated.stderr);
  // The branch is additive DDL: it needs no decision and records none.
  f.generate("migrations", branchSchema);
  const branchUp = f.read("migrations", "000002.up.sql");
  assert.ok(!branchUp.includes("-- uncutsql-decisions:"), branchUp);
  assert.equal(
    body(branchUp),
    `${H}\nALTER TABLE a ADD COLUMN x INT AFTER id;\nCREATE TABLE b (id INT);\n`,
  );
  // The decisions are written without touching either migration directory.
  f.writeSchema(...after);
  const migrations = f.snapshot("migrations");
  const targetBefore = f.snapshot("target");
  const written = f.rebase("--write-decisions");
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(f.snapshot("migrations"), migrations);
  assert.deepEqual(f.snapshot("target"), targetBefore);
  // One statement decision, and no top-level migration member: nothing is regenerated.
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  const { $schema, ...rest } = document;
  assert.ok($schema.endsWith("node_modules/@uncutsql/cli/schemas/rebase.schema.json"), $schema);
  assert.deepEqual(rest, {
    decisions: [
      {
        code: "UndeclaredTable",
        id: `${hashMigrationPair(branchUp, f.read("migrations", "000002.down.sql"))}/1`,
        message: "ALTER TABLE a ADD COLUMN x: table a is not declared by an earlier statement",
        migration: "000002.up.sql",
        resolution: { action: "pending" },
        statement: 1,
      },
    ],
    onto: f.lock("target").lastMigrationSha256,
    version: 1,
  });
  const answer = (resolution: object) => {
    const value = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    value.decisions[0].resolution = resolution;
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(value));
  };
  const apply = () => f.rebase("--decisions", "uncutsql.rebase.json");
  return { ...f, answer, apply, targetBefore };
};

/** The rebased branch migration, checked against the target, the lock and the schema sources. */
const rebased = (f: ReturnType<typeof graph>, expectedBody: string) => {
  const targetUp = f.read("target", "000002.up.sql");
  const targetDown = f.read("target", "000002.down.sql");
  // The target's migration is copied byte-for-byte and its directory is unchanged.
  assert.equal(f.read("migrations", "000002.up.sql"), targetUp);
  assert.equal(f.read("migrations", "000002.down.sql"), targetDown);
  assert.deepEqual(f.snapshot("target"), f.targetBefore);
  const up = f.read("migrations", "000003.up.sql");
  const down = f.read("migrations", "000003.down.sql");
  const lock = f.lock("migrations");
  const chainHeader = `-- uncutsql-chain v1 ${hashMigrationPair(targetUp, targetDown)} ${schemaDigest(lock.database)}\n`;
  assert.equal(up, chainHeader + expectedBody);
  assert.equal(down, "-- uncutsql-down unavailable: rebase edited statements 1 of the up SQL.\n");
  assert.equal(lock.lastMigrationId, 3);
  assert.equal(lock.lastMigrationSha256, hashMigrationPair(up, down));
  const verify = f.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
  const generate = f.run("generate");
  assert.equal(generate.stdout, "No schema changes.\n", generate.stderr);
};

test("mysql: rebase skips a statement on a renamed table", (t) => {
  const f = graph(t, ["CREATE TABLE z (id INT);", "CREATE TABLE b (id INT);"]);
  f.answer({ action: "skip" });
  const result = f.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nEdited 000002.up.sql as 000003.up.sql: skipped statement 1\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.doesNotMatch(result.stdout, /Regenerated|Carried statement|-- Fill/);
  // The skipped statement leaves its line blank: the trivia around it is preserved.
  rebased(f, `${H}\n\nCREATE TABLE b (id INT);\n`);
});

test("mysql: rebase retargets a statement on a renamed table", (t) => {
  const f = graph(t, ["CREATE TABLE z (id INT, x INT);", "CREATE TABLE b (id INT);"]);
  // A retarget to a missing table still fails and writes nothing in either directory.
  f.answer({ action: "retarget", target: "missing" });
  f.refusesWith(
    f.apply,
    /000002\.up\.sql statement 1: .*missing/,
    /A retargeted statement still fails\. Nothing was written\./,
  );
  f.answer({ action: "retarget", target: "z" });
  const result = f.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nEdited 000002.up.sql as 000003.up.sql: retargeted statement 1\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.doesNotMatch(result.stdout, /Regenerated|Carried statement|-- Fill/);
  rebased(f, `${H}\nALTER TABLE z ADD COLUMN x INT AFTER id;\nCREATE TABLE b (id INT);\n`);
});
