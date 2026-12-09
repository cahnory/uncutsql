// The driver's one internal interface to D1 (ADR 0016 Decision 4): `batch(statements) → results`,
// committed as one transaction. Local targets use Miniflare's D1 binding.
import { Effect } from "effect";

import { D1ExecutionError, describeCause } from "./error.ts";
import type { D1LocalTarget } from "./target.ts";

/** The result of one statement of a batch. */
export interface D1StatementResult {
  readonly changes: number;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

/**
 * A statement of a batch: SQL text, or SQL with `?` parameters. Parameters keep large values (the
 * history's snapshot) out of the statement text, which D1 limits to 100,000 bytes (D1-7).
 */
export type D1Statement = string | { readonly params: readonly unknown[]; readonly sql: string };

/** A connection to one D1 database. `batch` runs its statements in order, in one transaction. */
export interface D1Transport {
  readonly batch: (
    statements: readonly D1Statement[],
  ) => Effect.Effect<readonly D1StatementResult[], D1ExecutionError>;
  readonly close: () => Effect.Effect<void>;
}

/** The members of a Worker's `D1Database` binding the driver uses. */
export interface D1Binding {
  batch(statements: readonly D1PreparedStatement[]): Promise<readonly D1BindingResult[]>;
  prepare(sql: string): D1PreparedStatement;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<D1BindingResult>;
}

export interface D1BindingResult {
  readonly meta?: { readonly changes?: number };
  readonly results?: readonly Record<string, unknown>[];
}

/** The members of `miniflare` the local transport uses. */
export interface MiniflareModule {
  readonly Miniflare: new (options: Record<string, unknown>) => {
    dispose(): Promise<void>;
    getD1Database(binding: string): Promise<unknown>;
  };
}

export const missingMiniflare = "Install miniflare to use d1-local targets";

const loadMiniflare = (): Promise<MiniflareModule> =>
  import("miniflare") as unknown as Promise<MiniflareModule>;

/** A transport over a D1 binding; `dispose` releases whatever provides the binding. */
export const bindingTransport = (
  binding: D1Binding,
  dispose: () => Promise<void>,
): D1Transport => ({
  batch: (statements) =>
    statements.length
      ? Effect.tryPromise({
          catch: (cause) => new D1ExecutionError({ message: describeCause(cause) }),
          try: () =>
            binding.batch(
              statements.map((statement) =>
                typeof statement === "string"
                  ? binding.prepare(statement)
                  : binding.prepare(statement.sql).bind(...statement.params),
              ),
            ),
        }).pipe(
          Effect.map((results) =>
            results.map((result) => ({
              changes: result.meta?.changes ?? 0,
              rows: result.results ?? [],
            })),
          ),
        )
      : Effect.succeed([]),
  close: () => Effect.promise(() => dispose().catch(() => undefined)),
});

/** Where a Miniflare D1 database lives: a directory, or `false` for an in-memory database. */
export interface MiniflareDatabase {
  readonly databaseId: string;
  readonly persist: string | false;
}

/**
 * Starts Miniflare with one D1 binding to `databaseId`, as `wrangler dev` does, and returns the
 * binding with Miniflare's `dispose`. `miniflare` is imported only here. `options` are passed to
 * Miniflare as they are (the tests capture the runtime's output).
 */
export const openMiniflare = (
  database: MiniflareDatabase,
  load: () => Promise<MiniflareModule> = loadMiniflare,
  options: Readonly<Record<string, unknown>> = {},
): Effect.Effect<{ binding: unknown; dispose: () => Promise<void> }, D1ExecutionError> =>
  Effect.gen(function* () {
    const { Miniflare } = yield* Effect.tryPromise({
      catch: (cause) =>
        new D1ExecutionError({
          message:
            (cause as { code?: string } | undefined)?.code === "ERR_MODULE_NOT_FOUND"
              ? missingMiniflare
              : `${missingMiniflare}: ${describeCause(cause)}`,
        }),
      try: load,
    });
    const notStarted = (cause: unknown) =>
      new D1ExecutionError({ message: `Miniflare could not start: ${describeCause(cause)}` });
    const miniflare = yield* Effect.try({
      catch: notStarted,
      try: () =>
        new Miniflare({
          ...options,
          d1Databases: { DB: database.databaseId },
          d1Persist: database.persist,
          modules: true,
          script: "export default {};",
        }),
    });
    const binding: unknown = yield* Effect.tryPromise({
      catch: notStarted,
      try: () => miniflare.getD1Database("DB"),
    }).pipe(
      Effect.tapError(() => Effect.promise(() => miniflare.dispose().catch(() => undefined))),
    );
    return { binding, dispose: () => miniflare.dispose() };
  });

/** The transport of a `d1-local://` target: Miniflare's D1 in the target's directory. */
export const localTransport = (
  target: D1LocalTarget,
  load?: () => Promise<MiniflareModule>,
): Effect.Effect<D1Transport, D1ExecutionError> =>
  Effect.map(
    openMiniflare({ databaseId: target.databaseId, persist: target.persist }, load),
    (open) => bindingTransport(open.binding as D1Binding, open.dispose),
  );
