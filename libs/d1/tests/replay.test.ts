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
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const empty: DatabaseSchema = { tables: [] };

type Answer = "drop" | "drop_if_empty" | { readonly renameTo: string };

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

/** The D1 script of the migration between two models, every decision answered the same way. */
const generate = (before: DatabaseSchema, after: DatabaseSchema, answer: Answer = "drop") =>
  Effect.gen(function* () {
    const pending = yield* prepareMigrationDecisions(before, after);
    const decisions = pending.decisions.map((decision) => ({
      ...decision,
      resolution:
        typeof answer === "string"
          ? { action: answer }
          : { action: "rename" as const, target: answer.renameTo },
    }));
    const { diff } = yield* resolveMigrationDecisions(before, after, { ...pending, decisions });
    const plan = yield* dialect.lowerMigration(planDatabaseMigration(diff), before, after);
    return yield* dialect.encodeMigration(plan);
  });

/** The structure of the files, one document each. */
const replay = (scripts: readonly string[]) =>
  Effect.flatMap(Effect.forEach(scripts, dialect.parse), (documents) =>
    dialect.toDatabaseSchema(dialect.combineSchemas!(documents)),
  );

/** The structure of the declarations SQLite stores after running each script as one batch. */
const native = (scripts: readonly string[]) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys=ON");
    for (const script of scripts) {
      database.exec(`BEGIN;\n${script}\nCOMMIT;`);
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
