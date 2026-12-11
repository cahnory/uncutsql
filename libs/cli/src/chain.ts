import { join } from "node:path";

import { Data, Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import { describeChange, diffDatabases, NotModelledYet, SchemaDiffError } from "@uncutsql/core";
import type {
  DatabaseDiff,
  DatabaseSchema,
  DataStatementUse,
  Dialect,
  DiffDiagnostic,
  ExternalUse,
  MigrationCheckpoint,
  MigrationSource,
} from "@uncutsql/core";

import { readCompactedBaseline, readMigrationFile } from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import { baselinePairNames, pairNames } from "./migration-pair.ts";

export class ApplicationError extends Data.TaggedError("ApplicationError")<{
  readonly message: string;
}> {}

const invalid = (message: string) => Effect.fail(new ApplicationError({ message }));
const applicationError = ({ message }: { readonly message: string }) =>
  new ApplicationError({ message });

export const loadRange = (
  directory: string,
  lock: SchemaLock,
  checkpoint: MigrationCheckpoint,
  mode: "up" | "down" | "verify",
  /** The last migration to load, unless rolling back; the lock's tip when absent. */
  through = lock.lastMigrationId,
) =>
  Effect.gen(function* () {
    if (checkpoint.id > lock.lastMigrationId) {
      return yield* invalid("Database checkpoint is ahead of the migration lock");
    }
    const files: (MigrationSource & { schemaHash: string })[] = [];
    const down = mode === "down";
    const baseline = lock.baseline;
    if (baseline && checkpoint.id > 0 && checkpoint.id < baseline.id) {
      return yield* invalid(
        `Database is at migration ${checkpoint.id}. Use the pre-compaction migrations to reach ${baseline.id} before upgrading.`,
      );
    }
    if (baseline && checkpoint.id === baseline.id) {
      if (checkpoint.sha256 !== baseline.checkpoint) {
        return yield* invalid("Database checkpoint differs from the compacted prefix");
      }
      if (down) {
        return yield* invalid(`Cannot roll back past compacted baseline ${baseline.id}.`);
      }
    }
    let first = down ? Math.max(1, checkpoint.id) : checkpoint.id + 1;
    const last = down ? checkpoint.id : through;
    let parent = checkpoint.sha256;
    if (baseline && !down && checkpoint.id === 0) {
      const file = yield* readCompactedBaseline(directory, lock).pipe(
        Effect.mapError(applicationError),
      );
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
      } = yield* readMigrationFile(
        directory,
        pairNames(id),
        id === lock.lastMigrationId ? lock : undefined,
      ).pipe(Effect.mapError(applicationError));
      if (down && sha256 !== checkpoint.sha256) {
        return yield* invalid(`${path}: migration hash does not match the recorded digest`);
      }
      if (!down && recordedParent !== (parent ?? "root")) {
        return yield* invalid(`${path}: parent hash does not match migration ${id - 1}`);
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
    if (checkpoint.id === lock.lastMigrationId && checkpoint.sha256 !== lock.lastMigrationSha256) {
      return yield* invalid("Database checkpoint does not match the migration lock");
    }
    return files;
  });

export const describeChanges = (diff: DatabaseDiff) => diff.changes.map(describeChange).join(", ");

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

export interface ReplayFile {
  readonly path: string;
  readonly sql: string;
}

export const preconditionMessage = (
  files: readonly Pick<ReplayFile, "path">[],
  error: Error,
  directory: string,
) => {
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
 * replay (ADR 0036 amendment A2); `onExternalUse` is told what resolves against externals;
 * `onDataStatement` is told each data statement (ADR 0046 Decision 1.4).
 */
export const replayDocuments = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  parts: readonly Ast[],
  externals: DatabaseSchema["externals"],
  onExternalUse?: (use: ExternalUse) => void,
  onDataStatement?: (use: DataStatementUse) => void,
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
      (externals || onExternalUse || onDataStatement) && {
        ...(externals && { externals }),
        ...(onExternalUse && { onExternalUse }),
        ...(onDataStatement && { onDataStatement }),
      },
    );
  });

