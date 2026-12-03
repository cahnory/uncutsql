// @uncutsql/postgresql-driver (ADR 0004): the migration executor. `apply` and `rollback` follow
// the SQLite driver's `runMigrations` step for step; `extract` follows ADR 0031; `adopt` and
// `compact` are not exported (ADR 0004, "Execution loop and executor operations"). This entry
// point exposes no `pg` type.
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
  setUpSteps,
  setUpTransaction,
  verifyServerVersion,
  withMigrationLock,
} from "./connection.ts";
import { describeDifferences } from "./differences.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import { checkExtensions } from "./extensions.ts";
import { checkExternals } from "./externals.ts";
import { extractSchema } from "./extract.ts";
import {
  deleteProgress,
  forgetMigration,
  query,
  readHistory,
  readProgress,
  recordMigration,
  recordProgressError,
  startProgress,
  updateProgress,
} from "./history.ts";
import type { History, HistorySession, HistoryState, Progress } from "./history.ts";
import { inspectDatabase, listUserNamespaces, readInvalidIndexes } from "./inspect.ts";
import type { InspectOptions } from "./inspect.ts";
import { differsMessage, exemptIndexes, resumption } from "./progress.ts";
import type { ObjectName, ProgressState } from "./progress.ts";
import { excerpt, parseScript } from "./script.ts";
import type { Script, ScriptStep } from "./script.ts";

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
const scopeOf = (state: Pick<HistoryState, "snapshot">): readonly string[] =>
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
        ? `\nThe server changed from server_version_num ${expected.serverVersionNum} to ${current}: a server upgrade can change deparsed catalog text without a schema change`
        : "";
    const described = describeDifferences(expected.fingerprint, actual);
    // An empty entry that an older history row lacks differs without naming any object.
    const lines = described.length
      ? described
      : changed.map((name) => `unrecorded catalog entry ${name}`);
    return yield* fail(
      `Database catalog differs from ${label}:${lines.map((line) => `\n  ${line}`).join("")}${upgrade}`,
    );
  });

interface DatabaseError {
  readonly detail?: string;
  readonly message: string;
}

/** A server error with its DETAIL. */
const describeServerError = (cause: unknown): string => {
  const detail = (cause as Partial<DatabaseError> | undefined)?.detail;
  return `${describeCause(cause)}${detail ? `. DETAIL: ${detail}` : ""}`;
};

