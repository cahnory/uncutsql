import { constants } from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { skipSqliteTrivia } from "@uncutsql/sqlite/tokens";

import { causeMessage, library, SqliteExecutionError } from "./error.ts";
import { splitScript } from "./split.ts";

/** One line of at most 80 characters of a statement, without its `;`. */
const excerpt = (sql: string): string => {
  const line = sql.replace(/\s*;$/, "").replace(/\s+/g, " ");
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
};

/**
 * Refuses, before anything runs, a statement SQLite cannot run inside a transaction (ADR 0053
 * Decision 5.2). The script is split without preparing it: a later statement may need an earlier one.
 */
const checkTransactional = (sql: string): Effect.Effect<void, SqliteExecutionError> => {
  const statements = splitScript(sql);
  const index = statements.findIndex(
    ({ tokens }) => tokens[0]?.kind === "word" && tokens[0].value.toUpperCase() === "VACUUM",
  );
  return index < 0
    ? Effect.void
    : Effect.fail(
        new SqliteExecutionError({
          message: `statement ${index + 1} cannot run inside the migration transaction: ${excerpt(statements[index]!.sql)}`,
        }),
      );
};

/** Execute the body of one transaction script inside a driver-owned transaction. */
export const executeScriptBody = (
  database: DatabaseSync,
  sql: string,
  historyName: string,
): Effect.Effect<void, SqliteExecutionError> =>
  // The authorizer's state belongs to one run.
  Effect.suspend(() => {
    let phase: "before" | "body" | "after" = "before";
    let control: string | undefined;
    let foreignKeySetting = false;
    let altersTable = false;
    let denial: string | undefined;
    const deny = (reason: string) => {
      denial = reason;
      return constants.SQLITE_DENY;
    };
    const authorizer: Parameters<DatabaseSync["setAuthorizer"]>[0] = (
      action,
      first,
      second,
      namespace,
    ) => {
      if (action === constants.SQLITE_TRANSACTION) {
        if ((phase === "before" && first === "BEGIN") || (phase === "body" && first === "COMMIT")) {
          control = first;
          return constants.SQLITE_OK;
        }
        return deny("Migration scripts must contain exactly one BEGIN/COMMIT transaction");
      }
      if (action === constants.SQLITE_PRAGMA) {
        const name = first?.toLowerCase();
        const value = second?.toUpperCase();
        if (
          name === "foreign_keys" &&
          ((phase === "before" && (value === "OFF" || value === "0")) ||
            (phase === "after" && (value === "ON" || value === "1")))
        ) {
          foreignKeySetting = true;
          return constants.SQLITE_OK;
        }
        // `ADD COLUMN` on a STRICT table makes SQLite check the rows with `quick_check`.
        if (
          phase === "body" &&
          (name === "foreign_key_check" || (name === "quick_check" && altersTable))
        ) {
          return constants.SQLITE_OK;
        }
        return deny("Unsupported PRAGMA in migration script");
      }
      if (phase !== "body") {
        return deny("Only foreign-key settings may appear outside the script transaction");
      }
      // SAVEPOINT, RELEASE and ROLLBACK TO: `first` is the operation, `second` the name.
      if (action === constants.SQLITE_SAVEPOINT) {
        return constants.SQLITE_OK;
      }
      if (action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH) {
        return deny("Attached databases are not supported by this executor");
      }
      if (namespace !== null && namespace !== "main" && namespace !== "temp") {
        return deny("Only the main database may be migrated");
      }
      if (
        first?.toLowerCase() === historyName ||
        (action === constants.SQLITE_ALTER_TABLE && second?.toLowerCase() === historyName)
      ) {
        return deny("Migration SQL cannot access the applied-history table");
      }
      altersTable ||= action === constants.SQLITE_ALTER_TABLE;
      return constants.SQLITE_OK;
    };
    const refused = (cause: unknown) =>
      new SqliteExecutionError({ message: denial ?? causeMessage(cause) });
    const fail = (message: string) => Effect.fail(new SqliteExecutionError({ message }));
    return Effect.acquireUseRelease(
      Effect.andThen(
        checkTransactional(sql),
        library(() => database.setAuthorizer(authorizer)),
      ),
      () =>
        Effect.gen(function* () {
          let offset = 0;
          while ((offset = skipSqliteTrivia(sql, offset)) < sql.length) {
            if (sql[offset] === ";") {
              offset++;
              continue;
            }
            control = undefined;
            foreignKeySetting = false;
            altersTable = false;
            denial = undefined;
            const statement = yield* Effect.try({
              catch: refused,
              try: () => database.prepare(sql.slice(offset)),
            });
            const source = statement.sourceSQL;
            if (!source.length || !sql.startsWith(source, offset)) {
              return yield* fail("SQLite did not consume the next SQL statement");
            }
            offset += source.length;
            const transaction = control as string | undefined;
            if (transaction === "BEGIN" || transaction === "COMMIT") {
              if ((yield* library(() => statement.columns())).length) {
                return yield* fail("EXPLAIN transaction statements are not supported");
              }
              phase = transaction === "BEGIN" ? "body" : "after";
            } else if (!foreignKeySetting) {
              if (phase !== "body") {
                return yield* fail("Unsupported statement outside the script transaction");
              }
              yield* Effect.try({ catch: refused, try: () => statement.run() });
            }
          }
          if (phase !== "after") {
            return yield* fail("Migration script is missing its BEGIN/COMMIT envelope");
          }
        }),
      () => library(() => database.setAuthorizer(null)),
    );
  });
