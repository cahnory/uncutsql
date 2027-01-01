import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { hashMigrationPair } from "@uncutsql/core";

import {
  a,
  addStatement,
  analyses,
  answerCarried,
  answerRegenerated,
  b,
  base,
  body,
  c,
  concurrentSteps,
  dataMigration,
  e,
  fill,
  filled,
  guarded,
  occurrences,
  overlaps,
  project,
  regenerate,
  renamedColumn,
  retypedFill,
  sameBytes,
  structuralCases,
  verified,
} from "./rebase-fixtures.ts";

// ADR 0050 Decision 3: carried statements are compared with the target's data steps.
for (const dialect of ["sqlite", "postgresql", "mysql"] as const) {
  for (const action of ["keep", "skip"] as const) {
    test(`${dialect}: a concurrent write of a carried fill is asked, ${action}`, (t) => {
      const f = concurrentSteps(t, dialect, "n");
      const sha256 = hashMigrationPair(
        f.read("migrations", "000002.up.sql"),
        f.read("migrations", "000002.down.sql"),
      );
      const [decision, ...others] = f.merge();
      assert.deepEqual(others, []);
      assert.match(decision.id, new RegExp(`^${sha256}/up/[^/]+/concurrent$`));
      assert.equal(decision.migration, "000002.up.sql");
      assert.match(
        decision.message,
        new RegExp(
          `statement ${decision.statement} of 000002\\.up\\.sql .*target/000002\\.up\\.sql`,
        ),
      );
      assert.deepEqual(decision.resolution, { action: "pending" });
      f.refusesWith(f.apply, /000002\.up\.sql statement \d+: the decision is pending/);

      f.answer(action);
      const rebased = sameBytes(f, () => {
        const result = f.apply();
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.includes("Carried statement"), action === "keep");
        return f.snapshot("migrations") as Record<string, string>;
      });
      assert.equal(occurrences(rebased["000003.up.sql"]!, f.step), action === "keep" ? 1 : 0);
      verified(f);
    });
  }

  test(`${dialect}: a carried read of what the target writes is asked`, (t) => {
    const f = concurrentSteps(t, dialect, "x", "x");
    f.refusesWith(f.apply, /000002\.up\.sql statement \d+: no decision: carried statement/);
    f.refusesWith(
      () => f.interact("q\n"),
      /Rebase cancelled|writes or reads what target\/000002\.up\.sql writes/,
    );
    assert.equal(f.merge().length, 1);
  });

  test(`${dialect}: a target step on other columns asks nothing`, (t) => {
    const f = concurrentSteps(t, dialect, "id", "x");
    assert.deepEqual(f.merge(), []);
    assert.deepEqual(analyses(f), []);
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(occurrences(f.read("migrations", "000003.up.sql"), f.step), 1);
  });

  test(`${dialect}: skipping a concurrent fill leaves its loss check`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [filled]);
    f.fork();
    f.generate("target", [filled, b]);
    addStatement(f, "target", "UPDATE a SET n = 0;");
    // The fill is what keeps the values of x, which the branch removes.
    dataMigration(
      f,
      ["CREATE TABLE a (id integer, n integer);"],
      { up: "UPDATE a SET n = x;" },
      { removal: { action: "migrate" } },
    );
    f.writeSchema("CREATE TABLE a (id integer, n integer);", b, e);
    const apply = regenerate(f, "000002.up.sql");
    answerRegenerated(f, { action: "migrate" });
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    const asked = document.decisions.filter((item: { code: string }) => item.code === "Concurrent");
    for (const item of asked) {
      item.resolution = { action: "skip" };
    }
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
    f.refusesWith(
      apply,
      /without the skipped statements, is refused:\n.*\bx\b/,
      /Nothing was written/,
    );
  });
}

