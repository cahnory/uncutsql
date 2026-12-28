import { basename, join } from "node:path";

import { Effect, Result } from "effect";

import { diffStructures, functionKey, SchemaDiffError, tableKey } from "@uncutsql/core";
import type {
  DatabaseExternals,
  Dialect,
  ExecutionOptions,
  ExternalUse,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";

import {
  ApplicationError,
  describeChanges,
  loadRange,
  parseDocuments,
  preconditionMessage,
  replayChain,
  replayDocuments,
  replayFile,
  verifySchema,
} from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import { filesToConfirm } from "./data-tables.ts";
import { checkMigrationFiles, readMigrationLock, withMigrationDirectoryLock } from "./generate.ts";
import type { SchemaLock } from "./lock.ts";
import { pairNames } from "./migration-pair.ts";
import { replayOptions } from "./replay.ts";

/**
 * Static replay of ADR 0036 Decision 7: each file is one document, parsed and converted by the
 * dialect alone. Returns the warning when a file does not parse or a statement is not modelled
 * yet; nothing from that file or statement on is checked then.
 */
const verifyChain = <Ast, Plan, E extends Error, R>(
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
    const { parts, replayed, unmodelled, unparsed } = yield* replayChain(
      directory,
      files,
      dialect,
      externals,
    );
    const stopped = unmodelled ?? unparsed;
    if (stopped !== undefined) {
      const checked =
        unmodelled !== undefined
          ? "The structure is checked up to that statement only"
          : parts.length
            ? `The structure is checked up to ${files[parts.length - 1]!.path} only`
            : "No migration structure is checked";
      return `${stopped}\n${checked}; the later migrations and the lock's schema are not compared.`;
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
      const warning = yield* verifyChain(
        directory,
        lock,
        files.map((file) => replayFile(directory, file)),
        dialect,
        schema,
      );
      return { count: files.length, ...(warning !== undefined && { warning }) };
    }),
  );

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
  const [roles, databases, tablespaces] = (["roles", "databases", "tablespaces"] as const).map(
    (key) =>
      distinct(
        parts.flatMap((part) => part[key] ?? []),
        (item) => item.name,
      ),
  ) as [{ name: string }[], { name: string }[], { name: string }[]];
  const tables = distinct(
    parts.flatMap((part) => part.tables ?? []),
    (table) => tableKey(table.identity),
    (first, next) => ({
      ...first,
      // A column is its dialect-normalized key, not its spelling: a folded dialect (MySQL) reports
      // one column under case-variant spellings across a seed and an authored replacement, and the
      // union keeps the first seen. Keys are unique within a table, so the key alone identifies.
      columns: distinct([...first.columns, ...next.columns], (column) => column.key),
      // Constraints keep first-seen order and their ordered key columns exactly: (a, b) and (b, a)
      // are different keys, so nothing sorts or set-deduplicates them.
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
    ...(roles.length && { roles }),
    ...(databases.length && { databases }),
    ...(tablespaces.length && { tablespaces }),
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

/**
 * `dataDialect` checks the adopted range for authored data (ADR 0046 Decision 7) and refuses
 * when there are any. Absent under `--confirm-data`, which skips the check.
 */
export const adoptGenerated = (
  executor: MigrationExecutor,
  target: string,
  directory: string,
  id: number,
  replayDatabase?: string,
  dataDialect?: Dialect<unknown, unknown>,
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
      const adopted = files.filter((file) => file.id <= id);
      if (dataDialect !== undefined) {
        const replayFiles = adopted.map((file) => replayFile(directory, file));
        const holding = yield* filesToConfirm(dataDialect, replayFiles, lock.database.externals);
        if (holding.length) {
          const names = holding.map((file) => basename(file.path)).join(", ");
          return yield* Effect.fail(
            new ApplicationError({
              message: `Migrations hold authored data statements: ${names}. adopt replays against empty tables and cannot prove the database already holds their data effects. If it does, confirm with --confirm-data.`,
            }),
          );
        }
      }
      yield* executor.adopt(
        target,
        adopted,
        (actual, expected) => verifySchema(actual, expected, `schema at migration ${id}`),
        id === lock.lastMigrationId ? lock.database : undefined,
        replayOptions(lock, replayDatabase),
      );
    }),
  );
