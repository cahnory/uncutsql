// Replay of a migration prefix (ADR 0065 Decision 12): the checks that need no database, the
// temporary and the supplied replay database, and the run of the prefix with one snapshot per
// migration. MySQL commits each DDL, so nothing can be rolled back: no statement that changes a
// database outside the replay may run, and everything a replay creates is dropped. `adopt` and
// `compact` are built on this.
import { createHash } from "node:crypto";

import { Effect } from "effect";

import { migrationRun } from "@uncutsql/core";
import type { DatabaseExternals, DatabaseTable, MigrationSource } from "@uncutsql/core";
import { compareCodePoints, earlierFailure, urlWithDatabase } from "@uncutsql/core/utils";
import { dialect } from "@uncutsql/mysql";

import type { MysqlReplayQueries } from "./catalog.ts";
import { foldConnectionName, readConnectionIdentity } from "./connection.ts";
import type { MysqlConnection, MysqlSession } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import { fail, inspect, withConnection } from "./execution.ts";
import type { Driver, Inspection } from "./execution.ts";
import { checkRepeatExternals, columnTypeText } from "./externals.ts";
import { lockName, releaseLock, tryAcquireLock } from "./history.ts";
import { query, quoteName, text } from "./inspect.ts";
import { externalCheckOptions } from "./profile.ts";
import { excerpt } from "./script.ts";
import type { ScriptStatement } from "./script.ts";
import { checkGroupEngines, splitSteps } from "./steps.ts";
import type { Step } from "./steps.ts";

const replayPrefix = "__uncutsql_replay_";

/** ER_DBACCESS_DENIED_ERROR. */
const accessDenied = 1044;

type Statement = Effect.Success<ReturnType<typeof dialect.parse>>[number];

/** The databases whose objects or rows `statement` changes; `undefined` is the connection's. */
const changedDatabases = (statement: Statement): readonly (string | undefined)[] => {
  switch (statement._tag) {
    case "AlterDatabase":
    case "DropDatabase":
      return [statement.name];
    case "CreateIndex":
    case "CreateTable":
    case "CreateView":
      return [statement.database];
    case "AlterTable":
    case "Delete":
    case "Insert":
    case "Truncate":
    case "Update":
      return [statement.table.database];
    case "DropTable":
      return statement.tables.map(({ database }) => database);
    case "DropView":
      return statement.views.map(({ database }) => database);
    case "RenameTable":
      return statement.renames.flatMap(({ from, to }) => [from.database, to.database]);
    // A new database changes none that exists, and a declaration changes nothing.
    case "CreateDatabase":
    case "DeclareExternalTable":
      return [];
  }
};

type DatabaseStatement = Extract<Statement, { readonly _tag: "CreateDatabase" | "DropDatabase" }>;

const alreadyExists = (name: string): string =>
  `uncutsql creates the databases it declares; ${name} already exists on the replay server`;

export interface ReplayScript {
  /** The databases that statements name as the ones they change, by statement number. */
  readonly changes: readonly { readonly database: string; readonly number: number }[];
  /** The databases that the migrations up to this one create. */
  readonly databases: readonly string[];
  /** The statements that create or drop a database, by statement number. */
  readonly databaseStatements: ReadonlyMap<number, DatabaseStatement>;
  readonly migration: MigrationSource;
  readonly statements: readonly ScriptStatement[];
}

const parseStatement = (migrationId: number, { number, sql }: ScriptStatement) =>
  dialect.parse(sql).pipe(
    Effect.mapError(
      (cause) =>
        new MysqlExecutionError({
          message: `Cannot replay migration ${migrationId}: statement ${number} (${excerpt(sql)}): ${cause.message}`,
          migrationId,
        }),
    ),
  );

/** Refuses the first statement that changes a database outside `allowed`. Names compare exactly. */
const checkChanges = (
  scripts: readonly ReplayScript[],
  allowed: ReadonlySet<string>,
): Effect.Effect<void, MysqlExecutionError> => {
  for (const { changes, migration } of scripts) {
    const outside = changes.find(({ database }) => !allowed.has(database));
    if (outside !== undefined) {
      return Effect.fail(
        new MysqlExecutionError({
          message: `Cannot replay migration ${migration.id}: statement ${outside.number} changes database ${outside.database}, which the migrations do not create`,
          migrationId: migration.id,
          statementNumber: outside.number,
        }),
      );
    }
  }
  return Effect.void;
};

const createdDatabases = (scripts: readonly ReplayScript[]): readonly string[] =>
  scripts.at(-1)?.databases ?? [];

