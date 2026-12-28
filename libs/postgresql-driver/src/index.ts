// @uncutsql/postgresql-driver (ADR 0004): the migration executor. `apply` and `rollback` follow
// the SQLite driver's `runMigrations` step for step; `extract` follows ADR 0031, `adopt` ADR 0032
// and `compact` ADR 0033. This entry point exposes no `pg` type.
import { Effect } from "effect";

import {
  continuesRun,
  formatExtractOmissions,
  functionKey,
  migrationRun,
  nextMigration,
} from "@uncutsql/core";
import type {
  DatabaseSchema,
  ExecutionOptions,
  ExecutionResult,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";
import { canonicalDatabaseSchema } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "./catalog.ts";
import { checkClusterStatements, readData, renderBaseline, restoreDifferences } from "./compact.ts";
import type { ReplayedState } from "./compact.ts";
import {
  redactMessage,
  setUpSteps,
  setUpTransaction,
  verifyReplicationRole,
  withMigrationLock,
} from "./connection.ts";
import type { MigrationLockWait } from "./connection.ts";
import { describeDifferences } from "./differences.ts";
import { PostgresExecutionError } from "./error.ts";
import {
  describeServerError,
  executeScript,
  executeUp,
  fail,
  inspect,
  inTransaction,
  isNonempty,
  scopeOf,
  withClient,
} from "./execution.ts";
import { checkExtensions } from "./extensions.ts";
import {
  checkDownExternals,
  checkExternals,
  checkPendingExternals,
  downExternals,
} from "./externals.ts";
import { extractSchema } from "./extract.ts";
import {
  checkUntracked,
  deleteProgress,
  emptySchema,
  forgetMigration,
  query,
  readHistory,
  readProgress,
  readServerVersionNum,
  recordMigration,
  recordProgressError,
  startProgress,
  updateProgress,
} from "./history.ts";
import type { History, HistorySession, HistoryState, Progress } from "./history.ts";
import {
  inspectRefusals,
  quoteIdent,
  readInvalidIndexes,
  readInvalidIndexesOn,
} from "./inspect.ts";
import { omissionOfRefusal } from "./omissions.ts";
import {
  differsMessage,
  exemptIndexes,
  exemptPendingDetaches,
  leftoverRelations,
  leftoversOf,
  resumption,
  withoutOption,
} from "./progress.ts";
import type { DetachState, ObjectName, ProgressState, StepTarget } from "./progress.ts";
import { checkPrefix, redacted, replay, replayScripts, withReplayDatabase } from "./replay.ts";
import type { ReplayScript } from "./replay.ts";
import { heldObjects, withHeldLists } from "./scope.ts";
import type { Scope } from "./scope.ts";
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
export type { InspectOptions } from "./inspect.ts";
export type { HeldObjects, Scope } from "./scope.ts";
export { scriptBody, splitScript } from "./script.ts";
export type { ScriptStatement } from "./script.ts";

const reservedPrefix = "__uncutsql_";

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

/**
 * `actual` with each live `SET name` that `desired` writes `FROM CURRENT` shown as `FROM CURRENT`.
 * PostgreSQL stores the session's value in `proconfig` when the statement
 * runs, so the live value is a string that the desired model cannot state. Only a setting that
 * `desired` writes exactly as `{ fromCurrent: true }` changes; every other value stays as read.
 */
const withFromCurrentSettings = (
  actual: DatabaseSchema,
  desired: DatabaseSchema,
): DatabaseSchema => {
  const fromCurrent = new Map<string, ReadonlySet<string>>();
  for (const fn of desired.functions ?? []) {
    const set = fn.definition["set"];
    if (!isRecord(set)) {
      continue;
    }
    const names = Object.entries(set).flatMap(([name, value]) =>
      isRecord(value) && Object.keys(value).length === 1 && value["fromCurrent"] === true
        ? [name]
        : [],
    );
    if (names.length) {
      fromCurrent.set(functionKey(fn), new Set(names));
    }
  }
  if (!fromCurrent.size || actual.functions === undefined) {
    return actual;
  }
  return {
    ...actual,
    functions: actual.functions.map((fn) => {
      const names = fromCurrent.get(functionKey(fn));
      const set = fn.definition["set"];
      if (names === undefined || !isRecord(set)) {
        return fn;
      }
      const overrides = Object.fromEntries(
        Object.keys(set)
          .filter((name) => names.has(name))
          .map((name) => [name, { fromCurrent: true }]),
      );
      return { ...fn, definition: { ...fn.definition, set: { ...set, ...overrides } } };
    }),
  };
};

/**
 * The indented object lines of the differences between the live fingerprint and an expected one;
 * none when they are exactly equal.
 */
const differenceLines = (actual: CatalogFingerprint, expected: CatalogFingerprint): string => {
  const changed = (Object.keys(actual) as (keyof CatalogFingerprint)[]).filter(
    (key) => JSON.stringify(actual[key]) !== JSON.stringify(expected[key]),
  );
  if (!changed.length) {
    return "";
  }
  const described = describeDifferences(expected, actual);
  // An empty entry that an older history row lacks differs without naming any object.
  const lines = described.length
    ? described
    : changed.map((name) => `unrecorded catalog entry ${name}`);
  return lines.map((line) => `\n  ${line}`).join("");
};

/**
 * The canonical form of the model that apply and adopt verify against. A table's `CLUSTER ON` is
 * dropped: replay records it, but inspection does not read a table's clustering index, so it would
 * always differ. A materialized view keeps its option, which inspection reads.
 */
const canonicalizeDesired = (desired: DatabaseSchema) =>
  canonicalDatabaseSchema(desired).pipe(
    Effect.map((canonical) => ({
      ...canonical,
      tables: canonical.tables.map((table) => {
        const kept = withoutOption(table, "postgresql:clusterOn");
        // A canonical table always has its options, empty or not, as inspection gives them.
        return { ...kept, options: kept.options ?? {} };
      }),
    })),
    Effect.mapError(
      (error) => new PostgresExecutionError({ message: `Invalid desired model: ${error.message}` }),
    ),
  );

/** Exact fingerprint equality with a recorded state (ADR 0004, "Verification per stage"). */
const verifyFingerprint = (
  session: HistorySession,
  actual: CatalogFingerprint,
  expected: HistoryState,
  label: string,
) =>
  Effect.gen(function* () {
    const lines = differenceLines(actual, expected.fingerprint);
    if (!lines) {
      return;
    }
    const current = yield* readServerVersionNum(session);
    const upgrade =
      expected.serverVersionNum !== undefined && expected.serverVersionNum !== current
        ? `\nThe server changed from server_version_num ${expected.serverVersionNum} to ${current}: a server upgrade can change deparsed catalog text without a schema change`
        : "";
    return yield* fail(`Database catalog differs from ${label}:${lines}${upgrade}`);
  });

/** The state recorded in history and progress rows, as a progress state. */
const stateOf = ({
  fingerprint,
  model,
}: {
  fingerprint: CatalogFingerprint;
  model: DatabaseSchema;
}) => ({ fingerprint, snapshot: model }) satisfies ProgressState;

/** The statement numbers of a progress row: the last committed one and the script's count. */
const spanOf = (script: Script, done: number) => ({
  committed: script.commit + done,
  total: script.steps.at(-1)?.number ?? script.commit,
});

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

type Detach = Extract<StepTarget, { readonly kind: "detach" }>;

/** What `pg_inherits` says of the partition of a detach step and its parent. */
const detachState = (session: HistorySession, { parent, partition }: Detach) =>
  Effect.map(
    query(
      session,
      "Read the partition to detach",
      `SELECT i.inhdetachpending AS pending
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_namespace cn ON cn.oid = c.relnamespace
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace pn ON pn.oid = p.relnamespace
      WHERE pn.nspname = $1 AND p.relname = $2 AND cn.nspname = $3 AND c.relname = $4`,
      [parent.schema, parent.name, partition.schema, partition.name],
    ),
    ([row]): DetachState =>
      row === undefined ? "detached" : row["pending"] === true ? "pending" : "attached",
  );

/** `ALTER TABLE … DETACH PARTITION … FINALIZE`, outside any transaction. */
const finalizeDetach = (session: HistorySession, { parent, partition }: Detach) =>
  Effect.tryPromise({
    catch: (cause) => cause,
    try: () =>
      session.query(
        `ALTER TABLE ${quoteIdent(parent.schema)}.${quoteIdent(parent.name)} DETACH PARTITION ${quoteIdent(partition.schema)}.${quoteIdent(partition.name)} FINALIZE`,
      ),
  });

/**
 * After a failed detach step, finalizes a pending detach at once, as best effort (ADR 0075
 * Decision 14.3), and says what became of it.
 */
const finalizeAfterFailure = (session: HistorySession, target: StepTarget, verb: string) =>
  Effect.gen(function* () {
    if (target.kind !== "detach") {
      return "";
    }
    const state = yield* Effect.orElseSucceed(detachState(session, target), () => undefined);
    if (state !== "pending") {
      return "";
    }
    const done = yield* Effect.match(finalizeDetach(session, target), {
      onFailure: () => false,
      onSuccess: () => true,
    });
    return ` The pending detach of partition ${indexName(target.partition)} ${done ? "was finalized" : `remains; the next ${verb} finalizes it`}.`;
  });

/** The invalid indexes a step left: those to drop, and those the connected role cannot name. */
interface Leftovers {
  readonly drop: readonly ObjectName[];
  readonly kept: readonly ObjectName[];
}

/**
 * The leftovers of `REINDEX … CONCURRENTLY` at step `k` (planner decision Y4).
 */
const reindexLeftovers = (
  session: HistorySession,
  recorded: ProgressState,
  targets: readonly StepTarget[],
  k: number,
) =>
  Effect.map(
    readInvalidIndexesOn(session, leftoverRelations(recorded.snapshot, targets, k)),
    (invalid): Leftovers => {
      const found = leftoversOf(recorded, invalid);
      return {
        drop: found.filter((index) => index.droppable),
        kept: found.filter((index) => !index.droppable),
      };
    },
  );

/** What the failed step `k` left invalid: the index of a `CREATE`, or leftovers of a `REINDEX`. */
const leftBehind = (
  session: HistorySession,
  recorded: ProgressState,
  targets: readonly StepTarget[],
  k: number,
): Effect.Effect<Leftovers, PostgresExecutionError> => {
  const target = targets[k]!;
  return target.kind === "create"
    ? Effect.map(isInvalidIndex(session, target.index), (invalid) => ({
        drop: invalid ? [target.index] : [],
        kept: [],
      }))
    : reindexLeftovers(session, recorded, targets, k);
};

/** "The invalid index s.a was dropped." and its plural, followed by what `rest` says. */
const invalidIndexSentence = (
  indexes: readonly ObjectName[],
  verbs: readonly [string, string],
  rest: (object: string) => string = () => "",
): string => {
  if (!indexes.length) {
    return "";
  }
  const one = indexes.length === 1;
  return ` The invalid ${one ? "index" : "indexes"} ${indexes.map(indexName).join(", ")} ${verbs[one ? 0 : 1]}${rest(one ? "it" : "them")}.`;
};

/** "Migration 3 is partly applied (statements 1–6 of 8)" and its rollback counterpart. */
const describeProgress = (progress: Progress, migrations: readonly MigrationSource[]) =>
  Effect.gen(function* () {
    const file = migrations.find(
      (migration) => migration.id === progress.id && migration.sha256 === progress.sha256,
    );
    const sql =
      progress.direction === "up"
        ? file?.sql
        : file && "sql" in file.down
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

/**
 * {@link withClient} under the migration lock, held over all the transactions of a run, on a
 * session whose replication role is `origin`.
 */
const withLockedClient = <A, E, R>(
  target: string,
  wait: MigrationLockWait,
  use: (session: HistorySession) => Effect.Effect<A, E, R>,
) =>
  withClient(target, (session) =>
    Effect.flatMap(verifyReplicationRole(session), () =>
      withMigrationLock(session, use(session), wait),
    ),
  );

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
 * Runs `use` in a READ COMMITTED, read-only transaction with the script settings, then rolls it
 * back.
 */
const inReadTransaction = <A, E, R>(session: HistorySession, use: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    query(session, "Begin externals preflight", "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY"),
    () => Effect.andThen(setUpTransaction(session), use),
    // Nothing was written.
    () => Effect.promise(() => session.query("ROLLBACK").catch(() => undefined)),
  );

/** The outcome of a run's first transaction for one file. */
type Pending =
  | {
      readonly id: number;
      readonly kind: "done";
      readonly rolledBackId?: number;
    }
  | { readonly id: number; readonly kind: "applied" }
  | {
      /** The invalid indexes left by step `from + 1`, dropped before it runs again. */
      readonly dropInvalid?: readonly ObjectName[];
      /** The pending detach that step `from + 1` left, finalized instead of running it. */
      readonly finalize?: Detach;
      readonly from: number;
      readonly history: History;
      readonly kind: "steps";
      readonly next: MigrationSource;
      /** The state at the commit of the migration's transaction. */
      readonly recorded: ProgressState;
      readonly scope: Scope;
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
  options?: ExecutionOptions,
): Effect.Effect<ExecutionResult, PostgresExecutionError | V, RV> =>
  Effect.gen(function* () {
    if (reservedNames(desired)) {
      return yield* fail(
        `This executor reserves names starting with ${reservedPrefix}, including __uncutsql_migrations and __uncutsql_progress`,
      );
    }
    const down = direction === "down";
    const run = migrationRun(direction, migrations, start);
    if (!run) {
      return yield* fail("Invalid migration IDs, SQL or checksums");
    }
    const { lastId } = run;
    // Lazily canonicalized: only verification against `desired` needs it.
    let canonicalDesired: DatabaseSchema | undefined;
    const verifyDesired = (actual: DatabaseSchema) =>
      Effect.gen(function* () {
        canonicalDesired ??= yield* canonicalizeDesired(desired);
        yield* verifySchema(
          withFromCurrentSettings(
            withoutUnpinnedVersions(actual, canonicalDesired),
            canonicalDesired,
          ),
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
        if (!("sql" in next.down)) {
          return yield* fail(`Cannot roll back migration ${next.id}. ${next.down.reason}`);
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

    /** The failure of step `k` (from 0): its message, the cleanup of its invalid indexes. */
    const stepFailure = (
      session: HistorySession,
      id: number,
      script: Script,
      k: number,
      recorded: ProgressState,
    ) =>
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
        const targets = script.steps.map((each) => each.target);
        const left = yield* Effect.orElseSucceed(leftBehind(session, recorded, targets, k), () => ({
          drop: [],
          kept: [],
        }));
        const dropped: ObjectName[] = [];
        const remaining: ObjectName[] = [];
        for (const index of left.drop) {
          const done = yield* Effect.match(dropConcurrently(session, index), {
            onFailure: () => false,
            onSuccess: () => true,
          });
          (done ? dropped : remaining).push(index);
        }
        const cleanup = [
          yield* finalizeAfterFailure(session, targets[k]!, verb),
          invalidIndexSentence(dropped, ["was dropped", "were dropped"]),
          invalidIndexSentence(
            remaining,
            ["remains", "remain"],
            (object) => `; the next ${verb} drops ${object}`,
          ),
          invalidIndexSentence(
            left.kept,
            ["remains", "remain"],
            (object) => `: only a role with USAGE on schema pg_toast can drop ${object}`,
          ),
        ].join("");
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

    /**
     * ADR 0038 Decision 2: before the first migration transaction, the externals that the rest of
     * the run relies on are compared with the live catalog. Nothing is created.
     */
    const preflight = (session: HistorySession) =>
      inReadTransaction(
        session,
        Effect.gen(function* () {
          const history = yield* readHistory(session, down, false);
          const tip = { id: history.lastId, sha256: history.sha256 };
          // The first migration transaction refuses such a history.
          if (!continuesRun(run, migrations, start, tip)) {
            return;
          }
          const next = nextMigration(run, migrations, history.lastId);
          if (!down) {
            const pending = next ? migrations.slice(migrations.indexOf(next)) : [];
            yield* checkPendingExternals(session, desired, pending);
          } else if (next) {
            yield* checkDownExternals(session, next);
          }
        }),
      );
    // Without externals to check, the run reads nothing more.
    const needsPreflight = down
      ? migrations.some((migration) => downExternals(migration) !== undefined)
      : desired.externals !== undefined;

    return yield* withLockedClient(target, options ?? {}, (session) =>
      Effect.gen(function* () {
        if (needsPreflight) {
          yield* preflight(session);
        }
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
                const scope = scopeOf(progress.state, desired.externals);
                const invalid = yield* readInvalidIndexes(session, scope);
                const { drop: leftovers } = yield* reindexLeftovers(
                  session,
                  progress.state,
                  targets,
                  done,
                );
                const interrupted = targets[done];
                const detach =
                  interrupted?.kind === "detach"
                    ? yield* detachState(session, interrupted)
                    : undefined;
                const actual = yield* inspect(session, scope, {
                  exemptInvalidIndexes: [...exemptIndexes(targets, done), ...leftovers],
                  exemptPendingDetaches: exemptPendingDetaches(targets, done),
                });
                if (down) {
                  yield* checkDownExternals(session, next);
                } else {
                  yield* checkExtensions(session, desired);
                  yield* checkExternals(session, desired);
                }
                const decision = resumption(
                  progress.state,
                  stateOf(actual),
                  targets,
                  done,
                  invalid,
                  leftovers,
                  detach,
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
                  ...(decision.finalize === undefined ? {} : { finalize: decision.finalize }),
                  from: decision.from,
                  history,
                  kind: "steps",
                  next,
                  recorded: progress.state,
                  scope,
                  script,
                } as const;
              }
              const scope = scopeOf(history.tip, desired.externals);
              const actual = yield* inspect(session, scope);
              if (history.lastId === 0 && isNonempty(actual.model)) {
                return yield* fail(
                  "Refusing to apply to a nonempty database without migration history. Use adopt <database> <migration-number> to verify it and initialize its history, or apply to an empty database.",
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
                // ADR 0038 Decision 3.
                yield* checkDownExternals(session, next);
                yield* executeScript(session, next.id, script);
                const updated = yield* inspect(
                  session,
                  scopeOf(history.previous, desired.externals),
                );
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
                    scope: scopeOf(history.previous, desired.externals),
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
              const executed = yield* executeUp(session, next.id, script, scope);
              // planner decision J6: after the last migration, the lists the desired model holds count too.
              const after =
                next.id === lastId
                  ? withHeldLists(executed, heldObjects(desired, desired.externals))
                  : executed;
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
              yield* recordMigration(
                session,
                next,
                updated.model,
                updated.fingerprint,
                yield* readServerVersionNum(session),
              );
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
          for (const index of first.dropInvalid ?? []) {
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
          let { from } = first;
          if (first.finalize !== undefined) {
            const partition = indexName(first.finalize.partition);
            yield* finalizeDetach(session, first.finalize).pipe(
              Effect.catch(
                Effect.fnUntraced(function* (cause: unknown) {
                  const { number } = script.steps[first.from]!;
                  const message = `${subject(id)} stopped at statement ${number} of ${spanOf(script, 0).total}, and the pending detach of partition ${partition} could not be finalized: ${describeServerError(cause).replace(/\.$/, "")}. Run ${verb} again to resume at statement ${number}.`;
                  yield* Effect.ignore(recordProgressError(session, id, message));
                  return yield* fail(message);
                }),
              ),
            );
            from += 1;
            yield* updateProgress(session, id, from);
          }
          for (const [k, step] of script.steps.entries()) {
            if (k < from) {
              continue;
            }
            yield* Effect.tryPromise({
              catch: (cause) => cause,
              try: () => session.query(step.sql),
            }).pipe(Effect.catch(stepFailure(session, id, script, k, first.recorded)));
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
                yield* recordMigration(
                  session,
                  next,
                  live.model,
                  live.fingerprint,
                  yield* readServerVersionNum(session),
                );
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

/**
 * ADR 0032 Decisions 3, 5 and 6: replays `prefix`, compares the target with its last snapshot and,
 * in the transaction of the comparison, writes one history row per migration. Under the migration
 * lock throughout.
 */
const adopt: NonNullable<MigrationExecutor<PostgresExecutionError>["adopt"]> = (
  target,
  prefix,
  verifySchema,
  desired,
  options = {},
) =>
  Effect.gen(function* () {
    yield* checkPrefix(prefix);
    yield* withLockedClient(target, "deadline", (session) =>
      Effect.gen(function* () {
        // Before the replay, so that a tracked database fails early.
        yield* inTransaction(session, () =>
          Effect.andThen(
            query(session, "Begin adoption precheck", "SET TRANSACTION READ ONLY"),
            checkUntracked(session),
          ),
        );
        const replayed = yield* withReplayDatabase(
          { session, url: target },
          options,
          (replaySession) =>
            Effect.gen(function* () {
              const serverVersionNum = yield* readServerVersionNum(replaySession);
              const snapshots = yield* replay(replaySession, prefix, options.externals);
              return { serverVersionNum, snapshots };
            }),
        );
        // `checkPrefix` refused an empty prefix.
        const tip = replayed.snapshots.at(-1)!;
        if (desired !== undefined) {
          const expected = yield* canonicalizeDesired(desired);
          yield* verifySchema(
            withFromCurrentSettings(withoutUnpinnedVersions(tip.model, expected), expected),
            expected,
          );
        }
        yield* inTransaction(session, (commit) =>
          Effect.gen(function* () {
            yield* checkUntracked(session);
            const scope = scopeOf({ snapshot: tip.model }, options.externals);
            const refusals = yield* inspectRefusals(session, scope);
            if (refusals.length) {
              return yield* fail(
                [
                  "Cannot adopt: the managed schemas hold objects UncutSQL cannot manage:",
                  ...formatExtractOmissions(refusals.map(omissionOfRefusal)),
                  "Drop or move them out of the managed schemas, then run adopt again.",
                ].join("\n"),
              );
            }
            const { externals } = options;
            yield* checkExternals(session, {
              ...emptySchema,
              ...(externals === undefined ? {} : { externals }),
            });
            const live = yield* inspect(session, scope);
            const version = yield* readServerVersionNum(session);
            const lines = differenceLines(live.fingerprint, tip.fingerprint);
            if (lines) {
              const servers =
                replayed.serverVersionNum === version
                  ? ""
                  : `\nThe replay server has server_version_num ${replayed.serverVersionNum} and the target ${version}: different servers can deparse catalog text differently without a schema change`;
              return yield* fail(
                `Database differs from migration ${tip.migration.id}:${lines}${servers}`,
              );
            }
            yield* verifySchema(live.model, tip.model);
            yield* readHistory(session, false, true);
            for (const { fingerprint, migration, model } of replayed.snapshots.slice(0, -1)) {
              yield* recordMigration(
                session,
                migration,
                model,
                fingerprint,
                replayed.serverVersionNum,
              );
            }
            yield* recordMigration(session, tip.migration, live.model, live.fingerprint, version);
            yield* commit("Commit adoption");
          }),
        );
      }),
    );
  }).pipe(redacted(target));

/**
 * ADR 0033 Decision 2: the output settings under which compaction writes, reads and compares
 * values, whatever the replay database or role sets.
 */
const compactSettings = [
  "DateStyle = 'ISO, MDY'",
  "IntervalStyle = 'postgres'",
  "extra_float_digits = 1",
];

/**
 * ADR 0033: refuses a prefix with environment statements, then replays `migrations` on the replay database, renders the baseline of the tip there and
 * returns it only if replaying it as a root baseline gives the same model, fingerprint and data.
 * Both replays are rolled back.
 */
const compact: NonNullable<MigrationExecutor<PostgresExecutionError>["compact"]> = (
  migrations,
  options = {},
) =>
  Effect.gen(function* () {
    const scripts = yield* checkPrefix(migrations);
    yield* checkClusterStatements(migrations, options.externals);
    return yield* withReplayDatabase(undefined, options, (session) => {
      /** Reads the tip and calls `read` before rolling back the replay. */
      const replayTip = <A>(
        scripts: readonly ReplayScript[],
        read: (scope: Scope) => Effect.Effect<A, PostgresExecutionError>,
      ) =>
        Effect.gen(function* () {
          let result: { readonly state: ReplayedState; readonly value: A } | undefined;
          yield* replayScripts(
            session,
            scripts,
            options.externals,
            (snapshots) =>
              Effect.gen(function* () {
                const { fingerprint, model } = snapshots.at(-1)!;
                const scope = scopeOf({ snapshot: model }, options.externals);
                // Before `read`: rendering changes `search_path`, on which row text depends.
                const data = yield* readData(session, scope.namespaces);
                result = { state: { data, fingerprint, model }, value: yield* read(scope) };
              }),
            { nothingWritten: "Nothing was written.", settings: compactSettings },
          );
          return result!;
        });
      return Effect.gen(function* () {
        const original = yield* replayTip(scripts, (scope) =>
          renderBaseline(session, scope.namespaces, scripts),
        );
        const sql = original.value;
        // `checkPrefix` refused an empty prefix.
        const { id } = scripts.at(-1)!.migration;
        const script = yield* parseScript(sql).pipe(
          Effect.mapError(
            (error) => new PostgresExecutionError({ message: error.message, migrationId: id }),
          ),
        );
        const restored = yield* replayTip([{ migration: { id }, script }], () => Effect.void);
        const lines = yield* restoreDifferences(original.state, restored.state);
        if (lines.length) {
          return yield* fail(
            [
              "Restored baseline differs from the replayed prefix:",
              ...lines.map((line) => `  ${line}`),
            ].join("\n"),
          );
        }
        return sql;
      });
    });
  });

export const applyMigrations: MigrationExecutor<PostgresExecutionError>["apply"] = (
  target,
  migrations,
  desired,
  verifySchema,
  checkpoint,
  options,
) => runMigrations("up", target, migrations, desired, verifySchema, checkpoint, options);

export const rollbackMigration: MigrationExecutor<PostgresExecutionError>["apply"] = (
  target,
  migrations,
  desired,
  verifySchema,
  checkpoint,
  options,
) => runMigrations("down", target, migrations, desired, verifySchema, checkpoint, options);

export const executor: MigrationExecutor<PostgresExecutionError> = {
  adopt,
  apply: applyMigrations,
  checkpoint,
  compact,
  dialect: "postgresql",
  extract,
  rollback: rollbackMigration,
};
