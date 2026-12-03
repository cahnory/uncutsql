// Replay of a migration prefix (ADR 0032 Decisions 1 and 2): the replay database, and one
// transaction that runs the prefix, takes a snapshot per migration and is always rolled back.
// `adopt` and `compact` are not built on it yet.
import { Cause, Effect, Exit, Option } from "effect";

import { migrationRun } from "@uncutsql/core";
import type {
  DatabaseExternals,
  DatabaseSchema,
  MigrationSource,
  ReplayOptions,
} from "@uncutsql/core";

import type { CatalogFingerprint } from "./catalog.ts";
import { redactMessage } from "./connection.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import {
  describeServerError,
  digest,
  executeUp,
  fail,
  inspect,
  inTransaction,
  isNonempty,
  scopeOf,
  withClient,
} from "./execution.ts";
import { emptySchema, query } from "./history.ts";
import type { HistorySession } from "./history.ts";
import { inspectDatabase, listUserNamespaces, literal } from "./inspect.ts";
import { excerpt, parseScript, transactionalStep } from "./script.ts";
import type { Script, ScriptStatement } from "./script.ts";

const replayPrefix = "__uncutsql_replay_";

const compactMessage =
  "PostgreSQL compaction replays migrations in a database: pass --replay-database with an empty database on a PostgreSQL 18 server";

const privilegeMessage =
  "Cannot create the replay database on the target's server (permission denied to create database). Grant CREATEDB to this role, or pass --replay-database with an empty database on a PostgreSQL 18 server.";

