// The steps of a migration file (ADR 0065 Decision 4): consecutive data statements that do not
// commit implicitly form a group, run in one transaction with its progress update; every other
// statement is a step of its own.
import { Effect, Result } from "effect";

import type { MysqlConnection } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import { quoteString } from "./inspect.ts";
import { excerpt } from "./script.ts";
import type { ScriptStatement, ScriptWrite } from "./script.ts";

/** A group when its statements write (`write`), otherwise one statement. */
export type Step = readonly [ScriptStatement, ...ScriptStatement[]];

export const splitSteps = (statements: readonly ScriptStatement[]): readonly Step[] => {
  const steps: [ScriptStatement, ...ScriptStatement[]][] = [];
  for (const statement of statements) {
    const last = steps.at(-1);
    if (statement.write !== undefined && last?.[0].write !== undefined) {
      last.push(statement);
    } else {
      steps.push([statement]);
    }
  }
  return steps;
};

/** Whether `done` statements end at a step boundary, the only offsets a progress row holds. */
export const endsStep = (steps: readonly Step[], done: number): boolean =>
  done === 0 || steps.some((step) => step.at(-1)!.number === done);

export interface GroupRun<A> {
  /** Closes the connection after an unknown outcome: nothing more may run on it. */
  readonly abandon: Effect.Effect<void>;
  readonly after: (statement: number) => Effect.Effect<void>;
  readonly before: (statement: number) => Effect.Effect<void>;
  readonly connection: MysqlConnection;
  readonly down: boolean;
  readonly group: Step;
  readonly inspect: Effect.Effect<A, MysqlExecutionError>;
  readonly migrationId: number;
  readonly recordError: (message: string) => Effect.Effect<void, MysqlExecutionError>;
  readonly total: number;
  /** Moves the progress row to the group's last statement, inside the open transaction. */
  readonly updateProgress: (inspection: A) => Effect.Effect<void, MysqlExecutionError>;
}

const span = (first: number, last: number): string =>
  first === last ? `statement ${first}` : `statements ${first}–${last}`;

/** `statements 1–3`, `statement 1` or `no statement`. */
export const committedRange = (done: number): string =>
  done === 0 ? "no statement" : span(1, done);

const committedBefore = (first: number): string =>
  `${committedRange(first - 1)} ${first > 2 ? "are" : "is"} committed`;

const sentence = (text: string): string => `${text[0]!.toUpperCase()}${text.slice(1)}`;

const causeText = (cause: unknown): string => describeCause(cause).replace(/\.$/, "");

/** ER_WARNING_NOT_COMPLETE_ROLLBACK: a non-transactional table was changed. */
const incompleteRollback = 1196;

/**
 * Requires every table that the group writes to be an InnoDB base table, so that the group rolls
 * back whole and no view is written through. Fails with the reason or the server's error.
 */
export const checkGroupEngines = (
  connection: MysqlConnection,
  group: Step,
): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const writes = new Map<string, ScriptWrite>(
      group.map(({ write }) => [JSON.stringify(write), write!]),
    );
    for (const { database, table } of writes.values()) {
      const name = database === undefined ? table : `${database}.${table}`;
      const [found] = yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () =>
          connection.query(`SELECT ENGINE AS engine FROM INFORMATION_SCHEMA.TABLES
          WHERE TABLE_SCHEMA = ${database === undefined ? "DATABASE()" : quoteString(database)}
          AND TABLE_NAME = ${quoteString(table)}`),
      });
      if (found?.["engine"] !== "InnoDB") {
        return yield* Effect.fail(
          found === undefined ? `table ${name} does not exist` : `${name} is not an InnoDB table`,
        );
      }
    }
  });

/**
 * Runs one group: the InnoDB check, `START TRANSACTION`, the statements, one inspection, the
 * progress update and `COMMIT`. A known failure is rolled back and recorded; a failed `COMMIT` or
 * `ROLLBACK` leaves an unknown outcome, after which the connection is closed.
 */
