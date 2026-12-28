// `generate` of virtual tables (ADR 0077 Decision 10), through the CLI's `generateMigration`, so its
// generator-bug checks run, with the files applied and rolled back on node:sqlite.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";

import { generateMigration } from "@uncutsql/cli";
import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, prepareMigrationDecisions } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource, TableMigrationDecision } from "@uncutsql/core";
import { dialect as d1 } from "@uncutsql/d1";
import { dialect as libsql } from "@uncutsql/libsql";
import { dialect } from "@uncutsql/sqlite";
import { applyMigrations, rollbackMigration } from "@uncutsql/sqlite-driver";

type Action = "copy" | "drop" | "drop_if_empty" | "migrate" | "rebuild" | "rename";
/** One answer for every question, or one for each. */
type Answer = Action | ((item: TableMigrationDecision) => Action);

const pick = (answer: Answer | undefined, item: TableMigrationDecision): Action =>
  typeof answer === "function" ? answer(item) : (answer ?? "drop");

const verify = (actual: DatabaseSchema, expected: DatabaseSchema) =>
  Effect.flatMap(diffDatabases(expected, actual), (diff) =>
    diff.changes.length
      ? Effect.fail(new Error(`drift: ${diff.changes.map((change) => change._tag).join(", ")}`))
      : Effect.void,
  );

