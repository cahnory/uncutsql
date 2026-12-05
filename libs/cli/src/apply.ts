import { join } from "node:path";

import { Data, Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import {
  diffDatabases,
  diffStructures,
  functionKey,
  SchemaDiffError,
  tableKey,
} from "@uncutsql/core";
import type {
  DatabaseDiff,
  DatabaseExternals,
  DatabaseSchema,
  Dialect,
  ExecutionOptions,
  ExternalUse,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";

import { checkMigrationFiles, readMigrationLock, withMigrationDirectoryLock } from "./generate.ts";
import { readCompactedBaseline, readMigrationFile } from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import { baselinePairNames, pairNames } from "./migration-pair.ts";
import { replayOptions } from "./replay.ts";

export class ApplicationError extends Data.TaggedError("ApplicationError")<{
  readonly message: string;
}> {}

export const loadRange = (
  directory: string,
  lock: SchemaLock,
  checkpoint: MigrationCheckpoint,
  mode: "up" | "down" | "verify",
  /** The last migration to load, unless rolling back; the lock's tip when absent. */
  through = lock.lastMigrationId,
) =>
  Effect.tryPromise({
    catch: (cause) =>
      new ApplicationError({ message: cause instanceof Error ? cause.message : String(cause) }),
    try: async () => {
      if (checkpoint.id > lock.lastMigrationId) {
        throw new Error("Database checkpoint is ahead of the migration lock");
      }
      const files: (MigrationSource & { schemaHash: string })[] = [];
      const down = mode === "down";
      const baseline = lock.baseline;
      if (baseline && checkpoint.id > 0 && checkpoint.id < baseline.id) {
        throw new Error(
          `Database is at migration ${checkpoint.id}. Use the pre-compaction migrations to reach ${baseline.id} before upgrading.`,
        );
      }
      if (baseline && checkpoint.id === baseline.id) {
        if (checkpoint.sha256 !== baseline.checkpoint) {
          throw new Error("Database checkpoint differs from the compacted prefix");
        }
        if (down) {
          throw new Error(`Cannot roll back past compacted baseline ${baseline.id}.`);
        }
      }
      let first = down ? Math.max(1, checkpoint.id) : checkpoint.id + 1;
      const last = down ? checkpoint.id : through;
      let parent = checkpoint.sha256;
      if (baseline && !down && checkpoint.id === 0) {
        const file = await readCompactedBaseline(directory, lock);
        files.push({
          baselineCheckpoint: baseline.checkpoint,
          down: file.down,
          id: baseline.id,
          schemaHash: file.schemaHash,
          sha256: file.sha256,
          sql: file.sql,
        });
        parent = baseline.checkpoint;
        first = baseline.id + 1;
      }
      for (let id = first; id <= last; id++) {
        const path = join(directory, pairNames(id).up);
        const {
          down: migrationDown,
          parent: recordedParent,
          schemaHash,
          sha256,
          sql,
        } = await readMigrationFile(
          directory,
          pairNames(id),
          id === lock.lastMigrationId ? lock : undefined,
        );
        if (down && sha256 !== checkpoint.sha256) {
          throw new Error(`${path}: migration hash does not match the recorded digest`);
        }
        if (!down && recordedParent !== (parent ?? "root")) {
          throw new Error(`${path}: parent hash does not match migration ${id - 1}`);
        }
        parent = sha256;
        files.push({
          down: migrationDown,
          id,
          schemaHash,
          sha256,
          sql,
        });
      }
      if (
        checkpoint.id === lock.lastMigrationId &&
        checkpoint.sha256 !== lock.lastMigrationSha256
      ) {
        throw new Error("Database checkpoint does not match the migration lock");
      }
      return files;
    },
  });

export const describeChanges = (diff: DatabaseDiff) =>
  diff.changes
    .map((change) => {
      const identity =
        "table" in change
          ? change.table
          : "target" in change
            ? change.target
            : "view" in change
              ? change.view.identity
              : "trigger" in change
                ? change.trigger.identity
                : "namespace" in change
                  ? change.namespace.identity
                  : "sequence" in change
                    ? change.sequence.identity
                    : "function" in change
                      ? change.function.identity
                      : "enum" in change
                        ? change.enum.identity
                        : "extension" in change
                          ? { name: change.extension.name }
                          : "identity" in change.after
                            ? change.after.identity
                            : { name: change.after.name };
      return `${change._tag} ${JSON.stringify(identity)}`;
    })
    .join(", ");

/** Exported for tests; not part of the public API. */
export const verifySchema = (actual: DatabaseSchema, expected: DatabaseSchema, label: string) =>
  Effect.gen(function* () {
    const diff = yield* diffDatabases(expected, actual);
    if (diff.changes.length) {
      return yield* Effect.fail(
        new ApplicationError({
          message: `Database schema differs from the ${label}: ${describeChanges(diff)}`,
        }),
      );
    }
  });

interface ReplayFile {
  readonly path: string;
  readonly sql: string;
}

const preconditionMessage = (files: readonly ReplayFile[], error: Error, directory: string) => {
  if (!(error instanceof SchemaDiffError)) {
    return `${directory}: ${error.message}`;
  }
  return error.diagnostics
    .map(({ document, message, statement }) =>
      statement === undefined
        ? `${directory}: ${message}`
        : `${files[document ?? 0]!.path}: statement ${statement + 1}: ${message}`,
    )
    .join("\n");
};

/**
 * The structure of parsed documents applied in order, by the dialect alone. `externals` seeds the
 * replay (ADR 0036 amendment A2); `onExternalUse` is told what resolves against externals.
 */
export const replayDocuments = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  parts: readonly Ast[],
  externals: DatabaseSchema["externals"],
  onExternalUse?: (use: ExternalUse) => void,
) =>
  Effect.gen(function* () {
    if (parts.length > 1 && !dialect.combineSchemas) {
      return yield* Effect.fail(
        new ApplicationError({
          message: `Dialect ${dialect.name} does not support multipart schemas`,
        }),
      );
    }
    return yield* dialect.toDatabaseSchema(
      parts.length > 1 ? dialect.combineSchemas!([...parts]) : parts[0]!,
      "after",
      (externals || onExternalUse) && {
        ...(externals && { externals }),
        ...(onExternalUse && { onExternalUse }),
      },
    );
  });

/** Parses each file as one document, stopping at the first that does not parse. */
const parseDocuments = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  files: readonly ReplayFile[],
) =>
  Effect.gen(function* () {
    const parts: Ast[] = [];
    for (const { path, sql } of files) {
      const parsed = yield* Effect.result(dialect.parse(sql));
      if (Result.isFailure(parsed)) {
        const error = parsed.failure;
        const location = error instanceof ParseError ? `${path}:${error.line}` : path;
        return { parts, unparsed: `${location}: ${error.message}` };
      }
      parts.push(parsed.success);
    }
    return { parts, unparsed: undefined };
  });