// ADR 0050 Decision 3: carried statements are analyzed again in the regenerated migration.
for (const dialect of ["postgresql", "mysql"] as const) {
  for (const action of ["skip", "keep"] as const) {
    test(`${dialect}: a retype of a column a carried fill uses is asked, ${action}`, (t) => {
      const f = retypedFill(t, dialect);
      const sha256 = hashMigrationPair(
        f.read("migrations", "000002.up.sql"),
        f.read("migrations", "000002.down.sql"),
      );
      f.refusesWith(f.apply, /000002\.up\.sql statement \d+: no decision: carried statement/);
      answerCarried(f, { action: "pending" });
      const [decision, ...others] = analyses(f);
      assert.deepEqual(others, []);
      assert.match(decision.id, new RegExp(`^${sha256}/up/[^/]+/analysis$`));
      assert.equal(decision.migration, "000002.up.sql");
      assert.match(
        decision.message,
        new RegExp(
          `statement ${decision.statement} of 000002\\.up\\.sql .*Added: NeverFits x; retyped ${
            dialect === "mysql"
              ? "a\\.x from VARCHAR\\(10\\) to VARCHAR\\(3\\)"
              : "public\\.a\\.x from character varying\\(10\\) to character varying\\(3\\)"
          }\\. Removed: `,
        ),
      );
      answerCarried(f, { action: "retarget", target: "id" });
      f.refusesWith(f.apply, /retarget answers only an Undeclared<Kind> finding/);

      answerCarried(f, { action });
      if (action === "keep") {
        f.refusesWith(
          f.apply,
          /carrying statements of migrations\/000002\.up\.sql \(\d+\), is refused/,
          /000003\.up\.sql: statement \d+ writes a value that never fits/,
        );
        return;
      }
      const rebased = sameBytes(f, () => {
        const result = f.apply();
        assert.equal(result.status, 0, result.stderr);
        return f.snapshot("migrations") as Record<string, string>;
      });
      assert.equal(occurrences(rebased["000003.up.sql"]!, f.step), 0);
      verified(f);
    });
  }
}

for (const dialect of ["postgresql", "mysql"] as const) {
  test(`${dialect}: keep cannot settle a finalize question without a carried answer`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [base]);
    f.fork();
    // The target adds n too, so the carried fill overwrites it.
    f.generate("target", [filled]);
    dataMigration(f, [filled, c], { up: fill });
    f.writeSchema(filled, c, e);
    // The branch cannot add n again: a statement decision.
    const apply = regenerate(f);
    answerCarried(f, { action: "keep" });
    const column = dialect === "mysql" ? "a\\.n" : "public\\.a\\.n";
    const overwrites = `overwrites \`${column}\` on every row`;
    assert.match(analyses(f)[0].message, new RegExp(`Added: ${overwrites}`));
    f.refusesWith(
      apply,
      new RegExp(`${overwrites}.*\\(carried statement \\d+ of migrations/000002\\.up\\.sql\\)`),
      /Nothing was written/,
    );
  });
}

for (const dialect of ["sqlite", "mysql"] as const) {
  test(`${dialect}: a rename of a column a carried statement names is retargeted`, (t) => {
    const f = renamedColumn(t, dialect);
    dataMigration(f, [filled], { up: "UPDATE a SET n = x;" });
    f.writeSchema("CREATE TABLE a (id integer, y integer, n integer);", e);
    f.write("--write-decisions");
    f.answer({ action: "regenerate" });
    answerCarried(f, { action: "pending" });
    const [decision] = analyses(f);
    assert.match(decision.message, /Added: UndeclaredColumn: .*\bx\b/);
    f.stops(/the decision is pending/);
    f.refusesWith(() => f.interact("3\n3\nmissing\n"), /A retargeted statement still fails/);
    answerCarried(f, { action: "retarget", target: "y" });
    const rebased = sameBytes(f, () => {
      const result = f.apply();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Carried statement \d+ of 000002\.up\.sql/);
      return f.snapshot("migrations") as Record<string, string>;
    });
    assert.match(rebased["000003.up.sql"]!, /UPDATE\s+"?a"?\s+SET\s+"?n"?\s*=\s*"?y"?/);
    verified(f);
  });
}