/** The checked script of `migration`, adding to `created` the databases that it creates. */
export const readScript = (
  driver: Driver,
  migration: MigrationSource,
  created: Set<string>,
): Effect.Effect<ReplayScript, MysqlExecutionError> =>
  Effect.gen(function* () {
    const statements = yield* driver.script
      .checkScript(migration.sql)
      .pipe(
        Effect.mapError(
          (error) => new MysqlExecutionError({ message: error.message, migrationId: migration.id }),
        ),
      );
    const changes: { database: string; number: number }[] = [];
    const databaseStatements = new Map<number, DatabaseStatement>();
    for (const statement of statements) {
      for (const node of yield* parseStatement(migration.id, statement)) {
        if (node._tag === "CreateDatabase") {
          created.add(node.name);
        }
        if (node._tag === "CreateDatabase" || node._tag === "DropDatabase") {
          databaseStatements.set(statement.number, node);
        }
        for (const database of changedDatabases(node)) {
          if (database !== undefined) {
            changes.push({ database, number: statement.number });
          }
        }
      }
    }
    return { changes, databases: [...created], databaseStatements, migration, statements };
  });

/**
 * Checks a prefix without a database: apply's run validation, every script, and that every
 * statement changes only the connection database or a database that the prefix creates. Names
 * compare exactly, which refuses more than a server that folds them would.
 *
 * `externalDatabases` is given for a supplied replay database: statements may then change one of
 * them, which {@link replaySupplied} allows only when its server lacks it. Without it the replay
 * runs on the target's server, and a prefix that creates databases is refused.
 */
export const checkPrefix = (
  driver: Driver,
  prefix: readonly MigrationSource[],
  externalDatabases?: readonly string[],
): Effect.Effect<readonly ReplayScript[], MysqlExecutionError> =>
  Effect.gen(function* () {
    if (!migrationRun("up", prefix, undefined)) {
      return yield* fail("Invalid migration IDs, SQL or checksums");
    }
    if (!prefix.length) {
      return yield* fail("Expected a migration prefix");
    }
    const created = new Set<string>();
    const scripts = yield* Effect.forEach(prefix, (migration) =>
      readScript(driver, migration, created),
    );
    yield* checkChanges(scripts, new Set([...created, ...(externalDatabases ?? [])]));
    if (externalDatabases === undefined && created.size) {
      return yield* fail(
        `Migrations ${prefix[0]!.id} to ${prefix.at(-1)!.id} create databases (${[...created].toSorted(compareCodePoints).join(", ")}): replaying them on the target's server would collide with the existing ones. Pass --replay-database with an empty database on another MySQL 8.4 server`,
      );
    }
    return scripts;
  });

export interface ReplayTarget {
  /** The target's database name. */
  readonly database: string;
  readonly lowerCaseTableNames: number;
  /** The open session on the target, which holds its migration lock. */
  readonly session: MysqlSession;
  readonly url: string;
}

/**
 * Runs `use` on a connection to a temporary database on the target's server, with the target
 * database's default charset and collation, dropped however `use` ends. The target's migration
 * lock serializes runs on its name, so a database of that name is left over from a stopped run.
 */
export const withReplayDatabase = <A, E, R>(
  driver: Driver,
  queries: MysqlReplayQueries,
  target: ReplayTarget,
  use: (connection: MysqlConnection, serverVersion: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | MysqlExecutionError, R> =>
  Effect.gen(function* () {
    const name = `${replayPrefix}${createHash("sha256")
      .update(foldConnectionName(target.database, target.lowerCaseTableNames), "utf8")
      .digest("hex")
      .slice(0, 16)}`;
    const quoted = quoteName(name);
    const [defaults] = yield* query(
      target.session,
      queries.databaseDefaults(),
      "Read the target database's charset",
    );
    const run = (sql: string, message: (cause: unknown) => string) =>
      Effect.tryPromise({
        catch: (cause) => new MysqlExecutionError({ message: message(cause) }),
        try: () => target.session.query(sql),
      });
    const failed = (action: "create" | "drop", cause: unknown): string =>
      `Cannot ${action} the replay database ${quoted} on the target's server: ${describeCause(cause).replace(/\.$/, "")}`;
    const refused = (action: "create" | "drop") => (cause: unknown) =>
      (cause as { errno?: unknown }).errno === accessDenied
        ? `${failed(action, cause)}. Grant CREATE and DROP on it to this account, or pass --replay-database with an empty database on a MySQL 8.4 server.`
        : failed(action, cause);
    const create = Effect.andThen(
      run(`DROP DATABASE IF EXISTS ${quoted}`, refused("drop")),
      run(
        `CREATE DATABASE ${quoted} CHARACTER SET ${text(defaults?.["charset"])} COLLATE ${text(defaults?.["coll"])}`,
        refused("create"),
      ),
    );
    // Interruption is held back until the database is dropped.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* create;
        const exit = yield* Effect.exit(
          restore(
            withConnection(
              driver,
              urlWithDatabase(target.url, name),
              (connection, _, serverVersion) => use(connection, serverVersion),
            ),
          ),
        );
        const drop = `DROP DATABASE ${quoted}`;
        yield* run(drop, (cause) => {
          return `${earlierFailure(exit, describeCause)}${failed("drop", cause)}. Drop it with ${drop}.`;
        });
        return yield* exit;
      }),
    );
  });