/**
 * Static replay of ADR 0036 Decision 7: each file is one document, parsed and converted by the
 * dialect alone. Returns the warning when a file does not parse; nothing from that file on is
 * checked then.
 */
const replayChain = <Ast, Plan, E extends Error, R>(
  directory: string,
  lock: SchemaLock,
  files: readonly ReplayFile[],
  dialect: Dialect<Ast, Plan, E, R>,
  schema: Ast | undefined,
) =>
  Effect.gen(function* () {
    const externals =
      dialect.supportsExternals && schema !== undefined
        ? (yield* dialect
            .toDatabaseSchema(schema, "after")
            .pipe(
              Effect.mapError(
                (error) => new ApplicationError({ message: `Schema files: ${error.message}` }),
              ),
            )).externals
        : undefined;
    const { parts, unparsed } = yield* parseDocuments(dialect, files);
    let replayed: DatabaseSchema | undefined;
    if (parts.length) {
      replayed = yield* replayDocuments(dialect, parts, externals).pipe(
        Effect.mapError((error) =>
          error instanceof ApplicationError
            ? error
            : new ApplicationError({ message: preconditionMessage(files, error, directory) }),
        ),
      );
    }
    if (unparsed) {
      const checked = parts.length
        ? `The structure is checked up to ${files[parts.length - 1]!.path} only`
        : "No migration structure is checked";
      return `${unparsed}\n${checked}; the later migrations and the lock's schema are not compared.`;
    }
    const diff = yield* diffStructures(dialect, lock.database, replayed!).pipe(
      Effect.mapError((error) => new ApplicationError({ message: error.message })),
    );
    if (diff.changes.length) {
      return yield* Effect.fail(
        new ApplicationError({
          message: `Replayed migrations differ from the lock's schema: ${describeChanges(diff)}`,
        }),
      );
    }
    return undefined;
  });