export const runGroup = <A>(run: GroupRun<A>): Effect.Effect<A, MysqlExecutionError> =>
  Effect.gen(function* () {
    const { connection, group, total } = run;
    const first = group[0].number;
    const last = group.at(-1)!.number;
    const subject = `${run.down ? "The rollback of migration" : "Migration"} ${run.migrationId}`;
    const again = `run ${run.down ? "down" : "apply"} again`;
    const send = (sql: string) =>
      Effect.tryPromise({ catch: (cause) => cause, try: () => connection.query(sql) });
    /** The number of group statements sent to the server. */
    let sent = 0;
    /** The statement that is running, if one is. */
    let running: ScriptStatement | undefined;

    const where = (): string => {
      if (running !== undefined) {
        return `at statement ${running.number} of ${total} (${excerpt(running.sql)})`;
      }
      return sent === 0
        ? `before statement ${first} of ${total}`
        : `after statement ${first + sent - 1} of ${total}`;
    };
    const errorOf = (message: string) =>
      new MysqlExecutionError({
        message,
        migrationId: run.migrationId,
        ...(running === undefined
          ? {}
          : { statementCount: total, statementNumber: running.number }),
      });
    const unknown = (at: string, cause: unknown) =>
      Effect.gen(function* () {
        yield* run.abandon;
        return yield* Effect.fail(
          errorOf(
            `${subject} stopped ${at}: ${causeText(cause)}. The outcome of ${span(first, last)} is unknown; ${committedBefore(first)}. ${sentence(again)} to resume from the recorded progress.`,
          ),
        );
      });
    /** Records and returns a failure after which nothing of the group remains. */
    const stopped = (cause: unknown) =>
      Effect.gen(function* () {
        const rolledBack =
          sent === 0
            ? "No statement of its group ran"
            : `${sentence(span(first, first + sent - 1))} ${sent === 1 ? "was rolled back with its" : "were rolled back with their"} group`;
        const error = errorOf(
          `${subject} stopped ${where()}: ${causeText(cause)}. ${rolledBack}; ${committedBefore(first)}. Fix the cause, then ${again} to resume at statement ${first}.`,
        );
        yield* Effect.ignore(run.recordError(error.message));
        return yield* Effect.fail(error);
      });
    const rollBack = (cause: unknown) =>
      Effect.gen(function* () {
        const warnings = yield* Effect.result(
          Effect.andThen(send("ROLLBACK"), send("SHOW WARNINGS")),
        );
        if (Result.isFailure(warnings)) {
          return yield* unknown(
            where(),
            `${causeText(cause)}; ROLLBACK failed: ${causeText(warnings.failure)}`,
          );
        }
        if (warnings.success.some((row) => Number(row["Code"]) === incompleteRollback)) {
          return yield* unknown(
            where(),
            `${causeText(cause)}; ROLLBACK could not undo changes to a non-transactional table`,
          );
        }
        return yield* stopped(cause);
      });

    const writable = yield* Effect.result(checkGroupEngines(connection, group));
    if (Result.isFailure(writable)) {
      return yield* stopped(writable.failure);
    }

    const started = yield* Effect.result(send("START TRANSACTION"));
    if (Result.isFailure(started)) {
      return yield* rollBack(started.failure);
    }
    for (const statement of group) {
      yield* run.before(statement.number);
      running = statement;
      sent++;
      const executed = yield* Effect.result(send(statement.sql));
      if (Result.isFailure(executed)) {
        return yield* rollBack(executed.failure);
      }
      running = undefined;
      yield* run.after(statement.number);
    }
    const updated = yield* Effect.result(Effect.tap(run.inspect, run.updateProgress));
    if (Result.isFailure(updated)) {
      return yield* rollBack(updated.failure);
    }
    const committed = yield* Effect.result(send("COMMIT"));
    if (Result.isFailure(committed)) {
      return yield* unknown(`while committing ${span(first, last)} of ${total}`, committed.failure);
    }
    return updated.success;
  });
