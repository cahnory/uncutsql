// Splits a migration script into the statements sent to D1 (ADR 0016 Decision 4): SQLite itself
// reads each statement on an in-memory schema mirror, as libs/sqlite-driver/src/script.ts does.
import { constants, DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { skipSqliteTrivia } from "@uncutsql/sqlite/tokens";

import { D1ExecutionError, describeCause } from "./error.ts";

/** The pragmas a D1 script may use: D1 cannot turn foreign keys off (D1-2, D1-3). */
const allowedPragmas = new Set(["defer_foreign_keys", "foreign_key_check"]);

/** Authorizer actions that change the schema: the mirror runs them so later statements prepare. */
const schemaActions = new Set([
  constants.SQLITE_ALTER_TABLE,
  constants.SQLITE_CREATE_INDEX,
  constants.SQLITE_CREATE_TABLE,
  constants.SQLITE_CREATE_TRIGGER,
  constants.SQLITE_CREATE_VIEW,
  constants.SQLITE_CREATE_VTABLE,
  constants.SQLITE_DROP_INDEX,
  constants.SQLITE_DROP_TABLE,
  constants.SQLITE_DROP_TRIGGER,
  constants.SQLITE_DROP_VIEW,
  constants.SQLITE_DROP_VTABLE,
]);

const tempActions = new Set([
  constants.SQLITE_CREATE_TEMP_INDEX,
  constants.SQLITE_CREATE_TEMP_TABLE,
  constants.SQLITE_CREATE_TEMP_TRIGGER,
  constants.SQLITE_CREATE_TEMP_VIEW,
  constants.SQLITE_DROP_TEMP_INDEX,
  constants.SQLITE_DROP_TEMP_TABLE,
  constants.SQLITE_DROP_TEMP_TRIGGER,
  constants.SQLITE_DROP_TEMP_VIEW,
]);

const tempWrites = new Set([
  constants.SQLITE_DELETE,
  constants.SQLITE_INSERT,
  constants.SQLITE_UPDATE,
]);

/** Why D1 cannot run what an authorizer callback describes, or undefined when it can. */
const refusal = (
  action: number,
  first: string | null,
  namespace: string | null,
): string | undefined => {
  if (action === constants.SQLITE_TRANSACTION || action === constants.SQLITE_SAVEPOINT) {
    return "transaction control is refused: D1 runs each batch as one transaction";
  }
  if (action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH) {
    return "ATTACH and DETACH are refused: a D1 migration has one database";
  }
  // A table-valued pragma (`pragma_table_info(…)`) is authorized as a read of `pragma_<name>`.
  const tableValued =
    action === constants.SQLITE_READ && /^pragma_/i.test(first ?? "") ? first!.slice(7) : undefined;
  if (action === constants.SQLITE_PRAGMA || tableValued !== undefined) {
    const name = (tableValued ?? first)?.toLowerCase() ?? "";
    return allowedPragmas.has(name)
      ? undefined
      : `PRAGMA ${name} is refused: only defer_foreign_keys and foreign_key_check are allowed`;
  }
  // `ALTER TABLE … RENAME` updates `sqlite_temp_master` itself: only writes to temp tables count.
  if (
    tempActions.has(action) ||
    (namespace?.toLowerCase() === "temp" &&
      tempWrites.has(action) &&
      !/^sqlite_temp_(master|schema)$/i.test(first ?? ""))
  ) {
    return "temp objects are refused: D1 does not authorize the temp schema";
  }
  return undefined;
};

/** Run a call into `node:sqlite`, failing with its message. */
const library = <A>(operation: () => A): Effect.Effect<A, D1ExecutionError> =>
  Effect.try({
    catch: (cause) => new D1ExecutionError({ message: describeCause(cause) }),
    try: operation,
  });

const failure = (message: string, statement: string) =>
  new D1ExecutionError({ message: `${message}\n  ${statement}`, statement });

/** The text of a statement SQLite could not read: up to the next `;` or line end. */
const excerpt = (script: string, offset: number): string => {
  const rest = script.slice(offset);
  const end = rest.search(/;|\n/);
  return end < 0 ? rest : rest.slice(0, end + 1).trimEnd();
};

/**
 * A last statement without `;` keeps the comments after it in `sourceSQL`. Its end is the first
 * position followed only by trivia from which SQLite still reads the whole statement (a `--`
 * inside a string literal is not trivia).
 */
const withoutTrailingTrivia = (mirror: DatabaseSync, source: string): string => {
  if (source.endsWith(";")) {
    return source;
  }
  for (let end = 1; end < source.length; end++) {
    if (skipSqliteTrivia(source, end) !== source.length || !/[\s/-]/.test(source[end]!)) {
      continue;
    }
    const candidate = source.slice(0, end);
    try {
      if (mirror.prepare(candidate).sourceSQL === candidate) {
        return candidate;
      }
    } catch {
      // Not a whole statement: the trivia starts inside a token.
    }
  }
  return source;
};

/**
 * The statements of `script`, each without its surrounding comments and blank text; segments
 * made only of comments (the CLI's header lines) give no statement. `schema` is the `sql` of the
 * database's `sqlite_schema` rows, needed when the script references existing objects.
 * Fails on transaction control, `ATTACH`, a `temp` object, or any pragma other than
 * `defer_foreign_keys` and `foreign_key_check`, with the statement and the reason.
 */
export const splitScript = (
  script: string,
  schema: readonly string[] = [],
): Effect.Effect<readonly string[], D1ExecutionError> =>
  Effect.acquireUseRelease(
    library(() => new DatabaseSync(":memory:", { enableForeignKeyConstraints: false })),
    (mirror) =>
      Effect.gen(function* () {
        yield* library(() => {
          for (const sql of schema) {
            mirror.exec(sql);
          }
        });
        let reading = false;
        let reason: string | undefined;
        let changesSchema = false;
        yield* library(() =>
          mirror.setAuthorizer((action, first, _second, namespace) => {
            if (reading) {
              reason ??= refusal(action, first, namespace);
              changesSchema ||= schemaActions.has(action);
            }
            return constants.SQLITE_OK;
          }),
        );
        const statements: string[] = [];
        let offset = 0;
        while ((offset = skipSqliteTrivia(script, offset)) < script.length) {
          if (script[offset] === ";") {
            offset++;
            continue;
          }
          reason = undefined;
          changesSchema = false;
          reading = true;
          const prepared = yield* Effect.try({
            catch: (cause) =>
              failure(
                `SQLite cannot read the statement: ${describeCause(cause)}`,
                excerpt(script, offset),
              ),
            try: () => mirror.prepare(script.slice(offset)),
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                reading = false;
              }),
            ),
          );
          const source = prepared.sourceSQL;
          if (!source.length || !script.startsWith(source, offset)) {
            return yield* failure(
              "SQLite did not consume the next statement",
              excerpt(script, offset),
            );
          }
          offset += source.length;
          const statement = withoutTrailingTrivia(mirror, source);
          if (reason !== undefined) {
            return yield* failure(`Refused statement: ${reason}`, statement);
          }
          if (changesSchema) {
            yield* Effect.try({
              catch: (cause) =>
                failure(`SQLite rejects the statement: ${describeCause(cause)}`, statement),
              try: () => prepared.run(),
            });
          }
          statements.push(statement);
        }
        return statements;
      }),
    (mirror) => library(() => mirror.close()),
  );
