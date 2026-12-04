// The execution loop of ADR 0014 Decision 7 ("Execution loop and executor operations"): the
// PostgreSQL loop, with DuckDB's file lock and the in-process queue in place of the advisory lock.
// Internal: the entry point wraps these with the executor's signatures.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import { Effect } from "effect";

import { continuesRun, migrationRun, nextMigration } from "@uncutsql/core";
import type {
  DatabaseSchema,
  ExecutionResult,
  MigrationCheckpoint,
  MigrationSource,
} from "@uncutsql/core";
import { canonicalDatabaseSchema } from "@uncutsql/duckdb";

import { catalogFingerprint } from "./catalog.ts";
import type { CatalogFingerprint } from "./catalog.ts";
import { parseTarget, serialize, supportedVersion, withDatabase } from "./connection.ts";
import type { OpenOptions } from "./connection.ts";
import { describeCause, DuckdbExecutionError } from "./error.ts";
import {
  emptyHistory,
  forgetMigration,
  historyName,
  query,
  readHistory,
  recordMigration,
} from "./history.ts";
import type { HistoryState, Session } from "./history.ts";
import { inspectDatabase } from "./inspect.ts";
import { checkScript, excerpt, splitScript } from "./script.ts";

/** Options of a run; the executor sets only `open.onLockWait`. */
export interface RunOptions {
  readonly open?: OpenOptions;
  /** Receives every statement the driver sends, in order. */
  readonly trace?: (sql: string) => void;
}

/** One transaction of the loop: the tip it leaves and, when it committed a change, what to read back. */
interface Step {
  readonly done: boolean;
  readonly id: number;
  readonly rolledBackId?: number;
  /** The committed tip; `sha256` is checked when given. */
  readonly tip?: { readonly id: number; readonly sha256?: string };
}

const step = (value: Step): Step => value;

const reservedPrefix = "__uncutsql_";

const digest = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

const fail = (message: string) => Effect.fail(new DuckdbExecutionError({ message }));

const reservedNames = (model: DatabaseSchema): boolean =>
  [
    ...(model.namespaces ?? []).map((namespace) => namespace.name),
    ...model.tables.flatMap((table) => [
      table.name,
      ...table.columns.map((column) => column.name),
      ...(table.indexes ?? []).map((index) => index.name),
    ]),
    ...(model.views ?? []).map((view) => view.name),
  ].some((name) => name.toLowerCase().startsWith(reservedPrefix));

/** Whether the live model holds a table, a view or a schema other than `main`. */
const isNonempty = (model: DatabaseSchema): boolean =>
  (model.namespaces ?? []).some((namespace) => namespace.name !== "main") ||
  model.tables.length > 0 ||
  (model.views?.length ?? 0) > 0;

/** The entries of two fingerprints that differ, in their declared order. */
const changedEntries = (actual: CatalogFingerprint, expected: CatalogFingerprint) =>
  (Object.keys(actual) as (keyof CatalogFingerprint)[]).filter(
    (key) => JSON.stringify(actual[key]) !== JSON.stringify(expected[key]),
  );

/** Exact fingerprint equality with a recorded state (ADR 0014, "Verification per stage"). */
const verifyFingerprint = (actual: CatalogFingerprint, expected: HistoryState, label: string) => {
  const changed = changedEntries(actual, expected.fingerprint);
  if (!changed.length) {
    return Effect.void;
  }
  const upgrade =
    expected.engineVersion !== undefined && expected.engineVersion !== supportedVersion
      ? `. The engine changed from version() ${expected.engineVersion} to ${supportedVersion}: an engine upgrade can change rendered catalog text without a schema change`
      : "";
  return fail(`Database catalog differs from ${label}: ${changed.join(", ")}${upgrade}`);
};

/** The checked body of a script; a script without statements (an empty plan) has none. */
const scriptStatements = (id: number, sql: string) =>
  Effect.flatMap(splitScript(sql), (statements) =>
    statements.length === 0 ? Effect.succeed([]) : checkScript(sql),
  ).pipe(
    Effect.mapError(
      (error) =>
        new DuckdbExecutionError({
          message: `Migration ${id}: ${error.message}`,
          ...(error.statementNumber === undefined
            ? {}
            : { statementNumber: error.statementNumber }),
        }),
    ),
  );

/** Checks a script, then executes its body one statement at a time. */
const executeScript = (session: Session, id: number, sql: string) =>
  Effect.gen(function* () {
    const statements = yield* scriptStatements(id, sql);
    for (const statement of statements) {
      yield* Effect.tryPromise({
        catch: (cause) =>
          new DuckdbExecutionError({
            message: `Execute migration ${id}, statement ${statement.number} (${excerpt(statement.sql)}): ${describeCause(cause)}`,
            statementNumber: statement.number,
          }),
        try: async () => {
          session.trace?.(statement.sql);
          await session.connection.run(statement.sql);
        },
      });
    }
    const [temporary] = yield* query(
      session,
      "Inspect temporary tables",
      "SELECT count(*)::INTEGER AS count FROM duckdb_tables() WHERE database_name = 'temp'",
    );
    if (Number(temporary?.["count"]) > 0) {
      return yield* fail("Migration left temporary tables behind");
    }
  });

/** The canonical live model and the catalog fingerprint, read inside the transaction. */
const inspect = (session: Session) =>
  Effect.gen(function* () {
    const model = yield* inspectDatabase(session.connection);
    const fingerprint = yield* catalogFingerprint(session.connection);
    return { fingerprint, model };
  });

