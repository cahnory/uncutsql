// Test consumers wire core and a lowering exactly as the CLI does: parse, model, diff, plan, lower.
import { Effect } from "effect";

import {
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";
import { schema, toDatabaseSchema } from "@uncutsql/sqlite";

import { dialect } from "../src/index.ts";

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
    const pending = yield* prepareMigrationDecisions(previous, next, dialect.typeChange);
    const decisions = pending.decisions.map((decision) => ({
      ...decision,
      resolution: {
        action:
          "kind" in decision
            ? decision.kind === "type_change_loss"
              ? "guard"
              : "accept_failure"
            : options.guarded && "table" in decision && decision.column === undefined
              ? "drop_if_empty"
              : "drop",
      },
    }));
    const { diff } = yield* resolveMigrationDecisions(
      previous,
      next,
      { ...pending, decisions },
      dialect.typeChange,
    );
    const plan = yield* lowering.lowerMigration(planDatabaseMigration(diff), previous, next);
    return yield* lowering.encodeMigration(plan as never);
  });
