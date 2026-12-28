// Replay of a migration prefix (ADR 0032 Decisions 1 and 2): the replay database, and one
// transaction that runs the prefix, takes a snapshot per migration and is always rolled back.
// `adopt` and `compact` are built on it.
import { Cause, Effect, Exit, Option } from "effect";

import { migrationRun } from "@uncutsql/core";
import type {
  CommentTarget,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseFunction,
  DatabaseSchema,
  DatabaseTable,
  MigrationSource,
  ReplayOptions,
} from "@uncutsql/core";
import { dialect, fixedExtensionSchema } from "@uncutsql/postgresql";
import type { DataType } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "./catalog.ts";
import { redactMessage, verifyReplicationRole } from "./connection.ts";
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
import { signatureType } from "./externals.ts";
import { emptySchema, query } from "./history.ts";
import type { HistorySession } from "./history.ts";
import { inspectDatabase, listUserNamespaces, literal, quoteIdent } from "./inspect.ts";
import type { StepTarget } from "./progress.ts";
import { noObjects } from "./scope.ts";
import { excerpt, parseScript, stepNeedsModel, transactionalStep } from "./script.ts";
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

/** The wrapper of the stand-ins of external servers. */
const serverWrapper = "__uncutsql_stand_in";

/** Masks the password of `url` in the messages of the driver's errors. */
export const redacted =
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

/** The name of the object of a privilege list, as an error message writes it. */
const privilegeTarget = (target: CommentTarget): string => {
  const kind = target.kind === "namespace" ? "schema" : target.kind;
  if (target.kind === "column") {
    return `${kind} ${target.table.schema}.${target.table.name}.${target.column}`;
  }
  if ("identity" in target) {
    const schema = "schema" in target.identity ? `${target.identity.schema}.` : "";
    return `${kind} ${schema}${target.identity.name}`;
  }
  return "name" in target ? `${kind} ${target.name}` : kind;
};

/**
 * Refuses a supplied replay database that holds a user namespace, objects in `public`, or
 * privileges, default privileges or an owner of `public` that are not the default (ADR 0074).
 */