/** The latest committed history row, read back after `COMMIT`. */
const readTip = (session: Session) =>
  Effect.map(
    query(
      session,
      "Read back applied history",
      `SELECT id, sha256 FROM ${historyName} ORDER BY id DESC LIMIT 1`,
    ),
    ([row]) => ({
      id: row === undefined ? 0 : Number(row["id"]),
      sha256: row === undefined ? null : String(row["sha256"]),
    }),
  );

/** Reads the applied checkpoint read-only. A missing file or table is `{ id: 0, sha256: null }`. */
export const readCheckpoint = (
  target: string,
  options: RunOptions = {},
): Effect.Effect<MigrationCheckpoint, DuckdbExecutionError> =>
  Effect.gen(function* () {
    const path = yield* parseTarget(target);
    return yield* serialize(
      path,
      Effect.suspend(() =>
        existsSync(path)
          ? withDatabase(path, { ...options.open, readOnly: true }, (connection) =>
              Effect.map(
                readHistory({ connection, ...options }, false, false),
                (history): MigrationCheckpoint => ({ id: history.lastId, sha256: history.sha256 }),
              ),
            )
          : Effect.succeed<MigrationCheckpoint>({
              id: emptyHistory.lastId,
              sha256: emptyHistory.sha256,
            }),
      ),
    );
  });

/** `apply` (`up`) or `rollback` (`down`) of the executor. */
export const runMigrations = <V extends Error, RV>(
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
  options: RunOptions = {},
): Effect.Effect<ExecutionResult, DuckdbExecutionError | V, RV> =>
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
              new DuckdbExecutionError({ message: `Invalid desired model: ${error.message}` }),
          ),
        );
        yield* verifySchema(actual, canonicalDesired, "desired");
      });
    const appliedIds: number[] = [];
    let currentId: number | undefined;
    const path = yield* parseTarget(target);
    const loop = withDatabase(path, options.open ?? {}, (connection) => {
      const session: Session = { connection, ...options };
      return Effect.gen(function* () {
        while (true) {
          currentId = undefined;
          let open = false;
          const commit = (label: string) =>
            Effect.map(query(session, label, "COMMIT"), () => {
              open = false;
            });
          const result = yield* Effect.acquireUseRelease(
            Effect.map(query(session, "Begin migration transaction", "BEGIN TRANSACTION"), () => {
              open = true;
            }),
            () =>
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
                const actual = yield* inspect(session);
                if (history.lastId === 0 && isNonempty(actual.model)) {
                  return yield* fail(
                    "Refusing to apply to a nonempty database without migration history; apply to an empty database (adopt is not available for DuckDB)",
                  );
                }
                yield* verifySchema(actual.model, history.tip.snapshot, "applied");
                yield* verifyFingerprint(
                  actual.fingerprint,
                  history.tip,
                  "the last applied migration",
                );
                const next = nextMigration(run, migrations, history.lastId);
                if (!next) {
                  if (!down) {
                    yield* verifyDesired(actual.model);
                  }
                  yield* commit("Commit history verification");
                  return step({ done: true, id: history.lastId });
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
                yield* executeScript(session, next.id, sql);
                const updated = yield* inspect(session);
                if (down) {
                  yield* verifySchema(updated.model, history.previous.snapshot, "applied");
                  yield* verifyFingerprint(
                    updated.fingerprint,
                    history.previous,
                    `migration ${next.id - 1}`,
                  );
                  yield* forgetMigration(session, next.id);
                  yield* commit("Commit rolled back migration");
                  return step({
                    done: true,
                    id: next.id - 1,
                    rolledBackId: next.id,
                    tip: { id: next.id - 1 },
                  });
                }
                if (next.id === lastId) {
                  yield* verifyDesired(updated.model);
                }
                yield* recordMigration(session, next, updated.model, updated.fingerprint);
                yield* commit("Commit applied migration");
                return step({
                  done: false,
                  id: next.id,
                  tip: { id: next.id, sha256: next.baselineCheckpoint ?? next.sha256 },
                });
              }),
            () =>
              open
                ? Effect.promise(async () => {
                    session.trace?.("ROLLBACK");
                    await connection.run("ROLLBACK").catch(() => undefined);
                  })
                : Effect.void,
          );
          if (result.tip !== undefined) {
            const tip = yield* readTip(session);
            if (
              tip.id !== result.tip.id ||
              (result.tip.sha256 !== undefined && tip.sha256 !== result.tip.sha256)
            ) {
              return yield* fail(
                `The applied history reads back migration ${tip.id} after committing migration ${result.tip.id}`,
              );
            }
          }
          if (!down && result.tip !== undefined) {
            appliedIds.push(result.id);
          }
          if (result.done) {
            return {
              appliedIds,
              lastAppliedId: result.id,
              ...(result.rolledBackId === undefined ? {} : { rolledBackId: result.rolledBackId }),
            };
          }
        }
      });
    });
    return yield* serialize(path, loop).pipe(
      Effect.mapError(
        (error) =>
          new DuckdbExecutionError({
            message: `${error.message}${appliedIds.length ? `; migrations ${appliedIds.join(", ")} were committed before this failure` : ""}`,
            ...(currentId === undefined ? {} : { migrationId: currentId }),
            ...(error instanceof DuckdbExecutionError && error.statementNumber !== undefined
              ? { statementNumber: error.statementNumber }
              : {}),
            appliedIds: [...appliedIds],
          }),
      ),
    );
  });
