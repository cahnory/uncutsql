// @uncutsql/postgresql-driver (ADR 0004): the migration executor. `apply` and `rollback` follow
// the SQLite driver's `runMigrations` step for step; `adopt`, `compact` and `extract` are not
// exported (ADR 0004, "Execution loop and executor operations"). This entry point exposes no `pg`
// type.
import { createHash } from "node:crypto";

import { Effect } from "effect";

import { continuesRun, migrationRun, nextMigration } from "@uncutsql/core";
import type {
  DatabaseSchema,
  ExecutionResult,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { canonicalDatabaseSchema } from "@uncutsql/postgresql";

import { catalogFingerprint } from "./catalog.ts";
import type { CatalogFingerprint } from "./catalog.ts";
import {
  openClient,
  parseTarget,
  redactMessage,
  setUpTransaction,
  verifyServerVersion,
  withMigrationLock,
} from "./connection.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import { checkExtensions } from "./extensions.ts";
import { checkExternals } from "./externals.ts";
import { forgetMigration, query, readHistory, recordMigration } from "./history.ts";
import type { HistorySession, HistoryState } from "./history.ts";
import { inspectDatabase, listUserNamespaces } from "./inspect.ts";
import { excerpt, parseScript } from "./script.ts";

export { PostgresExecutionError } from "./error.ts";
export {
  checkServerVersion,
  parseTarget,
  redactMessage,
  redactTarget,
  setUpTransaction,
  transactionSettings,
  verifyServerVersion,
} from "./connection.ts";
export type { PostgresSession, PostgresTarget } from "./connection.ts";
export { catalogFingerprint } from "./catalog.ts";
export type { CatalogFingerprint, CatalogValue } from "./catalog.ts";
export { inspectDatabase } from "./inspect.ts";
export { scriptBody, splitScript } from "./script.ts";
export type { ScriptStatement } from "./script.ts";

const reservedPrefix = "__uncutsql_";

const digest = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

const fail = (message: string) => Effect.fail(new PostgresExecutionError({ message }));

const reservedNames = (model: DatabaseSchema): boolean =>
  [
    ...(model.namespaces ?? []).map((namespace) => namespace.name),
    ...model.tables.flatMap((table) => [
      table.name,
      ...(table.indexes ?? []).map((index) => index.name),
    ]),
    ...(model.views ?? []).map((view) => view.name),
  ].some((name) => name.startsWith(reservedPrefix));

/**
 * Whether the model of the managed scope of an empty history (`public`) holds relations,
 * extensions or enums.
 */
const isNonempty = (model: DatabaseSchema): boolean =>
  model.tables.length > 0 ||
  (model.views?.length ?? 0) > 0 ||
  (model.extensions?.length ?? 0) > 0 ||
  (model.enums?.length ?? 0) > 0;

/**
 * `actual` without the live version of the extensions that `desired` does not pin (ADR 0026
 * Decision 6). Snapshots keep it, so tip verification still compares versions.
 */
const withoutUnpinnedVersions = (
  actual: DatabaseSchema,
  desired: DatabaseSchema,
): DatabaseSchema => {
  if (actual.extensions === undefined) {
    return actual;
  }
  const pinned = new Set(
    desired.extensions?.flatMap(({ name, version }) => (version === undefined ? [] : [name])),
  );
  return {
    ...actual,
    extensions: actual.extensions.map(({ version, ...extension }) =>
      version !== undefined && pinned.has(extension.name) ? { ...extension, version } : extension,
    ),
  };
};

/** The managed scope of a recorded state: the namespaces of its snapshot (ADR 0024 Decision 4). */
const scopeOf = (state: HistoryState): readonly string[] =>
  (state.snapshot.namespaces ?? []).map((namespace) => namespace.name);

/** The entries of two fingerprints that differ, in their declared order. */
const changedEntries = (actual: CatalogFingerprint, expected: CatalogFingerprint) =>
  (Object.keys(actual) as (keyof CatalogFingerprint)[]).filter(
    (key) => JSON.stringify(actual[key]) !== JSON.stringify(expected[key]),
  );

/** Exact fingerprint equality with a recorded state (ADR 0004, "Verification per stage"). */
const verifyFingerprint = (
  session: HistorySession,
  actual: CatalogFingerprint,
  expected: HistoryState,
  label: string,
) =>
  Effect.gen(function* () {
    const changed = changedEntries(actual, expected.fingerprint);
    if (!changed.length) {
      return;
    }
    const [row] = yield* query(
      session,
      "Read server_version_num",
      "SELECT current_setting('server_version_num')::integer AS version",
    );
    const current = Number(row?.["version"]);
    const upgrade =
      expected.serverVersionNum !== undefined && expected.serverVersionNum !== current
        ? `. The server changed from server_version_num ${expected.serverVersionNum} to ${current}: a server upgrade can change deparsed catalog text without a schema change`
        : "";
    return yield* fail(`Database catalog differs from ${label}: ${changed.join(", ")}${upgrade}`);
  });

interface DatabaseError {
  readonly detail?: string;
  readonly message: string;
}

/** Executes the checked body of a script one statement at a time. */
const executeScript = (session: HistorySession, id: number, sql: string) =>
  Effect.gen(function* () {
    const { body, steps } = yield* parseScript(sql);
    if (steps.length) {
      return yield* fail(
        `Cannot execute migration ${id}: statements after COMMIT are not supported yet`,
      );
    }
    for (const statement of body) {
      yield* Effect.tryPromise({
        catch: (cause) => {
          const detail = (cause as Partial<DatabaseError> | undefined)?.detail;
          return new PostgresExecutionError({
            message: `Execute migration ${id}, statement ${statement.number} (${excerpt(statement.sql)}): ${describeCause(cause)}${detail ? `. DETAIL: ${detail}` : ""}`,
          });
        },
        try: () => session.query(statement.sql),
      });
    }
    const [temporary] = yield* query(
      session,
      "Inspect temporary schema",
      "SELECT count(*)::integer AS count FROM pg_class WHERE relnamespace = pg_my_temp_schema()",
    );
    if (Number(temporary?.["count"]) > 0) {
      return yield* fail("Migration left temporary schema objects behind");
    }
  });

/** The canonical live model and the catalog fingerprint, read inside the transaction. */
const inspect = (session: HistorySession, scope: readonly string[]) =>
  Effect.gen(function* () {
    const model = yield* inspectDatabase(session, scope);
    const fingerprint = yield* catalogFingerprint(session, scope);
    return { fingerprint, model };
  });

/**
 * Executes an up script and returns the scope after it: the namespaces of `scope` that still
 * exist and those the script created.
 */
const executeUp = (session: HistorySession, id: number, sql: string, scope: readonly string[]) =>
  Effect.gen(function* () {
    const before = new Set(yield* listUserNamespaces(session));
    yield* executeScript(session, id, sql);
    const after = yield* listUserNamespaces(session);
    return after.filter((name) => scope.includes(name) || !before.has(name));
  });

/** One `pg.Client` on `target` for the duration of `use`, ended afterward. */
const withClient = <A, E, R>(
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

/** {@link withClient} under the migration lock, held over all the transactions of a run. */
const withLockedClient = <A, E, R>(
  target: string,
  use: (session: HistorySession) => Effect.Effect<A, E, R>,
) => withClient(target, (session) => withMigrationLock(session, use(session)));

const checkpoint: MigrationExecutor<PostgresExecutionError>["checkpoint"] = (target) =>
  withClient(target, (session) => {
    let open = false;
    return Effect.acquireUseRelease(
      Effect.map(
        query(session, "Begin checkpoint read", "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY"),
        () => {
          open = true;
        },
      ),
      () =>
        Effect.gen(function* () {
          const history = yield* readHistory(session, false, false);
          yield* query(session, "Commit checkpoint read", "COMMIT");
          open = false;
          return { id: history.lastId, sha256: history.sha256 };
        }),
      () =>
        open ? Effect.promise(() => session.query("ROLLBACK").catch(() => undefined)) : Effect.void,
    );
  }).pipe(
    Effect.mapError(
      (error) => new PostgresExecutionError({ message: redactMessage(error.message, target) }),
    ),
  );

const runMigrations = <V extends Error, RV>(
  direction: "up" | "down",
  target: string,
  migrations: readonly MigrationSource[],
  desired: DatabaseSchema,
  verifySchema: (
    actual: DatabaseSchema,
    expected: DatabaseSchema,
    stage: "applied" | "desired",
  ) => Effect.Effect<void, V, RV>,
  start?: MigrationCheckpoint,
): Effect.Effect<ExecutionResult, PostgresExecutionError | V, RV> =>
  Effect.gen(function* () {
    if (reservedNames(desired)) {
      return yield* fail(
        `This executor reserves names starting with ${reservedPrefix}, including __uncutsql_migrations`,
      );
    }
    const down = direction === "down";
    const run = migrationRun(direction, migrations, start, digest);
    if (!run) {
      return yield* fail("Invalid migration IDs, SQL or checksums");
    }
    const { lastId } = run;
    // Lazily canonicalized: only verification against `desired` needs it.
    let canonicalDesired: DatabaseSchema | undefined;
    const verifyDesired = (actual: DatabaseSchema) =>
      Effect.gen(function* () {
        canonicalDesired ??= yield* canonicalDatabaseSchema(desired).pipe(
          Effect.mapError(
            (error) =>
              new PostgresExecutionError({ message: `Invalid desired model: ${error.message}` }),
          ),
        );
        yield* verifySchema(
          withoutUnpinnedVersions(actual, canonicalDesired),
          canonicalDesired,
          "desired",
        );
      });
    const appliedIds: number[] = [];
    let currentId: number | undefined;
    return yield* withLockedClient(target, (session) =>
      Effect.gen(function* () {
        while (true) {
          currentId = undefined;
          let open = false;
          const commit = (label: string) =>
            Effect.map(query(session, label, "COMMIT"), () => {
              open = false;
            });
          const result = yield* Effect.acquireUseRelease(
            Effect.map(
              query(session, "Begin migration transaction", "BEGIN ISOLATION LEVEL READ COMMITTED"),
              () => {
                open = true;
              },
            ),
            () =>
              Effect.gen(function* () {
                yield* setUpTransaction(session);
                const history = yield* readHistory(session, down, true);
                if (
                  !continuesRun(run, migrations, start, {
                    id: history.lastId,
                    sha256: history.sha256,
                  })
                ) {
                  return yield* fail(
                    "Database checkpoint is not a matching prefix of the supplied migrations",
                  );
                }
                const scope = scopeOf(history.tip);
                const actual = yield* inspect(session, scope);
                if (history.lastId === 0 && isNonempty(actual.model)) {
                  return yield* fail(
                    "Refusing to apply to a nonempty database without migration history; apply to an empty database (adopt is not available for PostgreSQL yet)",
                  );
                }
                yield* verifySchema(actual.model, history.tip.snapshot, "applied");
                yield* verifyFingerprint(
                  session,
                  actual.fingerprint,
                  history.tip,
                  "the last applied migration",
                );
                // ADR 0026 Decision 7 and ADR 0024 Decision 5: every up transaction, including one
                // with nothing pending.
                if (!down) {
                  yield* checkExtensions(session, desired);
                  yield* checkExternals(session, desired);
                }
                const next = nextMigration(run, migrations, history.lastId);
                if (!next) {
                  if (!down) {
                    yield* verifyDesired(actual.model);
                  }
                  yield* commit("Commit history verification");
                  return { done: true, id: history.lastId };
                }
                currentId = next.id;
                let sql = next.sql;
                if (down) {
                  if (!next.down || !("sql" in next.down)) {
                    return yield* fail(
                      `Cannot roll back migration ${next.id}. ${next.down?.reason ?? "No down SQL is available."}`,
                    );
                  }
                  sql = next.down.sql;
                }
                if (down) {
                  yield* executeScript(session, next.id, sql);
                  const updated = yield* inspect(session, scopeOf(history.previous));
                  yield* verifySchema(updated.model, history.previous.snapshot, "applied");
                  yield* verifyFingerprint(
                    session,
                    updated.fingerprint,
                    history.previous,
                    `migration ${next.id - 1}`,
                  );
                  yield* forgetMigration(session, next.id);
                  yield* commit("Commit rolled back migration");
                  return { done: true, id: next.id - 1, rolledBackId: next.id };
                }
                const updated = yield* inspect(
                  session,
                  yield* executeUp(session, next.id, sql, scope),
                );
                if (next.id === lastId) {
                  yield* verifyDesired(updated.model);
                }
                yield* recordMigration(session, next, updated.model, updated.fingerprint);
                yield* commit("Commit applied migration");
                appliedIds.push(next.id);
                return { done: false, id: next.id };
              }),
            () =>
              open
                ? Effect.promise(() => session.query("ROLLBACK").catch(() => undefined))
                : Effect.void,
          );
          if (result.done) {
            return {
              appliedIds,
              lastAppliedId: result.id,
              ...(result.rolledBackId === undefined ? {} : { rolledBackId: result.rolledBackId }),
            };
          }
        }
      }),
    ).pipe(
      Effect.mapError(
        (error) =>
          new PostgresExecutionError({
            message: redactMessage(
              `${error.message}${appliedIds.length ? `; migrations ${appliedIds.join(", ")} were committed before this failure` : ""}`,
              target,
            ),
            ...(currentId === undefined ? {} : { migrationId: currentId }),
            appliedIds: [...appliedIds],
          }),
      ),
    );
  });

export const applyMigrations: MigrationExecutor<PostgresExecutionError>["apply"] = (...args) =>
  runMigrations("up", ...args);

export const rollbackMigration: MigrationExecutor<PostgresExecutionError>["apply"] = (...args) =>
  runMigrations("down", ...args);

export const executor: MigrationExecutor<PostgresExecutionError> = {
  apply: applyMigrations,
  checkpoint,
  dialect: "postgresql",
  rollback: rollbackMigration,
};