/**
 * Runs `use` on a connection to the supplied replay database `url`, which must be an empty database
 * of a MySQL 8.4 server. Its migration lock is held for the duration and never waited for: `url`
 * can name the target, whose lock the caller holds in another session.
 */
export const withSuppliedDatabase = <A, E, R>(
  driver: Driver,
  queries: MysqlReplayQueries,
  url: string,
  use: (connection: MysqlConnection, serverVersion: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | MysqlExecutionError, R> =>
  withConnection(driver, url, (connection, parsed, serverVersion) =>
    Effect.gen(function* () {
      const { lowerCaseTableNames } = yield* readConnectionIdentity(connection, parsed);
      const lock = lockName(parsed.database, lowerCaseTableNames);
      if (!(yield* tryAcquireLock(connection, parsed.database, lock))) {
        return yield* fail(
          `The replay database ${parsed.database} is in use: another uncutsql run holds its migration lock`,
        );
      }
      const locked = Effect.gen(function* () {
        const held = yield* query(connection, queries.contents(), "Read the replay database");
        if (held.length) {
          const named = held
            .slice(0, 3)
            .map((row) => `${text(row["kind"])} ${parsed.database}.${text(row["name"])}`);
          const more = held.length > 3 ? ` and ${held.length - 3} more` : "";
          return yield* fail(
            `The replay database must be empty: it holds ${named.join(", ")}${more}`,
          );
        }
        return yield* use(connection, serverVersion);
      });
      return yield* Effect.ensuring(locked, releaseLock(connection, lock));
    }),
  );

/** The state of the replayed database after one migration. */
export interface ReplaySnapshot {
  readonly inspection: Inspection;
  readonly migration: MigrationSource;
}

/** What a replay whose databases are dropped afterwards records about them. */
export interface ReplayRecorder {
  /** The databases that this run created and has not dropped since. */
  readonly created: string[];
  readonly exists: (name: string) => Effect.Effect<boolean, MysqlExecutionError>;
  readonly lowerCaseTableNames: number;
}

/**
 * Runs a `CREATE DATABASE` or `DROP DATABASE` statement, keeping `recorder.created` exact. A
 * database that the run did not create is never recorded, so `IF NOT EXISTS` on one is refused:
 * the server's migration lock does not keep another session from creating it.
 */
const replayDatabaseStatement = (
  connection: MysqlConnection,
  statement: ScriptStatement,
  node: DatabaseStatement,
  { created, exists, lowerCaseTableNames }: ReplayRecorder,
  failure: (statement: ScriptStatement, cause: unknown) => MysqlExecutionError,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const folded = foldConnectionName(node.name, lowerCaseTableNames);
    const index = created.findIndex(
      (name) => foldConnectionName(name, lowerCaseTableNames) === folded,
    );
    const send = (sql: string) =>
      Effect.tryPromise({
        catch: (cause) => failure(statement, cause),
        try: () => connection.query(sql),
      });
    const unowned = node._tag === "CreateDatabase" && node.ifNotExists && index < 0;
    if (unowned && (yield* exists(node.name))) {
      return yield* fail(alreadyExists(node.name));
    }
    // Uninterruptible, so that the record never differs from what the server holds.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* send(statement.sql);
        if (node._tag === "DropDatabase") {
          if (index >= 0) {
            created.splice(index, 1);
          }
          return;
        }
        if (index >= 0) {
          return;
        }
        // ER_DB_CREATE_EXISTS: another session created the database since the lookup.
        if (unowned && (yield* send("SHOW WARNINGS")).some((row) => Number(row["Code"]) === 1007)) {
          return yield* fail(alreadyExists(node.name));
        }
        created.push(node.name);
      }),
    );
  });

