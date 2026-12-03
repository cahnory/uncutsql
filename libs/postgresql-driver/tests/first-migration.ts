// Test support: the first migration of extracted parts, as `generate` writes it, and its apply.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { Effect } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, ExtractedPart } from "@uncutsql/core";
import { dialect, encodeMigration, lowerMigration } from "@uncutsql/postgresql";

import { applyMigrations } from "../src/index.ts";

const modelOf = (parts: readonly ExtractedPart[]): Promise<DatabaseSchema> =>
  Effect.runPromise(
    Effect.flatMap(dialect.parse(parts.map(({ sql }) => sql).join("\n")), (statements) =>
      dialect.toDatabaseSchema(statements),
    ),
  );

/** Generates migration 1 from `parts` and applies it to the empty database `target`. */
export const applyExtracted = async (target: string, parts: readonly ExtractedPart[]) => {
  const desired = await modelOf(parts);
  const empty = dialect.emptyDatabaseSchema!;
  const migration = planDatabaseMigration(await Effect.runPromise(diffDatabases(empty, desired)));
  const sql = await Effect.runPromise(
    Effect.flatMap(lowerMigration(migration, empty, desired), encodeMigration),
  );
  const result = await Effect.runPromise(
    applyMigrations(
      target,
      [{ id: 1, sha256: createHash("sha256").update(sql, "utf8").digest("hex"), sql }],
      desired,
      (actual, expected, stage) =>
        Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
          diff.changes.length
            ? Effect.fail(
                new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
              )
            : Effect.void,
        ),
    ),
  );
  assert.deepEqual(result.appliedIds, [1]);
};