// ADR 0049 Decision 2: a retype that leaves a kept fill coercing silently adds a refusal.
for (const dialect of ["postgresql", "mysql"] as const) {
  test(`${dialect}: rebase refuses a kept fill that the engine may now alter`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [base]);
    f.fork();
    // MySQL's bare numeric has no fraction, so only a scale makes the fill round.
    const numeric = dialect === "mysql" ? "numeric(12,2)" : "numeric";
    guarded(f, "target", [`CREATE TABLE a (id integer, x ${numeric});`]);
    dataMigration(f, [filled], { up: "UPDATE a SET n = x;" });
    f.writeSchema(`CREATE TABLE a (id integer, x ${numeric}, n integer);`);
    assert.equal(f.rebase("--write-decisions").status, 0);
    assert.match(analyses(f)[0].message, /Added: NoFitGuard n\b/);
    answerCarried(f, { action: "keep" });
    f.refusesWith(
      () => f.rebase("--decisions", "uncutsql.rebase.json"),
      new RegExp(
        `statement \\d+:? writes a value into ${dialect === "mysql" ? "" : "public\\."}a\\.n that the engine may alter without a trace`,
      ),
    );
  });
}

// ADR 0050 encodings e and i (5): the retype of a column that a kept fill reads is asked.
for (const dialect of ["sqlite", "postgresql", "mysql"] as const) {
  test(`${dialect}: a retype of a column a kept fill reads is asked`, (t) => {
    const f = project(t, dialect);
    const step = "UPDATE a SET n = x;";
    const retyped = dialect === "sqlite" ? "real" : "bigint";
    f.generate("migrations", [base]);
    f.fork();
    guarded(f, "target", [`CREATE TABLE a (id integer, x ${retyped});`]);
    dataMigration(f, [filled], { up: step });
    f.writeSchema(`CREATE TABLE a (id integer, x ${retyped}, n integer);`);
    const branch = f.read("migrations", "000002.up.sql");
    assert.equal(f.rebase("--write-decisions").status, 0);
    const [decision, ...others] = analyses(f);
    assert.deepEqual(others, []);
    assert.match(decision.id, /\/up\/[^/]+\/analysis$/);
    const from = dialect === "mysql" ? "int" : "integer";
    assert.match(
      decision.message,
      new RegExp(`in the rebased migration.*retyped [\\w.]*a\\.x from ${from}`, "i"),
    );
    f.refuses(/000002\.up\.sql statement \d+: carried statement/);
    answerCarried(f, { action: "keep" });
    const result = f.rebase("--decisions", "uncutsql.rebase.json");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(body(f.read("migrations", "000003.up.sql")), body(branch));
    verified(f);
  });
}

test("sqlite: a concurrent write through a view's trigger is asked", (t) => {
  const view = "CREATE VIEW v AS SELECT id FROM a;";
  const trigger =
    "CREATE TRIGGER v_insert INSTEAD OF INSERT ON v BEGIN INSERT INTO a (id) VALUES (new.id); END;";
  const f = project(t, "sqlite");
  f.generate("migrations", [a]);
  f.fork();
  // The target writes `a` through the view; the branch reads it.
  f.generate("target", [a, view, trigger]);
  addStatement(f, "target", "INSERT INTO v (id) VALUES (2);");
  f.generate("migrations", [a, c]);
  addStatement(f, "migrations", "INSERT INTO c (id) SELECT id FROM a;");
  f.writeSchema(a, view, trigger, c);
  const asked = /000002\.up\.sql statement \d+: carried statement .*what .*target\/000002/;
  f.refuses(asked);

  const g = project(t, "sqlite");
  g.generate("migrations", [a]);
  g.fork();
  g.generate("target", [a, b]);
  addStatement(g, "target", "INSERT INTO a (id) VALUES (2);");
  g.generate("migrations", [a, view, trigger]);
  addStatement(g, "migrations", "INSERT INTO v (id) VALUES (1);");
  g.writeSchema(a, b, view, trigger);
  g.refuses(asked);
});