/**
 * Runs one step: a statement alone, or a group of data statements in one transaction. A failed
 * group is left open: the cleanup or the closing of the replay connection rolls it back. With a
 * `recorder`, the databases that statements create and drop are recorded.
 */
const replayStep = (
  connection: MysqlConnection,
  step: Step,
  databaseStatements: ReplayScript["databaseStatements"],
  recorder: ReplayRecorder | undefined,
  failure: (statement: ScriptStatement, cause: unknown) => MysqlExecutionError,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [first] = step;
    const send = (statement: ScriptStatement, sql: string) =>
      Effect.tryPromise({
        catch: (cause) => failure(statement, cause),
        try: () => connection.query(sql),
      });
    if (first.write === undefined) {
      const node = databaseStatements.get(first.number);
      if (node !== undefined && recorder !== undefined) {
        yield* replayDatabaseStatement(connection, first, node, recorder, failure);
        return;
      }
      yield* send(first, first.sql);
      return;
    }
    yield* checkGroupEngines(connection, step).pipe(
      Effect.mapError((cause) => failure(first, cause)),
    );
    yield* send(first, "START TRANSACTION");
    for (const statement of step) {
      yield* send(statement, statement.sql);
    }
    yield* send(step.at(-1)!, "COMMIT");
  });

/**
 * Runs the scripts on `connection`, without history, progress or test events, and inspects the
 * databases after each migration. `outcome` ends the message of a failure. `recorder` is given
 * when the databases that the run creates are to be dropped.
 */
export const replayScripts = (
  driver: Driver,
  connection: MysqlConnection,
  scripts: readonly ReplayScript[],
  outcome: string,
  recorder?: ReplayRecorder,
): Effect.Effect<readonly ReplaySnapshot[], MysqlExecutionError> =>
  Effect.forEach(scripts, ({ databases, databaseStatements, migration, statements }) =>
    Effect.gen(function* () {
      const { id } = migration;
      const total = statements.length;
      const failure = (statement: ScriptStatement, cause: unknown) =>
        new MysqlExecutionError({
          message: `Replay of migration ${id} failed at statement ${statement.number} of ${total} (${excerpt(statement.sql)}): ${describeCause(cause).replace(/\.$/, "")}. ${outcome}`,
          migrationId: id,
          statementCount: total,
          statementNumber: statement.number,
        });
      for (const step of splitSteps(statements)) {
        yield* replayStep(connection, step, databaseStatements, recorder, failure);
      }
      const inspection = yield* inspect(driver, connection, databases).pipe(
        Effect.mapError(
          (error) =>
            new MysqlExecutionError({
              message: `Replay of migration ${id} failed: ${error.message.replace(/\.$/, "")}. ${outcome}`,
              migrationId: id,
            }),
        ),
      );
      return { inspection, migration };
    }),
  );

/** One empty InnoDB table per declaration: its columns, `NOT NULL` and keys. */
const standInTable = ({ columns, constraints, identity, name }: DatabaseTable): string => {
  const elements = [
    ...columns.map((column) => {
      const notNull = column.constraints.some((item) => item.kind === "NotNull");
      return `${quoteName(column.name)} ${columnTypeText(column.dataType)}${notNull ? " NOT NULL" : ""}`;
    }),
    ...constraints.map((constraint) => {
      const key = (constraint.properties["columns"] as readonly string[]).map(quoteName);
      return `${constraint.kind === "PrimaryKey" ? "PRIMARY KEY" : "UNIQUE"} (${key.join(", ")})`;
    }),
  ];
  return `CREATE TABLE ${quoteName(identity.schema!)}.${quoteName(name)} (${elements.join(", ")}) ENGINE=InnoDB`;
};

/** Creates the stand-ins of `tables`, adding to `created` each database as soon as it exists. */
const createStandIns = (
  connection: MysqlConnection,
  tables: readonly DatabaseTable[],
  lowerCaseTableNames: number,
  created: string[],
  outcome: string,
) =>
  Effect.gen(function* () {
    const databases = new Set<string>();
    for (const table of tables) {
      const database = table.identity.schema!;
      const run = (sql: string) =>
        Effect.tryPromise({
          catch: (cause) =>
            new MysqlExecutionError({
              message: `Replay cannot create the stand-in for external table ${database}.${table.name}: ${describeCause(cause).replace(/\.$/, "")}. ${outcome}`,
            }),
          try: () => connection.query(sql),
        });
      const folded = foldConnectionName(database, lowerCaseTableNames);
      if (!databases.has(folded)) {
        // Uninterruptible, so that no database is created without being recorded.
        yield* Effect.uninterruptible(
          Effect.tap(run(`CREATE DATABASE ${quoteName(database)}`), () =>
            Effect.sync(() => created.push(database)),
          ),
        );
        databases.add(folded);
      }
      yield* run(standInTable(table));
    }
  });

