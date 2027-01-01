import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { diffDatabases, planDatabaseMigration, tableKey } from "@uncutsql/core";
import type { DatabaseSchema, SchemaDiffError, TableIdentity } from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { relationLabel } from "../model/identity.ts";
import { encodeMigration } from "./encode.ts";
import { lowerMigrationOf } from "./lower.ts";
import type { MigrationPlanError } from "./plan.ts";
import { mysqlLoweringRules } from "./profile.ts";

/** The rows of one table of a baseline, each with one value per column of `columns`. */
export interface TableRows {
  readonly columns: readonly string[];
  readonly table: TableIdentity;
  readonly values: readonly (readonly Expression[])[];
}

/**
 * The script of a compacted baseline (ADR 0065 Decision 12.6): the first migration of `model`, as
 * `generate` writes it, with one `INSERT` per table of `rows` after the tables and the `CHECK`s
 * and foreign keys of those tables after the rows. Entries without values are ignored.
 */
export const baselineMigration = (
  model: DatabaseSchema,
  rows: readonly TableRows[],
): Effect.Effect<string, EncodeError | MigrationPlanError | SchemaDiffError> =>
  Effect.gen(function* () {
    const held = rows.filter((entry) => entry.values.length > 0);
    const tables = new Set(model.tables.map((table) => tableKey(table.identity)));
    const unknown = held.find((entry) => !tables.has(tableKey(entry.table)));
    if (unknown !== undefined) {
      return yield* Effect.fail(
        new EncodeError({
          message: `Cannot write the baseline: it has rows of table ${relationLabel(unknown.table)}, which the model does not have`,
        }),
      );
    }
    const empty: DatabaseSchema = { tables: [] };
    const migration = planDatabaseMigration(yield* diffDatabases(empty, model));
    const plan = yield* lowerMigrationOf(mysqlLoweringRules, migration, empty, model, held);
    return yield* encodeMigration(plan);
  });
