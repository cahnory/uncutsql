import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect } from "effect";

import type { DatabaseSchema, MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { compactGenerated } from "../src/compact.ts";
import { schemaDigest } from "../src/lock.ts";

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

const header = (sql: string) => sql.slice(0, sql.indexOf("\n")).split(" ").slice(3);
const body = (sql: string) => sql.slice(sql.indexOf("\n") + 1);

test("sqlite: rebase ignores a draft in the branch and leaves it untouched", (t) => {
  const f = project(t, "sqlite");
  f.generate("migrations", [a]);
  f.fork();
  f.generate("target", [a, b]);
  f.generate("migrations", [a, c]);
  f.writeSchema(a, c, d);
  const drafted = f.run("generate", "schema.sql", "migrations", "--draft");
  assert.equal(drafted.status, 0, drafted.stderr);
  const draft = f.read("migrations", "draft.up.sql");
  // The rebased branch is a, b, c: the schema files must match it.
  f.writeSchema(a, b, c);

  const result = f.rebase();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read("migrations", "draft.up.sql"), draft);
  assert.equal(f.read("migrations", "draft.down.sql").length > 0, true);
});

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
      "Copied 000002.up.sql from target\nKept 000002.up.sql as 000003.up.sql\nKept 000003.up.sql as 000004.up.sql\nUpdated migrations/uncutsql.lock.json\n",
    );
    const rebased = f.snapshot("migrations");
    assert.deepEqual(Object.keys(rebased), [
      "000001.down.sql",
      "000001.up.sql",
      "000002.down.sql",
      "000002.up.sql",
      "000003.down.sql",
      "000003.up.sql",
      "000004.down.sql",
      "000004.up.sql",
      "uncutsql.lock.json",
    ]);
    assert.equal(rebased["000001.up.sql"], target["000001.up.sql"]);
    assert.equal(rebased["000002.up.sql"], target["000002.up.sql"]);
    assert.equal(body(rebased["000003.up.sql"]!), body(branch["000002.up.sql"]!));
    assert.equal(body(rebased["000004.up.sql"]!), body(branch["000003.up.sql"]!));
    const lock = f.lock("migrations");
    assert.equal(
      header(rebased["000003.up.sql"]!)[0],
      hashMigrationPair(rebased["000002.up.sql"]!, rebased["000002.down.sql"]!),
    );
    assert.equal(
      header(rebased["000004.up.sql"]!)[0],
      hashMigrationPair(rebased["000003.up.sql"]!, rebased["000003.down.sql"]!),
    );
    assert.equal(header(rebased["000004.up.sql"]!)[1], schemaDigest(lock.database));
    assert.notEqual(header(rebased["000003.up.sql"]!)[1], header(rebased["000004.up.sql"]!)[1]);
    assert.equal(lock.lastMigrationId, 4);
    assert.equal(
      lock.lastMigrationSha256,
      hashMigrationPair(rebased["000004.up.sql"]!, rebased["000004.down.sql"]!),
    );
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
      "Copied 000002.up.sql–000003.up.sql from target\nUpdated migrations/uncutsql.lock.json\n",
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
      /migrations\/000002\.up\.sql statement \d+: .*\bb\b/,
      /migrations\/000003\.up\.sql statement \d+: .*\bc\b/,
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
    const sql = `${f.read("target", "000002.up.sql")}DROP TABLE missing;\n`;
    writeFileSync(f.path("target", "000002.up.sql"), sql);
    writeFileSync(
      f.path("target", "uncutsql.lock.json"),
      JSON.stringify({
        ...f.lock("target"),
        lastMigrationSha256: hashMigrationPair(sql, f.read("target", "000002.down.sql")),
      }),
    );
    f.writeSchema(a, b);
    f.refuses(/target\/000002\.up\.sql statement \d+: .*missing/);
  });
}

