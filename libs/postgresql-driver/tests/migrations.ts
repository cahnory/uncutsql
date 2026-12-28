// Test support: migration sources, their replay by the dialect, schema verification and the rows
// that `apply` records.
import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

import type { PostgresSession } from "../src/connection.ts";
import type { ReplaySnapshot } from "../src/replay.ts";

/** The model the dialect's replay gives for `sql`. */
export const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

/** Migration `id` running `statements` in the envelope. */
export const source = (id: number, ...statements: readonly string[]): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""),
  });

export const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

/** The model and fingerprint `apply` recorded for each migration. */
export const historyRows = async (client: PostgresSession) => {
  const { rows } = await client.query(
    "SELECT id, database_json, catalog_json FROM public.__uncutsql_migrations ORDER BY id",
  );
  return rows.map((row) => ({
    fingerprint: JSON.parse(String(row["catalog_json"])) as unknown,
    id: row["id"] as number,
    model: JSON.parse(String(row["database_json"])) as unknown,
  }));
};

/** The snapshots of a replay, as `historyRows` reads what `apply` records. */
export const rowsOf = (snapshots: readonly ReplaySnapshot[]) =>
  snapshots.map(({ fingerprint, migration, model }) => ({
    fingerprint: JSON.parse(JSON.stringify(fingerprint)) as unknown,
    id: migration.id,
    model: JSON.parse(JSON.stringify(model)) as unknown,
  }));
