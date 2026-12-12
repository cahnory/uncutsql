import { Data, Effect, Result } from "effect";

import type { StatementFlow } from "./data-flow.ts";
import type { Dialect } from "./dialect.ts";
import { SchemaDiffError } from "./diff.ts";
import type { DiffDiagnostic } from "./diff.ts";

/** What replaying one probe after its setup gave (ADR 0055 Decision 2). */
export type ProbeReplay =
  | { readonly _tag: "ProbeUnparsed"; readonly message: string }
  | {
      readonly _tag: "Replayed";
      readonly diagnostics: readonly DiffDiagnostic[];
      /**
       * The probe's flows. They carry document index 1 in normal mode (setup is document 0), and
       * the single document 0 in one-document mode, where the probe is told apart by statement
       * index, at or after the setup's statement count.
       */
      readonly flows: readonly StatementFlow[];
    }
  | { readonly _tag: "SetupFailed"; readonly diagnostics: readonly DiffDiagnostic[] }
  | { readonly _tag: "SetupUnparsed"; readonly message: string };

class MultipartError extends Data.TaggedError("MultipartError")<{ readonly message: string }> {}

/** Replay order of two diagnostics; one without a statement comes before every statement. */
const compareLocations = (a: DiffDiagnostic, b: DiffDiagnostic) =>
  a.statement === undefined || b.statement === undefined
    ? Number(b.statement === undefined) - Number(a.statement === undefined)
    : (a.document ?? 0) - (b.document ?? 0) || a.statement - b.statement;

const inSetup = ({ document, statement }: DiffDiagnostic) =>
  statement !== undefined && (document ?? 0) === 0;

/** The outcome of a failed replay: the setup's diagnostics when it has any, else the probe's. */
const split = (error: SchemaDiffError): ProbeReplay => {
  const diagnostics = [...error.diagnostics].sort(compareLocations);
  const setup = diagnostics.filter(inSetup);
  return setup.length
    ? { _tag: "SetupFailed", diagnostics: setup }
    : { _tag: "Replayed", diagnostics: diagnostics.filter((item) => !inSetup(item)), flows: [] };
};

/** Replays one combined AST: its flows, or the failure of `toDatabaseSchema` or `toDataFlow`. */
const replayAst = <Ast, Plan, E extends Error, R>(dialect: Dialect<Ast, Plan, E, R>, ast: Ast) =>
  Effect.gen(function* () {
    const structure = yield* Effect.result(
      dialect.toDatabaseSchema(ast, "after", { onDataStatement: () => {} }),
    );
    if (Result.isFailure(structure)) {
      return Result.fail(structure.failure);
    }
    if (!dialect.toDataFlow) {
      return Result.succeed<readonly StatementFlow[]>([]);
    }
    return yield* Effect.result(dialect.toDataFlow(ast));
  });

/** The failure as an outcome through `outcome` when it is a replay error, else propagated. */
const orPropagate = <E extends Error>(
  failure: E,
  outcome: (error: SchemaDiffError) => ProbeReplay,
): Effect.Effect<ProbeReplay, E> =>
  failure instanceof SchemaDiffError ? Effect.succeed(outcome(failure)) : Effect.fail(failure);

/**
 * Replays `probe` after `setup` as the CLI replays a chain: the setup is schema document 0, the
 * probe migration document 1, data statements lowered to flows (ADR 0055 Decision 2). An empty
 * `setup` stands for none. With `oneDocument`, for a setup that leaves a transaction open, the
 * setup alone is replayed, then setup and probe as one document (Decision 2.2). Adds no dialect
 * behaviour.
 */
export const replayProbe = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  setup: string,
  probe: string,
  options?: { readonly oneDocument?: boolean },
): Effect.Effect<ProbeReplay, E | Error, R> =>
  Effect.gen(function* () {
    const setupAst = yield* Effect.result(dialect.parse(setup));
    if (Result.isFailure(setupAst)) {
      return { _tag: "SetupUnparsed", message: setupAst.failure.message } as const;
    }
    const probeAst = yield* Effect.result(dialect.parse(probe));
    if (Result.isFailure(probeAst)) {
      return { _tag: "ProbeUnparsed", message: probeAst.failure.message } as const;
    }
    if (!dialect.combineSchemas) {
      return yield* Effect.fail(
        new MultipartError({
          message: `Dialect ${dialect.name} does not support multipart schemas`,
        }),
      );
    }
    if (options?.oneDocument) {
      const alone = yield* replayAst(dialect, dialect.combineSchemas([setupAst.success]));
      if (Result.isFailure(alone)) {
        return yield* orPropagate(alone.failure, (error) => ({
          _tag: "SetupFailed",
          diagnostics: [...error.diagnostics].sort(compareLocations),
        }));
      }
      const together = yield* Effect.result(dialect.parse(`${setup}\n${probe}`));
      if (Result.isFailure(together)) {
        return { _tag: "ProbeUnparsed", message: together.failure.message } as const;
      }
      const whole = yield* replayAst(dialect, dialect.combineSchemas([together.success]));
      if (Result.isFailure(whole)) {
        return yield* orPropagate(whole.failure, (error) => ({
          _tag: "Replayed",
          diagnostics: [...error.diagnostics].sort(compareLocations),
          flows: [],
        }));
      }
      // A statement has at least one flow, so the setup's flows end at its last statement.
      const setupStatements = alone.success.reduce(
        (count, flow) => Math.max(count, flow.statement + 1),
        0,
      );
      return {
        _tag: "Replayed",
        diagnostics: [],
        flows: whole.success.filter((flow) => flow.statement >= setupStatements),
      } as const;
    }
    const combined = dialect.combineSchemas([setupAst.success, probeAst.success]);
    const replayed = yield* replayAst(dialect, combined);
    if (Result.isFailure(replayed)) {
      return yield* orPropagate(replayed.failure, split);
    }
    return {
      _tag: "Replayed",
      diagnostics: [],
      flows: replayed.success.filter((flow) => (flow.document ?? 0) === 1),
    } as const;
  });
