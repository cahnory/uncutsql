// A database bound to an executor, so definitions are written and run from one handle.
// `connectEffect` gives Effects, to compose in an Effect program. `connect` gives Promises: runs
// await, failures reject with the library's errors themselves, and a transaction is a callback that
// gets a handle to run in it. The definitions and the executors are the same for both.
import { Cause, Effect, Exit, Option } from "effect";
import type { Context } from "effect";

import { run } from "./database.ts";
import type {
  Definition,
  ParamsArgument,
  ParamsOf,
  ResultOf,
  RunError,
  TargetsOf,
} from "./database.ts";
import { advisoryLock, GraphCheckError } from "./execute.ts";
import type {
  AdvisoryKey,
  AdvisoryLockOptions,
  GraphExecutor,
  TransactionOptions,
} from "./execute.ts";
import type { SqlDialect } from "./schema.ts";

// A definition of another database runs only if it targets every dialect the executor may be of.
type RunsOn<D, Targets extends SqlDialect> = [Targets] extends [TargetsOf<D>]
  ? unknown
  : { readonly targets: `✗ the definition does not target ${Exclude<Targets, TargetsOf<D>>}` };

// What `connect` needs of a database. Not `Database<...>`: checking a database against it is deep.
type Bound = { readonly targets: readonly SqlDialect[] };

type Dialects<G extends Bound> = G["targets"][number];

/** A database bound to an executor, giving Effects. */
export type ConnectedEffect<G extends Bound> = G & {
  readonly executor: GraphExecutor<Dialects<G>>;
  /** Runs a query, or a mutation in one transaction. */
  readonly run: <D extends Definition>(
    definition: D & RunsOn<D, Dialects<G>>,
    ...[params]: ParamsArgument<ParamsOf<D>>
  ) => Effect.Effect<ResultOf<D>, RunError>;
  /**
   * Runs `body` in a transaction of the executor (see `GraphExecutor["transaction"]`), with the
   * options of every dialect the database targets.
   */
  readonly transaction: GraphExecutor<Dialects<G>>["transaction"];
};

/**
 * Binds a database to an executor of a dialect it targets, for Effect programs. The definitions
 * stay values: they run on any other executor of their targets with `run`.
 */
export const connectEffect = <G extends Bound>(
  db: G,
  executor: GraphExecutor<Dialects<G>>,
): ConnectedEffect<G> =>
  ({
    ...db,
    executor,
    // The result and params types are the definition's: `ConnectedEffect["run"]` states them.
    run: (definition: Definition, ...params: [never]) =>
      run<Definition>(executor, definition, ...params),
    transaction: executor.transaction,
  }) as ConnectedEffect<G>;

/** Runs a query, or a mutation in one transaction, and resolves with its result. */
type RunPromise<T extends SqlDialect> = <D extends Definition>(
  definition: D & RunsOn<D, T>,
  ...[params]: ParamsArgument<ParamsOf<D>>
) => Promise<ResultOf<D>>;

/**
 * What `safeRun` resolves with: the result, or the library's error, typed. It never rejects for
 * those; an unexpected failure (a defect of the driver or of the library) still rejects.
 */
export type SafeResult<A> =
  | { readonly data: A; readonly success: true }
  | { readonly error: RunError; readonly success: false };

/** Runs like `run`, and resolves with the result or the error instead of rejecting. */
type SafeRunPromise<T extends SqlDialect> = <D extends Definition>(
  definition: D & RunsOn<D, T>,
  ...[params]: ParamsArgument<ParamsOf<D>>
) => Promise<SafeResult<ResultOf<D>>>;

/**
 * An open transaction: what runs through it takes part in it. Its transaction is a savepoint. A
 * transaction of PostgreSQL alone takes advisory locks.
 */
export type Transaction<T extends SqlDialect> = {
  readonly run: RunPromise<T>;
  /**
   * On PostgreSQL, a query that fails aborts the transaction: what follows is refused until it
   * rolls back. A mutation that fails does not, its savepoint undoes it alone.
   */
  readonly safeRun: SafeRunPromise<T>;
  /** A savepoint: rolled back alone when its body rejects, the transaction going on. */
  readonly transaction: <A>(body: (tx: Transaction<T>) => Promise<A>) => Promise<A>;
} & ([T] extends ["postgresql"]
  ? {
      /** Takes a PostgreSQL advisory lock until the transaction ends (see `advisoryLock`). */
      readonly advisoryLock: (key: AdvisoryKey, options?: AdvisoryLockOptions) => Promise<boolean>;
    }
  : unknown);

