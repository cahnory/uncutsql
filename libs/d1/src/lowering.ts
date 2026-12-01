// SQLite's lowering with D1's profile (ADR 0016 Decision 2), followed by D1's checks (Decision 3).
import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type {
  DatabaseMigration,
  DatabaseSchema,
  SchemaDiffError,
  TableIdentity,
} from "@uncutsql/core";
import { sqliteLowering } from "@uncutsql/sqlite";
import type {
  MigrationOperation,
  MigrationPlan,
  MigrationPlanError,
  SqliteLoweringProfile,
} from "@uncutsql/sqlite";

import {
  D1PlanError,
  maxStatementBytes,
  modelDiagnostics,
  statementTooLong,
} from "./diagnostics.ts";
import { splitStatements, utf8Length } from "./statements.ts";

/**
 * D1 runs each migration as one batch, which is its transaction (D1-1): no envelope, `main`
 * scratch tables, plain `INSERT` guards, and referencing tables rebuilt with a rebuilt table.
 */
export const d1LoweringProfile: SqliteLoweringProfile = {
  abortStatement: "INSERT",
  envelope: "none",
  referencedRebuild: "closure",
  scratchSchema: "main",
};

const sqlite = sqliteLowering(d1LoweringProfile);

/**
 * SQLite's lowering with D1's profile, then `ReservedName` and `ColumnLimit` over `after`. The
 * plan's own diagnostics (`ForeignKeyCycle`, `UnsupportedRowCopy`) fail first, unchanged.
 */
export const lowerMigration = (
  procedures: DatabaseMigration,
  previous: DatabaseSchema,
  next: DatabaseSchema,
): Effect.Effect<MigrationPlan, SchemaDiffError | EncodeError | MigrationPlanError | D1PlanError> =>
  Effect.flatMap(sqlite.lowerMigration(procedures, previous, next), (plan) => {
    const diagnostics = modelDiagnostics(next);
    return diagnostics.length
      ? Effect.fail(new D1PlanError({ diagnostics }))
      : Effect.succeed(plan);
  });

/** SQLite folds ASCII letters only. */
const fold = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** The table an operation concerns, as SQLite's model names it: the plan's schema is its catalog. */
const tableOf = (operation: MigrationOperation): TableIdentity => {
  const { name, schema } =
    operation._tag === "CreateTable"
      ? {
          name: fold(operation.definition.name),
          schema: fold(
            operation.definition.schema ?? (operation.definition.temporary ? "temp" : "main"),
          ),
        }
      : operation.table;
  return schema === undefined ? { name } : { catalog: schema, name };
};

const oversized = (script: string): readonly { bytes: number; statement: string }[] =>
  splitStatements(script)
    .map((statement) => ({ bytes: utf8Length(statement), statement }))
    .filter((item) => item.bytes > maxStatementBytes);

/**
 * Writes the plan as a D1 script: the warning lines and the statements, without an envelope.
 * Fails with `StatementTooLong` for each statement over 100,000 UTF-8 bytes, attributed to the
 * table of the operation that writes it.
 */
export const encodeMigration = (
  plan: MigrationPlan,
): Effect.Effect<string, EncodeError | D1PlanError> =>
  Effect.gen(function* () {
    const script = yield* sqlite.encodeMigration(plan);
    const long = oversized(script);
    if (!long.length) {
      return script;
    }
    // Only on failure: encode each operation alone to find the table of each long statement.
    const owners = new Map<string, TableIdentity>();
    for (const operation of plan.operations) {
      const alone = yield* Effect.orElseSucceed(
        sqlite.encodeMigration({ ...plan, operations: [operation], warnings: [] }),
        () => "",
      );
      for (const { statement } of oversized(alone)) {
        if (!owners.has(statement)) {
          owners.set(statement, tableOf(operation));
        }
      }
    }
    const fallback: TableIdentity =
      plan.operations[0] === undefined ? { name: "" } : tableOf(plan.operations[0]);
    const diagnostics = long.map(({ bytes, statement }) =>
      statementTooLong(owners.get(statement) ?? fallback, bytes),
    );
    return yield* Effect.fail(new D1PlanError({ diagnostics }));
  });