/** Executes the checked body of a script one statement at a time. */
const executeScript = (session: HistorySession, id: number, script: Script) =>
  Effect.gen(function* () {
    for (const statement of script.body) {
      yield* Effect.tryPromise({
        catch: (cause) =>
          new PostgresExecutionError({
            message: `Execute migration ${id}, statement ${statement.number} (${excerpt(statement.sql)}): ${describeServerError(cause)}`,
          }),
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
const inspect = (session: HistorySession, scope: readonly string[], options?: InspectOptions) =>
  Effect.gen(function* () {
    const model = yield* inspectDatabase(session, scope, options);
    const fingerprint = yield* catalogFingerprint(session, scope);
    return { fingerprint, model };
  });

/** The state recorded in history and progress rows, as a progress state. */
const stateOf = ({
  fingerprint,
  model,
}: {
  fingerprint: CatalogFingerprint;
  model: DatabaseSchema;
}) => ({ fingerprint, snapshot: model }) satisfies ProgressState;

/**
 * Executes an up script and returns the scope after it: the namespaces of `scope` that still
 * exist and those the script created.
 */
const executeUp = (session: HistorySession, id: number, script: Script, scope: readonly string[]) =>
  Effect.gen(function* () {
    const before = new Set(yield* listUserNamespaces(session));
    yield* executeScript(session, id, script);
    const after = yield* listUserNamespaces(session);
    return after.filter((name) => scope.includes(name) || !before.has(name));
  });

/** The statement numbers of a progress row: the last committed one and the script's count. */
const spanOf = (script: Script, done: number) => ({
  committed: script.commit + done,
  total: script.steps.at(-1)?.number ?? script.commit,
});

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const indexName = ({ name, schema }: ObjectName) => `${schema}.${name}`;

/** `DROP INDEX CONCURRENTLY` of `index`, outside any transaction. */
const dropConcurrently = (session: HistorySession, index: ObjectName) =>
  Effect.tryPromise({
    catch: (cause) => cause,
    try: () =>
      session.query(
        `DROP INDEX CONCURRENTLY ${quoteIdent(index.schema)}.${quoteIdent(index.name)}`,
      ),
  });

/** Whether `index` exists and is invalid. */
const isInvalidIndex = (session: HistorySession, index: ObjectName) =>
  Effect.map(
    query(
      session,
      "Inspect the failed index",
      `SELECT NOT (x.indisvalid AND x.indisready AND x.indislive) AS invalid
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_namespace n ON n.oid = i.relnamespace
      WHERE n.nspname = $1 AND i.relname = $2`,
      [index.schema, index.name],
    ),
    ([row]) => row?.["invalid"] === true,
  );

/** "Migration 3 is partly applied (statements 1–6 of 8)" and its rollback counterpart. */
const describeProgress = (progress: Progress, migrations: readonly MigrationSource[]) =>
  Effect.gen(function* () {
    const file = migrations.find(
      (migration) => migration.id === progress.id && migration.sha256 === progress.sha256,
    );
    const sql =
      progress.direction === "up"
        ? file?.sql
        : file?.down && "sql" in file.down
          ? file.down.sql
          : undefined;
    const script = sql === undefined ? undefined : yield* Effect.option(parseScript(sql));
    const { id, stepsDone: done, stepsTotal } = progress;
    if (script === undefined || script._tag === "None") {
      return progress.direction === "up"
        ? `Migration ${id} is partly applied (its transaction and ${done} of ${stepsTotal} statements after COMMIT)`
        : `The rollback of migration ${id} stopped after its transaction and ${done} of ${stepsTotal} statements after COMMIT`;
    }
    const { committed, total } = spanOf(script.value, done);
    return progress.direction === "up"
      ? `Migration ${id} is partly applied (statements 1–${committed} of ${total})`
      : `The rollback of migration ${id} stopped at statement ${Math.min(committed + 1, total)} of ${total}`;
  });

/** The message with the run's earlier committed migrations appended, as a sentence. */
const withCommitted = (message: string, appliedIds: readonly number[]): string => {
  if (!appliedIds.length) {
    return message;
  }
  const ids =
    appliedIds.length === 1
      ? `Migration ${appliedIds[0]} was`
      : `Migrations ${appliedIds.join(", ")} were`;
  return `${message} ${ids} committed before this failure.`;
};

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
      (error) =>
        new PostgresExecutionError({
          message: redactMessage(error.message, target),
        }),
    ),
  );

/**
 * ADR 0031: the schema of the managed namespaces as the parts of the output layout, with the
 * objects left out. Reads in one repeatable-read, read-only transaction, without the migration
 * lock.
 */
export const extract: NonNullable<MigrationExecutor<PostgresExecutionError>["extract"]> = (
  target,
  options,
) =>
  withClient(target, (session) =>
    Effect.acquireUseRelease(
      query(session, "Begin extract read", "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"),
      () => Effect.flatMap(setUpTransaction(session), () => extractSchema(session, options)),
      // Nothing was written.
      () => Effect.promise(() => session.query("ROLLBACK").catch(() => undefined)),
    ),
  ).pipe(
    Effect.mapError(
      (error) => new PostgresExecutionError({ message: redactMessage(error.message, target) }),
    ),
  );

/**
 * Runs `use` in a READ COMMITTED transaction with the script settings, rolled back unless `use`
 * commits it.
 */
const inTransaction = <A, E, R>(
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

/** The outcome of a run's first transaction for one file. */
type Pending =
  | {
      readonly id: number;
      readonly kind: "done";
      readonly rolledBackId?: number;
    }
  | { readonly id: number; readonly kind: "applied" }
  | {
      /** The invalid index left by step `from + 1`, dropped before it runs again. */
      readonly dropInvalid?: ObjectName;
      readonly from: number;
      readonly history: History;
      readonly kind: "steps";
      readonly next: MigrationSource;
      /** The state at the commit of the migration's transaction. */
      readonly recorded: ProgressState;
      readonly scope: readonly string[];
      readonly script: Script;
    };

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
        `This executor reserves names starting with ${reservedPrefix}, including __uncutsql_migrations and __uncutsql_progress`,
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
    const verb = down ? "down" : "apply";
    const subject = (id: number) => (down ? `The rollback of migration ${id}` : `Migration ${id}`);

    /** The checked script the run executes for `next`. */
    const scriptOf = (next: MigrationSource) =>
      Effect.gen(function* () {
        if (!down) {
          return yield* parseScript(next.sql);
        }
        if (!next.down || !("sql" in next.down)) {
          return yield* fail(
            `Cannot roll back migration ${next.id}. ${next.down?.reason ?? "No down SQL is available."}`,
          );
        }
        return yield* parseScript(next.down.sql);
      });

    /**
     * ADR 0030 Decision 5, resumption step 1: an unfinished migration is completed in its own
     * direction, from the next file of the run, with the same checksum.
     */
    const checkProgress = (
      progress: Progress,
      history: History,
      next: MigrationSource | undefined,
    ) =>
      Effect.gen(function* () {
        const described = yield* describeProgress(progress, migrations);
        const expected = progress.direction === "down" ? history.lastId : history.lastId + 1;
        if (progress.direction !== direction) {
          return yield* fail(
            progress.direction === "down"
              ? `${described}; run down again to complete it`
              : `${described}; run apply to complete it before rolling back`,
          );
        }
        if (progress.id !== expected) {
          return yield* fail(
            `${described}, but the applied history ends at migration ${history.lastId}; restore the database from a backup`,
          );
        }
        if (next?.id !== progress.id) {
          return yield* fail(`${described}; supply its file to ${verb} to complete it`);
        }
        if (next.sha256 !== progress.sha256) {
          return yield* fail(
            `${described} from a different file; restore the file with checksum ${progress.sha256}`,
          );
        }
        return next;
      });

    /** The failure of step `k` (from 0): its message, the cleanup of its invalid index. */
    const stepFailure = (session: HistorySession, id: number, script: Script, k: number) =>
      Effect.fnUntraced(function* (cause: unknown) {
        const step = script.steps[k]!;
        const { total } = spanOf(script, k);
        const transaction = `Its transaction (statements 1–${script.commit})`;
        const committed =
          k === 0
            ? `${transaction} is committed`
            : `${transaction} and ${k === 1 ? `statement ${script.commit + 1}` : `statements ${script.commit + 1}–${script.commit + k}`} are committed`;
        const head = `${subject(id)} stopped at statement ${step.number} of ${total} (${excerpt(step.sql)}): ${describeServerError(cause).replace(/\.$/, "")}. ${committed}.`;
        const remedy = `Run ${verb} again to resume at statement ${step.number}.`;
        // Recorded first, in case the cleanup outlives the client.
        yield* Effect.ignore(recordProgressError(session, id, `${head} ${remedy}`));
        let cleanup = "";
        if (step.target.kind === "create") {
          const index = step.target.index;
          if (yield* Effect.orElseSucceed(isInvalidIndex(session, index), () => false)) {
            const dropped = yield* Effect.match(dropConcurrently(session, index), {
              onFailure: () => false,
              onSuccess: () => true,
            });
            cleanup = dropped
              ? ` The invalid index ${indexName(index)} was dropped.`
              : ` The invalid index ${indexName(index)} remains; the next ${verb} drops it.`;
          }
        }
        const message = `${head}${cleanup} ${remedy}`;
        yield* Effect.ignore(recordProgressError(session, id, message));
        return yield* Effect.fail(
          new PostgresExecutionError({
            message,
            migrationId: id,
            statementCount: total,
            statementNumber: step.number,
          }),
        );
      });

    return yield* withLockedClient(target, (session) =>
      Effect.gen(function* () {
        let stepSettings = false;
        while (true) {
          currentId = undefined;
          const first: Pending = yield* inTransaction(session, (commit) =>
            Effect.gen(function* () {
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
              const progress = yield* readProgress(session);
              if (progress !== undefined) {
                const next = yield* checkProgress(
                  progress,
                  history,
                  nextMigration(run, migrations, history.lastId),
                );
                currentId = next.id;
                const script = yield* scriptOf(next);
                const done = progress.stepsDone;
                if (script.steps.length !== progress.stepsTotal) {
                  return yield* fail("Unrecognized migration-progress row");
                }
                const targets = script.steps.map((step) => step.target);
                // The live state is compared with the progress row, not the tip.
                const scope = scopeOf(progress.state);
                const invalid = yield* readInvalidIndexes(session, scope);
                const actual = yield* inspect(session, scope, {
                  exemptInvalidIndexes: exemptIndexes(targets, done),
                });
                if (!down) {
                  yield* checkExtensions(session, desired);
                  yield* checkExternals(session, desired);
                }
                const decision = resumption(
                  progress.state,
                  stateOf(actual),
                  targets,
                  done,
                  invalid,
                );
                if (decision.kind === "differs") {
                  return yield* fail(
                    differsMessage(next.id, spanOf(script, done), decision.entries, down),
                  );
                }
                if (decision.from > done) {
                  // Step `done + 1` took effect; only its progress update was lost.
                  yield* updateProgress(session, next.id, decision.from);
                }
                yield* commit("Commit migration progress check");
                return {
                  ...(decision.dropInvalid === undefined
                    ? {}
                    : { dropInvalid: decision.dropInvalid }),
                  from: decision.from,
                  history,
                  kind: "steps",
                  next,
                  recorded: progress.state,
                  scope,
                  script,
                } as const;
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
                return { id: history.lastId, kind: "done" } as const;
              }
              currentId = next.id;
              const script = yield* scriptOf(next);
              const stepsTotal = script.steps.length;
              if (down) {
                yield* executeScript(session, next.id, script);
                const updated = yield* inspect(session, scopeOf(history.previous));
                if (stepsTotal) {
                  // ADR 0030 Decision 5: the result is verified once the steps have run.
                  yield* startProgress(session, next, "down", stepsTotal, stateOf(updated));
                  yield* commit("Commit migration transaction");
                  return {
                    from: 0,
                    history,
                    kind: "steps",
                    next,
                    recorded: stateOf(updated),
                    scope: scopeOf(history.previous),
                    script,
                  } as const;
                }
                yield* verifySchema(updated.model, history.previous.snapshot, "applied");
                yield* verifyFingerprint(
                  session,
                  updated.fingerprint,
                  history.previous,
                  `migration ${next.id - 1}`,
                );
                yield* forgetMigration(session, next.id);
                yield* commit("Commit rolled back migration");
                return {
                  id: next.id - 1,
                  kind: "done",
                  rolledBackId: next.id,
                } as const;
              }
              const after = yield* executeUp(session, next.id, script, scope);
              const updated = yield* inspect(session, after);
              if (stepsTotal) {
                yield* startProgress(session, next, "up", stepsTotal, stateOf(updated));
                yield* commit("Commit migration transaction");
                return {
                  from: 0,
                  history,
                  kind: "steps",
                  next,
                  recorded: stateOf(updated),
                  scope: after,
                  script,
                } as const;
              }
              if (next.id === lastId) {
                yield* verifyDesired(updated.model);
              }
              yield* recordMigration(session, next, updated.model, updated.fingerprint);
              yield* commit("Commit applied migration");
              appliedIds.push(next.id);
              return { id: next.id, kind: "applied" } as const;
            }),
          );
          if (first.kind === "done") {
            return {
              appliedIds,
              lastAppliedId: first.id,
              ...(first.rolledBackId === undefined ? {} : { rolledBackId: first.rolledBackId }),
            };
          }
          if (first.kind === "applied") {
            continue;
          }
          // ADR 0030 Decision 5: the steps, each a single query outside any transaction.
          const { history, next, script } = first;
          const { id } = next;
          if (!stepSettings) {
            yield* setUpSteps(session);
            stepSettings = true;
          }
          if (first.dropInvalid !== undefined) {
            const index = first.dropInvalid;
            yield* dropConcurrently(session, index).pipe(
              Effect.catch(
                Effect.fnUntraced(function* (cause: unknown) {
                  const { number } = script.steps[first.from]!;
                  const message = `${subject(id)} stopped at statement ${number} of ${spanOf(script, 0).total}, and its invalid index ${indexName(index)} could not be dropped: ${describeServerError(cause).replace(/\.$/, "")}. Run ${verb} again to resume at statement ${number}.`;
                  yield* Effect.ignore(recordProgressError(session, id, message));
                  return yield* fail(message);
                }),
              ),
            );
          }
          for (const [k, step] of script.steps.entries()) {
            if (k < first.from) {
              continue;
            }
            yield* Effect.tryPromise({
              catch: (cause) => cause,
              try: () => session.query(step.sql),
            }).pipe(Effect.catch(stepFailure(session, id, script, k)));
            yield* updateProgress(session, id, k + 1);
          }
          // Completion: the history row is written only once the result is verified; a failure
          // here leaves the progress row at the last step with the error.
          yield* inTransaction(session, (commit) =>
            Effect.gen(function* () {
              const live = yield* inspect(session, first.scope);
              const targets = script.steps.map((step: ScriptStep) => step.target);
              const decision = resumption(
                first.recorded,
                stateOf(live),
                targets,
                targets.length,
                [],
              );
              if (decision.kind === "differs") {
                return yield* fail(
                  differsMessage(id, spanOf(script, targets.length), decision.entries, down),
                );
              }
              if (down) {
                yield* verifySchema(live.model, history.previous.snapshot, "applied");
                yield* verifyFingerprint(
                  session,
                  live.fingerprint,
                  history.previous,
                  `migration ${id - 1}`,
                );
                yield* forgetMigration(session, id);
              } else {
                if (id === lastId) {
                  yield* verifyDesired(live.model);
                }
                yield* recordMigration(session, next, live.model, live.fingerprint);
              }
              yield* deleteProgress(session, id);
              yield* commit("Commit completed migration");
            }),
          ).pipe(
            Effect.tapError((error) =>
              Effect.ignore(recordProgressError(session, id, error.message)),
            ),
          );
          if (down) {
            return { appliedIds, lastAppliedId: id - 1, rolledBackId: id };
          }
          appliedIds.push(id);
        }
      }),
    ).pipe(
      Effect.mapError((error) => {
        const step = error instanceof PostgresExecutionError && error.statementNumber !== undefined;
        const message = step
          ? withCommitted(error.message, appliedIds)
          : `${error.message}${appliedIds.length ? `; migrations ${appliedIds.join(", ")} were committed before this failure` : ""}`;
        return new PostgresExecutionError({
          message: redactMessage(message, target),
          ...(currentId === undefined ? {} : { migrationId: currentId }),
          appliedIds: [...appliedIds],
          ...(step
            ? {
                statementCount: (error as PostgresExecutionError).statementCount!,
                statementNumber: (error as PostgresExecutionError).statementNumber!,
              }
            : {}),
        });
      }),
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
  extract,
  rollback: rollbackMigration,
};