/**
 * Checks the lock and the chain, then replays the migrations statically, from the baseline file
 * when the chain is compacted. `schema` is the parsed schema files, whose externals seed the replay.
 */
export const verifyGenerated = <Ast, Plan, E extends Error, R>(
  directory: string,
  dialect: Dialect<Ast, Plan, E, R>,
  schema?: Ast,
) =>
  withMigrationDirectoryLock(
    directory,
    false,
    Effect.gen(function* () {
      const lock = yield* readMigrationLock(directory, dialect.name);
      yield* checkMigrationFiles(directory, lock);
      const files = yield* loadRange(directory, lock, { id: 0, sha256: null }, "verify");
      const warning = yield* replayChain(
        directory,
        lock,
        files.map((file) => replayFile(directory, file)),
        dialect,
        schema,
      );
      return { count: files.length, ...(warning !== undefined && { warning }) };
    }),
  );

const replayFile = (
  directory: string,
  { baselineCheckpoint, id, sql }: MigrationSource,
): ReplayFile => ({
  path: join(
    directory,
    baselineCheckpoint === undefined ? pairNames(id).up : baselinePairNames(id).up,
  ),
  sql,
});

const hasExternals = (externals: DatabaseExternals | undefined): externals is DatabaseExternals =>
  Object.values(externals ?? {}).some((list: readonly unknown[]) => list.length > 0);

/** Items of one identity, in the order they first appear. */
const distinct = <T>(
  items: readonly T[],
  key: (item: T) => string,
  merge: (first: T, next: T) => T = (first) => first,
): T[] => {
  const found = new Map<string, T>();
  for (const item of items) {
    const first = found.get(key(item));
    found.set(key(item), first === undefined ? item : merge(first, item));
  }
  return [...found.values()];
};

/** The union of the parts used: one entry per object, with every used column and key of a table. */
const unionExternals = (parts: readonly DatabaseExternals[]): DatabaseExternals => {
  const enums = distinct(
    parts.flatMap((part) => part.enums ?? []),
    (item) => tableKey(item.identity),
  );
  const extensions = distinct(
    parts.flatMap((part) => part.extensions ?? []),
    (item) => item.name,
  );
  const functions = distinct(
    parts.flatMap((part) => part.functions ?? []),
    functionKey,
  );
  const tables = distinct(
    parts.flatMap((part) => part.tables ?? []),
    (table) => tableKey(table.identity),
    (first, next) => ({
      ...first,
      columns: distinct([...first.columns, ...next.columns], (column) => column.name),
      constraints: distinct([...first.constraints, ...next.constraints], (constraint) =>
        JSON.stringify([constraint.kind, constraint.properties["columns"]]),
      ),
    }),
  );
  return {
    ...(enums.length && { enums }),
    ...(extensions.length && { extensions }),
    ...(functions.length && { functions }),
    ...(tables.length && { tables }),
  };
};

/**
 * ADR 0038 Decision 1: what each file's statements resolve against, in a replay seeded with the
 * lock's externals. `externals` covers the files that replay, which are a prefix of `files`;
 * `reason` says why the next one does not. No structure is kept or compared.
 */
