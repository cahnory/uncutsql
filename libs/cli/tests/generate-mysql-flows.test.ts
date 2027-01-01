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

test("mysql: a fallback the source type cannot hold generates a fill and verifies", (t) => {
  const f = setup(t, "CREATE TABLE app.t (id INT PRIMARY KEY, a ENUM('a', 'b'));\n");
  const result = f.change("CREATE TABLE app.t (id INT PRIMARY KEY, a ENUM('a', 'c'));\n", () => ({
    fallback: { literal: "c" },
  }));
  assert.equal(result.status, 0, result.stderr);
  assert.match(f.up(2), /^-- Expand$/m);
  assert.doesNotMatch(f.up(2), /-- Fill/);
  assert.match(
    f.up(2),
    /^UPDATE app\.t SET a = CASE WHEN __uncutsql_old_a IS NULL THEN NULL .* ELSE 'c' END;$/m,
  );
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

test("mysql: finalize asks the MySQL fit guard about an authored write", (t) => {
  const f = setup(t, "CREATE TABLE app.t (id INT PRIMARY KEY, a INT, b INT NOT NULL, n INT);\n");
  assert.equal(f.run("generate", "--draft").status, 0);
  const draft = join(f.directory, "draft.up.sql");
  const drafted = readFileSync(draft, "utf8");
  writeFileSync(draft, `${drafted}UPDATE app.t SET n = n + 1;\n`);
  const refused = f.run("finalize");
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /a fraction is rounded to a whole number/);
  assert.doesNotMatch(refused.stderr, /writes no fit guards/);
  writeFileSync(draft, `${drafted}UPDATE app.t SET b = a;\n`);
  // The write overwrites every row of `b`, which finalize asks to accept (ADR 0046).
  assert.equal(f.run("finalize", "--write-decisions").status, 0);
  const decisions = join(f.directory, "draft.decisions.json");
  const accepted = readFileSync(decisions, "utf8").replaceAll(
    '{"action":"pending"}',
    '{"action":"accept"}',
  );
  writeFileSync(decisions, accepted);
  const finalized = f.run("finalize");
  assert.equal(finalized.status, 0, finalized.stderr);
});

test("mysql: generate prints what a type change and a new index cost", (t) => {
  const f = setup(t, "CREATE TABLE app.t (id INT PRIMARY KEY, a BIGINT, b INT);\n");
  const result = f.change(
    "CREATE TABLE app.t (id INT PRIMARY KEY, a INT, b INT, KEY ib (b));\n",
    () => ({ action: "accept_failure" }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Cost preview of 000002\.up\.sql:/);
  assert.match(result.stdout, /writes of app\.t wait until the statement ends/);
  assert.match(result.stdout, /statement 2: rewrites every row of app\.t and rebuilds its indexes/);
  assert.match(result.stdout, /statement 2: builds index ib on app\.t/);
  // The preview is printed, never written: the file holds the statements alone.
  assert.equal(
    f
      .up(2)
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n"),
    "ALTER TABLE app.t ADD CONSTRAINT __uncutsql_guard_1 CHECK (a >= -2147483648 AND a <= 2147483647);\n" +
      "ALTER TABLE app.t DROP CHECK __uncutsql_guard_1, MODIFY COLUMN a INT, ADD INDEX ib (b);\n",
  );
});

test("mysql: a migrate answer writes a draft that finalize accepts once filled", (t) => {
  const f = setup(t, "CREATE TABLE app.t (id INT PRIMARY KEY, a VARCHAR(10));\n");
  const result = f.change(
    "CREATE TABLE app.t (id INT PRIMARY KEY, c VARCHAR(10) NOT NULL);\n",
    () => ({
      action: "migrate",
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const draft = join(f.directory, "draft.up.sql");
  const drafted = readFileSync(draft, "utf8");
  assert.match(drafted, /^-- Expand$/m);
  assert.match(drafted, /^-- app\.t\.a still holds the old values\.$/m);
  const empty = f.run("finalize");
  assert.equal(empty.status, 1, empty.stdout);
  assert.match(empty.stderr, /drops app\.t\.a \(answered migrate\)/);
  writeFileSync(draft, drafted.replace("-- Contract", "UPDATE app.t SET c = a;\n-- Contract"));
  const finalized = f.run("finalize");
  assert.equal(finalized.status, 0, finalized.stderr);
  const verified = f.run("verify");
  assert.equal(verified.status, 0, verified.stderr);
});
