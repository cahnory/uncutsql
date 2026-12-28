// ADR 0077 Decision 6: virtual tables of the model are written back.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema, DatabaseVirtualTable } from "@uncutsql/core";

import {
  dialect,
  fromDatabaseSchema,
  lowerMigration,
  sqliteLowering,
  toDatabaseSchema,
} from "../src/index.ts";

const docs: DatabaseVirtualTable = {
  definition: { columns: ["body"] },
  identity: { catalog: "main", name: "docs" },
  module: "fts4",
  name: "docs",
};
const model: DatabaseSchema = { tables: [], virtualTables: [docs] };

const failure = (effect: Effect.Effect<unknown, unknown>) => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result));
  return (result.failure as Error).message;
};

test("lowerMigration refuses a row copy that would lose something", () => {
  const before = { ...docs, columns: [{ key: "body", name: "body" }] };
  const after = { ...docs, columns: [{ key: "other", name: "other" }] };
  const migration: DatabaseMigration = {
    procedures: [{ _tag: "ReplaceVirtualTable", after, before, rows: "copy" }],
  };
  assert.equal(
    failure(lowerMigration(migration, model, model)),
    "Virtual table docs cannot be written: copying its rows is not supported in SQLite yet",
  );
});

const schema = (parent: string) =>
  Effect.runSync(
    Effect.flatMap(
      dialect.parse(
        `CREATE TABLE p (id INTEGER PRIMARY KEY, a ${parent});
         CREATE TABLE t (id INTEGER PRIMARY KEY, p REFERENCES p (id), body TEXT);
         CREATE VIRTUAL TABLE docs USING fts5(body, content='t', content_rowid='id');`,
      ),
      toDatabaseSchema,
    ),
  );

test("a closure that rebuilds a source without recreating its reader is refused", () => {
  const [before, after] = [schema("TEXT"), schema("TEXT NOT NULL")];
  const pending = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
  // Nothing of the source changes, so it asks nothing about the FTS table.
  assert.deepEqual(pending.decisions, []);
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(before, after, pending, dialect.typeChange),
  );
  const closing = sqliteLowering({
    envelope: "none",
    referencedRebuild: "closure",
    scratchSchema: "main",
  });
  assert.match(
    failure(closing.lowerMigration(planDatabaseMigration(diff), before, after)),
    /Cannot rebuild table \["main","t"\] while virtual table \["main","docs"\] reads it/,
  );
});

test("fromDatabaseSchema writes virtual tables last, after tables, indexes, views and triggers", () => {
  const statements = Effect.runSync(
    dialect.parse(
      "CREATE VIEW v AS SELECT a FROM t; CREATE TABLE t (a); CREATE INDEX i ON t (a); CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END; CREATE VIRTUAL TABLE docs USING fts5(body);",
    ),
  );
  const database = Effect.runSync(toDatabaseSchema(statements));
  const written = Effect.runSync(fromDatabaseSchema(database));
  assert.deepEqual(
    written.map(({ _tag }) => _tag),
    ["CreateTable", "CreateIndex", "CreateView", "CreateTrigger", "CreateVirtualTable"],
  );
  assert.deepEqual(Effect.runSync(toDatabaseSchema(written)), database);
});

test("fromDatabaseSchema refuses a snapshot that SQL cannot say", () => {
  for (const [change, message] of [
    [{ definition: {} }, "Invalid SQLite virtual table docs in snapshot"],
    [
      { definition: { arguments: [[{ text: "a,b" }]] }, module: "nomod" },
      "Invalid virtual table module arguments",
    ],
    [{ module: "FTS5" }, 'Invalid or conflicting SQLite virtual table identity ["main","docs"]'],
  ] as const) {
    const found = failure(
      fromDatabaseSchema({ tables: [], virtualTables: [{ ...docs, ...change }] }),
    );
    assert.ok(found.includes(message.split(" identity")[0]!), found);
  }
});