/** The target renames column x of a to y; the branch adds a table and writes into x. */
const renamedColumn = (t: TestContext, dialect: keyof typeof dialects) => {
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

for (const dialect of ["sqlite", "postgresql"] as const) {
  for (const [verb, resolution] of [["skipped", { action: "skip" }]] as const) {
    test(`${dialect}: a ${verb} rebase keeps the other migration's down file byte for byte`, (t) => {
      const f = renamedColumn(t, dialect);
      f.branch();
      f.generate("migrations", [f.before, b, c]);
      // Bytes that a rewrite through lines would change.
      const kept = Buffer.concat([
        readFileSync(f.path("migrations", "000003.down.sql")),
        Buffer.from("-- kept \r\n\n"),
      ]);
      writeFileSync(f.path("migrations", "000003.down.sql"), kept);
      writeFileSync(
        f.path("migrations", "uncutsql.lock.json"),
        JSON.stringify({
          ...f.lock("migrations"),
          lastMigrationSha256: hashMigrationPair(
            f.read("migrations", "000003.up.sql"),
            kept.toString("utf8"),
          ),
        }),
      );
      f.writeSchema(f.renamed, b, c);
      f.write("--write-decisions");
      f.answer(resolution);
      f.rebased(f.apply(), verb);
      assert.deepEqual(readFileSync(f.path("migrations", "000004.down.sql")), kept);
    });
  }
}

test("an interrupted rebase replacement keeps the stage, and readers report it", (t) => {
  const f = project(t, "sqlite");
  f.generate("migrations", [a]);
  f.fork();
  f.generate("target", [a, b]);
  f.generate("migrations", [a, c]);
  f.writeSchema(a, b, c);
  // Fails the rename of the first replaced down file, after its up file is in place.
  writeFileSync(
    f.path("interrupt.mjs"),
    `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.rename;
fs.rename = async (source, target) => {
  if (target.endsWith("000002.down.sql")) throw new Error("Injected rename failure");
  return rename(source, target);
};
syncBuiltinESMExports();
`,
  );
  const lock = f.read("migrations", "uncutsql.lock.json");
  const interrupted = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(f.path("interrupt.mjs")).href,
      fileURLToPath(new URL("../src/index.ts", import.meta.url)),
      "rebase",
      "--onto",
      "target",
    ],
    { cwd: f.path(), encoding: "utf8" },
  );
  assert.equal(interrupted.status, 1, interrupted.stdout);
  assert.match(
    interrupted.stderr,
    /Injected rename failure\. Interrupted migration publication \(.*\.uncutsql-publication\)/,
  );
  assert.equal(f.read("migrations", "uncutsql.lock.json"), lock);
  assert.equal(f.read("migrations", "000002.up.sql"), f.read("target", "000002.up.sql"));
  assert.ok(existsSync(f.path("migrations", ".uncutsql-publication", "000002.down.sql")));
  for (const result of [f.run("verify"), f.run("generate"), f.rebase()]) {
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Interrupted migration publication \(.*\.uncutsql-publication\)/);
  }
});

test("rebase refuses skip and retarget for a dialect without editStatements", (t) => {
  const f = renamedColumn(t, "sqlite");
  f.branch();
  f.writeSchema(f.renamed, b);
  f.write("--write-decisions");
  f.answer({ action: "skip" });
  writeFileSync(
    f.path("dialect.ts"),
    `import { dialect as base } from "${dialects.sqlite}";\nconst { editStatements, ...dialect } = base;\nexport { dialect };\n`,
  );
  writeFileSync(
    f.path("uncutsql.config.json"),
    JSON.stringify({ dialect: "./dialect.ts", schema: "schema.sql" }),
  );
  f.stops(/skip and retarget are not supported yet for the sqlite dialect/);
  // Regenerate is the only choice without editStatements, and is refused over a data statement.
  f.refusesWith(() => f.interact("1\n"), /regenerate would drop data statements/);
});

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
  assert.match(result.stdout, /^Copied baseline-000002\.up\.sql–000003\.up\.sql from target\n/);
  assert.deepEqual(Object.keys(f.snapshot("migrations")), [
    "000003.down.sql",
    "000003.up.sql",
    "000004.down.sql",
    "000004.up.sql",
    "baseline-000002.down.sql",
    "baseline-000002.up.sql",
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
