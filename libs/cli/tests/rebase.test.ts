import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect } from "effect";

import type { DatabaseSchema, MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";
import type { DataFlow } from "@uncutsql/core";

import { compactGenerated } from "../src/compact.ts";
import { schemaDigest } from "../src/lock.ts";
import { carriedFile, overlappedStatements, statementId } from "../src/rebase-carried.ts";
import type { CarriedSide } from "../src/rebase-carried.ts";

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
const e = "CREATE TABLE e (id integer);";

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

/** Configures the project's dialect without some of its optional hooks. */
const withoutHooks = (
  f: ReturnType<typeof project>,
  dialect: keyof typeof dialects,
  ...hooks: string[]
) => {
  writeFileSync(
    f.path("dialect.ts"),
    `import { dialect as base } from "${dialects[dialect]}";\nconst { ${hooks.join(", ")}, ...dialect } = base;\nexport { dialect };\n`,
  );
  writeFileSync(
    f.path("uncutsql.config.json"),
    JSON.stringify({ dialect: "./dialect.ts", schema: "schema.sql" }),
  );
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
    // The target renamed the column but wrote no data, so the kept statement is asked nothing more.
    assert.match(f.rebased(f.apply(), "retargeted"), /\(\s*"?y"?\s*\)/);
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
    f.write("--merge-decisions");
    const document = f.decisions();
    document.migration.decisions[0].resolution = { action: "drop" };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
    // The carried statement writes x, which no longer exists.
    f.write("--merge-decisions");
    const asked = f.decisions();
    assert.match(asked.decisions.at(-1).message, /UndeclaredColumn: .*\bx\b/);
    asked.decisions.at(-1).resolution = { action: "keep" };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(asked));
    f.stops(/000003\.up\.sql: statement \d+: .*\bx\b/, /Nothing was written/);
  });

  test(`${dialect}: rebase --interactive regenerates and asks the migration decisions`, (t) => {
    const f = renamedColumn(t, dialect);
    f.branch();
    f.writeSchema("CREATE TABLE a (id integer);", b);
    // The carried statement writes x, which the answered drop removes.
    f.refusesWith(() => f.interact("3\n1\n1\n"), /000003\.up\.sql: statement \d+: .*\bx\b/);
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
  withoutHooks(f, "sqlite", "editStatements", "carryStatements");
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

// ADR 0050 encoding i (5): kept migrations go through the concurrent and analysis passes in place.
for (const dialect of ["sqlite", "postgresql"] as const) {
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

/**
 * Writes data statements into a draft generated for `schema`, or edits it with a function, then
 * finalizes it, accepting all.
 */
const dataMigration = (
  f: ReturnType<typeof project>,
  schema: string[],
  statements: { down?: string; up: string | ((draft: string) => string) },
  decisions?: Record<string, object>,
) => {
  const succeeds = (...args: string[]) => {
    const result = f.run(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const answer = (names: string[], resolve: (question: { kind?: string }) => object) => {
    const document = JSON.parse(f.read(names[0]!, names[1]!));
    for (const question of document.decisions) {
      question.resolution = resolve(question);
    }
    writeFileSync(f.path(...names), JSON.stringify(document));
  };
  f.writeSchema(...schema);
  const generate = ["generate", "schema.sql", "migrations"];
  if (decisions) {
    succeeds(...generate, "--write-decisions=review.json");
    // A removal question has no kind.
    answer([".", "review.json"], ({ kind = "removal" }) => decisions[kind]!);
  }
  succeeds(...generate, "--draft", ...(decisions ? ["--decisions", "review.json"] : []));
  for (const [side, statement] of Object.entries(statements)) {
    const sql = f.read("migrations", `draft.${side}.sql`);
    const commit = sql.lastIndexOf("COMMIT;");
    const fillPoint = "-- Fill: write the data step here.";
    const written =
      typeof statement === "function"
        ? statement(sql)
        : sql.includes(fillPoint)
          ? sql.replace(fillPoint, statement)
          : commit < 0
            ? `${sql}${statement}\n`
            : `${sql.slice(0, commit)}${statement}\n${sql.slice(commit)}`;
    assert.notEqual(written, sql, sql);
    writeFileSync(f.path("migrations", `draft.${side}.sql`), written);
  }
  succeeds("finalize", "migrations", "--write-decisions");
  if (existsSync(f.path("migrations", "draft.decisions.json"))) {
    answer(["migrations", "draft.decisions.json"], () => ({ action: "accept" }));
  }
  succeeds("finalize", "migrations");
};

/** Answers the last decision, the final check or a statement, with `regenerate`. */
const regenerate = (f: ReturnType<typeof project>, from?: string) => {
  const written = f.rebase(
    existsSync(f.path("uncutsql.rebase.json")) ? "--merge-decisions" : "--write-decisions",
  );
  assert.equal(written.status, 0, written.stderr);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  document.decisions.at(-1).resolution = { action: "regenerate", ...(from && { from }) };
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  return () => f.rebase("--decisions", "uncutsql.rebase.json");
};

/** Answers the first question about the regenerated migration. */
const answerRegenerated = (f: ReturnType<typeof project>, resolution: object) => {
  const merged = f.rebase("--merge-decisions");
  assert.equal(merged.status, 0, merged.stderr);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  document.migration.decisions[0].resolution = resolution;
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
};

/** Answers the question about a carried statement that the merged decisions end with. */
const answerCarried = (f: ReturnType<typeof project>, resolution: object) => {
  const merged = f.rebase("--merge-decisions");
  assert.equal(merged.status, 0, merged.stderr);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  document.decisions.at(-1).resolution = resolution;
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
};

/** Runs `run` twice from the same branch files, expecting the same bytes. */
const sameBytes = (f: ReturnType<typeof project>, run: () => Record<string, string>) => {
  const branch = f.snapshot("migrations");
  const written = run();
  rmSync(f.path("migrations"), { recursive: true });
  mkdirSync(f.path("migrations"));
  for (const [name, text] of Object.entries(branch)) {
    writeFileSync(f.path("migrations", name), text!);
  }
  assert.deepEqual(run(), written);
  return written;
};

const occurrences = (text: string, part: string) => text.split(part).length - 1;
const verified = (f: ReturnType<typeof project>) => {
  const verify = f.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
};

const base = "CREATE TABLE a (id integer, x integer);";
const filled = "CREATE TABLE a (id integer, x integer, n integer);";
const fill = "UPDATE a SET n = id;";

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
    } else {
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

/**
 * The target writes `written` after the fork; the branch fills n from `value`, in a migration that
 * `regenerate` replaces.
 */
const concurrentSteps = (
  t: TestContext,
  dialect: keyof typeof dialects,
  written: string,
  value = "id",
) => {
  const f = project(t, dialect);
  f.generate("migrations", [filled]);
  f.fork();
  f.generate("target", [filled, b]);
  addStatement(f, "target", `UPDATE a SET ${written} = 0;`);
  const step = `UPDATE a SET n = ${value};`;
  dataMigration(f, [filled, c], { up: step });
  f.writeSchema(filled, b, c, e);
  const apply = regenerate(f, "000002.up.sql");
  const document = () => JSON.parse(f.read(".", "uncutsql.rebase.json"));
  const merge = () => {
    const merged = f.rebase("--merge-decisions");
    assert.equal(merged.status, 0, merged.stderr);
    return document().decisions.filter((item: { code: string }) => item.code === "Concurrent");
  };
  const answer = (action: string) => {
    merge();
    const value = document();
    value.decisions.at(-1).resolution = { action };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(value));
  };
  return { ...f, answer, apply, merge, step };
};

// ADR 0050 Decision 3: carried statements are compared with the target's data steps.
for (const dialect of ["sqlite", "postgresql"] as const) {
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

const analyses = (f: ReturnType<typeof project>) =>
  JSON.parse(f.read(".", "uncutsql.rebase.json")).decisions.filter(
    (item: { code: string }) => item.code === "Analysis",
  );

/** Appends a migration whose type change questions are answered, guarding what can be. */
const guarded = (f: ReturnType<typeof project>, directory: string, schema: string[]) => {
  f.writeSchema(...schema);
  const generate = ["generate", "schema.sql", directory];
  assert.equal(f.run(...generate, "--write-decisions=guarded.json").status, 0);
  const document = JSON.parse(f.read(".", "guarded.json"));
  for (const question of document.decisions) {
    question.resolution = {
      action: question.kind === "type_change_failure" ? "accept_failure" : "guard",
    };
  }
  writeFileSync(f.path("guarded.json"), JSON.stringify(document));
  const generated = f.run(...generate, "--decisions", "guarded.json");
  assert.equal(generated.status, 0, generated.stderr);
};

/** The target shortens x, which the carried fill reads and writes. */
const retypedFill = (t: TestContext) => {
  const f = project(t, "postgresql");
  const table = (length: number, n = "") =>
    `CREATE TABLE a (id integer, x varchar(${length})${n});`;
  f.generate("migrations", [table(10)]);
  f.fork();
  guarded(f, "target", [table(3)]);
  const step = "UPDATE a SET x = 'abcdef' WHERE x = 'z';";
  dataMigration(f, [table(10, ", n integer")], { up: step });
  f.writeSchema(table(3, ", n integer"), e);
  const apply = regenerate(f, "000002.up.sql");
  return { ...f, apply, step };
};

// ADR 0050 Decision 3: carried statements are analyzed again in the regenerated migration.
for (const action of ["skip", "keep"] as const) {
  test(`postgresql: a retype of a column a carried fill uses is asked, ${action}`, (t) => {
    const f = retypedFill(t);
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
        `statement ${decision.statement} of 000002\\.up\\.sql .*Added: NeverFits x; retyped public\\.a\\.x from character varying\\(10\\) to character varying\\(3\\)\\. Removed: `,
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

test("postgresql: keep cannot settle a finalize question without a carried answer", (t) => {
  const f = project(t, "postgresql");
  f.generate("migrations", [base]);
  f.fork();
  // The target adds n too, so the carried fill overwrites it.
  f.generate("target", [filled]);
  dataMigration(f, [filled, c], { up: fill });
  f.writeSchema(filled, c, e);
  // The branch cannot add n again: a statement decision.
  const apply = regenerate(f);
  answerCarried(f, { action: "keep" });
  assert.match(analyses(f)[0].message, /Added: overwrites `public\.a\.n` on every row/);
  f.refusesWith(
    apply,
    /overwrites `public\.a\.n` on every row.*\(carried statement \d+ of migrations\/000002\.up\.sql\)/,
    /Nothing was written/,
  );
});

test("sqlite: a rename of a column a carried statement names is retargeted", (t) => {
  const f = renamedColumn(t, "sqlite");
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

// ADR 0049 Decision 2: a retype that leaves a kept fill coercing silently adds a refusal.
test("postgresql: rebase refuses a kept fill that the engine may now alter", (t) => {
  const f = project(t, "postgresql");
  f.generate("migrations", [base]);
  f.fork();
  guarded(f, "target", ["CREATE TABLE a (id integer, x numeric);"]);
  dataMigration(f, [filled], { up: "UPDATE a SET n = x;" });
  f.writeSchema("CREATE TABLE a (id integer, x numeric, n integer);");
  assert.equal(f.rebase("--write-decisions").status, 0);
  assert.match(analyses(f)[0].message, /Added: NoFitGuard n\b/);
  answerCarried(f, { action: "keep" });
  f.refusesWith(
    () => f.rebase("--decisions", "uncutsql.rebase.json"),
    /statement \d+:? writes a value into public\.a\.n that the engine may alter without a trace/,
  );
});

// ADR 0050 encodings e and i (5): the retype of a column that a kept fill reads is asked.
for (const dialect of ["sqlite", "postgresql"] as const) {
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
    assert.match(decision.message, /in the rebased migration.*retyped [\w.]*a\.x from integer/i);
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

// ADR 0050 Decision 2 and encoding i: an edited structural step, as each dialect writes it.
const filterCopy = (draft: string) =>
  draft.replace(
    /^(INSERT [^\n]*INTO "main"\."__uncutsql_rebuild".* FROM "main"\."t");$/m,
    `$1 WHERE "x" IS NOT NULL;`,
  );

/** Edits the committed up file of the branch's last migration, 000002, keeping the lock valid. */
const editCommitted = (f: ReturnType<typeof project>, edit: (up: string) => string) => {
  const up = f.read("migrations", "000002.up.sql");
  const edited = edit(up);
  assert.notEqual(edited, up, up);
  writeFileSync(f.path("migrations", "000002.up.sql"), edited);
  writeFileSync(
    f.path("migrations", "uncutsql.lock.json"),
    JSON.stringify({
      ...f.lock("migrations"),
      lastMigrationSha256: hashMigrationPair(edited, f.read("migrations", "000002.down.sql")),
    }),
  );
};

const structuralCases = {
  postgresql: {
    after: "CREATE TABLE t (id integer, x bigint);",
    // finalize takes no hand-written conversion here, so the committed file is edited.
    author: (f: ReturnType<typeof project>) => {
      f.generate("migrations", ["CREATE TABLE t (id integer, x bigint);"]);
      editCommitted(f, (up) => up.replace(/(TYPE bigint)[^;]*;/i, "$1 USING x * 2;"));
    },
    before: "CREATE TABLE t (id integer, x integer);",
    edited: "USING x * 2",
    gone: "no longer converts",
    step: "the conversion of public.t.x",
    steps: /ALTER COLUMN "?x"? [^;]*TYPE/g,
  },
  sqlite: {
    after: "CREATE TABLE t (id integer, x integer NOT NULL);",
    author: (f: ReturnType<typeof project>) =>
      dataMigration(f, ["CREATE TABLE t (id integer, x integer NOT NULL);"], { up: filterCopy }),
    before: "CREATE TABLE t (id integer, x integer);",
    edited: 'WHERE "x" IS NOT NULL',
    gone: "no longer rebuilds",
    step: "the rebuild copy of main.t",
    steps: /INTO "main"\."__uncutsql_rebuild"[^;]*SELECT/g,
  },
} as const;

const overlaps = (f: ReturnType<typeof project>) => {
  const merged = f.rebase("--merge-decisions");
  assert.equal(merged.status, 0, merged.stderr);
  return JSON.parse(f.read(".", "uncutsql.rebase.json")).decisions.filter(
    (item: { code: string }) => item.code === "Overlap",
  );
};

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

// ADR 0050 encoding i (7): a carried conversion of a column answered `migrate`.
describe("postgresql: a carried conversion under a migrate answer", () => {
  const conversion = 'ALTER TABLE "public"."t" ALTER COLUMN "x" TYPE bigint USING x * 2;';
  const table = (columns: string) => `CREATE TABLE t (${columns});`;

  /**
   * The branch converts x with its own expression. The target turns x numeric, from which the
   * change of x is asked about, and the branch is rebased onto `schema`.
   */
  const converted = (
    t: TestContext,
    {
      added = [b],
      rest = "",
      schema,
      x = "",
    }: { added?: readonly string[]; rest?: string; schema?: string; x?: string } = {},
  ) => {
    const f = project(t, "postgresql");
    const of = (type: string) => table(`id integer, x ${type}${x}${rest}`);
    f.generate("migrations", [of("integer")]);
    f.fork();
    f.generate("target", [of("numeric"), ...added]);
    f.generate("migrations", [of("bigint")]);
    editCommitted(f, (up) => up.replace(/^ALTER TABLE .*TYPE bigint[^;]*;$/im, conversion));
    f.writeSchema(schema ?? of("bigint"), ...added, e);
    const apply = regenerate(f, "000002.up.sql");
    answerRegenerated(f, { action: "migrate" });
    return { apply, f };
  };

  const answerOverlap = (f: ReturnType<typeof project>, action: string) => {
    const [decision, ...others] = overlaps(f);
    assert.deepEqual(others, []);
    assert.match(
      decision.message,
      /edits the conversion of public\.t\.x, which the regenerated migration converts too/,
    );
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    for (const item of document.decisions) {
      if (item.code === "Overlap") {
        item.resolution = { action };
      }
    }
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  };

  for (const [name, options] of [
    ["the last column", {}],
    ["an unrelated target change", { added: [b, "CREATE TABLE u (k integer);"] }],
    // The columns after x are re-created with it.
    ["a column before others", { rest: ", y text, z integer" }],
    ["a NOT NULL column", { rest: ", y text NOT NULL", x: " NOT NULL" }],
    ["a default and a constraint", { rest: ", y text, UNIQUE (x)", x: " DEFAULT 1" }],
    ["an index", { rest: ", y text); CREATE INDEX t_x ON t (x" }],
    ["a later identity column", { rest: ", n integer GENERATED ALWAYS AS IDENTITY" }],
    ["a later serial column", { rest: ", n serial" }],
  ] as const) {
    test(`keep_carried replaces the group and down converts back, ${name}`, (t) => {
      const { apply, f } = converted(t, options);
      answerOverlap(f, "keep_carried");
      const result = apply();
      assert.equal(result.status, 0, result.stderr);
      const up = f.read("migrations", "000003.up.sql");
      assert.equal(occurrences(up, "USING x * 2"), 1, up);
      // No statement of the group is left; its comments are.
      const statements = (sql: string) => sql.replaceAll(/^--.*$/gm, "");
      assert.doesNotMatch(statements(up), /__uncutsql_old|(RENAME|ADD|DROP) COLUMN/);
      const down = f.read("migrations", "000003.down.sql");
      assert.match(down, /ALTER COLUMN "?x"? [^;]*TYPE numeric/i);
      assert.doesNotMatch(statements(down), /__uncutsql_old|(RENAME|ADD|DROP) COLUMN/);
      assert.doesNotMatch(down, /"migrate"/);
      verified(f);
    });
  }

  test("keep_regenerated drops the carried conversion, which leaves the fill to write", (t) => {
    const { apply, f } = converted(t);
    answerOverlap(f, "keep_regenerated");
    f.refusesWith(
      apply,
      /drops public\.t\.x \(answered migrate\), but no surviving column's content reads it/,
      /Nothing was written/,
    );
  });

  for (const [name, schema, changed] of [
    ["an added column", table("id integer, x bigint, n integer"), "public\\.t\\.n"],
    ["another retyped column", table("id bigint, x bigint"), "public\\.t\\.id"],
    ["a new NOT NULL", table("id integer, x bigint NOT NULL"), "public\\.t\\.x"],
  ] as const) {
    test(`another change of the table is refused: ${name}`, (t) => {
      const { apply, f } = converted(t, { schema });
      // Other columns' own questions are answered first.
      const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
      for (const item of document.migration.decisions) {
        item.resolution = { action: "migrate" };
      }
      writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
      f.refusesWith(
        apply,
        new RegExp(
          `migrations/000002\\.up\\.sql statement \\d+: the regenerated migration's statements for the conversion of public\\.t\\.x also change ${changed}; rewrite the conversion as a fill\\nNothing was written\\.`,
        ),
      );
    });
  }

  /** Replaces the expand and contract of a `migrate` draft file with the author's conversion. */
  const convertDraft = (f: ReturnType<typeof project>, name: string, statement: string) => {
    const draft = f.read("migrations", name);
    const edited = draft
      .replace(/^ALTER TABLE [^;]*(RENAME COLUMN|ADD COLUMN|DROP COLUMN)[^;]*;\n/gm, "")
      .replace(/COMMIT;|$/, (end) => `${statement}\n${end}`);
    writeFileSync(f.path("migrations", name), edited);
  };

  /** Drafts the change of x to bigint, answered `migrate`, with the other tables `schema`. */
  const migrateDraft = (f: ReturnType<typeof project>, ...schema: string[]) => {
    f.writeSchema(table("id integer, x bigint"), ...schema);
    const generate = ["generate", "schema.sql", "migrations"];
    assert.equal(f.run(...generate, "--write-decisions=review.json").status, 0);
    const review = JSON.parse(f.read(".", "review.json"));
    review.decisions[0].resolution = { action: "migrate" };
    writeFileSync(f.path("review.json"), JSON.stringify(review));
    const drafted = f.run(...generate, "--draft", "--decisions", "review.json");
    assert.equal(drafted.status, 0, drafted.stderr);
  };

  for (const down of ["keep_carried", "keep_regenerated"] as const) {
    test(`a finalized conversion of down is matched to the plain one, ${down}`, (t) => {
      const f = project(t, "postgresql");
      // bigint may not fit back into double precision, so down is answered `migrate` too.
      const before = table("id integer, x double precision");
      f.generate("migrations", [before]);
      f.fork();
      f.generate("target", [before, b]);
      migrateDraft(f);
      convertDraft(f, "draft.up.sql", conversion);
      convertDraft(
        f,
        "draft.down.sql",
        'ALTER TABLE "public"."t" ALTER COLUMN "x" TYPE double precision USING x / 2;',
      );
      const finalized = f.run("finalize", "migrations");
      assert.equal(finalized.status, 0, finalized.stderr);
      f.writeSchema(table("id integer, x bigint"), b, e);
      const apply = regenerate(f, "000002.up.sql");
      answerRegenerated(f, { action: "migrate" });
      const asked = overlaps(f);
      assert.equal(asked.length, 2);
      const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
      for (const item of document.decisions) {
        if (item.code === "Overlap") {
          item.resolution = { action: item.id.includes("/down/") ? down : "keep_carried" };
        }
      }
      writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
      if (down === "keep_carried") {
        // Down's line no longer answers x `migrate`, so its usual checks refuse the expression.
        f.refusesWith(apply, /000003\.down\.sql: statement \d+ changes public\.t\.x/);
        return;
      }
      const result = apply();
      assert.equal(result.status, 0, result.stderr);
      // The plain conversion is guarded, and down's line says so.
      const written = f.read("migrations", "000003.down.sql");
      assert.doesNotMatch(written, /USING x \/ 2|"migrate"/);
      assert.match(written, /__uncutsql_drop_guard/);
      assert.match(written, /"action":"guard"/);
      verified(f);
    });
  }

  test("a stale draft refuses finalize with the overlap question", (t) => {
    const f = project(t, "postgresql");
    const before = table("id integer, x numeric");
    const log = "CREATE TABLE log (id integer);";
    const after = table("id integer, x bigint");
    f.generate("migrations", [before, log]);
    f.fork();
    f.generate("target", [before, log, b]);
    migrateDraft(f, log);
    // The author converts in place of the expand and contract, and writes a data statement.
    convertDraft(f, "draft.up.sql", conversion);
    const draft = f.read("migrations", "draft.up.sql");
    writeFileSync(
      f.path("migrations", "draft.up.sql"),
      draft.replace("-- Fill: write the data step here.", "INSERT INTO log (id) VALUES (1);"),
    );
    for (const name of ["000002.up.sql", "000002.down.sql", "uncutsql.lock.json"]) {
      cpSync(f.path("target", name), f.path("migrations", name));
    }
    f.writeSchema(after, log, b);
    f.refusesWith(
      () => f.run("finalize", "migrations"),
      /draft\.up\.sql: stale draft: .*\ncarried statement \d+ of draft\.up\.sql edits the conversion of public\.t\.x, which the regenerated migration converts too/,
    );
  });
});

test("sqlite: two carried statements cannot both replace one step", (t) => {
  const f = project(t, "sqlite");
  const { before } = structuralCases.sqlite;
  const first = "CREATE TABLE t (id integer, x integer NOT NULL);";
  const second = "CREATE TABLE t (id integer NOT NULL, x integer NOT NULL);";
  f.generate("migrations", [before]);
  f.fork();
  f.generate("target", [before, b]);
  dataMigration(f, [first], { up: filterCopy });
  dataMigration(f, [second], { up: filterCopy });
  f.writeSchema(second, b, e);
  const apply = regenerate(f, "000002.up.sql");
  assert.equal(f.rebase("--merge-decisions").status, 0);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  for (const item of document.decisions) {
    if (item.code === "Overlap") {
      item.resolution = { action: "keep_carried" };
    }
  }
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  f.refusesWith(apply, /another carried statement already replaces the rebuild copy of main\.t/);
});

// The generators write data only in rebuild copies, into a temporary table no authored statement
// names, so no rebase produces a fill statement that overlaps one: only the mechanics are tested.
test("a fill statement overlapping a regenerated one replaces it when kept", () => {
  const flow = (statement: number, table: string, write: "insert" | "none" = "insert") =>
    ({
      _tag: "DataFlow",
      assignments: [{ column: "id" }],
      reads: [],
      sideWrites: [],
      statement,
      target: { name: table },
      write,
    }) as unknown as DataFlow;
  const statement = {
    at: undefined,
    data: true,
    findings: [],
    flows: [flow(0, "t")],
    index: 4,
    key: "k.1",
    number: 5,
    structural: undefined,
  };
  assert.deepEqual(
    overlappedStatements([flow(1, "other"), flow(2, "t"), flow(3, "t", "none")], statement),
    [2],
  );
  const side: CarriedSide = {
    answers: [],
    file: "up",
    from: "000002.up.sql",
    migration: "000002.up.sql",
    sha256: "s",
    source: "source",
    statements: [statement],
  };
  const placement = { inPlace: new Map(), overlapped: new Map([[statementId(side, "k.1"), [2]]]) };
  assert.deepEqual(carriedFile([side], "up", placement), {
    inPlace: [],
    removed: [2],
    sources: [{ source: "source", statements: [4] }],
  });
  assert.deepEqual(carriedFile([side], "up", placement, () => false).removed, []);
});

describe("ADR 0050 Decision 7 acceptance", () => {
  const step = "UPDATE t SET n = x;";
  const copies = /INSERT [^;]*INTO "?main"?\."?__uncutsql_rebuild[^;]*;/g;
  const parent = ["CREATE TABLE t (id integer, x integer);", "CREATE TABLE u (k integer);"];
  const [, u] = parent as [string, string];
  const added = (columns: string, options = "") =>
    `CREATE TABLE t (${columns}, CHECK (id > 0))${options};`;

  /**
   * The branch moves x into a new column n with a fill, and a CHECK makes SQLite rebuild t. The
   * target, after the fork, changes the schema to `target`; the branch is rebased onto `schema`.
   */
  const branch = (
    t: TestContext,
    target: string[],
    schema: string[],
    {
      before = parent,
      drafted = [added("id integer, n integer"), u],
      edit = (draft: string) => draft,
    } = {},
  ) => {
    const f = project(t, "sqlite");
    f.generate("migrations", before);
    f.fork();
    guarded(f, "target", target);
    dataMigration(
      f,
      drafted,
      { up: (draft) => edit(draft.replace("-- Fill: write the data step here.", step)) },
      { removal: { action: "migrate" } },
    );
    const prepare = (removal: "drop" | "migrate" = "migrate") => {
      f.writeSchema(...schema);
      const apply = regenerate(f, "000002.up.sql");
      answerRegenerated(f, { action: removal });
      return apply;
    };
    return { ...f, prepare };
  };

  /** Writes the rebased migration, which holds the fill and one rebuild copy, once each. */
  const written = (f: ReturnType<typeof project>, apply: ReturnType<typeof regenerate>) => {
    const result = apply();
    assert.equal(result.status, 0, result.stderr);
    const up = f.read("migrations", "000003.up.sql");
    assert.equal(occurrences(up, step), 1, up);
    assert.equal(up.match(copies)?.length, 1, up);
    assert.ok(up.indexOf(step) < up.search(copies), up);
    verified(f);
    return up.match(copies)![0];
  };

  /** Applies the rebased chain to a database holding rows, and reads t. */
  const applied = (f: ReturnType<typeof project>, insert: string) => {
    const db = new DatabaseSync(":memory:");
    db.exec(f.read("migrations", "000001.up.sql"));
    db.exec(insert);
    db.exec(f.read("migrations", "000002.up.sql"));
    db.exec(f.read("migrations", "000003.up.sql"));
    const rows = db
      .prepare("SELECT * FROM t ORDER BY id")
      .all()
      .map((row) => ({ ...row }));
    db.close();
    return rows;
  };

  const widened = ["CREATE TABLE t (id integer, x integer, y text);", u];
  const rebasedWidened = [added("id integer, y text, n integer"), u];
  const rows = "INSERT INTO t (id, x) VALUES (1, 2), (2, 3);";
  const moved = [
    { id: 1, n: 2, y: null },
    { id: 2, n: 3, y: null },
  ];

  const superficial = (up: string) =>
    up.replace(
      copies,
      'INSERT OR ROLLBACK INTO main.__uncutsql_rebuild\n  (n, id, "rowid")\nSELECT   n,\n  id, "rowid"\nFROM main.t;',
    );

  for (const [name, edit] of [
    ["as generated", undefined],
    ["reworded superficially", superficial],
  ] as const) {
    test(`sqlite: the fill and a rebuild copy ${name} are each written once`, (t) => {
      const f = branch(t, widened, rebasedWidened);
      if (edit) {
        editCommitted(f, edit);
      }
      const apply = f.prepare();
      const asked = JSON.parse(f.read(".", "uncutsql.rebase.json")).decisions;
      assert.deepEqual(
        asked.map((item: { code: string }) => item.code),
        ["FinalCheck"],
      );
      // The regenerated copy has the target's column and not the one the branch removes.
      assert.match(written(f, apply), /\("rowid", "id", "y", "n"\) SELECT "rowid", "id", "y", "n"/);
      assert.deepEqual(applied(f, rows), moved);
    });
  }

  /** Answers every overlap question about the rebuild copy, which was asked first. */
  const answerOverlaps = (
    f: ReturnType<typeof project>,
    apply: ReturnType<typeof regenerate>,
    action: "keep_carried" | "keep_regenerated",
  ) => {
    const asked = overlaps(f);
    assert.ok(asked.some((item: { id: string }) => item.id.includes("/up/")));
    f.refusesWith(apply, /000002\.up\.sql statement \d+: the decision is pending/);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    for (const item of document.decisions) {
      if (item.code === "Overlap") {
        item.resolution = { action };
      }
    }
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  };
  // The target only adds a table; e, new in the schema sources, makes rebase ask to regenerate.
  const unchanged = [added("id integer, n integer"), u];
  const values = "INSERT INTO t VALUES (1, 2), (2, 3); INSERT INTO u VALUES (2);";
  const all = [
    { id: 1, n: 2 },
    { id: 2, n: 3 },
  ];

  for (const action of ["keep_carried", "keep_regenerated"] as const) {
    test(`sqlite: a filter added to the rebuild copy is asked, ${action}`, (t) => {
      const f = branch(t, [...parent, b], [...unchanged, b, e], {
        edit: (draft) => draft.replace(copies, (copy) => copy.replace(/;$/, ' WHERE "id" > 1;')),
      });
      const apply = f.prepare();
      answerOverlaps(f, apply, action);
      const copy = written(f, apply);
      assert.equal(copy.includes('WHERE "id" > 1'), action === "keep_carried", copy);
      assert.deepEqual(applied(f, values), action === "keep_carried" ? all.slice(1) : all);
    });

    // finalize takes no joined rebuild copy, so the committed file is edited.
    test(`sqlite: a join added to the rebuild copy is asked, ${action}`, (t) => {
      const f = branch(t, [...parent, b], [...unchanged, b, e]);
      editCommitted(f, (up) =>
        up.replace(
          copies,
          'INSERT OR ROLLBACK INTO "main"."__uncutsql_rebuild" ("rowid", "id", "n") SELECT "t"."rowid", "t"."id", "t"."n" FROM "main"."t" JOIN "main"."u" ON "u"."k" = "t"."id";',
        ),
      );
      const apply = f.prepare();
      answerOverlaps(f, apply, action);
      if (action === "keep_carried") {
        // Carried, it is checked as finalize checks it, and refused.
        f.refusesWith(apply, /Nothing was written/);
        return;
      }
      assert.doesNotMatch(written(f, apply), /JOIN/);
      assert.deepEqual(applied(f, values), all);
    });
  }

  const strict = (x: string) => [`CREATE TABLE t (id integer, x ${x} NOT NULL) STRICT;`, u];
  const retypes = [
    {
      before: parent,
      drafted: [added("id integer, n integer"), u],
      from: "integer",
      target: ["CREATE TABLE t (id integer, x real);", u],
      to: "real",
    },
    {
      before: strict("integer"),
      drafted: [added("id integer, n integer", " STRICT"), u],
      from: "integer",
      target: strict("blob"),
      to: "blob",
    },
  ];
  for (const { before, drafted, from, target, to } of retypes) {
    for (const action of ["keep", "skip"] as const) {
      test(`sqlite: a retype to ${to} of the column the fill reads is asked, ${action}`, (t) => {
        const f = branch(t, target, [...drafted, e], { before, drafted });
        // Without the fill nothing keeps what x holds, so skip needs the removal accepted.
        const apply = f.prepare(action === "keep" ? "migrate" : "drop");
        answerCarried(f, { action: "pending" });
        const [decision, ...others] = analyses(f);
        assert.deepEqual(others, []);
        assert.match(
          decision.message,
          new RegExp(`retyped main\\.t\\.x from ${from} to ${to}`, "i"),
        );
        f.refusesWith(apply, /the decision is pending/);
        answerCarried(f, { action });
        const result = apply();
        assert.equal(result.status, 0, result.stderr);
        const up = f.read("migrations", "000003.up.sql");
        assert.equal(occurrences(up, step), action === "keep" ? 1 : 0, up);
        assert.equal(up.match(copies)?.length, 1, up);
        // Without a carried statement there is no split, and the rebuild creates n empty.
        const columns = action === "keep" ? '"rowid", "id", "n"' : '"rowid", "id"';
        assert.ok(up.match(copies)![0].includes(`(${columns}) SELECT ${columns} FROM`), up);
        verified(f);
        // STRICT takes no row through the target's own retype to blob.
        if (to === "real") {
          assert.deepEqual(
            applied(f, values),
            action === "keep"
              ? all
              : [
                  { id: 1, n: null },
                  { id: 2, n: null },
                ],
          );
        }
      });
    }
  }
});

// ADR 0050 encoding e, "Retyped columns", on a PostgreSQL assignment conversion.
for (const action of ["keep", "skip"] as const) {
  test(`postgresql: a retype of a column a carried fill only reads is asked, ${action}`, (t) => {
    const f = project(t, "postgresql");
    const step = "UPDATE t SET n = x;";
    const branch = "CREATE TABLE t (id integer, x integer, n integer);";
    f.generate("migrations", ["CREATE TABLE t (id integer, x integer);"]);
    f.fork();
    guarded(f, "target", ["CREATE TABLE t (id integer, x smallint);"]);
    dataMigration(f, [branch], { up: step });
    f.writeSchema("CREATE TABLE t (id integer, x smallint, n integer);", e);
    const apply = regenerate(f, "000002.up.sql");
    answerCarried(f, { action: "pending" });
    assert.match(analyses(f)[0].message, /retyped public\.t\.x from integer to smallint/i);
    answerCarried(f, { action });
    const result = apply();
    assert.equal(result.status, 0, result.stderr);
    const up = f.read("migrations", "000003.up.sql");
    assert.equal(occurrences(up, step), action === "keep" ? 1 : 0, up);
    verified(f);
  });
}

// ADR 0050 encoding h: a stale draft asks nothing, so the retype refuses finalize.
test("sqlite: finalize refuses a stale draft that reads a column retyped on the tip", (t) => {
  const f = project(t, "sqlite");
  f.generate("migrations", ["CREATE TABLE t (id integer, x integer);"]);
  f.fork();
  guarded(f, "target", ["CREATE TABLE t (id integer, x real);"]);
  f.writeSchema("CREATE TABLE t (id integer, x integer, n integer);");
  assert.equal(f.run("generate", "schema.sql", "migrations", "--draft").status, 0);
  const draft = f.read("migrations", "draft.up.sql");
  const edited = draft.replace(/COMMIT;|$/, (end) => `UPDATE t SET n = x;\n${end}`);
  writeFileSync(f.path("migrations", "draft.up.sql"), edited);
  for (const name of ["000002.up.sql", "000002.down.sql", "uncutsql.lock.json"]) {
    cpSync(f.path("target", name), f.path("migrations", name));
  }
  f.writeSchema("CREATE TABLE t (id integer, x real, n integer);");
  f.refusesWith(
    () => f.run("finalize", "migrations"),
    /draft\.up\.sql: stale draft: .*\ncarried statement \d+ of draft\.up\.sql .*retyped main\.t\.x from integer to real/i,
  );
});