/**
 * Drops `databases` and every view and table of the replay database `database`, trying each, and
 * returns what could not be dropped with the first cause.
 */
const cleanUp = (
  queries: MysqlReplayQueries,
  connection: MysqlConnection,
  database: string,
  databases: readonly string[],
) =>
  Effect.gen(function* () {
    const remaining: string[] = [];
    let first: string | undefined;
    const attempt = (sql: string, label: string) =>
      Effect.tryPromise({
        catch: (cause) => cause,
        try: () => connection.query(sql),
      }).pipe(
        Effect.catch((cause) =>
          Effect.sync(() => {
            first ??= describeCause(cause).replace(/\.$/, "");
            remaining.push(label);
            return [];
          }),
        ),
      );
    // A failed group of data statements is still open.
    yield* attempt("ROLLBACK", "an open transaction");
    yield* attempt("SET SESSION foreign_key_checks = 0", "the objects below");
    for (const name of databases) {
      yield* attempt(`DROP DATABASE IF EXISTS ${quoteName(name)}`, `database ${name}`);
    }
    for (const row of yield* attempt(queries.contents(), `the tables and views of ${database}`)) {
      const kind = text(row["kind"]);
      const name = text(row["name"]);
      if (kind === "table" || kind === "view") {
        yield* attempt(
          `DROP ${kind.toUpperCase()} ${quoteName(database)}.${quoteName(name)}`,
          `${kind} ${database}.${name}`,
        );
      }
    }
    yield* attempt("SET SESSION foreign_key_checks = 1", "foreign_key_checks = 0");
    return first === undefined
      ? undefined
      : `Cannot clean up the replay server: ${first}. Drop what remains yourself: ${remaining.join(", ")}.`;
  });

/**
 * Replays `scripts` on the connection of {@link withSuppliedDatabase}. The server must lack the
 * databases that the prefix creates. An external database that it lacks is created with one
 * stand-in per declared table; one that it has is only read, and must match the declarations.
 * `onTip` reads the databases after the last migration, before the cleanup. Whatever the outcome,
 * everything the replay created is dropped, so it can run again; a database that another session
 * created during the run is kept.
 */
export const replaySupplied = (
  driver: Driver,
  queries: MysqlReplayQueries,
  connection: MysqlConnection,
  scripts: readonly ReplayScript[],
  externals: DatabaseExternals | undefined,
  outcome: string,
  onTip?: (snapshots: readonly ReplaySnapshot[]) => Effect.Effect<void, MysqlExecutionError>,
): Effect.Effect<readonly ReplaySnapshot[], MysqlExecutionError> =>
  Effect.gen(function* () {
    const identity = yield* readConnectionIdentity(connection);
    const exists = (name: string) =>
      Effect.map(
        query(connection, queries.database(name), "Read the replay server's databases"),
        (rows) => rows.length > 0,
      );
    const prefixDatabases = createdDatabases(scripts);
    for (const name of prefixDatabases) {
      if (yield* exists(name)) {
        return yield* fail(alreadyExists(name));
      }
    }
    const missing: DatabaseTable[] = [];
    const present: DatabaseTable[] = [];
    for (const table of externals?.tables ?? []) {
      const { schema } = table.identity;
      (schema === undefined || (yield* exists(schema)) ? present : missing).push(table);
    }
    const options = externalCheckOptions(driver.profile, identity);
    if (externals !== undefined && options !== undefined) {
      yield* checkRepeatExternals(
        connection,
        "up",
        { ...externals, tables: present },
        undefined,
        options,
      );
    }
    yield* checkChanges(
      scripts,
      new Set([...prefixDatabases, ...missing.map((table) => table.identity.schema!)]),
    );
    const created: string[] = [];
    const recorder = { created, exists, lowerCaseTableNames: identity.lowerCaseTableNames };
    // Interruption is held back until what the replay created is dropped.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          restore(
            Effect.andThen(
              createStandIns(connection, missing, identity.lowerCaseTableNames, created, outcome),
              Effect.tap(
                replayScripts(driver, connection, scripts, outcome, recorder),
                (snapshots) => onTip?.(snapshots) ?? Effect.void,
              ),
            ),
          ),
        );
        const left = yield* cleanUp(queries, connection, identity.database, created);
        if (left !== undefined) {
          return yield* fail(`${earlierFailure(exit, describeCause)}${left}`);
        }
        return yield* exit;
      }),
    );
  });
