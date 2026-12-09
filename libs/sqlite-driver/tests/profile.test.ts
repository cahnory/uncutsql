import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect, schema, toDatabaseSchema } from "@uncutsql/sqlite";
import type { Statement } from "@uncutsql/sqlite";
import { skipSqliteTrivia } from "@uncutsql/sqlite/tokens";

import {
  executor,
  SqliteExecutionError,
  sqliteExecutor,
  sqliteInternalObjects,
} from "../src/index.ts";
import type { SqliteConnection, SqliteProfile } from "../src/index.ts";

// A test-local profile: node:sqlite behind the minimal connection only (no authorizer, no
// sourceSQL), a statement splitter over SQLite trivia and a renamed dialect record.

const model = (sql: string) => Effect.runSync(Effect.flatMap(schema.decode(sql), toDatabaseSchema));
const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: "applied" | "desired") =>
  Effect.gen(function* () {
    if ((yield* diffDatabases(expected, actual)).changes.length) {
      return yield* Effect.fail(new Error(`Schema mismatch: ${stage}`));
    }
  });

/** Statements split at top-level semicolons, each without its leading trivia. */
const split = (sql: string) => {
  const statements: string[] = [];
  let start = skipSqliteTrivia(sql, 0);
  let offset = start;
  while (offset < sql.length) {
    const next = skipSqliteTrivia(sql, offset);
    if (next > offset) {
      offset = next;
      continue;
    }
    const character = sql[offset]!;
    if (character === ";") {
      if (offset > start) {
        statements.push(sql.slice(start, offset).trim());
      }
      offset = start = skipSqliteTrivia(sql, offset + 1);
      continue;
    }
    const close = { "'": "'", '"': '"', "[": "]", "`": "`" }[character];
    offset = close ? sql.indexOf(close, offset + 1) + 1 || sql.length : offset + 1;
  }
  if (start < sql.length && sql.slice(start).trim()) {
    statements.push(sql.slice(start).trim());
  }
  return statements;
};

const calls = { checkEngine: 0, connector: 0, runScriptBody: 0 };

const neutralProfile: SqliteProfile<SqliteConnection, readonly Statement[]> = {
  checkEngine: (connection) =>
    Effect.sync(() => {
      calls.checkEngine++;
      assert.ok(connection.get("SELECT sqlite_version() AS version")?.version);
    }),
  connector: (target, access) =>
    Effect.sync(() => {
      calls.connector++;
      const database = new DatabaseSync(target, { readOnly: access === "read", timeout: 5000 });
      return {
        all: (sql, ...parameters) => database.prepare(sql).all(...parameters),
        close: () => database.close(),
        exec: (sql) => database.exec(sql),
        get: (sql, ...parameters) => database.prepare(sql).get(...parameters),
        inTransaction: () => database.isTransaction,
        run: (sql, ...parameters) => {
          database.prepare(sql).run(...parameters);
        },
      };
    }),
  dialect: { ...dialect, name: "neutral" },
  internalObjects: sqliteInternalObjects,
  runScriptBody: (connection, sql, historyName) =>
    Effect.gen(function* () {
      calls.runScriptBody++;
      const phases = [
        "PRAGMA FOREIGN_KEYS=OFF",
        "BEGIN",
        "BODY",
        "COMMIT",
        "PRAGMA FOREIGN_KEYS=ON",
      ];
      let phase = 0;
      for (const statement of split(sql)) {
        const keyword = statement.toUpperCase().replace(/\s+/g, "");
        const position = phases.findIndex(
          (name, index) => index >= phase && keyword === name.replace(/\s+/g, ""),
        );
        if (position >= 0 && position !== 2) {
          phase = position;
          continue;
        }
        if (phase !== 1 && phase !== 2) {
          return yield* new SqliteExecutionError({
            message: "Unsupported statement outside the script transaction",
          });
        }
        if (statement.toLowerCase().includes(historyName)) {
          return yield* new SqliteExecutionError({
            message: "Migration SQL cannot access the applied-history table",
          });
        }
        phase = 2;
        yield* Effect.try({
          catch: (cause) => new SqliteExecutionError({ message: (cause as Error).message }),
          try: () => connection.run(statement),
        });
      }
      if (phase < 3) {
        return yield* new SqliteExecutionError({
          message: "Migration script is missing its BEGIN/COMMIT envelope",
        });
      }
    }),
};

