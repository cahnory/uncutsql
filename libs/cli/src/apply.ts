import { join } from "node:path";

import { Data, Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import { diffDatabases, diffStructures, SchemaDiffError } from "@uncutsql/core";
import type {
  DatabaseDiff,
  DatabaseSchema,
  Dialect,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";

import { checkMigrationFiles, readMigrationLock, withMigrationDirectoryLock } from "./generate.ts";
import {
  baselineFilename,
  migrationFilename,
  readCompactedBaseline,
  readDownMigration,
  readMigrationFile,
} from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import { replayOptions } from "./replay.ts";

export class ApplicationError extends Data.TaggedError("ApplicationError")<{
  readonly message: string;
}> {}

export const loadRange = (
  directory: string,
  lock: SchemaLock,
  checkpoint: MigrationCheckpoint,
  mode: "up" | "down" | "verify",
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
      const last = down ? checkpoint.id : lock.lastMigrationId;
      let parent = checkpoint.sha256;
      if (baseline && !down && checkpoint.id === 0) {
        const file = await readCompactedBaseline(directory, lock);
        files.push({
          baselineCheckpoint: baseline.checkpoint,
          id: baseline.id,
          schemaHash: file.schemaHash,
          sha256: file.sha256,
          sql: file.sql,
        });
        parent = baseline.checkpoint;
        first = baseline.id + 1;
      }
      for (let id = first; id <= last; id++) {
        const path = join(directory, migrationFilename(id));
        const {
          parent: recordedParent,
          schemaHash,
          sha256,
          sql,
        } = await readMigrationFile(path, id === lock.lastMigrationId ? lock : undefined);
        if (down && sha256 !== checkpoint.sha256) {
          throw new Error(`${path}: migration hash does not match the recorded digest`);
        }
        if (!down && recordedParent !== (parent ?? "root")) {
          throw new Error(`${path}: parent hash does not match migration ${id - 1}`);
        }
        parent = sha256;
        // `verify` replays the SQL and leaves the down section alone.
        files.push({
          ...(mode !== "verify" && { down: readDownMigration(sql) }),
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
 * replay (ADR 0036 amendment A2).
 */
export const replayDocuments = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  parts: readonly Ast[],
  externals: DatabaseSchema["externals"],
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
      externals && { externals },
    );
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
    const parts: Ast[] = [];
    let unparsed: { readonly error: E; readonly path: string } | undefined;
    for (const { path, sql } of files) {
      const parsed = yield* Effect.result(dialect.parse(sql));
      if (Result.isFailure(parsed)) {
        unparsed = { error: parsed.failure, path };
        break;
      }
      parts.push(parsed.success);
    }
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
      const { error, path } = unparsed;
      const location = error instanceof ParseError ? `${path}:${error.line}` : path;
      const checked = parts.length
        ? `The structure is checked up to ${files[parts.length - 1]!.path} only`
        : "No migration structure is checked";
      return `${location}: ${error.message}\n${checked}; the later migrations and the lock's schema are not compared.`;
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
        files.map(({ baselineCheckpoint, id, sql }) => ({
          path: join(
            directory,
            baselineCheckpoint === undefined ? migrationFilename(id) : baselineFilename(id),
          ),
          sql,
        })),
        dialect,
        schema,
      );
      return { count: files.length, ...(warning !== undefined && { warning }) };
    }),
  );

/** File loading and core verification belong to the consumer, not the execution driver. */
export const applyGenerated = <E extends Error, R>(
  executor: MigrationExecutor<E, R>,
  target: string,
  directory: string,
  direction: "up" | "down" = "up",
) =>
  Effect.gen(function* () {
    const execute = direction === "down" ? executor.rollback : executor.apply;
    if (typeof execute !== "function") {
      return yield* Effect.fail(
        new ApplicationError({ message: "This driver does not support down migrations." }),
      );
    }
    const loaded = yield* withMigrationDirectoryLock(
      directory,
      false,
      Effect.gen(function* () {
        const baseline = yield* readMigrationLock(directory, executor.dialect);
        const checkpoint = yield* executor.checkpoint(target);
        const migrations = yield* loadRange(directory, baseline, checkpoint, direction);
        return { checkpoint, database: baseline.database, migrations };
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