const deriveExternals = <Ast, Plan, E extends Error, R>(
  directory: string,
  lock: SchemaLock,
  files: readonly ReplayFile[],
  dialect: Dialect<Ast, Plan, E, R>,
) =>
  Effect.gen(function* () {
    if (!dialect.supportsExternals) {
      return {
        externals: [],
        reason: `Dialect ${dialect.name} does not report the externals that migrations use`,
      };
    }
    const parsed = yield* parseDocuments(dialect, files);
    let { parts } = parsed;
    let reason = parsed.unparsed;
    // Uses are told only on success, so a failure shortens the replay to the files before it.
    while (parts.length) {
      const uses: ExternalUse[] = [];
      const result = yield* Effect.result(
        replayDocuments(dialect, parts, lock.database.externals, (use) => uses.push(use)),
      );
      if (Result.isSuccess(result)) {
        const externals = parts.map((_part, index) =>
          unionExternals(
            uses.filter((use) => (use.document ?? 0) === index).map((use) => use.externals),
          ),
        );
        return { externals, reason };
      }
      const error = result.failure;
      if (error instanceof ApplicationError) {
        return yield* Effect.fail(error);
      }
      const located =
        error instanceof SchemaDiffError
          ? error.diagnostics.flatMap(({ document, statement }) => {
              const index = document ?? (parts.length === 1 ? 0 : undefined);
              return statement === undefined || index === undefined ? [] : [index];
            })
          : [];
      const failing = located.length ? Math.min(...located) : parts.length - 1;
      reason = located.length
        ? preconditionMessage(files, error, directory)
        : `${files[failing]!.path}: ${error.message}`;
      parts = parts.slice(0, failing);
    }
    return { externals: [], reason };
  });

/**
 * Sets what each source of the run relies on (ADR 0038 Decision 2). `chain` runs from the first
 * file through the last of the run. A file that does not replay, and every later one, relies on
 * every external of the lock.
 */
const withExternals = <Ast, Plan, E extends Error, R>(
  directory: string,
  lock: SchemaLock,
  chain: readonly MigrationSource[],
  migrations: readonly MigrationSource[],
  direction: "up" | "down",
  dialect: Dialect<Ast, Plan, E, R>,
) =>
  Effect.gen(function* () {
    const all = lock.database.externals!;
    const files = chain.map((file) => replayFile(directory, file));
    if (direction === "up") {
      const { externals, reason } = yield* deriveExternals(directory, lock, files, dialect);
      const indexOf = ({ id }: MigrationSource) => chain.findIndex((file) => file.id === id);
      const unknown = migrations.find((migration) => externals[indexOf(migration)] === undefined);
      return {
        migrations: migrations.map((migration) => ({
          ...migration,
          externals: externals[indexOf(migration)] ?? all,
        })),
        warning:
          unknown &&
          `${reason}\nMigration ${unknown.id} and the later ones to apply are checked against every external of the lock.`,
      };
    }
    // A rollback runs the tip's down script only.
    const tip = migrations[0]!;
    const { down } = tip;
    if (!("sql" in down)) {
      return { migrations, warning: undefined };
    }
    const script = { path: join(directory, pairNames(tip.id).down), sql: down.sql };
    const { externals, reason } = yield* deriveExternals(
      directory,
      lock,
      [...files, script],
      dialect,
    );
    const derived = externals[files.length];
    return {
      migrations: [{ ...tip, down: { ...down, externals: derived ?? all } }],
      warning:
        derived === undefined
          ? `${reason}\nThe down script of migration ${tip.id} is checked against every external of the lock.`
          : undefined,
    };
  });

export interface ApplyOptions<Ast, Plan, E extends Error, R, LoadError> {
  /** The project's dialect, loaded only when the lock has externals, which require it. */
  readonly dialect?: Effect.Effect<Dialect<Ast, Plan, E, R>, LoadError, R>;
  /**
   * Told, at most once, that the driver is waiting for the migration lock. When absent, the
   * driver writes its message to stderr itself.
   */
  readonly onLockWait?: (message: string) => Effect.Effect<void>;
  /** Told why migrations are checked against every external. Logged when absent. */
  readonly onWarning?: (warning: string) => Effect.Effect<void>;
}

/** File loading and core verification belong to the consumer, not the execution driver. */
export const applyGenerated = <
  E extends Error,
  R,
  Ast = never,
  Plan = never,
  DialectError extends Error = never,
  DialectServices = never,
  LoadError = never,