const script = (body: string) =>
  `-- header\nPRAGMA foreign_keys=OFF;\nBEGIN;\n${body}\nCOMMIT;\nPRAGMA foreign_keys=ON;\n`;
const migration = (id: number, up: string, down: string): MigrationSource =>
  migrationSource({ down: script(down), id, up: script(up) });

test("sqliteExecutor runs apply, checkpoint and rollback through a test-local profile", async () => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-profile-"));
  const target = join(directory, "app.sqlite");
  const neutral = sqliteExecutor(neutralProfile);
  const migrations = [
    migration(1, "CREATE TABLE a (id INTEGER PRIMARY KEY, note TEXT);", "DROP TABLE a;"),
    migration(
      2,
      "CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a (id));\nCREATE INDEX b_a ON b (a_id);",
      "DROP TABLE b;",
    ),
  ];
  const desired = model(
    "CREATE TABLE a (id INTEGER PRIMARY KEY, note TEXT); CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a (id)); CREATE INDEX b_a ON b (a_id);",
  );
  try {
    assert.equal(neutral.dialect, "neutral");
    assert.deepEqual(await Effect.runPromise(neutral.checkpoint(target)), { id: 0, sha256: null });

    const applied = await Effect.runPromise(neutral.apply(target, migrations, desired, verify));
    assert.deepEqual(applied, { appliedIds: [1, 2], lastAppliedId: 2 });
    assert.deepEqual(await Effect.runPromise(neutral.checkpoint(target)), {
      id: 2,
      sha256: migrations[1]!.sha256,
    });
    assert.equal(calls.runScriptBody, 2);
    // Apply and the second checkpoint open the file; the first checkpoint finds no file.
    assert.deepEqual(calls, { checkEngine: 2, connector: 2, runScriptBody: 2 });

    // The history records the profile's dialect name, which the node:sqlite executor refuses.
    const refused = await Effect.runPromise(Effect.result(executor.checkpoint(target)));
    assert.ok(Result.isFailure(refused));
    assert.match(refused.failure.message, /dialect or version mismatch/);

    const rolledBack = await Effect.runPromise(
      neutral.rollback(target, migrations, desired, verify),
    );
    assert.deepEqual(rolledBack, { appliedIds: [], lastAppliedId: 1, rolledBackId: 2 });
    assert.equal(calls.runScriptBody, 3);
    assert.deepEqual(await Effect.runPromise(neutral.checkpoint(target)), {
      id: 1,
      sha256: migrations[0]!.sha256,
    });
    const database = new DatabaseSync(target, { readOnly: true });
    try {
      assert.deepEqual(
        database
          .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE '%uncutsql%' ORDER BY name")
          .all()
          .map((row) => row.name),
        ["a"],
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("a profile script runner's refusal fails the migration and rolls it back", async () => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-profile-"));
  const target = join(directory, "app.sqlite");
  const sql =
    "BEGIN;\nCREATE TABLE a (id INTEGER PRIMARY KEY);\nCOMMIT;\nCREATE TABLE b (id INTEGER);\n";
  try {
    const result = await Effect.runPromise(
      Effect.result(
        sqliteExecutor(neutralProfile).apply(
          target,
          [migrationSource({ down: { reason: "Fixture has no rollback SQL." }, id: 1, up: sql })],
          model("CREATE TABLE a (id INTEGER PRIMARY KEY)"),
          verify,
        ),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /outside the script transaction/);
    assert.ok(result.failure instanceof SqliteExecutionError);
    assert.equal(result.failure.migrationId, 1);
    assert.deepEqual(await Effect.runPromise(sqliteExecutor(neutralProfile).checkpoint(target)), {
      id: 0,
      sha256: null,
    });
  } finally {
    rmSync(directory, { recursive: true });
  }
});
