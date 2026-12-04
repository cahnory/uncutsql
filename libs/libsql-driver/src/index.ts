// The libSQL driver (ADR 0017 Decision 5): `libs/sqlite-driver`'s migration protocol over the
// libSQL profile, for local database files.
import { Data, Effect } from "effect";

import type { ExecutorCapabilities, MigrationExecutor } from "@uncutsql/core";
import { SqliteExecutionError, sqliteExecutor } from "@uncutsql/sqlite-driver";

import { isRemoteTarget, libsqlProfile, remoteTargetMessage } from "./profile.ts";

export class LibsqlExecutionError extends Data.TaggedError("LibsqlExecutionError")<{
  readonly appliedIds?: readonly number[];
  readonly message: string;
  readonly migrationId?: number;
}> {}

const protocol = sqliteExecutor(libsqlProfile);

const toLibsql = <E>(error: E): Exclude<E, SqliteExecutionError> | LibsqlExecutionError =>
  error instanceof SqliteExecutionError
    ? new LibsqlExecutionError({
        message: error.message,
        ...(error.appliedIds === undefined ? {} : { appliedIds: error.appliedIds }),
        ...(error.migrationId === undefined ? {} : { migrationId: error.migrationId }),
      })
    : (error as Exclude<E, SqliteExecutionError>);

/** Refuses remote targets before the protocol, which would read a missing file as empty. */
const local = <A, E, R>(
  target: string,
  effect: () => Effect.Effect<A, E, R>,
): Effect.Effect<A, Exclude<E, SqliteExecutionError> | LibsqlExecutionError, R> =>
  isRemoteTarget(target)
    ? Effect.fail(
        new LibsqlExecutionError({ message: `Unsupported target: ${remoteTargetMessage}` }),
      )
    : Effect.mapError(effect(), toLibsql);

const libsqlExecutor: Required<ExecutorCapabilities<LibsqlExecutionError>> & {
  readonly experimental: true;
  readonly name: string;
} = {
  adopt: (target, prefix, verifySchema, desired) =>
    local(target, () => protocol.adopt(target, prefix, verifySchema, desired)),
  apply: (target, migrations, desired, verifySchema, checkpoint) =>
    local(target, () => protocol.apply(target, migrations, desired, verifySchema, checkpoint)),
  checkpoint: (target) => local(target, () => protocol.checkpoint(target)),
  compact: (migrations) => Effect.mapError(protocol.compact(migrations), toLibsql),
  dialect: protocol.dialect,
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  extract: (target) => local(target, () => protocol.extract(target)),
  name: "libsql",
  rollback: (target, migrations, desired, verifySchema, checkpoint) =>
    local(target, () => protocol.rollback(target, migrations, desired, verifySchema, checkpoint)),
};

/** `sqliteExecutor` over the libSQL profile. */
export const executor: MigrationExecutor<LibsqlExecutionError> = libsqlExecutor;

export const applyMigrations: MigrationExecutor<LibsqlExecutionError>["apply"] =
  libsqlExecutor.apply;

export const rollbackMigration: MigrationExecutor<LibsqlExecutionError>["apply"] =
  libsqlExecutor.rollback;
