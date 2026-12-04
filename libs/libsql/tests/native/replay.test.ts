// Static replay against the pinned engine (ADR 0036, S4-2): the files run natively, and the
// declarations libSQL then stores must give the replayed structure.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { diffStructures, planDatabaseMigration } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { nativeEngine } from "./engine.ts";

const engine = nativeEngine();

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

const generate = (before: string, after: string) =>
  Effect.runSync(
    Effect.gen(function* () {
      const previous = yield* model(before);
      const next = yield* model(after);
      const migration = planDatabaseMigration(yield* diffStructures(dialect, previous, next));
      return yield* dialect.encodeMigration(
        yield* dialect.lowerMigration(migration, previous, next),
      );
    }),
  );

const table = (type: string) =>
  `CREATE TABLE t (id INTEGER PRIMARY KEY, label ${type}, e F32_BLOB(3)) RANDOM ROWID;
  CREATE INDEX t_e ON t (libsql_vector_idx(e));`;
const added = `CREATE TABLE s (id INTEGER PRIMARY KEY) RANDOM ROWID;`;
const extended = `CREATE TABLE s (id INTEGER PRIMARY KEY, e F32_BLOB(3)) RANDOM ROWID;
  CREATE INDEX s_e ON s (libsql_vector_idx(e));`;

test(
  "static replay of ADD COLUMN and a rebuild equals the declarations libSQL stores",
  { skip: engine.skip },
  () =>
    engine.withMemory((database) => {
      const before = `${table("TEXT")}\n${added}`;
      const after = `${table("INTEGER")}\n${extended}`;
      const files = [generate("", before), generate(before, after)];
      assert.match(files[1]!, /ADD COLUMN "e"/);
      assert.match(files[1]!, /RENAME TO "t"/);
      for (const file of files) {
        database.exec(file);
      }
      // The shadow objects of vector indexes are libSQL's own.
      const stored = database
        .prepare(
          `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite%'
          AND name NOT LIKE '%\\_shadow%' ESCAPE '\\' ORDER BY rowid`,
        )
        .all()
        .map((row) => `${(row as { sql: string }).sql};`)
        .join("\n");
      Effect.runSync(
        Effect.gen(function* () {
          const replayed = yield* dialect.toDatabaseSchema(
            dialect.combineSchemas!(yield* Effect.forEach(files, dialect.parse)),
          );
          for (const expected of [yield* model(after), yield* model(stored)]) {
            assert.deepEqual((yield* diffStructures(dialect, expected, replayed)).changes, []);
          }
        }),
      );
    }),
);
