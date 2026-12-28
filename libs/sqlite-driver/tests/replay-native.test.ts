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
import type { NodeSqliteConnection } from "../src/index.ts";

const empty: DatabaseSchema = { tables: [] };

type Answer = "drop" | "drop_if_empty" | { readonly renameTo: string };

type LossAnswer = "accept_loss" | "guard";

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

/** The script of the migration between two models, every decision answered the same way. */
const generate = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  answer: Answer = "drop",
  fallback?: TypeChangeLiteral,
  loss: LossAnswer = "accept_loss",
) =>
  Effect.gen(function* () {
    const pending = yield* prepareMigrationDecisions(before, after, dialect.typeChange);
    const decisions = pending.decisions.map((decision) => ({
      ...decision,
      resolution:
        "kind" in decision && decision.kind === "type_change_loss"
          ? { action: loss }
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

const applyTypeChange = (connection: NodeSqliteConnection, script: string) => {
  connection.exec("PRAGMA foreign_keys=OFF; BEGIN;");
  Effect.runSync(nodeSqliteProfile.runScriptBody(connection, script, "uncutsql_history"));
  connection.exec("COMMIT;");
};

test("SQLite failure guards run first and fallbacks still check convertible values for loss", () => {
  const source = "CREATE TABLE t (v ANY) STRICT;";
  const target = "CREATE TABLE t (v INTEGER) STRICT;";
  const previous = Effect.runSync(model(source));
  const after = Effect.runSync(model(target));
  const guards = Effect.runSync(generate(previous, after, "drop", undefined, "guard"));
  const fallback = Effect.runSync(generate(previous, after, "drop", 7, "guard"));
  const accepted = Effect.runSync(generate(previous, after));
  for (const script of [guards, fallback, accepted]) {
    Effect.runSync(assertSame(after, Effect.runSync(replay([source, script])), "static replay"));
  }
  assert.doesNotMatch(fallback, /type_change_failure/);
  const connection = Effect.runSync(nodeSqliteProfile.connector(":memory:", "write"));
  try {
    connection.exec(`${source} INSERT INTO t VALUES ('0012'), ('abc');`);
    const before = connection.all("SELECT rowid, v FROM t ORDER BY rowid");
    const structure = connection.all("SELECT sql FROM sqlite_schema");
    assert.throws(() => applyTypeChange(connection, guards), {
      message:
        "CHECK constraint failed: type_change_failure: main.t.v has values that cannot convert to INTEGER",
    });
    assert.throws(() => applyTypeChange(connection, fallback), {
      message:
        "CHECK constraint failed: type_change_loss: main.t.v would lose information converting to INTEGER",
    });
    assert.equal(connection.inTransaction(), false);
    assert.deepEqual(connection.all("SELECT rowid, v FROM t ORDER BY rowid"), before);
    assert.deepEqual(connection.all("SELECT sql FROM sqlite_schema"), structure);
    assert.deepEqual(connection.all("SELECT name FROM temp.sqlite_schema"), []);
    assert.throws(
      () => applyTypeChange(connection, accepted),
      /CHECK constraint failed: type_change_failure:/,
    );
    connection.exec("UPDATE t SET v = '12' WHERE v = '0012';");
    applyTypeChange(connection, fallback);
    assert.deepEqual(
      connection.all("SELECT v FROM t ORDER BY rowid").map(({ v }) => v),
      [12, 7],
    );
  } finally {
    connection.close();
  }
});

const realBounds = [
  "-1.7976931348623157e308",
  "1.7976931348623157e308",
  "-1e999",
  "1e999",
  "4.9406564584124654e-324",
  "0.1",
];

const lossCases = [
  { exact: "-9223372036854775808", from: "INTEGER", lossy: ["9223372036854775807"], to: "REAL" },
  {
    exact: "'-9223372036854775808'",
    from: "TEXT",
    lossy: ["'0012'", "'9223372036854775808'"],
    to: "INTEGER",
  },
  {
    exact: "'0.5'",
    from: "TEXT COLLATE NOCASE",
    lossy: ["'1e2'", "'0.1'", "'1.0E+20'"],
    moreExact: ["'0.0'", "'1.0e+20'"],
    to: "REAL",
  },
  { exact: "x'302E35'", from: "BLOB", lossy: ["x'302E31'", "x'316532'"], to: "REAL" },
  {
    exact: "1.5",
    from: "REAL",
    lossy: realBounds,
    moreExact: ["-1.52587890625e-05", "1e20", "-0.0"],
    to: "TEXT",
  },
  { exact: "1.5", from: "REAL", lossy: ["0.1"], to: "BLOB" },
  { exact: "-9223372036854775808.0", from: "REAL", lossy: ["1.5", ...realBounds], to: "INTEGER" },
];

for (const { exact, from, lossy, moreExact = [], to } of lossCases) {
  test(`SQLite ${from} to ${to} checks exact loss`, (test) => {
    const connection = Effect.runSync(nodeSqliteProfile.connector(":memory:", "write"));
    test.after(() => connection.close());
    const source = `CREATE TABLE t (id INTEGER PRIMARY KEY, v ${from}) WITHOUT ROWID, STRICT;`;
    const target = `CREATE TABLE t (id INTEGER PRIMARY KEY, v ${to}) WITHOUT ROWID, STRICT;`;
    const previous = Effect.runSync(model(source));
    const after = Effect.runSync(model(target));
    const query = (sql: string) => connection.all(sql);
    const exec = (sql: string) => connection.exec(sql);
    const apply = (script: string) => applyTypeChange(connection, script);
    const scriptFor = (loss: LossAnswer) =>
      Effect.runSync(generate(previous, after, "drop", undefined, loss));
    const guarded = scriptFor("guard");
    const accepted = scriptFor("accept_loss");
    for (const script of [guarded, accepted]) {
      Effect.runSync(assertSame(after, Effect.runSync(replay([source, script])), "static replay"));
    }
    assert.doesNotMatch(accepted, /type_change_loss:/);

    exec(`${source} INSERT INTO t VALUES (1,${exact}), (2,NULL);`);
    const schema = query("SELECT sql FROM sqlite_schema");
    for (const input of lossy) {
      exec(`DELETE FROM t WHERE id=3; INSERT INTO t VALUES (3,${input});`);
      const rows = query("SELECT id, quote(v) AS v FROM t ORDER BY id");
      assert.throws(
        () => apply(guarded),
        {
          message: `CHECK constraint failed: type_change_loss: main.t.v would lose information converting to ${to}`,
        },
        input,
      );
      assert.deepEqual(query("SELECT sql FROM sqlite_schema"), schema);
      assert.deepEqual(query("SELECT id, quote(v) AS v FROM t ORDER BY id"), rows);
      assert.deepEqual(query("SELECT name FROM temp.sqlite_schema"), []);
    }

    // Accept the last lossy value, and check its result against the explicit cast.
    const expected = query(`SELECT id, quote(CAST(v AS ${to})) AS v FROM t ORDER BY id`);
    apply(accepted);
    assert.deepEqual(query("SELECT id, quote(v) AS v FROM t ORDER BY id"), expected);

    exec(`DROP TABLE t; ${source} INSERT INTO t VALUES (1,${exact}), (2,NULL);`);
    for (const [index, input] of moreExact.entries()) {
      exec(`INSERT INTO t VALUES (${index + 3},${input});`);
    }
    apply(guarded);
    assert.equal(query("SELECT id FROM t").length, 2 + moreExact.length);
  });
}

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
    const connection = Effect.runSync(nodeSqliteProfile.connector(":memory:", "write"));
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

test("a savepoint rolled back to and released runs in a migration body and replays alike", () => {
  const script =
    "BEGIN; SAVEPOINT sp; CREATE TABLE gone (a); ROLLBACK TO sp; RELEASE sp; CREATE TABLE kept (a); COMMIT;";
  const connection = Effect.runSync(nodeSqliteProfile.connector(":memory:", "write"));
  try {
    applyTypeChange(connection, script);
    assert.deepEqual(
      connection
        .all("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .map((row) => row["name"]),
      ["kept"],
    );
  } finally {
    connection.close();
  }
  return Effect.runPromise(check([script], Effect.runSync(model("CREATE TABLE kept (a)"))));
});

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
  "added virtual tables": {
    after: `CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT);
      CREATE VIRTUAL TABLE docs USING fts5(body, content = 't', content_rowid = 'id');
      CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1);`,
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)",
    emits: /CREATE VIRTUAL TABLE/,
  },
  "changed virtual table": {
    after: "CREATE VIRTUAL TABLE docs USING fts5(body, title);",
    before: "CREATE VIRTUAL TABLE docs USING fts5(body);",
    emits: /CREATE VIRTUAL TABLE/,
  },
  "dropped view, index and trigger": {
    after: "CREATE TABLE t (id INTEGER); CREATE TABLE log (id INTEGER)",
    before: `CREATE TABLE t (id INTEGER); CREATE INDEX i ON t (id); CREATE VIEW v AS SELECT id FROM t; ${log}`,
    emits: /DROP TRIGGER/,
  },
  "dropped virtual tables": {
    after: "CREATE TABLE kept (a)",
    before: `CREATE TABLE kept (a); CREATE VIRTUAL TABLE docs USING fts5(body);
      CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1);`,
    emits: /DROP TABLE "main"\."boxes"/,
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
  "renamed R*Tree table": {
    after: "CREATE VIRTUAL TABLE areas USING rtree(id, x0, x1);",
    answer: { renameTo: "areas" },
    before: "CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1);",
    emits: /RENAME TO "areas"/,
  },
  "renamed table": {
    after: family("TEXT").replace(/\bparent\b(?!_)/g, "owner"),
    answer: { renameTo: "owner" },
    before: family("TEXT"),
    emits: /RENAME TO "owner"/,
  },
  "renamed virtual table": {
    after: "CREATE VIRTUAL TABLE pages USING fts5(body);",
    answer: { renameTo: "pages" },
    before: "CREATE VIRTUAL TABLE docs USING fts5(body);",
    emits: /RENAME TO "pages"/,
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

// Scripts written by hand, for what a schema change does not write: `temp` tables, rows and FTS
// commands.
const body = (sql: string) => `BEGIN;\n${sql}\nCOMMIT;`;

const virtualFixtures: Readonly<Record<string, readonly string[]>> = {
  "a dropped temp virtual table": [
    `CREATE VIRTUAL TABLE temp.scratch USING fts5(a);
     INSERT INTO temp.scratch VALUES ('x');
     DROP TABLE temp.scratch;
     CREATE TABLE kept (a);`,
  ],
  "a renamed and a dropped virtual table": [
    `CREATE VIRTUAL TABLE docs USING fts5(a);
     CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1);
     CREATE VIRTUAL TABLE words USING fts4(a);`,
    `ALTER TABLE docs RENAME TO pages;
     ALTER TABLE boxes RENAME TO areas;
     DROP TABLE words;`,
  ],
  "a user table with a reserved name the module does not create": [
    `CREATE VIRTUAL TABLE zz USING fts5(a);
     CREATE TABLE docs_content (a);
     CREATE TABLE words_docsize (a);
     CREATE VIRTUAL TABLE docs USING fts5(a, content='');
     CREATE VIRTUAL TABLE words USING fts4(a, matchinfo=fts3);
     CREATE VIEW v AS SELECT a FROM docs_content;
     CREATE INDEX docs_content_a ON docs_content (a);`,
  ],
  "each known module": [
    `CREATE VIRTUAL TABLE t5 USING fts5(a, b UNINDEXED);
     CREATE VIRTUAL TABLE t4 USING fts4(a, b);
     CREATE VIRTUAL TABLE t3 USING fts3(a);
     CREATE VIRTUAL TABLE r USING rtree(id, x0, x1, +label);
     CREATE VIRTUAL TABLE ri USING rtree_i32(id, x0, x1);
     CREATE VIRTUAL TABLE g USING geopoly(label);
     CREATE VIRTUAL TABLE v5 USING fts5vocab(t5, row);
     CREATE VIRTUAL TABLE v4 USING fts4aux(t4);
     CREATE VIRTUAL TABLE tokens USING fts3tokenize(porter);
     CREATE VIRTUAL TABLE pages USING dbstat;`,
  ],
  "external content and contentless full-text tables": [
    `CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, text TEXT);
     INSERT INTO docs VALUES (1, 'one', 'two');
     CREATE VIRTUAL TABLE external5 USING fts5(title, text, content='docs', content_rowid='id');
     CREATE VIRTUAL TABLE external4 USING fts4(content='docs', title, text);
     CREATE VIRTUAL TABLE derived4 USING fts4(content=docs);
     CREATE VIRTUAL TABLE none5 USING fts5(a, content='');
     CREATE VIRTUAL TABLE none4 USING fts4(a, content='');
     INSERT INTO external5(external5) VALUES ('rebuild');
     INSERT INTO external4(external4) VALUES ('rebuild');
     INSERT INTO none5(rowid, a) VALUES (1, 'x');`,
  ],
};

for (const [name, fixture] of Object.entries(virtualFixtures)) {
  test(`${name}: static replay equals native replay`, () => {
    const scripts = fixture.map(body);
    return Effect.runPromise(Effect.flatMap(replay(scripts), (target) => check(scripts, target)));
  });
}

test("a changed virtual table definition is reported", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const actual = yield* native([body("CREATE VIRTUAL TABLE docs USING fts5(a);")]);
      assert.equal(actual.virtualTables?.length, 1);
      const altered = yield* model("CREATE VIRTUAL TABLE docs USING fts5(a, detail=none);");
      const diff = yield* diffStructures(dialect, altered, actual);
      assert.notDeepEqual(diff.changes, []);
    }),
  ));

test("static replay of CREATE TABLE AS equals the schema the driver reads back", () => {
  const scripts = [
    "BEGIN;" +
      "CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT, c NUMERIC, d REAL, e BLOB, f, g VARCHAR(10));" +
      "CREATE VIEW v AS SELECT a, b || 'x' AS bx, c FROM t;" +
      "CREATE TABLE u (a INT, z UNSIGNED BIG INT);" +
      "COMMIT;",
    "BEGIN;" +
      "CREATE TABLE copy AS SELECT a, b FROM t;" +
      "CREATE TABLE IF NOT EXISTS copy2 AS SELECT * FROM t WHERE a > 0;" +
      "CREATE TABLE copy3 AS WITH c AS (SELECT 1 AS x) SELECT x FROM c;" +
      "CREATE TABLE typed AS SELECT CAST(a AS TEXT), -a, a, a, a COLLATE NOCASE, (SELECT g FROM t) FROM t;" +
      "CREATE TABLE joined AS SELECT * FROM v JOIN u USING (a);" +
      "COMMIT;",
  ];
  Effect.runSync(
    Effect.gen(function* () {
      const statically = yield* replay(scripts);
      assert.ok(statically.tables.some((table) => table.name === "typed"));
      yield* assertSame(yield* native(scripts), statically, "static against native");
    }),
  );
});
