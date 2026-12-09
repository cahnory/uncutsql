// Static replay of the D1 scripts that change existing tables (ADR 0036, S4-1): closure rebuilds
// and drop guards. Each script also runs natively with foreign keys on, in one transaction as D1
// runs a batch; the declarations SQLite then stores must give the replayed structure (H4).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import {
  diffStructures,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseSchema, TypeChangeLiteral } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const empty: DatabaseSchema = { tables: [] };

type Answer = "drop" | "drop_if_empty" | { readonly renameTo: string };

type LossAnswer = "accept_loss" | "guard";

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

/** The D1 script of the migration between two models, every decision answered the same way. */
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

/** The structure of the files, one document each. */
const replay = (scripts: readonly string[]) =>
  Effect.flatMap(Effect.forEach(scripts, dialect.parse), (documents) =>
    dialect.toDatabaseSchema(dialect.combineSchemas!(documents)),
  );

const batch = (database: DatabaseSync, script: string) => {
  try {
    database.exec(`BEGIN;\n${script}\nCOMMIT;`);
  } catch (error) {
    if (database.isTransaction) {
      database.exec("ROLLBACK;");
    }
    throw error;
  }
};

/** The structure of the declarations SQLite stores after running each script as one batch. */
const native = (scripts: readonly string[]) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys=ON");
    for (const script of scripts) {
      batch(database, script);
    }
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
    const stored = database
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite%' ORDER BY rowid",
      )
      .all()
      .map((row) => `${String(row["sql"])};`);
    return model(stored.join("\n"));
  } finally {
    database.close();
  }
};

const assertSame = (expected: DatabaseSchema, actual: DatabaseSchema, label: string) =>
  Effect.map(diffStructures(dialect, expected, actual), (diff) => {
    assert.deepEqual(diff.changes, [], label);
  });

const family = (type: string) => `CREATE TABLE parent (id INTEGER PRIMARY KEY, label ${type});
  CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id REFERENCES parent (id) ON DELETE CASCADE);
  CREATE TABLE grandchild (id INTEGER PRIMARY KEY, child_id REFERENCES child (id));
  CREATE TABLE log (id INTEGER);
  CREATE INDEX child_parent ON child (parent_id);
  CREATE TRIGGER child_log AFTER INSERT ON child BEGIN INSERT INTO log VALUES (new.id); END;
  CREATE VIEW v AS SELECT parent.label FROM child JOIN parent ON parent.id = child.parent_id;`;
const node = (type: string) =>
  `CREATE TABLE node (id INTEGER PRIMARY KEY AUTOINCREMENT, up REFERENCES node (id), label ${type});
  CREATE TABLE leaf (node_id REFERENCES node (id), CHECK (node_id > 0));`;

test("D1 checks failure before loss before copying a closure and rolls back a failed batch", async (test) => {
  const source = family("TEXT");
  const target = family("INTEGER");
  const [guards, fallback, accepted] = await Effect.runPromise(
    Effect.gen(function* () {
      const before = yield* model(source);
      const after = yield* model(target);
      const scripts = [
        yield* generate(before, after, "drop", undefined, "guard"),
        yield* generate(before, after, "drop", 7, "guard"),
        yield* generate(before, after),
      ] as const;
      for (const script of scripts) {
        yield* assertSame(after, yield* replay([source, script]), "static replay");
      }
      return scripts;
    }),
  );
  assert.match(
    guards,
    /type_change_failure: main\.parent\.label[^]*type_change_loss: main\.parent\.label[^]*CREATE TABLE "main"\."__uncutsql_rebuild/,
  );
  assert.doesNotMatch(guards, /INSERT OR ROLLBACK/);
  assert.doesNotMatch(fallback, /type_change_failure/);
  const database = new DatabaseSync(":memory:");
  test.after(() => database.close());
  database.exec(`PRAGMA foreign_keys=ON; ${source}
    INSERT INTO parent VALUES (1,'0012'), (2,'abc'); INSERT INTO child VALUES (1,1);`);
  const structure = database.prepare("SELECT sql FROM sqlite_schema ORDER BY name").all();
  assert.throws(() => batch(database, guards), {
    message:
      "CHECK constraint failed: type_change_failure: main.parent.label has values that cannot convert to INTEGER",
  });
  assert.throws(() => batch(database, fallback), {
    message:
      "CHECK constraint failed: type_change_loss: main.parent.label would lose information converting to INTEGER",
  });
  assert.deepEqual(
    database.prepare("SELECT sql FROM sqlite_schema ORDER BY name").all(),
    structure,
  );
  assert.deepEqual(
    database
      .prepare("SELECT label FROM parent ORDER BY id")
      .all()
      .map(({ label }) => label),
    ["0012", "abc"],
  );
  assert.throws(() => batch(database, accepted), /CHECK constraint failed: type_change_failure:/);
  database.exec("UPDATE parent SET label = '12' WHERE id = 1;");
  batch(database, fallback);
  assert.deepEqual(
    database
      .prepare("SELECT label FROM parent ORDER BY id")
      .all()
      .map(({ label }) => label),
    [12, 7],
  );
  assert.equal(database.prepare("SELECT parent_id FROM child").get()?.["parent_id"], 1);
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
});

