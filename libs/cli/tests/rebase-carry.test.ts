import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { hashMigrationPair } from "@uncutsql/core";

import {
  a,
  addStatement,
  answerCarried,
  answerRegenerated,
  b,
  base,
  body,
  c,
  d,
  dataMigration,
  e,
  fill,
  filled,
  header,
  occurrences,
  project,
  regenerate,
  renamedColumn,
  verified,
  withoutHooks,
} from "./rebase-fixtures.ts";

// ADR 0050 encoding i (5): kept migrations go through the concurrent and analysis passes in place.
for (const dialect of ["sqlite", "postgresql", "mysql"] as const) {
  /** The target writes x; the kept branch migration reads it, in up and in down. */
  const keptFill = (t: TestContext) => {
    const f = project(t, dialect);
    f.generate("migrations", [filled]);
    f.fork();
    f.generate("target", [filled, b]);
    addStatement(f, "target", "UPDATE a SET x = 0;");
    const up = "UPDATE a SET n = x;";
    const down = "UPDATE a SET id = x;";
    dataMigration(f, [filled, c], { down, up });
    f.writeSchema(filled, b, c);
    const branch = f.snapshot("migrations") as Record<string, string>;
    assert.equal(f.rebase("--write-decisions").status, 0);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    const sha256 = hashMigrationPair(branch["000002.up.sql"]!, branch["000002.down.sql"]!);
    assert.equal(document.decisions.length, 2, JSON.stringify(document.decisions));
    for (const [at, file] of ["up", "down"].entries()) {
      const decision = document.decisions[at];
      assert.match(decision.id, new RegExp(`^${sha256}/${file}/[^/]+/concurrent$`));
      assert.match(
        decision.message,
        new RegExp(`statement ${decision.statement} of 000002\\.${file}\\.sql .*target/000002`),
      );
    }
    f.refuses(/000002\.up\.sql statement \d+: carried statement/, /--write-decisions/);
    const apply = (...actions: string[]) => {
      actions.forEach((action, at) => (document.decisions[at].resolution = { action }));
      writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
      const result = f.rebase("--decisions", "uncutsql.rebase.json");
      assert.equal(result.status, 0, result.stderr);
      verified(f);
      return result.stdout;
    };
    return { ...f, apply, branch, down, up };
  };

  test(`${dialect}: keep leaves a concurrent kept migration byte for byte`, (t) => {
    const f = keptFill(t);
    assert.match(f.apply("keep", "keep"), /Kept 000002\.up\.sql as 000003\.up\.sql/);
    assert.equal(body(f.read("migrations", "000003.up.sql")), body(f.branch["000002.up.sql"]!));
    assert.equal(f.read("migrations", "000003.down.sql"), f.branch["000002.down.sql"]);
  });

  test(`${dialect}: skip removes a concurrent statement from the kept up file`, (t) => {
    const f = keptFill(t);
    assert.match(f.apply("skip", "keep"), /Edited 000002\.up\.sql as 000003\.up\.sql: skipped/);
    assert.equal(occurrences(f.read("migrations", "000003.up.sql"), f.up), 0);
    assert.match(f.read("migrations", "000003.down.sql"), /^-- uncutsql-down unavailable:/);
  });

  test(`${dialect}: skip removes a concurrent statement from the kept down file`, (t) => {
    const f = keptFill(t);
    assert.match(f.apply("keep", "skip"), /Edited 000002\.down\.sql as 000003\.down\.sql: skipped/);
    assert.equal(body(f.read("migrations", "000003.up.sql")), body(f.branch["000002.up.sql"]!));
    assert.equal(occurrences(f.read("migrations", "000003.down.sql"), f.down), 0);
  });

  for (const broken of [false, true]) {
    const later = broken ? "does not parse" : "fails the final check";
    test(`${dialect}: skip edits a kept migration before one that ${later}`, (t) => {
      const f = project(t, dialect);
      f.generate("migrations", [filled]);
      f.fork();
      f.generate("target", [filled, b]);
      addStatement(f, "target", "UPDATE a SET x = 0;");
      const up = "UPDATE a SET n = x;";
      dataMigration(f, [filled, c], { up });
      f.generate("migrations", [filled, c, d]);
      if (broken) {
        addStatement(f, "migrations", "NOT SQL;");
        f.writeSchema(filled, b, c, d);
      } else {
        // The schema sources have one more table than both chains.
        f.writeSchema(filled, b, c, d, e);
      }
      const apply = regenerate(f, broken ? undefined : "000003.up.sql");
      answerCarried(f, { action: "skip" });
      const result = apply();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Edited 000002\.up\.sql as 000003\.up\.sql: skipped/);
      assert.match(result.stdout, /Regenerated 000003\.up\.sql as 000004\.up\.sql/);
      assert.equal(occurrences(f.read("migrations", "000003.up.sql"), up), 0);
      verified(f);
    });
  }

  test(`${dialect}: skipping a concurrent kept fill leaves its loss check`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [filled]);
    f.fork();
    f.generate("target", [filled, b]);
    addStatement(f, "target", "UPDATE a SET n = 0;");
    const removed = "CREATE TABLE a (id integer, n integer);";
    dataMigration(f, [removed], { up: "UPDATE a SET n = x;" }, { removal: { action: "migrate" } });
    f.writeSchema(removed, b);
    assert.equal(f.rebase("--write-decisions").status, 0);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    for (const item of document.decisions) {
      item.resolution = { action: "skip" };
    }
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
    f.refusesWith(
      () => f.rebase("--decisions", "uncutsql.rebase.json"),
      /The kept migration .*000002\.up\.sql is refused:\n.*\bx\b/,
      /Nothing was written/,
    );
  });

  test(`${dialect}: a dialect without toDataFlow keeps no data statement`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c]);
    addStatement(f, "migrations", "INSERT INTO c (id) VALUES (1);");
    f.writeSchema(a, b, c);
    withoutHooks(f, dialect, "toDataFlow");
    f.refuses(/cannot be checked .*000002\.up\.sql: statement \d+. Skip them first/);
  });

  test(`${dialect}: rebase keeps a data migration whose tables the target did not touch`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c]);
    addStatement(f, "migrations", "INSERT INTO c (id) VALUES (1);");
    const branch = f.snapshot("migrations");
    f.writeSchema(a, b, c);
    const result = f.rebase();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Kept 000002\.up\.sql as 000003\.up\.sql/);
    const rebased = f.read("migrations", "000003.up.sql");
    assert.equal(body(rebased), body(branch["000002.up.sql"]!));
    assert.equal(
      header(rebased)[0],
      hashMigrationPair(
        f.read("migrations", "000002.up.sql"),
        f.read("migrations", "000002.down.sql"),
      ),
    );
    assert.equal(f.run("verify").status, 0);
  });

  test(`${dialect}: regenerate is refused for a dialect without carryStatements`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c], [a, c, d]);
    addStatement(f, "migrations", "INSERT INTO d (id) VALUES (1);");
    f.writeSchema(a, b, c, d, e);
    const apply = regenerate(f, "000003.up.sql");
    withoutHooks(f, dialect, "carryStatements");
    f.refusesWith(
      apply,
      /regenerate would drop data statements: .*migrations\/000003\.up\.sql: statement \d+/,
      /Skip them first/,
    );
  });

  test(`${dialect}: regenerate keeps data statements after a migration that does not parse`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c], [a, c, d]);
    addStatement(f, "migrations", "INSERT INTO d (id) VALUES (1);");
    const broken = `${f.read("migrations", "000002.up.sql")}NOT SQL;\n`;
    writeFileSync(f.path("migrations", "000002.up.sql"), broken);
    const parent = hashMigrationPair(broken, f.read("migrations", "000002.down.sql"));
    const next = f
      .read("migrations", "000003.up.sql")
      .replace(/^(-- uncutsql-chain v1 )\S+/, `$1${parent}`);
    writeFileSync(f.path("migrations", "000003.up.sql"), next);
    writeFileSync(
      f.path("migrations", "uncutsql.lock.json"),
      JSON.stringify({
        ...f.lock("migrations"),
        lastMigrationSha256: hashMigrationPair(next, f.read("migrations", "000003.down.sql")),
      }),
    );
    f.writeSchema(a, b, c, d);
    assert.equal(f.rebase("--write-decisions").status, 0);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    assert.equal(document.decisions[0].id, `${parent}/parse`);
    document.decisions[0].resolution = { action: "regenerate" };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
    f.refusesWith(
      () => f.rebase("--decisions", "uncutsql.rebase.json"),
      /regenerate would drop data statements: .*000003\.up\.sql/,
    );
  });
}

