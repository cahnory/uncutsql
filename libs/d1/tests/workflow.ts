// Test consumers wire core and a lowering exactly as the CLI does: parse, model, diff, plan, lower.
import { Effect } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";
import { schema, toDatabaseSchema } from "@uncutsql/sqlite";

export interface Lowering<E> {
  readonly encodeMigration: (plan: never) => Effect.Effect<string, E>;
  readonly lowerMigration: (
    migration: DatabaseMigration,
    before: DatabaseSchema,
    after: DatabaseSchema,
  ) => Effect.Effect<unknown, E>;
}

/** The model of a SQLite schema source. */
export const model = (sql: string) =>
  Effect.flatMap(schema.decode(sql), (statements) => toDatabaseSchema(statements));

/** Lowers and encodes the migration from `before` to `after`, removed tables guarded or not. */
export const migrate = <E>(
  lowering: Lowering<E>,
  before: string,
  after: string,
  options: { readonly guarded?: boolean } = {},
) =>
  Effect.gen(function* () {
    const previous = yield* model(before);
    const next = yield* model(after);
    const diff = yield* diffDatabases(previous, next);
    const migration = planDatabaseMigration(diff);
    const dropGuards = options.guarded
      ? diff.changes.flatMap((change) =>
          change._tag === "TableRemoved" ? [{ table: change.table }] : [],
        )
      : [];
    const plan = yield* lowering.lowerMigration(
      dropGuards.length ? { ...migration, dropGuards } : migration,
      previous,
      next,
    );
    return yield* lowering.encodeMigration(plan as never);
  });