test("D1 copies fallbacks and normalizes NUMERIC in a rebuild batch", async (test) => {
  const source = `CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, whole TEXT) WITHOUT ROWID;
    CREATE TABLE s (id INTEGER PRIMARY KEY, input ANY, v TEXT AS (input) VIRTUAL, kept INT) STRICT;`;
  const target = `CREATE TABLE t (id INTEGER PRIMARY KEY, v NUMERIC, whole INTEGER) WITHOUT ROWID;
    CREATE TABLE s (id INTEGER PRIMARY KEY, input ANY, v ANY, kept INTEGER) STRICT;`;
  const script = await Effect.runPromise(
    Effect.gen(function* () {
      const before = yield* model(source);
      const after = yield* model(target);
      const pending = yield* prepareMigrationDecisions(before, after, dialect.typeChange);
      assert.equal(pending.decisions.length, 6);
      const script = yield* generate(before, after, "drop", 7);
      yield* assertSame(after, yield* replay([source, script]), "static replay");
      return script;
    }),
  );
  assert.match(script, /THEN CAST\(CAST\("v" AS NUMERIC\) AS INTEGER\)/);
  assert.match(script, /THEN CAST\("v" AS ANY\) ELSE 7 END, CAST\("kept" AS INTEGER\)/);
  assert.doesNotMatch(script, /type_change_failure/);
  const database = new DatabaseSync(":memory:");
  test.after(() => database.close());
  database.exec(`PRAGMA foreign_keys=ON; ${source}
    INSERT INTO t VALUES (1,'4503599627370496.0','0012'), (2,'1e2','1e2'), (3,'12abc',' 12'),
      (4,x'FF',x'FF'), (5,NULL,NULL), (6,NULL,'abc'), (7,NULL,'12abc'), (8,NULL,x'3132');
    INSERT INTO s (id,input,kept) VALUES (1,'4503599627370496.0',12), (2,'abc',13);`);
  batch(database, script);
  assert.deepEqual(
    database
      .prepare("SELECT typeof(v) AS storage, v, whole FROM t ORDER BY id")
      .all()
      .map(({ storage, v, whole }) => [storage, v, whole]),
    [
      ["integer", 4503599627370496, 12],
      ["integer", 100, 7],
      ["integer", 7, 12],
      ["integer", 7, 7],
      ["null", null, null],
      ["null", null, 7],
      ["null", null, 7],
      ["null", null, 12],
    ],
  );
  assert.deepEqual(
    database
      .prepare("SELECT typeof(v) AS storage, v, kept FROM s ORDER BY id")
      .all()
      .map(({ kept, storage, v }) => [storage, v, kept]),
    [
      ["real", 4503599627370496, 12],
      ["integer", 7, 13],
    ],
  );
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
  test(`D1 ${from} to ${to} checks exact loss`, (test) => {
    const database = new DatabaseSync(":memory:");
    test.after(() => database.close());
    database.exec("PRAGMA foreign_keys=ON");
    const source = `CREATE TABLE t (id INTEGER PRIMARY KEY, v ${from}) WITHOUT ROWID, STRICT;`;
    const target = `CREATE TABLE t (id INTEGER PRIMARY KEY, v ${to}) WITHOUT ROWID, STRICT;`;
    const before = Effect.runSync(model(source));
    const after = Effect.runSync(model(target));
    const scriptFor = (loss: LossAnswer) =>
      Effect.runSync(generate(before, after, "drop", undefined, loss));
    const query = (sql: string) => database.prepare(sql).all();
    const exec = (sql: string) => database.exec(sql);
    const apply = (script: string) => batch(database, script);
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

const closureOrder = /CREATE TABLE "main"\."__uncutsql_rebuild[^]*DROP TABLE[^]*RENAME TO/;
const transitions: Readonly<
  Record<string, { after: string; answer?: Answer; before: string; emits: RegExp }>
> = {
  "closure of a parent with a child and a grandchild": {
    after: family("INTEGER"),
    before: family("TEXT"),
    emits: closureOrder,
  },
  "closure of a self-referencing AUTOINCREMENT table": {
    after: node("INTEGER"),
    before: node("TEXT"),
    emits: /sqlite_sequence/,
  },
  "guarded column drop in a referenced table": {
    after: "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p REFERENCES p (id))",
    answer: "drop_if_empty",
    before:
      "CREATE TABLE p (id INTEGER PRIMARY KEY, gone TEXT); CREATE TABLE c (p REFERENCES p (id))",
    emits: /__uncutsql_drop_guard[^]*RENAME TO "p"/,
  },
  "guarded table drop": {
    after: "CREATE TABLE kept (id INTEGER)",
    answer: "drop_if_empty",
    before: "CREATE TABLE kept (id INTEGER); CREATE TABLE gone (id INTEGER)",
    emits: /__uncutsql_drop_guard/,
  },
  "renamed table": {
    after: family("TEXT").replace(/\bparent\b(?!_)/g, "owner"),
    answer: { renameTo: "owner" },
    before: family("TEXT"),
    emits: /RENAME TO "owner"/,
  },
};

test("D1 RENAME COLUMN: static replay equals native replay", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const files = [
        `CREATE TABLE p (id INTEGER PRIMARY KEY);
         CREATE TABLE c (owner REFERENCES p (id));
         CREATE VIEW v AS SELECT id FROM p;`,
        "ALTER TABLE p RENAME COLUMN id TO key;",
      ];
      yield* assertSame(yield* native(files), yield* replay(files), "static against native");
    }),
  ));

for (const [name, transition] of Object.entries(transitions)) {
  test(`D1 ${name}: static replay equals native replay and the target model`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const before = yield* model(transition.before);
        const after = yield* model(transition.after);
        const script = yield* generate(before, after, transition.answer);
        assert.match(script, transition.emits);
        const files = [yield* generate(empty, before), script];
        const statically = yield* replay(files);
        yield* assertSame(after, statically, "static against the target model");
        yield* assertSame(yield* native(files), statically, "static against native");
      }),
    ));
}
