import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { hashMigrationPair } from "@uncutsql/core";

import { schemaDigest } from "../src/lock.ts";
import { a, b, body, c, d, header, project, renamedColumn } from "./rebase-fixture.ts";

for (const dialect of ["sqlite", "postgresql"] as const) {
  test(`${dialect}: rebase regenerates a failing index and records the migration decisions`, (t) => {
    const f = renamedColumn(t, dialect);
    // The branch adds a table and indexes x, then adds another table. The index fails once x is
    // renamed and is not a data statement, so regenerate is allowed.
    const index = "CREATE INDEX a_x ON a (x);";
    f.generate("migrations", [f.before, b, index], [f.before, b, index, c]);
    // The schema sources drop the renamed column, which the generated migration has to ask about.
    const dropped = "CREATE TABLE a (id integer);";
    f.writeSchema(dropped, b, c);
    f.write("--write-decisions");
    assert.equal(f.decisions().migration, undefined);
    assert.deepEqual(
      f.decisions().decisions.map((item: { code: string }) => item.code),
      ["UndeclaredColumn"],
    );
    f.answer({ action: "regenerate" });
    f.stops(/Unresolved migration decisions/, /--merge-decisions/);
    f.write("--merge-decisions");
    const document = f.decisions();
    assert.deepEqual(f.resolutions(), [{ action: "regenerate" }]);
    assert.equal(document.migration.decisions.length, 1);
    assert.deepEqual(document.migration.decisions[0].resolution, { action: "pending" });
    f.stops(/Unresolved decision/, /--merge-decisions/);
    document.migration.decisions[0].resolution = { action: "drop" };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
    f.write("--merge-decisions");
    assert.deepEqual(f.decisions().migration.decisions[0].resolution, { action: "drop" });

    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Copied 000002.up.sql from target\nRegenerated 000002.up.sql–000003.up.sql as 000003.up.sql\nUpdated migrations/uncutsql.lock.json\n",
    );
    assert.deepEqual(Object.keys(f.snapshot("migrations")), [
      "000001.down.sql",
      "000001.up.sql",
      "000002.down.sql",
      "000002.up.sql",
      "000003.down.sql",
      "000003.up.sql",
      "uncutsql.lock.json",
    ]);
    const sql = f.read("migrations", "000003.up.sql");
    assert.match(sql, /^-- uncutsql-decisions: /m);
    assert.ok(f.read("migrations", "000003.down.sql").trim());
    // The index on x is gone.
    assert.doesNotMatch(sql.replaceAll(/^--.*$/gm, ""), /\ba_x\b|\bx\b/);
    assert.equal(
      header(sql)[0],
      hashMigrationPair(
        f.read("migrations", "000002.up.sql"),
        f.read("migrations", "000002.down.sql"),
      ),
    );
    assert.equal(header(sql)[1], schemaDigest(f.lock("migrations").database));
    const verify = f.run("verify");
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(f.run("generate").stdout, "No schema changes.\n");
  });

  test(`${dialect}: rebase --interactive regenerates a failing index and asks the decisions`, (t) => {
    const f = renamedColumn(t, dialect);
    f.generate("migrations", [f.before, b, "CREATE INDEX a_x ON a (x);"]);
    f.writeSchema("CREATE TABLE a (id integer);", b);
    f.refusesWith(() => f.interact("3\nq\n"), /cancelled/);
    // Regenerate, then the first resolution of the dropped column.
    const result = f.interact("3\n1\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Regenerated 000002\.up\.sql as 000003\.up\.sql/);
    assert.doesNotMatch(f.read("migrations", "000003.up.sql"), /\ba_x\b/);
    assert.equal(f.run("verify").status, 0);
  });

  test(`${dialect}: a failing final check is resolved by regenerate with from`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c], [a, c, d]);
    // The schema sources have one more table than both chains.
    const e = "CREATE TABLE e (id integer);";
    f.writeSchema(a, b, c, d, e);
    f.refuses(/Replayed migrations differ from the schema sources/, /--write-decisions/);
    assert.equal(f.rebase("--write-decisions").status, 0);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    const [{ message, ...decision }] = document.decisions;
    assert.deepEqual(decision, {
      code: "FinalCheck",
      id: "final",
      resolution: { action: "pending" },
    });
    assert.match(message, /"e"/);
    const apply = () => f.rebase("--decisions", "uncutsql.rebase.json");
    const answer = (from: string) => {
      document.decisions[0].resolution = { action: "regenerate", from };
      writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
    };
    f.refusesWith(apply, /final check: the decision is pending/);
    answer("000009.up.sql");
    f.refusesWith(apply, /000009\.up\.sql is not a migration of this branch/);
    answer("000003.up.sql");
    const branch = f.snapshot("migrations");
    const result = apply();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Copied 000002.up.sql from target\nKept 000002.up.sql as 000003.up.sql\nRegenerated 000003.up.sql as 000004.up.sql\nUpdated migrations/uncutsql.lock.json\n",
    );
    assert.equal(body(f.read("migrations", "000003.up.sql")), body(branch["000002.up.sql"]!));
    const sql = f.read("migrations", "000004.up.sql");
    assert.match(sql, /CREATE TABLE [\w".]*\bd\b/);
    assert.match(sql, /CREATE TABLE [\w".]*\be\b/);
    const verify = f.run("verify");
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(f.run("generate").stdout, "No schema changes.\n");
  });

  test(`${dialect}: a branch migration that does not parse is resolved by regenerate`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c]);
    const sql = `${f.read("migrations", "000002.up.sql")}NOT SQL;\n`;
    writeFileSync(f.path("migrations", "000002.up.sql"), sql);
    writeFileSync(
      f.path("migrations", "uncutsql.lock.json"),
      JSON.stringify({
        ...f.lock("migrations"),
        lastMigrationSha256: hashMigrationPair(sql, f.read("migrations", "000002.down.sql")),
      }),
    );
    f.writeSchema(a, b, c);
    f.refuses(/migrations\/000002\.up\.sql:\d+: /, /--write-decisions/);
    assert.equal(f.rebase("--write-decisions").status, 0);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    assert.equal(
      document.decisions[0].id,
      `${hashMigrationPair(sql, f.read("migrations", "000002.down.sql"))}/parse`,
    );
    assert.equal(document.decisions[0].statement, undefined);
    document.decisions[0].resolution = { action: "regenerate" };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
    const result = f.rebase("--decisions", "uncutsql.rebase.json");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Regenerated 000002\.up\.sql as 000003\.up\.sql/);
    assert.equal(f.run("verify").status, 0);
  });

  test(`${dialect}: a decision file must match the current failures`, (t) => {
    const f = renamedColumn(t, dialect);
    // The second branch migration drops the table that the first one could not rename.
    f.branch(true);
    f.writeSchema(f.renamed, c);
    f.write("--write-decisions");
    const migrations = () =>
      f.decisions().decisions.map((item: { migration: string }) => item.migration);
    assert.deepEqual(migrations(), ["000002.up.sql"]);
    // Skipping the rename leaves the drop without its table: a failure that appears only then.
    f.answer({ action: "skip" });
    f.stops(/000003\.up\.sql statement \d+: no decision/, /--merge-decisions/);
    f.write("--merge-decisions");
    assert.deepEqual(migrations(), ["000002.up.sql", "000003.up.sql"]);
    assert.deepEqual(f.resolutions(), [{ action: "skip" }, { action: "pending" }]);
    f.answer({ action: "skip" }, { action: "skip" });
    f.write("--merge-decisions");
    // Both skipped, the table that the schema sources lack is left: the final check fails.
    assert.deepEqual(f.resolutions(), [
      { action: "skip" },
      { action: "skip" },
      { action: "pending" },
    ]);
    f.answer({ action: "retarget", target: "b" });
    f.stops(/000003\.up\.sql statement \d+: the decision no longer applies/, /--merge-decisions/);
    f.write("--merge-decisions");
    assert.deepEqual(f.resolutions(), [{ action: "retarget", target: "b" }]);

    const complete = f.decisions();
    const save = (value: object) =>
      writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(value));
    save({ ...complete, decisions: [] });
    f.stops(/000002\.up\.sql statement \d+: no decision/, /--merge-decisions/);
    save({ ...complete, onto: "old" });
    f.stops(/another tip of target/, /--merge-decisions/);
    f.write("--rewrite-decisions");
    assert.deepEqual(f.resolutions(), [{ action: "pending" }]);
    assert.equal(f.rebase("--interactive", "--write-decisions").status, 2);

    save(complete);
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /Edited 000002\.up\.sql as 000003\.up\.sql: retargeted statement \d+\nKept 000003\.up\.sql as 000004\.up\.sql/,
    );
  });
}
