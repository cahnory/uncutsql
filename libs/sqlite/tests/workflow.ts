// Test consumers wire core and the dialect exactly as an application would.
import { Effect, Result } from "effect";

import {
  diffDatabases,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  SchemaDiffError,
} from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect, lowerMigration, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";

const compare = (before: readonly Statement[], after: readonly Statement[]) =>
  Effect.gen(function* () {
    const diagnostics: DiffDiagnostic[] = [];
    const models: DatabaseSchema[] = [];
    for (const [ast, side] of [
      [before, "before"],
      [after, "after"],
    ] as const) {
      const result = yield* Effect.result(toDatabaseSchema(ast, side));
      if (Result.isSuccess(result)) {
        models.push(result.success);
      } else if (result.failure instanceof SchemaDiffError) {
        diagnostics.push(...result.failure.diagnostics);
      } else {
        return yield* Effect.fail(result.failure);
      }
    }
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    return {
      after: models[1]!,
      before: models[0]!,
    };
  });
export const diffSchemas = (before: readonly Statement[], after: readonly Statement[]) =>
  Effect.flatMap(compare(before, after), ({ after, before }) => diffDatabases(before, after));
export const planMigration = (
  before: readonly Statement[],
  after: readonly Statement[],
  lower = lowerMigration,
) =>
  Effect.gen(function* () {
    const comparison = yield* compare(before, after);
    const pending = yield* prepareMigrationDecisions(
      comparison.before,
      comparison.after,
      dialect.typeChange,
    );
    const decisions = pending.decisions.map((decision) => ({
      ...decision,
      resolution: {
        action:
          "kind" in decision
            ? decision.kind === "type_change_loss"
              ? "guard"
              : "accept_failure"
            : "drop",
      },
    }));
    const { diff } = yield* resolveMigrationDecisions(
      comparison.before,
      comparison.after,
      { ...pending, decisions },
      dialect.typeChange,
    );
    return yield* lower(planDatabaseMigration(diff), comparison.before, comparison.after);
  });
