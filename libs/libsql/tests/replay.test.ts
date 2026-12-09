// Static replay of libSQL's own forms (ADR 0036, S4-2): `RANDOM ROWID` and vector columns through
// ADD COLUMN, the rebuild's replacement and the table rename, with libSQL's rules applied to the
// structure at each statement.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  diffStructures,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  SchemaDiffError,
} from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const empty: DatabaseSchema = { tables: [] };

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

/** The script of the migration between two models; a decision renames to `renameTo`, or drops. */
const generate = (before: DatabaseSchema, after: DatabaseSchema, renameTo?: string) =>
  Effect.gen(function* () {
    const pending = yield* prepareMigrationDecisions(before, after, dialect.typeChange);
    const decisions = pending.decisions.map((decision) => ({
      ...decision,
      resolution:
        "kind" in decision
          ? { action: decision.kind === "type_change_loss" ? "guard" : "accept_failure" }
          : renameTo === undefined
            ? { action: "drop" }
            : { action: "rename", target: renameTo },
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

const items = (type: string, options: string) =>
  `CREATE TABLE items (id INTEGER PRIMARY KEY, label ${type}, e F32_BLOB(3)) ${options};
  CREATE INDEX items_e ON items (libsql_vector_idx(e, 'metric=cosine'));`;

const transitions: Readonly<
  Record<string, { after: string; before: string; emits: RegExp; renameTo?: string }>
> = {
  "adds a vector column and its index to a RANDOM ROWID table": {
    after: `CREATE TABLE t (id INTEGER PRIMARY KEY, e F32_BLOB(3)) RANDOM ROWID;
      CREATE INDEX t_e ON t (libsql_vector_idx(e));`,
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY) RANDOM ROWID;",
    emits: /ADD COLUMN "e" F32_BLOB\(3\)[^]*libsql_vector_idx/,
  },
  "rebuilds a column into a vector column and indexes it": {
    after: `CREATE TABLE t (id INTEGER PRIMARY KEY, e F32_BLOB(3));
      CREATE INDEX t_e ON t (libsql_vector_idx(e));`,
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY, e BLOB);",
    emits: /__uncutsql_rebuild[^]*libsql_vector_idx/,
  },
  "rebuilds a RANDOM ROWID table with a vector index": {
    after: items("INTEGER", "RANDOM ROWID"),
    before: items("TEXT", "RANDOM ROWID"),
    emits: /__uncutsql_rebuild" .*F32_BLOB\(3\)\) RANDOM ROWID;[^]*RENAME TO "items"/,
  },
  "renames a RANDOM ROWID table with a vector index": {
    after: items("TEXT", "RANDOM ROWID").replace(/\bitems\b/g, "things"),
    before: items("TEXT", "RANDOM ROWID"),
    emits: /RENAME TO "things"/,
    renameTo: "things",
  },
};

for (const [name, transition] of Object.entries(transitions)) {
  test(`libSQL static replay: a script that ${name} gives the target model`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const before = yield* model(transition.before);
        const after = yield* model(transition.after);
        const script = yield* generate(before, after, transition.renameTo);
        assert.match(script, transition.emits);
        const replayed = yield* replay([yield* generate(empty, before), script]);
        assert.deepEqual((yield* diffStructures(dialect, after, replayed)).changes, []);
      }),
    ));
}

/** The codes and statement indexes of a script that libSQL refuses. */
const refused = (sql: string) => {
  const result = Effect.runSync(Effect.result(model(sql)));
  assert.ok(Result.isFailure(result), sql);
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  return result.failure.diagnostics.map(({ code, statement }) => [code, statement]);
};

test("libSQL static replay: rules apply to the structure at each statement", () => {
  const index = "CREATE INDEX i ON t (libsql_vector_idx(e));";
  assert.deepEqual(refused("CREATE TABLE t (a) STRICT; ALTER TABLE t ADD e F32_BLOB(3);"), [
    ["VectorTypeInStrictTable", 1],
  ]);
  // A table dropped and declared again, or renamed, is the one an index reads.
  assert.deepEqual(
    refused(
      `CREATE TABLE t (e F32_BLOB(3)); DROP TABLE t; CREATE TABLE u (e BLOB);
       ALTER TABLE u RENAME TO t; ${index}`,
    ),
    [["VectorIndexColumnType", 4]],
  );
  assert.deepEqual(
    refused(`CREATE TABLE t (e F32_BLOB(3)); ${index} CREATE TABLE u (a);
      ALTER TABLE u RENAME TO i_shadow;`),
    [["ReservedVectorName", 3]],
  );
  assert.deepEqual(refused(`CREATE TABLE i_shadow (a); CREATE TABLE t (e F32_BLOB(3)); ${index}`), [
    ["ReservedVectorName", 2],
  ]);
});

test("libSQL static replay: RENAME COLUMN carries into a vector index", () => {
  const replayed = Effect.runSync(
    model(`CREATE TABLE t (e F32_BLOB(3)); CREATE INDEX i ON t (libsql_vector_idx(e));
      ALTER TABLE t RENAME COLUMN e TO f;`),
  );
  assert.deepEqual(
    replayed,
    Effect.runSync(
      model("CREATE TABLE t (f F32_BLOB(3)); CREATE INDEX i ON t (libsql_vector_idx(f));"),
    ),
  );
});

test("libSQL static replay: a dropped vector index reserves no name", () => {
  Effect.runSync(
    model(`CREATE TABLE t (e F32_BLOB(3)); CREATE INDEX i ON t (libsql_vector_idx(e));
      DROP INDEX i; CREATE TABLE i_shadow (a);`),
  );
});
