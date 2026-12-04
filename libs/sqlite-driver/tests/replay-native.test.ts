// Static replay against native replay (ADR 0036, S3-5): the model that `toDatabaseSchema` gives
// for generated migration files equals the model the driver reads back after running them on an
// in-memory database. `adopt` replays a prefix in `:memory:` and hands its tip to `verifySchema`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Effect } from "effect";

import {
  diffStructures,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/sqlite";
import { schemas } from "@uncutsql/sqlite/conformance";

import { executor } from "../src/index.ts";

const empty: DatabaseSchema = { tables: [] };

type Answer = "drop" | "drop_if_empty" | { readonly renameTo: string };

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

/** The script of the migration between two models, every decision answered the same way. */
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

const sources = (scripts: readonly string[]): MigrationSource[] =>
  scripts.map((sql, index) => ({
    down: { reason: "fixture has no rollback SQL" },
    id: index + 1,
    sha256: createHash("sha256").update(sql, "utf8").digest("hex"),
    sql,
  }));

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