/**
 * Parses each file as one document. Stops at the first that does not parse and returns it as
 * `unparsed`; when `strict`, it is an `ApplicationError` instead (ADR 0045 Decision 4).
 */
export const parseDocuments = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  files: readonly ReplayFile[],
  strict = false,
) =>
  Effect.gen(function* () {
    const parts: Ast[] = [];
    for (const { path, sql } of files) {
      const parsed = yield* Effect.result(dialect.parse(sql));
      if (Result.isFailure(parsed)) {
        const error = parsed.failure;
        const location = error instanceof ParseError ? `${path}:${error.line}` : path;
        const unparsed = `${location}: ${error.message}`;
        return strict
          ? yield* Effect.fail(new ApplicationError({ message: unparsed }))
          : { parts, unparsed };
      }
      parts.push(parsed.success);
    }
    return { parts, unparsed: undefined };
  });

/** Replay order of two diagnostics; one without a statement comes before every statement. */
const compareLocations = (a: DiffDiagnostic, b: DiffDiagnostic) =>
  a.statement === undefined || b.statement === undefined
    ? Number(b.statement === undefined) - Number(a.statement === undefined)
    : (a.document ?? 0) - (b.document ?? 0) || a.statement - b.statement;

/**
 * The first `NotModelledYet` statement of a failed replay, when no failure of another code comes
 * before it: the replay is then only incomplete from there (ADR 0053 Decision 3.4).
 */
const notModelledStop = (error: Error) => {
  if (!(error instanceof SchemaDiffError)) {
    return undefined;
  }
  const first = error.diagnostics
    .filter(({ code, statement }) => code === NotModelledYet && statement !== undefined)
    .sort(compareLocations)[0];
  return first &&
    !error.diagnostics.some(
      (other) => other.code !== NotModelledYet && compareLocations(other, first) < 0,
    )
    ? new SchemaDiffError({ diagnostics: [first] })
    : undefined;
};

/**
 * Replays the files as documents seeded with `externals`; statement failures are located by file
 * and statement. Not strict, a file that does not parse ends the replay and is returned as
 * `unparsed`, and a statement that is not modelled yet is returned as `unmodelled`, without a
 * structure; strict, both fail (the mode of finalize and the direct generate path).
 */
export const replayChain = <Ast, Plan, E extends Error, R>(
  directory: string,
  files: readonly ReplayFile[],
  dialect: Dialect<Ast, Plan, E, R>,
  externals: DatabaseSchema["externals"],
  strict = false,
  onDataStatement?: (use: DataStatementUse) => void,
) =>
  Effect.gen(function* () {
    const { parts, unparsed } = yield* parseDocuments(dialect, files, strict);
    let replayed: DatabaseSchema | undefined;
    let unmodelled: string | undefined;
    if (parts.length) {
      const result = yield* Effect.result(
        replayDocuments(dialect, parts, externals, undefined, onDataStatement),
      );
      if (Result.isSuccess(result)) {
        replayed = result.success;
      } else {
        const error = result.failure;
        if (error instanceof ApplicationError) {
          return yield* Effect.fail(error);
        }
        const stop = strict ? undefined : notModelledStop(error);
        if (!stop) {
          return yield* Effect.fail(
            new ApplicationError({ message: preconditionMessage(files, error, directory) }),
          );
        }
        unmodelled = preconditionMessage(files, stop, directory);
      }
    }
    return { parts, replayed, unmodelled, unparsed };
  });

export const replayFile = (
  directory: string,
  { baselineCheckpoint, id, sql }: MigrationSource,
): ReplayFile => ({
  path: join(
    directory,
    baselineCheckpoint === undefined ? pairNames(id).up : baselinePairNames(id).up,
  ),
  sql,
});
