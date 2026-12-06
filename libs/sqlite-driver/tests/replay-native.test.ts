// Static replay against native replay (ADR 0036, S3-5): the model that `toDatabaseSchema` gives
// for generated migration files equals the model the driver reads back after running them on an
// in-memory database. `adopt` replays a prefix in `:memory:` and hands its tip to `verifySchema`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import {
  diffStructures,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource, TypeChangeLiteral } from "@uncutsql/core";
import { dialect } from "@uncutsql/sqlite";
import { schemas } from "@uncutsql/sqlite/conformance";

import { executor, nodeSqliteProfile } from "../src/index.ts";

const empty: DatabaseSchema = { tables: [] };

type Answer = "drop" | "drop_if_empty" | { readonly renameTo: string };

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

/** The script of the migration between two models, every decision answered the same way. */
const generate = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  answer: Answer = "drop",
  fallback?: TypeChangeLiteral,
) =>
  Effect.gen(function* () {
    const pending = yield* prepareMigrationDecisions(before, after, dialect.typeChange);
    const decisions = pending.decisions.map((decision) => ({
      ...decision,
      resolution:
        "kind" in decision && decision.kind === "type_change_loss"
          ? { action: "accept_loss" }
          : "kind" in decision && decision.kind === "type_change_failure"
            ? fallback === undefined
              ? { action: "accept_failure" }
              : { fallback: { literal: fallback } }
            : typeof answer === "string"
              ? { action: answer }
              : { action: "rename" as const, target: answer.renameTo },
    }));
    const { diff } = yield* resolveMigrationDecisions(
      before,
      after,
      { ...pending, decisions },
      dialect.typeChange,
    );
    const plan = yield* dialect.lowerMigration(planDatabaseMigration(diff), before, after);
    return yield* dialect.encodeMigration(plan);
  });

const sources = (scripts: readonly string[]): MigrationSource[] =>
  scripts.map((up, index) =>
    migrationSource({ down: { reason: "fixture has no rollback SQL" }, id: index + 1, up }),
  );

test("adopt validates the entire prefix before replay", async () => {
  const [first, second] = sources(["INSERT INTO missing VALUES (1);", "CREATE TABLE t (id INT);"]);
  const adopt = (prefix: readonly MigrationSource[]) =>
    Effect.runPromise(Effect.flip(executor.adopt!("unused", prefix, () => Effect.void)));

  assert.match((await adopt([first!])).message, /^Replay migration 1:/);
  const error = await adopt([first!, { ...second!, sha256: "0".repeat(64) }]);
  assert.equal(error.message, "Invalid migration IDs, SQL or checksums");
});

/** The model the driver reads back after running the files in memory. */
const native = (scripts: readonly string[]) =>
  Effect.gen(function* () {
    const captured: DatabaseSchema[] = [];
    const stop = new Error("captured");
    const failure = yield* Effect.flip(
      executor.adopt!(
        "unused",
        sources(scripts),
        (actual) => {
          captured.push(actual);
          return Effect.fail(stop);
        },
        empty,
      ),
    );
    const [tip] = captured;
    return tip ?? (yield* Effect.fail(failure));
  });

/** The structure of the files, one document each. */
const replay = (scripts: readonly string[]) =>
  Effect.flatMap(Effect.forEach(scripts, dialect.parse), (documents) =>
    dialect.toDatabaseSchema(dialect.combineSchemas!(documents)),
  );

const assertSame = (expected: DatabaseSchema, actual: DatabaseSchema, label: string) =>
  Effect.map(diffStructures(dialect, expected, actual), (diff) => {
    assert.deepEqual(diff.changes, [], label);
  });

/** Static replay, native replay and the target model are the same structure. */
const check = (scripts: readonly string[], target: DatabaseSchema) =>
  Effect.gen(function* () {
    const statically = yield* replay(scripts);
    const natively = yield* native(scripts);
    yield* assertSame(natively, statically, "static against native");
    yield* assertSame(target, statically, "static against the target model");
  });

const applyTypeChange = (
  connection: ReturnType<typeof nodeSqliteProfile.connector>,
  script: string,
) => {
  connection.exec("PRAGMA foreign_keys=OFF; BEGIN;");
  nodeSqliteProfile.runScriptBody(connection, script, "uncutsql_history");
  connection.exec("COMMIT;");
};

