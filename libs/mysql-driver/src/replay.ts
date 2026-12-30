// Replay of a migration prefix (ADR 0065 Decision 12): the checks that need no database, the
// temporary replay database, and the run of the prefix with one snapshot per migration. MySQL
// commits each DDL, so nothing can be rolled back: no statement that changes a database outside the
// replay may run. `adopt` is built on this.
import { createHash } from "node:crypto";

import { Effect } from "effect";

import { migrationRun } from "@uncutsql/core";
import type { MigrationSource } from "@uncutsql/core";
import { compareCodePoints, earlierFailure, urlWithDatabase } from "@uncutsql/core/utils";
import { dialect } from "@uncutsql/mysql";

import type { MysqlReplayQueries } from "./catalog.ts";
import { foldConnectionName } from "./connection.ts";
import type { MysqlConnection, MysqlSession } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import { fail, inspect, withConnection } from "./execution.ts";
import type { Driver, Inspection } from "./execution.ts";
import { query, text } from "./inspect.ts";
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

export interface ReplayScript {
  /** The databases that the migrations up to this one create. */
  readonly databases: readonly string[];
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

/**
 * Checks a prefix without a database: apply's run validation, every script, and that every
 * statement changes only the connection database or a database that the prefix creates. Names
 * compare exactly, which refuses more than a server that folds them would.
 */
export const checkPrefix = (
  driver: Driver,
  prefix: readonly MigrationSource[],
): Effect.Effect<readonly ReplayScript[], MysqlExecutionError> =>
  Effect.gen(function* () {
    if (!migrationRun("up", prefix, undefined)) {
      return yield* fail("Invalid migration IDs, SQL or checksums");
    }
    if (!prefix.length) {
      return yield* fail("Expected a migration prefix");
    }
    const parsed = yield* Effect.forEach(prefix, (migration) =>
      Effect.gen(function* () {
        const statements = yield* driver.script
          .checkScript(migration.sql)
          .pipe(
            Effect.mapError(
              (error) =>
                new MysqlExecutionError({ message: error.message, migrationId: migration.id }),
            ),
          );
        const read = yield* Effect.forEach(statements, (statement) =>
          Effect.map(parseStatement(migration.id, statement), (nodes) => ({
            nodes,
            number: statement.number,
          })),
        );
        return { migration, read, statements };
      }),
    );
    const created = new Set<string>();
    const scripts: ReplayScript[] = [];
    for (const { migration, read, statements } of parsed) {
      for (const { nodes } of read) {
        for (const node of nodes) {
          if (node._tag === "CreateDatabase") {
            created.add(node.name);
          }
        }
      }
      scripts.push({ databases: [...created], migration, statements });
    }
    for (const { migration, read } of parsed) {
      for (const { nodes, number } of read) {
        const outside = nodes
          .flatMap(changedDatabases)
          .find((database) => database !== undefined && !created.has(database));
        if (outside !== undefined) {
          return yield* Effect.fail(
            new MysqlExecutionError({
              message: `Cannot replay migration ${migration.id}: statement ${number} changes database ${outside}, which the migrations do not create`,
              migrationId: migration.id,
              statementNumber: number,
            }),
          );
        }
      }
    }
    if (created.size) {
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
    const quoted = `\`${name}\``;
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

/** The state of the replayed database after one migration. */
export interface ReplaySnapshot {
  readonly inspection: Inspection;
  readonly migration: MigrationSource;
}

const nothingWritten = "Nothing was written to the target database.";

/**
 * Runs one step: a statement alone, or a group of data statements in one transaction. A failed
 * group is left open: closing the replay connection rolls it back.
 */
const replayStep = (
  connection: MysqlConnection,
  step: Step,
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
 * databases after each migration.
 */
export const replayScripts = (
  driver: Driver,
  connection: MysqlConnection,
  scripts: readonly ReplayScript[],
): Effect.Effect<readonly ReplaySnapshot[], MysqlExecutionError> =>
  Effect.forEach(scripts, ({ databases, migration, statements }) =>
    Effect.gen(function* () {
      const { id } = migration;
      const total = statements.length;
      const failure = (statement: ScriptStatement, cause: unknown) =>
        new MysqlExecutionError({
          message: `Replay of migration ${id} failed at statement ${statement.number} of ${total} (${excerpt(statement.sql)}): ${describeCause(cause).replace(/\.$/, "")}. ${nothingWritten}`,
          migrationId: id,
          statementCount: total,
          statementNumber: statement.number,
        });
      for (const step of splitSteps(statements)) {
        yield* replayStep(connection, step, failure);
      }
      const inspection = yield* inspect(driver, connection, databases).pipe(
        Effect.mapError(
          (error) =>
            new MysqlExecutionError({
              message: `Replay of migration ${id} failed: ${error.message.replace(/\.$/, "")}. ${nothingWritten}`,
              migrationId: id,
            }),
        ),
      );
      return { inspection, migration };
    }),
  );
