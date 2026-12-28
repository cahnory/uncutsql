import { constants } from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { lowercaseAscii } from "@uncutsql/core/utils";
import { skipSqliteTrivia } from "@uncutsql/sqlite/tokens";

import { causeMessage, library, SqliteExecutionError } from "./error.ts";
import { splitScript } from "./split.ts";
import type { ScriptStatement } from "./split.ts";

/** One line of at most 80 characters of a statement, without its `;`. */
const excerpt = (sql: string): string => {
  const line = sql.replace(/\s*;$/, "").replace(/\s+/g, " ");
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
};

const attachedRefusal = "UncutSQL checks the migration but does not run attached databases";

/** The reason to refuse a statement by its first word, which follows `statement <n>`. */
const refusals: ReadonlyMap<string, string> = new Map([
  ["ATTACH", `: ${attachedRefusal}`],
  ["DETACH", `: ${attachedRefusal}`],
  ["VACUUM", " cannot run inside the migration transaction"],
]);

const keywordAt = ({ tokens }: ScriptStatement, index: number): string | undefined =>
  tokens[index]?.kind === "word" ? tokens[index].value.toUpperCase() : undefined;

/** The module name of a `CREATE VIRTUAL TABLE` statement, unquoted. */
const virtualTableModule = (statement: ScriptStatement): string | undefined => {
  if (keywordAt(statement, 0) !== "CREATE" || keywordAt(statement, 1) !== "VIRTUAL") {
    return undefined;
  }
  // `USING` is reserved: a table or schema with that name is quoted, so not a word.
  const using = statement.tokens.findIndex((_, index) => keywordAt(statement, index) === "USING");
  const name = using < 0 ? undefined : statement.tokens[using + 1];
  if (name === undefined || name.kind === "other") {
    return undefined;
  }
  return name.kind === "string" ? name.value.slice(1, -1).replaceAll("''", "'") : name.value;
};

const connectionModules = (database: DatabaseSync) =>
  library(
    () =>
      new Set(
        database
          .prepare("SELECT name FROM pragma_module_list")
          .all()
          .map((row) => lowercaseAscii(String(row["name"]))),
      ),
  );

/**
 * Refuses, before anything runs, a statement SQLite cannot run inside a transaction (ADR 0053
 * Decision 5.2), `ATTACH` and `DETACH` (ADR 0077 Decision 11.1), and a virtual table whose module
 * the connection lacks (Decision 8.4). The script is split without preparing it: a later statement
 * may need an earlier one.
 */
const checkRunnable = (
  database: DatabaseSync,
  sql: string,
): Effect.Effect<void, SqliteExecutionError> =>
  Effect.gen(function* () {
    let modules: ReadonlySet<string> | undefined;
    for (const [index, statement] of splitScript(sql).entries()) {
      let reason = refusals.get(keywordAt(statement, 0) ?? "");
      const module = virtualTableModule(statement);
      if (module !== undefined) {
        modules ??= yield* connectionModules(database);
        if (!modules.has(lowercaseAscii(module))) {
          reason = `: UncutSQL checks the migration but this connection has no module \`${module}\``;
        }
      }
      if (reason !== undefined) {
        return yield* Effect.fail(
          new SqliteExecutionError({
            message: `statement ${index + 1}${reason}: ${excerpt(statement.sql)}`,
          }),
        );
      }
    }
  });

/** The pragmas that SQLite's virtual table modules read while they run a statement. */
const modulePragmas: ReadonlySet<string | undefined> = new Set(["data_version", "page_size"]);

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
          (name === "foreign_key_check" ||
            (name === "quick_check" && altersTable) ||
            (second === null && modulePragmas.has(name)))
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
        return deny(attachedRefusal);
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
        checkRunnable(database, sql),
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