/** The target of a run: its open session, outside any transaction, and its URL. */
export interface ReplayTarget {
  readonly session: HistorySession;
  readonly url: string;
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const redacted =
  (url: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | PostgresExecutionError, R> =>
    Effect.mapError(self, (error) =>
      error instanceof PostgresExecutionError
        ? new PostgresExecutionError({
            message: redactMessage(error.message, url),
            ...(error.migrationId === undefined ? {} : { migrationId: error.migrationId }),
            ...(error.statementCount === undefined ? {} : { statementCount: error.statementCount }),
            ...(error.statementNumber === undefined
              ? {}
              : { statementNumber: error.statementNumber }),
          })
        : error,
    );

/** Refuses a supplied replay database that holds a user namespace or objects in `public`. */
const checkEmpty = (session: HistorySession) =>
  inTransaction(session, () =>
    Effect.gen(function* () {
      const namespaces = yield* listUserNamespaces(session);
      const model = yield* inspectDatabase(session, ["public"]).pipe(
        Effect.mapError(
          (error) =>
            new PostgresExecutionError({
              message: `Cannot check that the replay database is empty: ${error.message}`,
            }),
        ),
      );
      if (!isNonempty(model) && namespaces.every((name) => name === "public")) {
        return;
      }
      const held = [
        ...namespaces.filter((name) => name !== "public").map((name) => `schema ${name}`),
        ...(model.extensions ?? []).map(({ name }) => `extension ${name}`),
        ...(model.enums ?? []).map(({ name }) => `type public.${name}`),
        ...model.tables.map(({ name }) => `table public.${name}`),
        ...(model.views ?? []).map(({ name }) => `view public.${name}`),
      ];
      const more = held.length > 3 ? ` and ${held.length - 3} more` : "";
      return yield* fail(
        `The replay database must be empty: it holds ${held.slice(0, 3).join(", ")}${more}`,
      );
    }),
  );

/** The `CREATE DATABASE` options that copy the encoding and locales of the session's database. */
const databaseOptions = (session: HistorySession) =>
  Effect.map(
    query(
      session,
      "Read the target database's locale",
      `SELECT pg_encoding_to_char(encoding) AS encoding, datlocprovider AS provider,
        datcollate AS collate, datctype AS ctype, datlocale AS locale, daticurules AS rules
      FROM pg_database WHERE datname = current_database()`,
    ),
    ([row]) => {
      const text = (column: string) => literal(String(row?.[column]));
      const provider = row?.["provider"];
      return [
        "TEMPLATE template0",
        `ENCODING ${text("encoding")}`,
        `LOCALE_PROVIDER ${provider === "i" ? "icu" : provider === "b" ? "builtin" : "libc"}`,
        `LC_COLLATE ${text("collate")}`,
        `LC_CTYPE ${text("ctype")}`,
        ...(provider === "i" ? [`ICU_LOCALE ${text("locale")}`] : []),
        ...(provider === "b" ? [`BUILTIN_LOCALE ${text("locale")}`] : []),
        ...(typeof row?.["rules"] === "string" ? [`ICU_RULES ${text("rules")}`] : []),
      ].join(" ");
    },
  );

/** `url` with its database replaced: `pg` ignores a `database` option beside a URL. */
const withDatabaseName = (url: string, database: string): string =>
  url.replace(
    /^([^:]+:\/\/[^/?#]*)(?:\/[^?#]*)?/,
    (_, authority: string) => `${authority}/${encodeURIComponent(database)}`,
  );

/** A database on the target's server for the duration of `use`, dropped however `use` ends. */
const withTemporaryDatabase = <A, E, R>(
  target: ReplayTarget,
  use: (session: HistorySession) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | PostgresExecutionError, R> =>
  Effect.gen(function* () {
    const [row] = yield* query(
      target.session,
      "Read the target database's name",
      "SELECT current_database() AS name",
    );
    const name = `${replayPrefix}${digest(String(row?.["name"])).slice(0, 16)}`;
    const quoted = quoteIdent(name);
    const options = yield* databaseOptions(target.session);
    const run = (sql: string, message: (cause: unknown) => string) =>
      Effect.tryPromise({
        catch: (cause) => new PostgresExecutionError({ message: message(cause) }),
        try: () => target.session.query(sql),
      });
    const drop = `DROP DATABASE ${quoted} WITH (FORCE)`;
    const create = Effect.flatMap(
      run(
        `DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`,
        (cause) =>
          `Cannot drop the leftover replay database ${quoted} on the target's server: ${describeCause(cause)}`,
      ),
      () =>
        run(`CREATE DATABASE ${quoted} ${options}`, (cause) =>
          (cause as { code?: string }).code === "42501"
            ? privilegeMessage
            : `Cannot create the replay database ${quoted} on the target's server: ${describeCause(cause)}`,
        ),
    );
    // Interruption is held back until the database is dropped.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* create;
        const exit = yield* Effect.exit(
          restore(withClient(withDatabaseName(target.url, name), use)),
        );
        yield* run(drop, (cause) => {
          const earlier = Exit.isFailure(exit)
            ? Option.map(Cause.findErrorOption(exit.cause), describeCause)
            : Option.none<string>();
          const first = Option.match(earlier, {
            onNone: () => "",
            onSome: (message) => `${message.replace(/\.$/, "")}. `,
          });
          return `${first}Cannot drop the replay database ${quoted} on the target's server: ${describeCause(cause).replace(/\.$/, "")}. Drop it with ${drop}.`;
        });
        return yield* exit;
      }),
    );
  });

/**
 * ADR 0032 Decision 1: runs `use` on a replay database. That is `options.replayDatabase`, which
 * must be an empty database of a PostgreSQL 18 server, or else a temporary database on the
 * server of `target`, created from the target's session. `use` must leave nothing committed.
 */
export const withReplayDatabase = <A, E, R>(
  target: ReplayTarget | undefined,
  options: ReplayOptions,
  use: (session: HistorySession) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | PostgresExecutionError, R> => {
  const supplied = options.replayDatabase;
  if (supplied !== undefined) {
    return withClient(supplied, (session) =>
      Effect.flatMap(checkEmpty(session), () => use(session)),
    ).pipe(redacted(supplied));
  }
  return target === undefined
    ? fail(compactMessage)
    : withTemporaryDatabase(target, use).pipe(redacted(target.url));
};

/** The state of the replayed database after one migration: the history row apply would write. */
export interface ReplaySnapshot {
  readonly fingerprint: CatalogFingerprint;
  readonly migration: MigrationSource;
  readonly model: DatabaseSchema;
}

/** Checks a prefix without a database: apply's run validation, then every script. */
export const checkPrefix = (
  prefix: readonly MigrationSource[],
): Effect.Effect<
  readonly { readonly migration: MigrationSource; readonly script: Script }[],
  PostgresExecutionError
> =>
  Effect.gen(function* () {
    if (!migrationRun("up", prefix, undefined, digest)) {
      return yield* fail("Invalid migration IDs, SQL or checksums");
    }
    if (!prefix.length) {
      return yield* fail("Expected a migration prefix");
    }
    return yield* Effect.forEach(prefix, (migration) =>
      parseScript(migration.sql).pipe(
        Effect.map((script) => ({ migration, script })),
        Effect.mapError(
          (error) =>
            new PostgresExecutionError({ message: error.message, migrationId: migration.id }),
        ),
      ),
    );
  });

const hasExternals = (externals: DatabaseExternals | undefined) =>
  Object.values(externals ?? {}).some((declarations: readonly unknown[]) => declarations.length);

const nothingWritten = "Nothing was written to the target database.";

/**
 * ADR 0032 Decision 2: runs `prefix` on the empty database of `session` in one transaction that is
 * always rolled back, with the statements after `COMMIT` inside it, and returns the snapshot after
 * each migration. `use` runs before the rollback.
 */
export const replay = <E = never, R = never>(
  session: HistorySession,
  prefix: readonly MigrationSource[],
  externals?: DatabaseExternals,
  use?: (snapshots: readonly ReplaySnapshot[]) => Effect.Effect<void, E, R>,
): Effect.Effect<readonly ReplaySnapshot[], E | PostgresExecutionError, R> =>
  Effect.gen(function* () {
    const checked = yield* checkPrefix(prefix);
    if (hasExternals(externals)) {
      return yield* fail("Internal error: replay stand-ins not implemented");
    }
    return yield* inTransaction(session, () =>
      Effect.gen(function* () {
        const snapshots: ReplaySnapshot[] = [];
        let scope = scopeOf({ snapshot: emptySchema });
        for (const { migration, script } of checked) {
          const { id } = migration;
          const total = script.steps.at(-1)?.number ?? script.commit;
          const statementFailure = (_: number, statement: ScriptStatement, cause: unknown) =>
            new PostgresExecutionError({
              message: `Replay of migration ${id} failed at statement ${statement.number} of ${total} (${excerpt(statement.sql)}): ${describeServerError(cause).replace(/\.$/, "")}. ${nothingWritten}`,
              migrationId: id,
              statementCount: total,
              statementNumber: statement.number,
            });
          const snapshot = yield* Effect.gen(function* () {
            scope = yield* executeUp(session, id, script, scope, statementFailure);
            for (const step of script.steps) {
              const sql = transactionalStep(step);
              yield* Effect.tryPromise({
                catch: (cause) => statementFailure(id, step, cause),
                try: () => session.query(sql),
              });
            }
            return yield* inspect(session, scope);
          }).pipe(
            Effect.mapError((error) =>
              error.statementNumber === undefined
                ? new PostgresExecutionError({
                    message: `Replay of migration ${id} failed: ${error.message.replace(/\.$/, "")}. ${nothingWritten}`,
                    migrationId: id,
                  })
                : error,
            ),
          );
          snapshots.push({ ...snapshot, migration });
        }
        if (use) {
          yield* use(snapshots);
        }
        return snapshots;
      }),
    );
  });
