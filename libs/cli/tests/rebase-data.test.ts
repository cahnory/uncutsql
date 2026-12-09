import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { hashMigrationPair } from "@uncutsql/core";

import { a, b, body, c, d, header, project } from "./rebase-fixture.ts";

/** Appends `statement` to the up file of the last migration of `directory`, keeping the lock valid. */
const addStatement = (f: ReturnType<typeof project>, directory: string, statement: string) => {
  const { lastMigrationId } = f.lock(directory);
  const name = `${String(lastMigrationId).padStart(6, "0")}`;
  const up = f.read(directory, `${name}.up.sql`);
  const commit = up.lastIndexOf("COMMIT;");
  const sql =
    commit < 0 ? `${up}${statement}\n` : `${up.slice(0, commit)}${statement}\n${up.slice(commit)}`;
  writeFileSync(f.path(directory, `${name}.up.sql`), sql);
  writeFileSync(
    f.path(directory, "uncutsql.lock.json"),
    JSON.stringify({
      ...f.lock(directory),
      lastMigrationSha256: hashMigrationPair(sql, f.read(directory, `${name}.down.sql`)),
    }),
  );
};

// ADR 0045 Decision 7: the interim disjoint-tables rule.
for (const dialect of ["sqlite", "postgresql"] as const) {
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

  test(`${dialect}: rebase stops on a table that the target changed and the branch writes`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    const wider = "CREATE TABLE a (id integer, x integer);";
    f.generate("target", [wider]);
    f.generate("migrations", [a, c]);
    addStatement(f, "migrations", "INSERT INTO a (id) VALUES (1);");
    f.writeSchema(wider, c);
    f.refuses(
      /migrations\/000002\.up\.sql: shared tables: [\w".]*\ba\b/,
      /Resolve by hand/,
      /Nothing was written/,
    );
    // The target's data statements count too.
    const g = project(t, dialect);
    g.generate("migrations", [a]);
    g.fork();
    g.generate("target", [a, b]);
    addStatement(g, "target", "INSERT INTO a (id) VALUES (2);");
    g.generate("migrations", [a, c]);
    addStatement(g, "migrations", "INSERT INTO a (id) VALUES (1);");
    g.writeSchema(a, b, c);
    g.refuses(/migrations\/000002\.up\.sql: shared tables: [\w".]*\ba\b/);
  });

  test(`${dialect}: rebase refuses regenerate over a migration holding data statements`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c], [a, c, d]);
    addStatement(f, "migrations", "INSERT INTO d (id) VALUES (1);");
    f.writeSchema(a, b, c, d, "CREATE TABLE e (id integer);");
    assert.equal(f.rebase("--write-decisions").status, 0);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    document.decisions[0].resolution = {
      action: "regenerate",
      from: "000003.up.sql",
    };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
    f.refusesWith(
      () => f.rebase("--decisions", "uncutsql.rebase.json"),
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

test("sqlite: an unresolved data statement on either side stops rebase", (t) => {
  const view = "CREATE VIEW v AS SELECT id FROM a;";
  const trigger =
    "CREATE TRIGGER v_insert INSTEAD OF INSERT ON v BEGIN INSERT INTO a (id) VALUES (new.id); END;";
  const f = project(t, "sqlite");
  f.generate("migrations", [a]);
  f.fork();
  // A write to a view (whose triggers write elsewhere) counts as every table.
  f.generate("target", [a, view, trigger]);
  addStatement(f, "target", "INSERT INTO v (id) VALUES (2);");
  f.generate("migrations", [a, c]);
  addStatement(f, "migrations", "INSERT INTO c (id) VALUES (1);");
  f.writeSchema(a, view, trigger, c);
  f.refuses(
    /migrations\/000002\.up\.sql: unresolved statements .*target\/000002\.up\.sql: statement \d+/,
  );

  const g = project(t, "sqlite");
  g.generate("migrations", [a]);
  g.fork();
  g.generate("target", [a, b]);
  g.generate("migrations", [a, view, trigger]);
  addStatement(g, "migrations", "INSERT INTO v (id) VALUES (1);");
  g.writeSchema(a, b, view, trigger);
  g.refuses(
    /migrations\/000002\.up\.sql: unresolved statements .*migrations\/000002\.up\.sql: statement \d+/,
  );
});
