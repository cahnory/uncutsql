// The precondition failures of toDatabaseSchema that the language service shows for one document
// (ADR 0036 Decision 6). Another document may declare what this one never does. The frame runs
// the dialect's replay and lets the dialect adapter decide which diagnostics are external to the
// document, which statements failed, and the result shape (ADR 0065 Decision 2.2).
import { Effect } from "effect";

import { SchemaDiffError } from "./diff.ts";
import type { DiffDiagnostic } from "./diff.ts";

/** The accumulators `scriptDiagnosticsFrame` fills, in diagnostic order. */
export interface ScriptDiagnosticAccumulator {
  /** The statements that did not apply. */
  readonly failed: Set<number>;
  /** Whether conversion failed for a reason other than a dependency in another document. */
  localFailure: boolean;
  /** The diagnostics to show, by statement index, in order. */
  readonly shown: Map<number, DiffDiagnostic[]>;
}

/**
 * The dialect adapter of `scriptDiagnosticsFrame`. It controls which replay failures carry no
 * diagnostics, which diagnostics are suppressed as external to the document, how each kept
 * diagnostic moves `failed`, `shown` and the local-failure flag, and the result shape.
 */
export interface ScriptDiagnosticsAdapter<S, R> {
  /**
   * Whether a replay failure carries no diagnostics to show. Defaults to failures that are not a
   * `SchemaDiffError`.
   */
  readonly empty?: (failure: unknown) => boolean;
  /** Records one diagnostic the visitor did not suppress, in diagnostic order. */
  readonly record: (
    accumulator: ScriptDiagnosticAccumulator,
    diagnostic: DiffDiagnostic,
    index: number | undefined,
    statement: S | undefined,
  ) => void;
  /** The result shape, read from the accumulators. */
  readonly result: (accumulator: ScriptDiagnosticAccumulator) => R;
  /**
   * Builds the visitor that suppresses the diagnostics about objects another document may
   * declare, constructed once per failed script. `statement` and `index` are `undefined` for a
   * diagnostic that names no statement; a `true` answer skips the diagnostic entirely.
   */
  readonly visitor: (
    statements: readonly S[],
  ) => (statement: S | undefined, diagnostic: DiffDiagnostic, index: number | undefined) => boolean;
}

/**
 * The script diagnostics frame: replays one document through the injected `replay`, run with
 * `Effect.runSync(Effect.result(...))`. A success, or a failure the adapter calls empty, gives
 * the adapter's result of untouched accumulators without building a visitor. Any other failure
 * builds the adapter's visitor once, then lets it suppress external diagnostics and record the
 * rest, in diagnostic order.
 */
export const scriptDiagnosticsFrame = <S, R>(
  statements: readonly S[],
  replay: (statements: readonly S[]) => Effect.Effect<unknown, unknown>,
  adapter: ScriptDiagnosticsAdapter<S, R>,
): R => {
  const accumulator: ScriptDiagnosticAccumulator = {
    failed: new Set(),
    localFailure: false,
    shown: new Map(),
  };
  const result = Effect.runSync(Effect.result(replay(statements)));
  if (result._tag === "Success") {
    return adapter.result(accumulator);
  }
  const failure: unknown = result.failure;
  if (adapter.empty?.(failure) ?? !(failure instanceof SchemaDiffError)) {
    return adapter.result(accumulator);
  }
  const visit = adapter.visitor(statements);
  for (const diagnostic of (failure as SchemaDiffError).diagnostics) {
    const index = diagnostic.statement;
    const statement = index === undefined ? undefined : statements[index];
    if (visit(statement, diagnostic, index)) {
      continue;
    }
    adapter.record(accumulator, diagnostic, index, statement);
  }
  return adapter.result(accumulator);
};