>(
  executor: MigrationExecutor<E, R>,
  target: string,
  directory: string,
  direction: "up" | "down" = "up",
  options: ApplyOptions<Ast, Plan, DialectError, DialectServices, LoadError> = {},
) =>
  Effect.gen(function* () {
    const execute = direction === "down" ? executor.rollback : executor.apply;
    if (typeof execute !== "function") {
      return yield* Effect.fail(
        new ApplicationError({ message: "This driver does not support down migrations." }),
      );
    }
    const { onLockWait } = options;
    let reported = false;
    const execution: ExecutionOptions = onLockWait
      ? {
          onLockWait: (message) =>
            Effect.suspend(() => {
              if (reported) {
                return Effect.void;
              }
              reported = true;
              return onLockWait(message);
            }),
        }
      : {};
    /** The lock, with the dialect when its externals require one. */
    const readProject = (known?: Dialect<Ast, Plan, DialectError, DialectServices>) =>
      Effect.gen(function* () {
        const lock = yield* readMigrationLock(directory, executor.dialect);
        yield* checkMigrationFiles(directory, lock);
        if (!hasExternals(lock.database.externals)) {
          return { dialect: undefined, lock };
        }
        if (!options.dialect) {
          return yield* Effect.fail(
            new ApplicationError({
              message: "The lock declares external objects: select a dialect",
            }),
          );
        }
        const dialect = known ?? (yield* options.dialect);
        yield* readMigrationLock(directory, dialect.name);
        return { dialect, lock };
      });
    const checked = yield* withMigrationDirectoryLock(directory, false, readProject());
    // The driver may wait here, so the directory lock is not held: a waiting or interrupted run
    // leaves no writer file and does not block `generate`.
    const checkpoint = yield* executor.checkpoint(target, execution);
    const loaded = yield* withMigrationDirectoryLock(
      directory,
      false,
      Effect.gen(function* () {
        // `generate` may have run meanwhile.
        const { dialect, lock } = yield* readProject(checked.dialect);
        const migrations = yield* loadRange(directory, lock, checkpoint, direction);
        const loaded = { checkpoint, database: lock.database, migrations };
        if (!dialect || !migrations.length) {
          return loaded;
        }
        const chain = yield* loadRange(
          directory,
          lock,
          { id: 0, sha256: null },
          "verify",
          migrations.at(-1)!.id,
        );
        const derived = yield* withExternals(
          directory,
          lock,
          chain,
          migrations,
          direction,
          dialect,
        );
        if (derived.warning !== undefined) {
          yield* (options.onWarning ?? Effect.logWarning)(derived.warning);
        }
        return { ...loaded, migrations: derived.migrations };
      }),
    );
    const result = yield* execute.bind(executor)(
      target,
      loaded.migrations,
      loaded.database,
      (actual, expected, stage) =>
        verifySchema(
          actual,
          expected,
          stage === "applied" ? "last applied snapshot" : "generation lock",
        ),
      loaded.checkpoint,
      execution,
    );
    const first = loaded.migrations[0];
    return { ...result, ...(first?.baselineCheckpoint && { baselineId: first.id }) };
  });

export const adoptGenerated = (
  executor: MigrationExecutor,
  target: string,
  directory: string,
  id: number,
  replayDatabase?: string,
) =>
  withMigrationDirectoryLock(
    directory,
    false,
    Effect.gen(function* () {
      if (!executor.adopt) {
        return yield* Effect.fail(
          new ApplicationError({ message: "Driver does not support adoption" }),
        );
      }
      const lock = yield* readMigrationLock(directory, executor.dialect);
      if (!Number.isSafeInteger(id) || id < (lock.baseline?.id ?? 1) || id > lock.lastMigrationId) {
        return yield* Effect.fail(
          new ApplicationError({ message: "Choose a migration number in the available history" }),
        );
      }
      yield* checkMigrationFiles(directory, lock);
      const files = yield* loadRange(directory, lock, { id: 0, sha256: null }, "up");
      yield* executor.adopt(
        target,
        files.filter((file) => file.id <= id),
        (actual, expected) => verifySchema(actual, expected, `schema at migration ${id}`),
        id === lock.lastMigrationId ? lock.database : undefined,
        replayOptions(lock, replayDatabase),
      );
    }),
  );