/** A migration directory and the database file its migrations are applied to. */
const project = (context: TestContext, under: typeof dialect = dialect) => {
  const root = mkdtempSync(join(tmpdir(), "uncutsql-virtual-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const directory = join(root, "migrations");
  const target = join(root, "target.sqlite");
  const files: MigrationSource[] = [];
  const schemas: DatabaseSchema[] = [{ tables: [] }];

  const query = (sql: string) => {
    const database = new DatabaseSync(target);
    try {
      return database
        .prepare(sql)
        .all()
        .map((row) => ({ ...row }));
    } finally {
      database.close();
    }
  };
  const run = (sql: string) => {
    const database = new DatabaseSync(target);
    try {
      database.exec(sql);
    } finally {
      database.close();
    }
  };
  const inspect = async (sql: string, action: Answer | undefined) => {
    const dialect = under;
    const before = schemas.at(-1)!;
    const ast = Effect.runSync(dialect.parse(sql));
    const after = Effect.runSync(dialect.toDatabaseSchema(ast));
    const pending = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
    const document = pending.decisions.length
      ? {
          ...pending,
          decisions: pending.decisions.map((item) => ({
            ...item,
            resolution:
              pick(action, item as TableMigrationDecision) === "rename"
                ? { action: "rename", target: (item as TableMigrationDecision).candidates[0]! }
                : { action: pick(action, item as TableMigrationDecision) },
          })),
        }
      : undefined;
    const result = await Effect.runPromise(
      Effect.result(generateMigration(dialect, ast, directory, document)),
    );
    return { after, questions: pending.decisions as readonly TableMigrationDecision[], result };
  };
  /** Generates the change to `sql`, applies it and checks that inspection equals replay. */
  const to = async (sql: string, action?: Answer) => {
    const { after, questions, result } = await inspect(sql, action);
    assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
    const path = result.success.migrationPath!;
    const up = readFileSync(path, "utf8");
    const down = readFileSync(path.replace(/up\.sql$/, "down.sql"), "utf8");
    const reason = /^-- uncutsql-down unavailable: (.*)$/m.exec(down)?.[1];
    files.push(migrationSource({ down: reason ? { reason } : down, id: files.length + 1, up }));
    schemas.push(after);
    // D1 and libSQL scripts are run as written: the SQLite driver refuses their names.
    if (under === dialect) {
      await Effect.runPromise(applyMigrations(target, files, after, verify));
    } else {
      run(up);
    }
    return { down, questions, up };
  };
  /** The message of a generation that must fail. */
  const refused = async (sql: string, action?: Answer) => {
    const { result } = await inspect(sql, action);
    assert.ok(Result.isFailure(result), "generate succeeded");
    return result.failure.message;
  };
  /**
   * Rolls the last migration back, checks the schema of the one before and `check`, then applies it
   * again.
   */
  const back = async (check?: () => void) => {
    await Effect.runPromise(rollbackMigration(target, files, schemas.at(-2)!, verify));
    check?.();
    await Effect.runPromise(applyMigrations(target, files, schemas.at(-1)!, verify));
  };
  return { back, query, refused, run, to };
};

const modules = [
  { columns: "body", insert: "(body) VALUES ('hello world')", module: "fts5" },
  { columns: "body, content=''", insert: "(docid, body) VALUES (1, 'hello')", module: "fts4" },
  {
    columns: "body, content='', columnsize=0",
    insert: "(rowid, body) VALUES (1, 'hello')",
    module: "fts5",
  },
  { columns: "id, x0, x1", insert: "VALUES (1, 0, 1)", module: "rtree" },
] as const;

for (const { columns, insert, module } of modules) {
  const create = (name: string) => `CREATE VIRTUAL TABLE ${name} USING ${module}(${columns});`;
  const label = `${module}(${columns})`;

  test(`${label} is added, renamed and dropped, and rolled back`, async (context) => {
    const { back, query, to } = project(context);
    const added = await to(create("docs"));
    assert.match(added.up, /CREATE VIRTUAL TABLE "?main"?\."?docs"? USING/);
    assert.match(added.down, /DROP TABLE/);
    await back(() =>
      assert.deepEqual(query("SELECT name FROM sqlite_schema WHERE name LIKE 'docs%'"), []),
    );
    const renamed = await to(create("notes"), "rename");
    assert.match(renamed.up, /RENAME TO "?notes"?;/);
    await back();
    const dropped = await to("CREATE TABLE kept (a);", "drop");
    assert.match(dropped.up, /-- WARNING: Dropping table \["main","notes"\]/);
  });

  test(`${label} is dropped behind drop_if_empty only when empty`, async (context) => {
    const { run, to } = project(context);
    await to(`CREATE TABLE kept (a); ${create("docs")}`);
    run(`INSERT INTO docs ${insert};`);
    await assert.rejects(to("CREATE TABLE kept (a);", "drop_if_empty"), /drop_if_empty/);
  });

  test(`${label}, empty, passes its drop_if_empty guard`, async (context) => {
    const { query, to } = project(context);
    await to(`CREATE TABLE kept (a); ${create("docs")}`);
    await to("CREATE TABLE kept (a);", "drop_if_empty");
    assert.deepEqual(query("SELECT name FROM sqlite_schema WHERE name LIKE 'docs%'"), []);
  });
}

test("a renamed table keeps its rows", async (context) => {
  const { back, query, run, to } = project(context);
  await to("CREATE VIRTUAL TABLE docs USING fts5(body);");
  run("INSERT INTO docs VALUES ('hello');");
  const { up } = await to("CREATE VIRTUAL TABLE notes USING fts5(body);", "rename");
  assert.match(up, /RENAME TO "?notes"?;/);
  assert.deepEqual(query("SELECT body FROM notes"), [{ body: "hello" }]);
  await back(() => assert.deepEqual(query("SELECT body FROM docs"), [{ body: "hello" }]));
});

const external = `CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT);
CREATE VIRTUAL TABLE docs USING fts5(body, content='t', content_rowid='id');`;

test("a rebuilt source recreates its external-content table, and rebuild fills the index", async (context) => {
  const { back, query, run, to } = project(context);
  await to(external);
  run("INSERT INTO t VALUES (1, 'hello'); INSERT INTO docs(docs) VALUES ('rebuild');");
  const { questions, up } = await to(
    external.replace("body TEXT)", "body TEXT NOT NULL)"),
    "rebuild",
  );
  assert.deepEqual(questions[0]!.answers, ["drop", "rebuild"]);
  assert.match(up, /VALUES \('rebuild'\);/);
  assert.match(up, /resets the settings written by FTS commands/);
  assert.deepEqual(query("SELECT rowid FROM docs WHERE docs MATCH 'hello'"), [{ rowid: 1 }]);
  await back(() =>
    assert.deepEqual(query("SELECT rowid FROM docs WHERE docs MATCH 'hello'"), [{ rowid: 1 }]),
  );
});

test("a renamed source recreates its external-content table", async (context) => {
  const { query, run, to } = project(context);
  await to(external);
  run("INSERT INTO t VALUES (1, 'hello');");
  const renamed = external.replace("TABLE t ", "TABLE u ").replace("content='t'", "content='u'");
  await to(renamed, (item) => (item.table.name === "t" ? "rename" : "rebuild"));
  assert.deepEqual(query("SELECT rowid FROM docs WHERE docs MATCH 'hello'"), [{ rowid: 1 }]);
});

for (const [name, under] of [
  ["D1", d1],
  ["libSQL", libsql],
] as const) {
  test(`${name} scripts add, rebuild under and drop virtual tables`, async (context) => {
    const { query, run, to } = project(context, under as unknown as typeof dialect);
    await to(external);
    run("INSERT INTO t VALUES (1, 'hello');");
    await to(external.replace("body TEXT)", "body TEXT NOT NULL)"), "rebuild");
    assert.deepEqual(query("SELECT rowid FROM docs WHERE docs MATCH 'hello'"), [{ rowid: 1 }]);
    await to(`${external}\nCREATE VIRTUAL TABLE own USING fts5(a, content='', columnsize=0);`);
    await to(external, "drop_if_empty");
  });
}

test("a view that is the external content is created before its reader", async (context) => {
  const { query, run, to } = project(context);
  const view = `CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT);
CREATE VIEW v AS SELECT id, body FROM t;
CREATE VIRTUAL TABLE docs USING fts5(body, content='v', content_rowid='id');`;
  await to(view);
  run("INSERT INTO t VALUES (1, 'hello');");
  await to(
    view.replace("SELECT id, body FROM t", "SELECT id, body FROM t WHERE id > 0"),
    "rebuild",
  );
  assert.deepEqual(query("SELECT rowid FROM docs WHERE docs MATCH 'hello'"), [{ rowid: 1 }]);
});

test("fts5vocab follows a recreated fts5 table", async (context) => {
  const { query, run, to } = project(context);
  const vocab = (columns: string) => `CREATE VIRTUAL TABLE docs USING fts5(${columns});
CREATE VIRTUAL TABLE words USING fts5vocab(docs, row);`;
  await to(vocab("body"));
  const { questions } = await to(vocab("body, title"), "drop");
  // The read-only module asks nothing.
  assert.deepEqual(
    questions.map((item) => item.table.name),
    ["docs"],
  );
  run("INSERT INTO docs VALUES ('hello', 'x');");
  assert.equal(query("SELECT term FROM words").length, 2);
});

test("a read-only module is dropped and created with no question, guard or warning", async (context) => {
  const { back, to } = project(context);
  await to("CREATE TABLE kept (a);");
  const added = await to("CREATE TABLE kept (a); CREATE VIRTUAL TABLE stat USING dbstat;");
  assert.deepEqual(added.questions, []);
  assert.doesNotMatch(added.down, /drop_guard|WARNING/);
  await back();
  const dropped = await to("CREATE TABLE kept (a);");
  assert.deepEqual(dropped.questions, []);
  assert.doesNotMatch(dropped.up, /drop_guard|WARNING/);
});

test("a changed virtual table offers copy when the copy loses nothing", async (context) => {
  const { query, run, to } = project(context);
  await to("CREATE VIRTUAL TABLE docs USING fts5(body);");
  run("INSERT INTO docs (body) VALUES ('kept')");
  const { questions } = await to("CREATE VIRTUAL TABLE docs USING fts5(body, title);", "copy");
  assert.deepEqual(questions[0]!.answers, ["drop", "drop_if_empty", "migrate", "copy"]);
  assert.deepEqual(query("SELECT body, title FROM docs"), [{ body: "kept", title: null }]);
});

test("a table takes the name of a removed virtual table, and the reverse", async (context) => {
  const { to } = project(context);
  await to("CREATE VIRTUAL TABLE docs USING fts5(body);");
  await to("CREATE TABLE docs (a); CREATE TABLE docs_data (a);", "drop");
  await to("CREATE VIRTUAL TABLE docs USING fts5(body);", "drop");
  await to("CREATE VIEW docs AS SELECT 1 AS a;", "drop");
  await to("CREATE VIRTUAL TABLE docs USING fts5(body);");
});

test("views that read a virtual table are created after it", async (context) => {
  const { to } = project(context);
  const schema = (columns: string) => `CREATE TABLE t (a);
CREATE VIRTUAL TABLE docs USING fts5(${columns});
CREATE VIEW v AS SELECT body FROM docs;
CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO docs(body) VALUES (NEW.a); END;`;
  await to(schema("body"));
  await to(schema("body, title"), "drop");
});
