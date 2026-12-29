import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { cli, project } from "./mysql-externals-helpers.ts";

const preamble = "CREATE DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;\n";

/** A project with a first migration of `schema`, and a runner of further CLI commands. */
const setup = (t: TestContext, schema: string) => {
  const f = project(t, ["app"]);
  const cwd = join(f.directory, "..");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  const first = f.generate(preamble + schema);
  assert.equal(first.status, 0, first.stderr);
  /** Generates to `schema`, answering each question with `action`. */
  const change = (next: string, action: (column: string | undefined) => object) => {
    writeFileSync(join(cwd, "schema.sql"), preamble + next);
    const asked = run("generate", "--write-decisions=review.json");
    assert.equal(asked.status, 0, asked.stderr);
    const review = JSON.parse(readFileSync(join(cwd, "review.json"), "utf8"));
    for (const decision of review.decisions) {
      decision.resolution = action(decision.column);
    }
    writeFileSync(join(cwd, "review.json"), JSON.stringify(review));
    return run("generate", "--decisions", "review.json");
  };
  return { ...f, change, run };
};

test("mysql: a type change asks its question, generates its guard and verifies", (t) => {
  const f = setup(t, "CREATE TABLE app.t (id INT PRIMARY KEY, a BIGINT);\n");
  const result = f.change("CREATE TABLE app.t (id INT PRIMARY KEY, a INT);\n", () => ({
    action: "accept_failure",
  }));
  assert.equal(result.status, 0, result.stderr);
  assert.match(f.up(2), /ADD CONSTRAINT __uncutsql_guard_1 CHECK/);
  assert.match(f.up(2), /DROP CHECK __uncutsql_guard_1, MODIFY COLUMN a INT/);
  const verified = f.run("verify");
  assert.equal(verified.status, 0, verified.stderr);
});

test("mysql: generate refuses a type change without predicates", (t) => {
  const f = setup(t, "CREATE TABLE app.t (id INT PRIMARY KEY, a INT);\n");
  const result = f.generate(
    `${preamble}CREATE TABLE app.t (id INT PRIMARY KEY, a VARBINARY(20));\n`,
  );
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /changing INT to VARBINARY\(20\) is not supported, because only a text or a binary type/,
  );
  assert.throws(() => f.up(2));
});

test("mysql: a migration answered drop_if_empty generates its guards and verifies", (t) => {
  const f = setup(
    t,
    "CREATE TABLE app.t (id INT PRIMARY KEY, a INT);\nCREATE TABLE app.u (id INT PRIMARY KEY);\n",
  );
  const result = f.change("CREATE TABLE app.t (id INT PRIMARY KEY);\n", () => ({
    action: "drop_if_empty",
  }));
  assert.equal(result.status, 0, result.stderr);
  assert.match(f.up(2), /ADD CONSTRAINT __uncutsql_guard_1 CHECK/);
  assert.match(f.up(2), /ADD CONSTRAINT __uncutsql_guard_2 CHECK/);
  const verified = f.run("verify");
  assert.equal(verified.status, 0, verified.stderr);
});

test("mysql: drops, additions, moves, renames, keys and views generate and verify", (t) => {
  const f = setup(
    t,
    `CREATE TABLE app.p (id INT PRIMARY KEY, a INT, b INT, gone INT);
CREATE TABLE app.c (p INT, g INT AS (p + 1) STORED);
CREATE TABLE app.old (id INT);
CREATE VIEW app.v AS SELECT id FROM app.p;
`,
  );
  const result = f.change(
    `CREATE TABLE app.p (id INT PRIMARY KEY, b INT, z INT, added INT DEFAULT 1, UNIQUE KEY (z));
CREATE TABLE app.c (p INT, g INT AS (p + 2) STORED, FOREIGN KEY (p) REFERENCES app.p (id));
CREATE VIEW app.v AS SELECT id, b FROM app.p;
`,
    (column) => (column === "a" ? { action: "rename", target: "z" } : { action: "drop" }),
  );
  assert.equal(result.status, 0, result.stderr);
  const verified = f.run("verify");
  assert.equal(verified.status, 0, verified.stderr);
});