// ADR 0050 Decision 5.1: regenerate carries the authored statements.
for (const [dialect, before, after, plumbing] of [
  [
    "sqlite",
    base,
    "CREATE TABLE a (id integer, x integer, n integer, CHECK (x > 0));",
    /INTO "main"\."__uncutsql_rebuild"[^;]*SELECT/g,
  ],
  [
    "postgresql",
    "CREATE TABLE a (id integer, x numeric(10,2));",
    "CREATE TABLE a (id integer, x numeric(10,0), n integer);",
    /ALTER COLUMN "?x"? [^;]*TYPE/g,
  ],
  ["mysql", base, "CREATE TABLE a (id integer, x bigint, n integer);", /MODIFY COLUMN x /g],
] as const) {
  test(`${dialect}: regenerate carries a fill once into a split migration`, (t) => {
    const f = project(t, dialect);
    const guard = { action: "guard" };
    f.generate("migrations", [before]);
    f.fork();
    f.generate("target", [before, b]);
    dataMigration(
      f,
      [after],
      { up: fill },
      dialect === "postgresql" ? { type_change_loss: guard } : undefined,
    );
    f.writeSchema(after, b, e);
    const apply = regenerate(f, "000002.up.sql");
    if (dialect === "postgresql") {
      answerRegenerated(f, guard);
    } else if (dialect === "sqlite") {
      // Written after the rebuild, the fill overwrote n; at the fill point n is new.
      answerCarried(f, { action: "keep" });
    }
    const result = apply();
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /Regenerated 000002\.up\.sql as 000003\.up\.sql\nCarried statement \d+ of 000002\.up\.sql\n/,
    );
    const up = f.read("migrations", "000003.up.sql");
    assert.equal(occurrences(up, fill), 1);
    assert.doesNotMatch(up, /-- Fill:/);
    assert.equal(up.match(plumbing)?.length, 1, up);
    const at = up.indexOf(fill);
    assert.ok(up.search(/ADD (COLUMN )?"?n"?/) < at && at < up.search(plumbing), up);
    assert.doesNotMatch(f.read("migrations", "000003.down.sql"), /-- Fill:|UPDATE a SET n/);
    verified(f);
  });

  test(`${dialect}: regenerate carries two migrations, down in reverse order`, (t) => {
    const f = project(t, dialect);
    const log = "CREATE TABLE log (id integer);";
    const insert = (value: number) => `INSERT INTO log (id) VALUES (${value});`;
    f.generate("migrations", [a, log]);
    f.fork();
    f.generate("target", [a, log, b]);
    dataMigration(f, [a, log, c], { down: insert(12), up: insert(2) });
    dataMigration(f, [a, log, c, d], { down: insert(13), up: insert(3) });
    f.writeSchema(a, log, b, c, d, e);
    const result = regenerate(f, "000002.up.sql")();
    assert.equal(result.status, 0, result.stderr);
    for (const name of ["000002.up", "000003.up", "000002.down", "000003.down"]) {
      assert.match(result.stdout, new RegExp(`Carried statement \\d+ of ${name}\\.sql\\n`));
    }
    const values = (name: string) =>
      [...f.read("migrations", name).matchAll(/VALUES \((\d+)\)/g)].map((match) => match[1]);
    assert.deepEqual(values("000003.up.sql"), ["2", "3"]);
    assert.deepEqual(values("000003.down.sql"), ["13", "12"]);
    verified(f);
  });

  test(`${dialect}: regenerate keeps the finalize answer of a carried statement`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [base]);
    f.fork();
    f.generate("target", [base, b]);
    dataMigration(f, [base, c], { up: "UPDATE a SET x = 0;" });
    const answers = (name: string) =>
      JSON.parse(/^-- uncutsql-decisions: (.*)$/m.exec(f.read("migrations", name))![1]!).statements;
    const recorded = answers("000002.up.sql");
    assert.equal(recorded.length, 1);
    f.writeSchema(base, b, c, e);
    const result = regenerate(f, "000002.up.sql")();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(answers("000003.up.sql"), recorded);
    verified(f);
  });

  test(`${dialect}: regenerate stops on a carried statement with an unanswered question`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [base]);
    f.fork();
    f.generate("target", [base, b]);
    f.generate("migrations", [base, c]);
    addStatement(f, "migrations", "DELETE FROM a;");
    f.writeSchema(base, b, c, e);
    f.refusesWith(
      regenerate(f, "000002.up.sql"),
      /000003\.up\.sql: statement \d+ \(.*\) deletes rows of/,
      /Nothing was written/,
    );
  });

  test(`${dialect}: regenerate stops on a carried fill that fails the loss check`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [base]);
    f.fork();
    f.generate("target", [base, b]);
    dataMigration(f, [filled], { up: fill });
    // The schema sources also remove x, which the carried fill does not read.
    f.writeSchema("CREATE TABLE a (id integer, n integer);", b);
    const apply = regenerate(f, "000002.up.sql");
    answerRegenerated(f, { action: "migrate" });
    f.refusesWith(apply, /is refused:\n.*000003\.up\.sql: .*\bx\b/, /Nothing was written/);
  });

  test(`${dialect}: regenerate without a structural change left keeps the data statements`, (t) => {
    const f = project(t, dialect);
    const log = "CREATE TABLE log (id integer);";
    f.generate("migrations", [a, log]);
    f.fork();
    // Both sides create c, so only the data statement is left.
    f.generate("target", [a, log, c]);
    dataMigration(f, [a, log, c], { up: "INSERT INTO log (id) VALUES (1);" });
    f.writeSchema(a, log, c);
    const result = regenerate(f)();
    assert.equal(result.status, 0, result.stderr);
    const up = f.read("migrations", "000003.up.sql");
    assert.equal(occurrences(up, "VALUES (1)"), 1);
    assert.doesNotMatch(up, /CREATE TABLE/);
    verified(f);
  });

  test(`${dialect}: regenerate after a skip carries by the original statement numbers`, (t) => {
    const f = renamedColumn(t, dialect);
    const log = "CREATE TABLE log (id integer);";
    f.generate("migrations", [f.before, log], [f.before, log, "CREATE INDEX a_x ON a (x);"]);
    addStatement(f, "migrations", "INSERT INTO log (id) VALUES (1);");
    const number =
      f
        .read("migrations", "000003.up.sql")
        .replaceAll(/^--.*$/gm, "")
        .split(";")
        .findIndex((part) => part.includes("VALUES (1)")) + 1;
    f.writeSchema(f.renamed, log, e);
    f.write("--write-decisions");
    f.answer({ action: "skip" });
    const result = regenerate(f, "000003.up.sql")();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Carried statement ${number} of 000003\\.up\\.sql`));
    assert.equal(occurrences(f.read("migrations", "000004.up.sql"), "VALUES (1)"), 1);
    verified(f);
  });
}
