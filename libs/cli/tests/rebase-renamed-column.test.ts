import assert from "node:assert/strict";
import { test } from "node:test";

import { hashMigrationPair } from "@uncutsql/core";

import { b, c, renamedColumn } from "./rebase-fixture.ts";

for (const dialect of ["sqlite", "postgresql"] as const) {
  test(`${dialect}: a pending rebase decision stops rebase`, (t) => {
    const f = renamedColumn(t, dialect);
    f.branch();
    f.writeSchema(f.renamed, b);
    f.refuses(/migrations\/000002\.up\.sql statement \d+: .*\bx\b/, /--write-decisions/);
    f.write("--write-decisions");
    const document = f.decisions();
    assert.equal(document.version, 1);
    assert.equal(document.onto, f.lock("target").lastMigrationSha256);
    assert.equal(document.decisions.length, 1);
    const [decision] = document.decisions;
    const sha256 = hashMigrationPair(
      f.read("migrations", "000002.up.sql"),
      f.read("migrations", "000002.down.sql"),
    );
    assert.equal(decision.id, `${sha256}/${decision.statement}`);
    assert.equal(decision.migration, "000002.up.sql");
    assert.equal(decision.code, "UndeclaredColumn");
    assert.deepEqual(decision.resolution, { action: "pending" });
    f.stops(/000002\.up\.sql statement \d+: the decision is pending/, /--merge-decisions/);
    assert.match(f.rebase("--write-decisions").stderr, /already exists/);
  });

  test(`${dialect}: rebase asks about an index on a renamed column`, (t) => {
    const f = renamedColumn(t, dialect);
    f.append("CREATE INDEX a_x ON a (x);", f.before, b);
    f.writeSchema(f.renamed, b);
    f.write("--write-decisions");
    assert.deepEqual(
      f.decisions().decisions.map((item: { code: string }) => item.code),
      ["UndeclaredColumn"],
    );
  });

  test(`${dialect}: rebase retargets a statement on a renamed column`, (t) => {
    const f = renamedColumn(t, dialect);
    f.branch();
    f.writeSchema(f.renamed, b);
    f.write("--write-decisions");
    f.answer({ action: "retarget", target: "missing" });
    f.stops(/000002\.up\.sql statement \d+: .*missing/, /retargeted statement still fails/);
    f.answer({ action: "retarget", target: "y" });
    // The retargeted statement counts with its new names: it still writes `a`, which the target
    // altered, so the interim rule stops (ADR 0045 Decision 7).
    f.stops(/000002\.up\.sql: shared tables: [\w".]*\ba\b/);
  });

  test(`${dialect}: rebase skips a statement on a renamed column`, (t) => {
    const f = renamedColumn(t, dialect);
    f.branch();
    f.writeSchema(f.renamed, b);
    f.write("--write-decisions");
    f.answer({ action: "skip" });
    const sql = f.rebased(f.apply(), "skipped");
    assert.doesNotMatch(sql, /INSERT/);
    assert.match(sql, /CREATE TABLE [\w".]*\bb\b/);
  });

  test(`${dialect}: rebase --interactive asks each failing statement`, (t) => {
    const f = renamedColumn(t, dialect);
    f.branch();
    f.writeSchema(f.renamed, b);
    f.refusesWith(() => f.interact("q\n"), /Rebase cancelled/);
    f.refusesWith(() => f.interact(""), /Rebase cancelled/);
    f.refusesWith(() => f.interact("2\nmissing\n"), /retargeted statement still fails/);
    f.refusesWith(() => f.interact("2\ny\n"), /000002\.up\.sql: shared tables: [\w".]*\ba\b/);
    f.rebased(f.interact("1\n"), "skipped");
  });

  test(`${dialect}: rebase regenerates a statement on a renamed column`, (t) => {
    const f = renamedColumn(t, dialect);
    // The branch adds a table and writes into x, then adds another table.
    f.branch();
    f.generate("migrations", [f.before, b, c]);
    // The schema sources drop the renamed column, which the generated migration has to ask about.
    const dropped = "CREATE TABLE a (id integer);";
    f.writeSchema(dropped, b, c);
    f.write("--write-decisions");
    assert.equal(f.decisions().migration, undefined);
    f.answer({ action: "regenerate" });
    // ADR 0045 Decision 7: regenerate would drop the handwritten statement on x.
    f.stops(
      /regenerate would drop data statements: .*000002\.up\.sql: statement \d+/,
      /Skip them first/,
    );
  });

  test(`${dialect}: rebase --interactive regenerates and asks the migration decisions`, (t) => {
    const f = renamedColumn(t, dialect);
    f.branch();
    f.writeSchema("CREATE TABLE a (id integer);", b);
    // Regenerate would drop the handwritten statement on x (ADR 0045 Decision 7).
    f.refusesWith(() => f.interact("3\n1\n"), /regenerate would drop data statements/);
  });
}