const checkEmpty = (session: HistorySession) =>
  inTransaction(session, () =>
    Effect.gen(function* () {
      const namespaces = yield* listUserNamespaces(session);
      const model = yield* inspectDatabase(session, {
        namespaces: ["public"],
        objects: noObjects,
      }).pipe(
        Effect.mapError(
          (error) =>
            new PostgresExecutionError({
              message: `Cannot check that the replay database is empty: ${error.message}`,
            }),
        ),
      );
      const { defaultPrivileges = [], privileges = [] } = model;
      const owner = model.namespaces?.find(({ name }) => name === "public")?.options[
        "postgresql:owner"
      ];
      const access = [
        ...(typeof owner === "string" ? [`owner ${owner} of schema public`] : []),
        ...privileges.map(({ target }) => `privileges on ${privilegeTarget(target)}`),
        ...defaultPrivileges.map(
          ({ objects, role, schema }) =>
            `default privileges of role ${role} on ${objects}${schema === undefined ? "" : ` in schema ${schema}`}`,
        ),
      ];
      if (!isNonempty(model) && !access.length && namespaces.every((name) => name === "public")) {
        return;
      }
      const held = [
        ...namespaces.filter((name) => name !== "public").map((name) => `schema ${name}`),
        ...(model.extensions ?? [])
          .filter(({ name }) => name !== "plpgsql")
          .map(({ name }) => `extension ${name}`),
        ...(model.enums ?? []).map(({ name }) => `type public.${name}`),
        ...model.tables.map(({ name }) => `table public.${name}`),
        ...(model.views ?? []).map(({ name }) => `view public.${name}`),
        ...access,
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
  /** `run` on a session of a replay database, after the check of its replication role. */
  const checked =
    <F>(run: (session: HistorySession) => Effect.Effect<A, F, R>) =>
    (session: HistorySession) =>
      Effect.flatMap(verifyReplicationRole(session), () => run(session));
  if (supplied !== undefined) {
    return withClient(
      supplied,
      checked((session) => Effect.flatMap(checkEmpty(session), () => use(session))),
    ).pipe(redacted(supplied));
  }
  return target === undefined
    ? fail(compactMessage)
    : withTemporaryDatabase(target, checked(use)).pipe(redacted(target.url));
};

export interface ReplayScript<M extends { readonly id: number } = { readonly id: number }> {
  readonly migration: M;
  readonly script: Script;
}

/** The state of the replayed database after one script, with its migration identity. */
export interface ReplaySnapshot<M extends { readonly id: number } = MigrationSource> {
  readonly fingerprint: CatalogFingerprint;
  readonly migration: M;
  readonly model: DatabaseSchema;
}

/** Checks a prefix without a database: apply's run validation, then every script. */
export const checkPrefix = (
  prefix: readonly MigrationSource[],
): Effect.Effect<readonly ReplayScript<MigrationSource>[], PostgresExecutionError> =>
  Effect.gen(function* () {
    if (!migrationRun("up", prefix, undefined)) {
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

const nothingWritten = "Nothing was written to the target database.";

export interface ReplayRun {
  /** Ends the message of a failure; by default, that nothing was written to the target. */
  readonly nothingWritten?: string;
  /** Settings of this replay only, such as `extra_float_digits = 1`, applied before it runs. */
  readonly settings?: readonly string[];
}

/** The SQLSTATEs of a missing relation, function or operator, type or other object, and schema. */
const undefinedObject = new Set(["42P01", "42883", "42704", "3F000"]);

const roleHint =
  "Roles belong to the server: pass --replay-database with a database on another server to replay the statement";

/** Whether `sql` creates or renames a role, so that 42710 means the server has the new name. */
const namesNewRole = (sql: string): Effect.Effect<boolean> =>
  Effect.match(dialect.parse(`${sql};`), {
    onFailure: () => false,
    onSuccess: (statements) =>
      statements.some(({ _tag }) => _tag === "CreateRole" || _tag === "AlterRoleRename"),
  });

/** `error` with the hint about roles, when `sql`, which failed with 42710, names a new role. */
const withRoleHint = (error: PostgresExecutionError, sql: string, outcome: string) =>
  Effect.flatMap(namesNewRole(sql), (named) =>
    Effect.fail(
      named
        ? new PostgresExecutionError({
            ...error,
            message: error.message.replace(` ${outcome}`, () => ` ${roleHint}. ${outcome}`),
          })
        : error,
    ),
  );

const externalHint = "If it is an external object, declare it in the schema files";

interface StandIn {
  readonly label: string;
  readonly sql: string;
}

const qualified = (schema: string, name: string) => `${quoteIdent(schema)}.${quoteIdent(name)}`;

const typeSql = (type: unknown) => signatureType(type as DataType);

const tableStandIn = ({ columns, constraints, identity, name }: DatabaseTable): StandIn => {
  const elements = [
    ...columns.map((column) => {
      const notNull = column.constraints.some((item) => item.kind === "NotNull");
      return `${quoteIdent(column.name)} ${typeSql(column.dataType)}${notNull ? " NOT NULL" : ""}`;
    }),
    ...constraints.map((constraint) => {
      const key = (constraint.properties["columns"] as readonly string[]).map(quoteIdent);
      return `${constraint.kind === "PrimaryKey" ? "PRIMARY KEY" : "UNIQUE"} (${key.join(", ")})`;
    }),
  ];
  return {
    label: `table ${identity.schema}.${name}`,
    sql: `CREATE TABLE ${qualified(identity.schema!, name)} (${elements.join(", ")})`,
  };
};

const functionStandIn = ({ definition, identity, name, signature }: DatabaseFunction): StandIn => {
  const returns = definition["returns"] as unknown as {
    readonly setOf?: boolean;
    readonly type: DataType;
  };
  const result = typeSql(returns.type);
  const setOf = returns.setOf === true;
  const volatility = definition["volatility"];
  // A SQL function cannot return `trigger`.
  const body =
    result === "trigger"
      ? "LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'"
      : `LANGUAGE sql AS ${literal(`SELECT NULL::${result}${setOf ? " WHERE false" : ""}`)}`;
  return {
    label: `function ${identity.schema}.${name}`,
    sql: [
      `CREATE FUNCTION ${qualified(identity.schema!, name)}(${signature.map(typeSql).join(", ")})`,
      `RETURNS ${setOf ? "SETOF " : ""}${result}`,
      ...(typeof volatility === "string" ? [volatility.toUpperCase()] : []),
      body,
    ].join(" "),
  };
};

/** The declared extensions, each after the declared ones it requires. */
const orderedExtensions = (session: HistorySession, extensions: readonly DatabaseExtension[]) =>
  Effect.gen(function* () {
    // An external `plpgsql` needs no stand-in: the database holds it, or a migration dropped it.
    let pending = extensions.filter(({ name }) => name !== "plpgsql");
    if (pending.length < 2) {
      return pending;
    }
    const rows = yield* query(
      session,
      "Read the requirements of the external extensions",
      `SELECT e.name, v.requires::text[] AS requires FROM pg_available_extensions e
      JOIN pg_available_extension_versions v ON v.name = e.name AND v.version = e.default_version
      WHERE e.name IN (${pending.map(({ name }) => literal(name)).join(", ")})`,
    );
    const requires = new Map(
      rows.map((row) => [row["name"], (row["requires"] ?? []) as readonly string[]]),
    );
    const ordered: DatabaseExtension[] = [];
    while (pending.length) {
      const waiting = new Set(pending.map(({ name }) => name));
      const ready = pending.filter(
        ({ name }) => !requires.get(name)?.some((other) => waiting.has(other)),
      );
      const next = ready.length ? ready : pending;
      ordered.push(...next);
      pending = pending.filter((extension) => !next.includes(extension));
    }
    return ordered;
  });

/**
 * ADR 0074 Decision 3.1: refuses the external tablespaces and databases the replay server lacks,
 * since neither can be created in a transaction block.
 */
const checkClusterExternals = (
  session: HistorySession,
  { databases = [], tablespaces = [] }: DatabaseExternals,
  outcome: string,
) =>
  Effect.gen(function* () {
    if (!databases.length && !tablespaces.length) {
      return;
    }
    const rows = yield* query(
      session,
      "Read the databases and tablespaces of the replay server",
      `SELECT 'tablespace' AS kind, spcname::text AS name FROM pg_tablespace
      UNION ALL SELECT 'database', datname::text FROM pg_database`,
    );
    const held = new Set(rows.map((row) => JSON.stringify([row["kind"], row["name"]])));
    const missing = [
      ...tablespaces.map(({ name }) => ["tablespace", name] as const),
      ...databases.map(({ name }) => ["database", name] as const),
    ].filter((item) => !held.has(JSON.stringify(item)));
    if (missing.length) {
      return yield* fail(
        `The replay server lacks ${missing.map(([kind, name]) => `external ${kind} ${name}`).join(", ")}: a tablespace or database cannot be created in a transaction block, so create it on that server or pass --replay-database on a server that has it. ${outcome}`,
      );
    }
  });

/**
 * The stand-ins of the external roles the replay server lacks. A session that is no superuser gets
 * only the admin option on a role it creates, and `OWNER TO` needs `SET`.
 */
const roleStandIns = (session: HistorySession, { roles = [] }: DatabaseExternals) =>
  Effect.gen(function* () {
    if (!roles.length) {
      return [];
    }
    const [own] = yield* query(
      session,
      "Read the replay role",
      "SELECT current_setting('is_superuser') AS superuser",
    );
    const rows = yield* query(
      session,
      "Read the roles of the replay server",
      "SELECT rolname::text AS name FROM pg_roles",
    );
    const held = new Set(rows.map((row) => row["name"]));
    return roles
      .filter(({ name }) => !held.has(name))
      .flatMap(({ name }): readonly StandIn[] => {
        const create = { label: `role ${name}`, sql: `CREATE ROLE ${quoteIdent(name)}` };
        return own?.["superuser"] === "on"
          ? [create]
          : [
              create,
              {
                label: create.label,
                sql: `GRANT ${quoteIdent(name)} TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`,
              },
            ];
      });
  });

/**
 * ADR 0032 Decision 2: creates one stand-in for each declaration of `externals`, in dependency
 * order. Must run in the replay transaction, before the first migration.
 */
const createStandIns = (session: HistorySession, externals: DatabaseExternals, outcome: string) =>
  Effect.gen(function* () {
    const {
      enums = [],
      extensions = [],
      foreignData = [],
      functions = [],
      publications = [],
      tables = [],
    } = externals;
    yield* checkClusterExternals(session, externals, outcome);
    const wrappers = foreignData.filter(({ kind }) => kind === "foreignDataWrapper");
    const servers = foreignData.filter(({ kind }) => kind === "server");
    const schemas = new Set([
      ...[...enums, ...tables, ...functions].map(({ identity }) => identity.schema!),
      ...extensions.map(({ schema }) => schema ?? "public"),
    ]);
    // These exist in every database.
    for (const name of ["public", "pg_catalog", "information_schema"]) {
      schemas.delete(name);
    }
    const standIns: readonly StandIn[] = [
      ...(yield* roleStandIns(session, externals)),
      ...[...schemas].map((name) => ({
        label: `schema ${name}`,
        sql: `CREATE SCHEMA ${quoteIdent(name)}`,
      })),
      ...(yield* orderedExtensions(session, extensions)).map(({ name, schema }) => ({
        label: `extension ${name}`,
        // An extension with a fixed schema is created where its control file puts it.
        sql: `CREATE EXTENSION ${quoteIdent(name)}${
          schema === undefined && fixedExtensionSchema(name) !== undefined
            ? ""
            : ` SCHEMA ${quoteIdent(schema ?? "public")}`
        }`,
      })),
      ...enums.map(({ identity, name, values }) => ({
        label: `type ${identity.schema}.${name}`,
        sql: `CREATE TYPE ${qualified(identity.schema!, name)} AS ENUM (${values.map(literal).join(", ")})`,
      })),
      ...tables.map(tableStandIn),
      ...functions.map(functionStandIn),
      ...wrappers.map(({ name }) => ({
        label: `foreign data wrapper ${name}`,
        sql: `CREATE FOREIGN DATA WRAPPER ${quoteIdent(name)}`,
      })),
      ...publications.map(({ name }) => ({
        label: `publication ${name}`,
        sql: `CREATE PUBLICATION ${quoteIdent(name)}`,
      })),
      // Every external server is created on one stand-in wrapper, whatever wrapper it declared.
      ...(servers.length
        ? [
            {
              label: `foreign data wrapper ${serverWrapper}`,
              sql: `CREATE FOREIGN DATA WRAPPER ${serverWrapper}`,
            },
          ]
        : []),
      ...servers.map(({ name }) => ({
        label: `server ${name}`,
        sql: `CREATE SERVER ${quoteIdent(name)} FOREIGN DATA WRAPPER ${serverWrapper}`,
      })),
    ];
    for (const { label, sql } of standIns) {
      yield* Effect.tryPromise({
        catch: (cause) =>
          new PostgresExecutionError({
            message: `Replay cannot create the stand-in for external ${label}: ${describeServerError(cause).replace(/\.$/, "")}. ${outcome}`,
          }),
        try: () => session.query(sql),
      });
    }
  });

/** A quoted constant or identifier, or a bracket. */
const arrayToken = /'(?:[^']|'')*'|"(?:[^"]|"")*"|[[\]]/g;

/** The end of the `ARRAY[…]` constructor that starts at `start` of a deparsed expression. */
const arrayEnd = (definition: string, start: number): number => {
  let depth = 0;
  for (const { 0: token, index } of definition.slice(start).matchAll(arrayToken)) {
    depth += token === "[" ? 1 : token === "]" ? -1 : 0;
    if (token === "]" && depth === 0) {
      return start + index + 1;
    }
  }
  return definition.length;
};

/**
 * `definition` with each `ARRAY[…]` of constants written as one array constant. PostgreSQL folds
 * them so in the `CHECK` a concurrent detach adds, but not in one added from the deparsed text.
 */
const foldArrays = (session: HistorySession, definition: string) =>
  Effect.gen(function* () {
    let folded = "";
    let kept = 0;
    for (const { index } of definition.matchAll(/ANY \(ARRAY\[/g)) {
      const start = index + "ANY (".length;
      const end = arrayEnd(definition, start);
      const array = definition.slice(start, end);
      const [row] = yield* query(
        session,
        "Fold the partition constraint",
        `SELECT quote_literal((${array})::text) || '::' || pg_typeof(${array})::text AS constant`,
      );
      folded += definition.slice(kept, start) + String(row?.["constant"]);
      kept = end;
    }
    return folded + definition.slice(kept);
  });

/**
 * The partition constraint that `DETACH … CONCURRENTLY` leaves as a `CHECK` on the partition
 * (planner decision Y8): none for a hash partition, or when the table already has it.
 */
const detachedCheck = (
  session: HistorySession,
  { parent, partition }: Extract<StepTarget, { readonly kind: "detach" }>,
) =>
  Effect.gen(function* () {
    const [row] = yield* query(
      session,
      "Read the partition constraint",
      `SELECT pg_get_partition_constraintdef(c.oid) AS definition,
        ARRAY(SELECT pg_get_constraintdef(k.oid) FROM pg_constraint k
          WHERE k.conrelid = c.oid AND k.contype = 'c') AS checks
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_namespace cn ON cn.oid = c.relnamespace
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace pn ON pn.oid = p.relnamespace
      JOIN pg_partitioned_table t ON t.partrelid = p.oid
      WHERE pn.nspname = $1 AND p.relname = $2 AND cn.nspname = $3 AND c.relname = $4
        AND t.partstrat <> 'h'`,
      [parent.schema, parent.name, partition.schema, partition.name],
    );
    if (typeof row?.["definition"] !== "string") {
      return undefined;
    }
    const check = yield* foldArrays(session, row["definition"]);
    return (row["checks"] as readonly string[]).includes(`CHECK (${check})`) ? undefined : check;
  });

/** Checks a caller-supplied prefix before replaying it, retaining the sources for adoption. */
export const replay = <E = never, R = never>(
  session: HistorySession,
  prefix: readonly MigrationSource[],
  externals?: DatabaseExternals,
  use?: (snapshots: readonly ReplaySnapshot[]) => Effect.Effect<void, E, R>,
  run: ReplayRun = {},
): Effect.Effect<readonly ReplaySnapshot[], E | PostgresExecutionError, R> =>
  Effect.flatMap(checkPrefix(prefix), (scripts) =>
    replayScripts(session, scripts, externals, use, run),
  );

/**
 * ADR 0032 Decision 2: runs parsed scripts in one transaction that is always rolled back,
 * including the steps after COMMIT. It inspects the database after each script and calls
 * `use` before the rollback.
 */
export const replayScripts = <M extends { readonly id: number }, E = never, R = never>(
  session: HistorySession,
  scripts: readonly ReplayScript<M>[],
  externals?: DatabaseExternals,
  use?: (snapshots: readonly ReplaySnapshot<M>[]) => Effect.Effect<void, E, R>,
  run: ReplayRun = {},
): Effect.Effect<readonly ReplaySnapshot<M>[], E | PostgresExecutionError, R> =>
  inTransaction(session, () =>
    Effect.gen(function* () {
      const outcome = run.nothingWritten ?? nothingWritten;
      const applySettings = Effect.forEach(
        run.settings ?? [],
        (setting) => query(session, "Set up the replay", `SET LOCAL ${setting}`),
        { discard: true },
      );
      yield* applySettings;
      yield* createStandIns(session, externals ?? {}, outcome);
      const snapshots: ReplaySnapshot<M>[] = [];
      let scope = scopeOf({ snapshot: emptySchema }, externals);
      for (const { migration, script } of scripts) {
        const { id } = migration;
        const total = script.steps.at(-1)?.number ?? script.commit;
        /** The statement that failed with 42710, a duplicate object. */
        let duplicate: string | undefined;
        const statementFailure = (_: number, statement: ScriptStatement, cause: unknown) => {
          const code = (cause as { code?: string }).code ?? "";
          const hint = undefinedObject.has(code) ? ` ${externalHint}.` : "";
          if (code === "42710") {
            duplicate = statement.sql;
          }
          return new PostgresExecutionError({
            message: `Replay of migration ${id} failed at statement ${statement.number} of ${total} (${excerpt(statement.sql)}): ${describeServerError(cause).replace(/\.$/, "")}.${hint} ${outcome}`,
            migrationId: id,
            statementCount: total,
            statementNumber: statement.number,
          });
        };
        const snapshot = yield* Effect.gen(function* () {
          scope = yield* executeUp(session, id, script, scope, statementFailure);
          // The body's end reset every setting, those of this replay included.
          yield* applySettings;
          for (const step of script.steps) {
            // The state the step runs on: an earlier step may have added what it reaches.
            const model = stepNeedsModel(step) ? (yield* inspect(session, scope)).model : undefined;
            const check =
              step.target.kind === "detach"
                ? yield* detachedCheck(session, step.target)
                : undefined;
            for (const sql of yield* transactionalStep(step, model, check)) {
              yield* Effect.tryPromise({
                catch: (cause) => statementFailure(id, step, cause),
                try: () => session.query(sql),
              });
            }
          }
          return yield* inspect(session, scope);
        }).pipe(
          Effect.mapError((error) =>
            error.statementNumber === undefined
              ? new PostgresExecutionError({
                  message: `Replay of migration ${id} failed: ${error.message.replace(/\.$/, "")}. ${outcome}`,
                  migrationId: id,
                })
              : error,
          ),
          Effect.catch((error) =>
            duplicate === undefined ? Effect.fail(error) : withRoleHint(error, duplicate, outcome),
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
