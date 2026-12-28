import { Effect, Result } from "effect";

import {
  diffDatabases,
  MigrationDecisionError,
  planDatabaseMigration,
  planDownMigration,
  prepareDownDecisions,
  resolveMigrationDecisions,
  SchemaDiffError,
  tableKey,
} from "@uncutsql/core";
import type {
  DatabaseDiff,
  DatabaseSchema,
  Dialect,
  DiffDiagnostic,
  TableIdentity,
  TypeChangeAnswer,
} from "@uncutsql/core";

import { schemaDigest } from "./lock.ts";
import { decisionsLine, unavailableDown } from "./migration-pair.ts";

interface Comparison {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  readonly diff: DatabaseDiff;
}

/** Consumer-owned composition: the dialect contributes conversion, core compares. */
export const compareSchemas = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  before: Ast,
  after: Ast,
): Effect.Effect<Comparison, E | SchemaDiffError, R> =>
  Effect.gen(function* () {
    const diagnostics: DiffDiagnostic[] = [];
    const databases: DatabaseSchema[] = [];
    for (const [ast, side] of [
      [before, "before"],
      [after, "after"],
    ] as const) {
      const result = yield* Effect.result(dialect.toDatabaseSchema(ast, side));
      if (Result.isSuccess(result)) {
        databases.push(result.success);
      } else if (result.failure instanceof SchemaDiffError) {
        diagnostics.push(...result.failure.diagnostics);
      } else {
        return yield* Effect.fail(result.failure);
      }
    }
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    const previous = databases[0]!;
    const next = databases[1]!;
    const diff = yield* diffDatabases(previous, next);
    return { after: next, before: previous, diff };
  });

/** Core describes intent; the selected dialect chooses and renders physical operations. */
export const renderMigration = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  comparison: Comparison,
  decisions?: unknown,
): Effect.Effect<string, E | SchemaDiffError | MigrationDecisionError, R> =>
  Effect.map(renderUp(dialect, comparison, decisions), (result) => result.sql);

const renderUp = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  comparison: Comparison,
  decisions?: unknown,
  carry = false,
) =>
  Effect.gen(function* () {
    const resolved = yield* resolveMigrationDecisions(
      comparison.before,
      comparison.after,
      decisions,
      dialect.typeChange,
    );
    const procedures = {
      ...planDatabaseMigration(resolved.diff),
      ...(carry && { carry: true as const }),
    };
    if (procedures.dropGuards?.length && dialect.supportsDropGuards !== true) {
      return yield* Effect.fail(
        new MigrationDecisionError({
          message: `Dialect ${dialect.name} does not support drop_if_empty; answer drop or rename instead.`,
          pending: resolved.decisions,
        }),
      );
    }
    // No change is told by the diff: a dialect encodes an empty plan to its empty envelope, which
    // only carried statements need.
    if (!procedures.procedures.length && !carry) {
      return { decisions: resolved.decisions.decisions, procedures, sql: "" };
    }
    const plan = yield* dialect.lowerMigration(procedures, comparison.before, comparison.after);
    const sql = yield* dialect.encodeMigration(plan);
    // Left empty, without metadata, for the callers that refuse it for a nonempty diff.
    if (!sql.trim()) {
      return { decisions: resolved.decisions.decisions, procedures, sql };
    }
    // Persist the validated choices inside the hashed migration, using a single JSON comment.
    const metadata = resolved.decisions.decisions.length ? decisionsLine(resolved.decisions) : "";
    return { decisions: resolved.decisions.decisions, procedures, sql: metadata + sql };
  });

const chained = (parent: string, after: DatabaseSchema, sql: string) =>
  `-- uncutsql-chain v1 ${parent} ${schemaDigest(after)}\n${sql}${sql.endsWith("\n") ? "" : "\n"}`;

/** The pair of a draft without a structural change (ADR 0045 Decision 2): up and down are empty. */
export const renderEmptyDraft = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  comparison: Comparison,
  parent: string,
) =>
  Effect.gen(function* () {
    const plan = yield* dialect.lowerMigration(
      planDatabaseMigration(comparison.diff),
      comparison.before,
      comparison.after,
    );
    const sql = yield* dialect.encodeMigration(plan);
    return { down: sql, up: chained(parent, comparison.after, sql) };
  });