test("SQLite type change guard aborts before copying and preserves the old rows", () => {
  const source = "CREATE TABLE t (v TEXT) STRICT;";
  const target = "CREATE TABLE t (v INTEGER) STRICT;";
  const after = Effect.runSync(model(target));
  const script = Effect.runSync(generate(Effect.runSync(model(source)), after));
  Effect.runSync(assertSame(after, Effect.runSync(replay([source, script])), "static replay"));
  const connection = nodeSqliteProfile.connector(":memory:", "write");
  try {
    connection.exec(`${source} INSERT INTO t VALUES ('0012'), ('abc');`);
    const before = connection.all("SELECT rowid, v FROM t ORDER BY rowid");
    const structure = connection.all("SELECT sql FROM sqlite_schema");
    assert.throws(() => applyTypeChange(connection, script), {
      message:
        "CHECK constraint failed: type_change_failure: main.t.v has values that cannot convert to INTEGER",
    });
    assert.equal(connection.inTransaction(), false);
    assert.deepEqual(connection.all("SELECT rowid, v FROM t ORDER BY rowid"), before);
    assert.deepEqual(connection.all("SELECT sql FROM sqlite_schema"), structure);
    assert.deepEqual(connection.all("SELECT name FROM temp.sqlite_schema"), []);
    connection.exec("DELETE FROM t WHERE v = 'abc';");
    applyTypeChange(connection, script);
    assert.equal(connection.get("SELECT v FROM t")?.["v"], 12);
  } finally {
    connection.close();
  }
});

for (const { expected, fallback, insert, name, source, target } of [
  {
    expected: [7, 7, 7, 7, 12, 12, 12, null, 7, 7, 13, 3],
    fallback: 7,
    insert: `INSERT INTO t VALUES (1,'abc'), (2,'12abc'), (3,'1e2'), (4,x'FF'),
      (5,'0012'), (6,' 12'), (7,x'3132'), (8,NULL), (9,'12' || char(0) || '34'), (10,'1.5'),
      (11,13), (12,3.75);`,
    name: "INTEGER fallback from all storage classes in WITHOUT ROWID",
    source: "CREATE TABLE t (id INTEGER PRIMARY KEY, v) WITHOUT ROWID;",
    target: "CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER) WITHOUT ROWID, STRICT;",
  },
  {
    expected: [4503599627370496, 100, 7, null],
    fallback: 7,
    insert: "INSERT INTO t VALUES (1,'4503599627370496.0'), (2,'1e2'), (3,'12abc'), (4,NULL);",
    name: "NUMERIC fallback normalizes integral REAL results",
    source: "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT) STRICT;",
    target: "CREATE TABLE t (id INTEGER PRIMARY KEY, v NUMERIC);",
  },
  {
    expected: [4503599627370496, 100, "it's missing", null],
    fallback: "it's missing",
    insert: "INSERT INTO t VALUES (1,'4503599627370496.0'), (2,'1e2'), (3,'abc'), (4,NULL);",
    name: "STRICT ANY keeps the CAST result and the string fallback",
    source: "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT) STRICT;",
    target: "CREATE TABLE t (id INTEGER PRIMARY KEY, v ANY) STRICT;",
  },
  {
    expected: [100, null, null],
    fallback: null,
    insert: "INSERT INTO t (id,input) VALUES (1,'1e2'), (2,NULL), (3,'abc');",
    name: "writable REAL destination reads the old STRICT generated value",
    source: "CREATE TABLE t (id INTEGER PRIMARY KEY, input ANY, v TEXT AS (input) VIRTUAL) STRICT;",
    target: "CREATE TABLE t (id INTEGER PRIMARY KEY, input ANY, v REAL) STRICT;",
  },
  {
    expected: [12, null],
    fallback: undefined,
    insert: "INSERT INTO t VALUES (1,12), (2,NULL);",
    name: "lossless STRICT INT to INTEGER asks nothing and emits no guard",
    source: "CREATE TABLE t (id INTEGER PRIMARY KEY, v INT) STRICT;",
    target: "CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER) STRICT;",
  },
]) {
  test(`SQLite ${name}`, () => {
    const before = Effect.runSync(model(source));
    const after = Effect.runSync(model(target));
    const script = Effect.runSync(generate(before, after, "drop", fallback));
    assert.doesNotMatch(script, /type_change_failure/);
    if (fallback === undefined) {
      assert.deepEqual(
        Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange)).decisions,
        [],
      );
      assert.match(script, /CAST\("v" AS INTEGER\)/);
      assert.doesNotMatch(script, /CASE WHEN/);
    } else {
      assert.match(script, /CASE WHEN CASE typeof\("v"\)/);
    }
    if (target.includes("NUMERIC")) {
      assert.match(script, /THEN CAST\(CAST\("v" AS NUMERIC\) AS INTEGER\)/);
    }
    Effect.runSync(assertSame(after, Effect.runSync(replay([source, script])), "static replay"));
    const connection = nodeSqliteProfile.connector(":memory:", "write");
    try {
      connection.exec(`${source} ${insert}`);
      applyTypeChange(connection, script);
      assert.deepEqual(
        connection.all("SELECT v FROM t ORDER BY id").map((row) => row["v"]),
        expected,
      );
      if (target.includes("NUMERIC") || target.includes("v ANY")) {
        assert.equal(
          connection.get("SELECT typeof(v) AS storage FROM t WHERE id = 1")?.["storage"],
          target.includes("NUMERIC") ? "integer" : "real",
        );
      }
    } finally {
      connection.close();
    }
  });
}

