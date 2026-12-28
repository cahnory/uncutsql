// The execution primitives that apply, rollback and replay share: one client, one transaction, the
// body of a script and the live snapshot.
import { createHash } from "node:crypto";

import { Effect } from "effect";

import type { DatabaseExternals, DatabaseSchema } from "@uncutsql/core";

import { catalogFingerprint } from "./catalog.ts";
import { openClient, parseTarget, setUpTransaction, verifyServerVersion } from "./connection.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import { query } from "./history.ts";
import type { HistorySession, HistoryState } from "./history.ts";
import { inspectDatabase, listDatabaseWide, listUserNamespaces } from "./inspect.ts";
import type { InspectOptions } from "./inspect.ts";
import { everyObject, grownObjects, heldObjects } from "./scope.ts";
import type { Scope } from "./scope.ts";
import { excerpt } from "./script.ts";
import type { Script, ScriptStatement } from "./script.ts";

export const digest = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

export const fail = (message: string) => Effect.fail(new PostgresExecutionError({ message }));

/**
 * Whether the model of the managed scope of an empty history (`public`) holds relations,
 * extensions or enums. `plpgsql`, the default entry, does not count.
 */
export const isNonempty = (model: DatabaseSchema): boolean =>
  model.tables.length > 0 ||
  (model.views?.length ?? 0) > 0 ||
  (model.extensions ?? []).some(({ name }) => name !== "plpgsql") ||
  (model.enums?.length ?? 0) > 0;

/**
 * The managed scope of a recorded state: the namespaces of its snapshot (ADR 0024 Decision 4) and
 * the database-wide objects it holds (ADR 0073 Decision 17.1), and the external publications of
 * `externals` and of its members (Decision 17.2).
 */
export const scopeOf = (
  state: Pick<HistoryState, "snapshot">,
  externals?: DatabaseExternals,
): Scope => ({
  namespaces: (state.snapshot.namespaces ?? []).map((namespace) => namespace.name),
  objects: heldObjects(state.snapshot, externals),
});

interface DatabaseError {
  readonly detail?: string;
  readonly message: string;
}

/** A server error with its DETAIL. */
export const describeServerError = (cause: unknown): string => {
  const detail = (cause as Partial<DatabaseError> | undefined)?.detail;
  return `${describeCause(cause)}${detail ? `. DETAIL: ${detail}` : ""}`;
};

/** The error of a body statement of migration `id` that the server refused. */
export type StatementFailure = (
  id: number,
  statement: ScriptStatement,
  cause: unknown,
) => PostgresExecutionError;

const executionFailure: StatementFailure = (id, statement, cause) =>
  new PostgresExecutionError({
    message: `Execute migration ${id}, statement ${statement.number} (${excerpt(statement.sql)}): ${describeServerError(cause)}`,
  });

/**
 * Executes the checked body of a script one statement at a time, in a transaction set up by
 * `setUpTransaction`. Prepared statements are removed before it; after it, its cursors and
 * settings, so that the driver reads the catalog under its own.
 */
export const executeScript = (
  session: HistorySession,
  id: number,
  script: Script,
  statementFailure: StatementFailure = executionFailure,
) =>
  Effect.gen(function* () {
    yield* query(session, "Deallocate prepared statements", "DEALLOCATE ALL");
    for (const statement of script.body) {
      yield* Effect.tryPromise({
        catch: (cause) => statementFailure(id, statement, cause),
        try: () => session.query(statement.sql),
      });
    }
    yield* query(session, "Close cursors", "CLOSE ALL");
    yield* query(session, "Reset session settings", "RESET ALL");
    yield* setUpTransaction(session);
    const [temporary] = yield* query(
      session,
      "Inspect temporary schema",
      "SELECT count(*)::integer AS count FROM pg_class WHERE relnamespace = pg_my_temp_schema()",
    );
    if (Number(temporary?.["count"]) > 0) {
      return yield* fail("Migration left temporary schema objects behind");
    }
  });

/**
 * Executes an up script and returns the scope after it: the namespaces and database-wide objects
 * of `scope` that still exist and those the script created.
 */
export const executeUp = (
  session: HistorySession,
  id: number,
  script: Script,
  scope: Scope,
  statementFailure?: StatementFailure,
) =>
  Effect.gen(function* () {
    const before = new Set(yield* listUserNamespaces(session));
    const objectsBefore = yield* listDatabaseWide(session);
    yield* executeScript(session, id, script, statementFailure);
    const after = yield* listUserNamespaces(session);
    const objectsAfter = yield* listDatabaseWide(session);
    return {
      namespaces: after.filter((name) => scope.namespaces.includes(name) || !before.has(name)),
      objects:
        scope.objects === everyObject
          ? scope.objects
          : grownObjects(scope.objects, objectsBefore, objectsAfter),
    } satisfies Scope;
  });

/** The canonical live model and the catalog fingerprint, read inside the transaction. */
export const inspect = (session: HistorySession, scope: Scope, options?: InspectOptions) =>
  Effect.gen(function* () {
    const model = yield* inspectDatabase(session, scope, options);
    const fingerprint = yield* catalogFingerprint(session, scope);
    return { fingerprint, model };
  });

/** One `pg.Client` on `target` for the duration of `use`, ended afterward. */
export const withClient = <A, E, R>(
  target: string,
  use: (session: HistorySession) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | PostgresExecutionError, R> =>
  Effect.gen(function* () {
    const parsed = yield* parseTarget(target);
    return yield* Effect.acquireUseRelease(
      Effect.tap(openClient(parsed), (client) =>
        Effect.sync(() => {
          // A terminated connection fails the pending query; the event itself is not fatal.
          client.on("error", () => undefined);
        }),
      ),
      (client) =>
        Effect.flatMap(verifyServerVersion(client, parsed), () =>
          use(client as unknown as HistorySession),
        ),
      (client) => Effect.promise(() => client.end().catch(() => undefined)),
    );
  });

/**
 * Runs `use` in a READ COMMITTED transaction with the script settings, rolled back unless `use`
 * commits it.
 */
export const inTransaction = <A, E, R>(
  session: HistorySession,
  use: (
    commit: (label: string) => Effect.Effect<void, PostgresExecutionError>,
  ) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | PostgresExecutionError, R> => {
  let open = false;
  return Effect.acquireUseRelease(
    Effect.map(
      query(session, "Begin migration transaction", "BEGIN ISOLATION LEVEL READ COMMITTED"),
      () => {
        open = true;
      },
    ),
    () =>
      Effect.flatMap(setUpTransaction(session), () =>
        use((label) =>
          Effect.map(query(session, label, "COMMIT"), () => {
            open = false;
          }),
        ),
      ),
    () =>
      open ? Effect.promise(() => session.query("ROLLBACK").catch(() => undefined)) : Effect.void,
  );
};