for (const dialect of ["sqlite", "postgresql"] as const) {
  const { after, author, before, edited, gone, step, steps } = structuralCases[dialect];

  for (const action of ["keep_carried", "keep_regenerated"] as const) {
    test(`${dialect}: an edited structural step is asked as an overlap, ${action}`, (t) => {
      const f = project(t, dialect);
      f.generate("migrations", [before]);
      f.fork();
      f.generate("target", [before, b]);
      author(f);
      const sha256 = hashMigrationPair(
        f.read("migrations", "000002.up.sql"),
        f.read("migrations", "000002.down.sql"),
      );
      f.writeSchema(after, b, e);
      const apply = regenerate(f, "000002.up.sql");
      const [decision, ...others] = overlaps(f);
      assert.deepEqual(
        others.filter((item: { id: string }) => item.id.includes("/up/")),
        [],
      );
      assert.match(decision.id, new RegExp(`^${sha256}/up/[0-9a-f]{64}\\.1/overlap$`));
      assert.equal(decision.migration, "000002.up.sql");
      assert.ok(decision.message.includes(`statement ${decision.statement} of 000002.up.sql`));
      assert.ok(decision.message.includes(step), decision.message);
      f.refusesWith(apply, /000002\.up\.sql statement \d+: the decision is pending/);

      // Only an overlap takes these actions, and it takes no other.
      const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
      const at = document.decisions.findIndex((item: { id: string }) => item.id === decision.id);
      for (const [index, wrong, expected] of [
        [at, "keep", /must be pending, keep_carried or keep_regenerated/],
        [0, action, /must be pending, or regenerate/],
      ] as const) {
        const copy = structuredClone(document);
        copy.decisions[index].resolution = { action: wrong };
        writeFileSync(f.path("wrong.json"), JSON.stringify(copy));
        f.refusesWith(() => f.rebase("--decisions", "wrong.json"), expected);
      }

      for (const item of document.decisions) {
        if (item.code === "Overlap") {
          item.resolution = { action };
        }
      }
      writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
      if (dialect === "postgresql" && action === "keep_carried") {
        // The conversion is carried, then refused: only a migrate answer takes a hand-written one.
        f.refusesWith(apply, /answer the type change of public\.t\.x migrate/);
        return;
      }
      const result = apply();
      assert.equal(result.status, 0, result.stderr);
      const up = f.read("migrations", "000003.up.sql");
      assert.equal(up.match(steps)?.length, 1, up);
      assert.equal(occurrences(up, edited), action === "keep_carried" ? 1 : 0, up);
      assert.doesNotMatch(up, /-- Fill:/);
      verified(f);
    });
  }

  test(`${dialect}: an edited structural step that the target made needless is refused`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [before]);
    f.fork();
    // The target already rebuilt the table (SQLite), or the sources give up the type change.
    const same = dialect === "sqlite";
    f.generate("target", same ? [after] : [before, b]);
    author(f);
    f.writeSchema(...(same ? [after, e] : [before, b, e]));
    f.refusesWith(
      () => {
        assert.equal(f.rebase("--write-decisions").status, 0);
        const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
        document.decisions.at(-1).resolution = { action: "regenerate", from: "000002.up.sql" };
        writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
        return f.rebase("--decisions", "uncutsql.rebase.json");
      },
      new RegExp(
        `migrations/000002\\.up\\.sql statement \\d+: the carried statement edits ${step}, which the regenerated migration ${gone}\\nNothing was written\\.`,
      ),
    );
  });
}