export const renderMigrationFile = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  comparison: Comparison,
  parent: string,
  decisions?: unknown,
  /** Splits up and down around a fill point for `Dialect.carryStatements` (ADR 0050). */
  carry?: boolean,
  /**
   * Columns answered `migrate` that down converts back plainly, with the ADR 0042 guards, because
   * up holds the author's conversion (ADR 0050 encoding i (7)).
   */
  plain: readonly { readonly column: string; readonly table: TableIdentity }[] = [],
) =>
  Effect.gen(function* () {
    const up = yield* renderUp(dialect, comparison, decisions, carry);
    if (!up.sql.trim()) {
      return {
        decisions: up.decisions,
        down: unavailableDown("Empty migration."),
        procedures: up.procedures,
        up: up.sql,
      };
    }
    const { typeChange } = dialect;
    const down = planDownMigration(
      up.procedures,
      typeChange && { after: comparison.after, before: comparison.before, typeChange },
    );
    const sql = chained(parent, comparison.after, up.sql);
    const unavailable = (reason: string) => ({
      decisions: up.decisions,
      down: unavailableDown(reason),
      procedures: up.procedures,
      up: sql,
    });
    if (typeof down === "string") {
      return unavailable(down);
    }
    if (down.dropGuards?.length && !dialect.supportsDropGuards) {
      return unavailable(`Dialect ${dialect.name} cannot guard destructive drops.`);
    }
    const isPlain = (table: TableIdentity, column: string) =>
      plain.some((item) => item.column === column && tableKey(item.table) === tableKey(table));
    const reversed = down.typeChanges && {
      ...down,
      typeChanges: down.typeChanges.map((answer): TypeChangeAnswer => {
        if (!isPlain(answer.table, answer.column)) {
          return answer;
        }
        const { classification, column, table } = answer;
        return {
          ...(classification && { classification }),
          column,
          ...((classification === "may_fail" || classification === "both") && {
            failure: { action: "accept_failure" },
          }),
          ...((classification === "may_lose" || classification === "both") && { loss: "guard" }),
          table,
        };
      }),
    };
    const result = yield* Effect.result(
      Effect.gen(function* () {
        const plan = yield* dialect.lowerMigration(
          reversed ?? down,
          comparison.after,
          comparison.before,
        );
        return yield* dialect.encodeMigration(plan);
      }),
    );
    if (Result.isFailure(result)) {
      return unavailable(result.failure.message);
    }
    if (!result.success.trim()) {
      return unavailable("The dialect returned empty down SQL.");
    }
    // ADR 0047 Decision 6: the down of a `migrate` draft is generated with a decisions line. So is a
    // down that drops or rebuilds a virtual table without a guard to say it (ADR 0077, SQV-07 F).
    const migrated = up.decisions.some((item) => item.resolution.action === "migrate");
    const virtual = new Set(
      [comparison.before, comparison.after].flatMap((database) =>
        (database.virtualTables ?? []).map((table) => tableKey(table.identity)),
      ),
    );
    const prefilled =
      migrated || virtual.size
        ? yield* prepareDownDecisions(comparison.before, comparison.after, decisions, typeChange)
        : [];
    const unguarded = prefilled.some(
      (item) =>
        "table" in item &&
        virtual.has(tableKey(item.table)) &&
        item.resolution.action !== "drop_if_empty",
    );
    const defaults = migrated || unguarded ? prefilled : undefined;
    const metadata = defaults
      ? decisionsLine({
          // A plain conversion's entry is the answer its SQL matches.
          decisions: defaults.map((item) =>
            "table" in item && "kind" in item && isPlain(item.table, item.column!)
              ? {
                  ...item,
                  resolution: {
                    action: item.kind === "type_change_loss" ? "guard" : "accept_failure",
                  },
                }
              : item,
          ),
          version: 1,
        })
      : "";
    return {
      decisions: up.decisions,
      down: metadata + result.success,
      procedures: up.procedures,
      up: sql,
    };
  });