for (const fixture of schemas) {
  test(`${fixture.file}: static replay equals native replay`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const target = yield* model(fixture.text);
        const up = yield* generate(empty, target);
        yield* check([up], target);
        yield* check([up, yield* generate(target, empty)], empty);
      }),
    ));
}

const log = `CREATE TABLE log (id INTEGER);
  CREATE TRIGGER t_log AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); END;`;
const family = (type: string) => `CREATE TABLE parent (id INTEGER PRIMARY KEY, label ${type});
  CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id REFERENCES parent (id));
  CREATE INDEX child_parent ON child (parent_id);
  CREATE VIEW v AS SELECT parent.label FROM child JOIN parent ON parent.id = child.parent_id;`;

const transitions: Readonly<
  Record<string, { after: string; answer?: Answer; before: string; emits: RegExp }>
> = {
  "added column": {
    after: "CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT DEFAULT 'n' CHECK (note <> ''))",
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY)",
    emits: /ALTER TABLE/,
  },
  "dropped view, index and trigger": {
    after: "CREATE TABLE t (id INTEGER); CREATE TABLE log (id INTEGER)",
    before: `CREATE TABLE t (id INTEGER); CREATE INDEX i ON t (id); CREATE VIEW v AS SELECT id FROM t; ${log}`,
    emits: /DROP TRIGGER/,
  },
  "guarded column drop": {
    after: "CREATE TABLE t (id INTEGER PRIMARY KEY)",
    answer: "drop_if_empty",
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY, gone TEXT)",
    emits: /__uncutsql_drop_guard/,
  },
  "guarded table drop": {
    after: "CREATE TABLE kept (id INTEGER)",
    answer: "drop_if_empty",
    before: "CREATE TABLE kept (id INTEGER); CREATE TABLE gone (id INTEGER)",
    emits: /__uncutsql_drop_guard/,
  },
  "rebuild of a referenced table": {
    after: family("INTEGER"),
    before: family("TEXT"),
    emits: /RENAME TO/,
  },
  "rebuild with sequence, index, trigger and view": {
    after: `CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, value INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX t_value ON t (value); CREATE VIEW v AS SELECT id FROM t; ${log}`,
    before: `CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT, extra TEXT);
      CREATE INDEX t_value ON t (value); CREATE VIEW v AS SELECT id FROM t; ${log}`,
    emits: /sqlite_sequence/,
  },
  "renamed table": {
    after: family("TEXT").replace(/\bparent\b(?!_)/g, "owner"),
    answer: { renameTo: "owner" },
    before: family("TEXT"),
    emits: /RENAME TO "owner"/,
  },
};

for (const [name, transition] of Object.entries(transitions)) {
  test(`${name}: static replay equals native replay`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const before = yield* model(transition.before);
        const after = yield* model(transition.after);
        const script = yield* generate(before, after, transition.answer);
        assert.match(script, transition.emits);
        yield* check([yield* generate(empty, before), script], after);
      }),
    ));
}