/** A database bound to an executor, giving Promises. */
export type Connected<G extends Bound> = G & {
  readonly executor: GraphExecutor<Dialects<G>>;
  readonly run: RunPromise<Dialects<G>>;
  readonly safeRun: SafeRunPromise<Dialects<G>>;
  /**
   * Runs `body` in a transaction: committed when it resolves, rolled back when it rejects, with
   * its rejection. What runs through `tx` takes part in it; what runs through the connection does
   * not, and on a connection that is not a pool, it waits for the transaction to end. The
   * transaction ends once the body and what it started through `tx` have settled.
   */
  readonly transaction: <A>(
    body: (tx: Transaction<Dialects<G>>) => Promise<A>,
    options?: TransactionOptions<Dialects<G>>,
  ) => Promise<A>;
};

const ENDED = "✗ this transaction has ended: run through the connection, or in a new transaction";
// The savepoint holds the connection until its body settles: a run through the handle it was opened
// from would wait for it, and the body for that run.
const SAVEPOINT_OPEN =
  "✗ a savepoint of this transaction is open: inside its body, run through the savepoint's own handle";

// Resolves with the success, or rejects with the failure itself (a library error, or what a body
// rejected with), not a wrapper.
const promised = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromiseExit(effect).then((exit) =>
    Exit.isSuccess(exit) ? exit.value : Promise.reject(Cause.squash(exit.cause)),
  );

// Resolves with the result or the library's error; rejects only with an unexpected failure.
const safely = <A, E extends RunError>(effect: Effect.Effect<A, E>): Promise<SafeResult<A>> =>
  Effect.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) {
      return { data: exit.value, success: true } as const;
    }
    const error = Cause.findErrorOption(exit.cause);
    return Option.isSome(error)
      ? ({ error: error.value, success: false } as const)
      : Promise.reject(Cause.squash(exit.cause));
  });

// The body runs with the transaction's context, captured: what runs through `tx` is in it.
const transaction = <A>(
  executor: GraphExecutor,
  body: (tx: Transaction<SqlDialect>) => Promise<A>,
  options?: TransactionOptions<SqlDialect>,
): Effect.Effect<A, RunError> =>
  executor.transaction(
    Effect.flatMap(Effect.context<never>(), (context) => {
      const handle = within(executor, context);
      return Effect.ensuring(
        Effect.promise(() => body(handle.tx)),
        Effect.promise(handle.settle),
      );
    }),
    options,
  );

const within = (executor: GraphExecutor, context: Context.Context<never>) => {
  const pending = new Set<Promise<unknown>>();
  let ended = false;
  let savepoints = 0;
  const refused = (message: string) =>
    Effect.fail(new GraphCheckError({ issues: [{ location: [], message }], message }));
  const through = <A, E, B>(
    effect: Effect.Effect<A, E>,
    settled: (effect: Effect.Effect<A, E | GraphCheckError>) => Promise<B>,
    opening = false,
  ): Promise<B> => {
    if (ended) {
      return settled(refused(ENDED));
    }
    if (savepoints > (opening ? 1 : 0)) {
      return settled(refused(SAVEPOINT_OPEN));
    }
    const running = settled(Effect.provideContext(effect, context));
    const done = () => pending.delete(running);
    running.then(done, done);
    pending.add(running);
    return running;
  };
  // Nothing runs in the transaction once it ends: what is still running is waited for first.
  const settle = (): Promise<void> => {
    if (pending.size === 0) {
      ended = true;
      return Promise.resolve();
    }
    return Promise.allSettled(pending).then(settle);
  };
  const tx = {
    run: (definition: Definition, ...params: [never]) =>
      through(run<Definition>(executor, definition, ...params), promised),
    safeRun: (definition: Definition, ...params: [never]) =>
      through(run<Definition>(executor, definition, ...params), safely),
    transaction: <A>(body: (tx: Transaction<SqlDialect>) => Promise<A>) => {
      // Counted before it opens: its body starts before `through` returns.
      savepoints += 1;
      const result = through(transaction(executor, body), promised, true);
      const close = () => {
        savepoints -= 1;
      };
      result.then(close, close);
      return result;
    },
    ...(executor.dialect === "postgresql"
      ? {
          advisoryLock: (key: AdvisoryKey, options?: AdvisoryLockOptions) =>
            through(advisoryLock(executor as GraphExecutor<"postgresql">, key, options), promised),
        }
      : {}),
  } as Transaction<SqlDialect>;
  return { settle, tx };
};

/**
 * Binds a database to an executor of a dialect it targets: runs and transactions give Promises.
 * The definitions stay values: they run on any other executor of their targets.
 */
export const connect = <G extends Bound>(
  db: G,
  executor: GraphExecutor<Dialects<G>>,
): Connected<G> =>
  ({
    ...db,
    executor,
    // The result and params types are the definition's: `Connected["run"]` states them.
    run: (definition: Definition, ...params: [never]) =>
      promised(run<Definition>(executor, definition, ...params)),
    safeRun: (definition: Definition, ...params: [never]) =>
      safely(run<Definition>(executor, definition, ...params)),
    transaction: <A>(
      body: (tx: Transaction<SqlDialect>) => Promise<A>,
      options?: TransactionOptions<SqlDialect>,
    ) => promised(transaction(executor, body, options)),
  }) as Connected<G>;
