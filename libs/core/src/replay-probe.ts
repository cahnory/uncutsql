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

/**
 * Replays `probe` after `setup` as the CLI replays a chain: the setup is schema document 0, the
 * probe migration document 1, data statements lowered to flows (ADR 0055 Decision 2). An empty
 * `setup` stands for none. Adds no dialect behaviour.
 */
export const replayProbe = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  setup: string,
  probe: string,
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
    const combined = dialect.combineSchemas([setupAst.success, probeAst.success]);
    const structure = yield* Effect.result(
      dialect.toDatabaseSchema(combined, "after", { onDataStatement: () => {} }),
    );
    if (Result.isFailure(structure)) {
      return structure.failure instanceof SchemaDiffError
        ? split(structure.failure)
        : yield* Effect.fail(structure.failure);
    }
    if (!dialect.toDataFlow) {
      return { _tag: "Replayed", diagnostics: [], flows: [] } as const;
    }
    const flows = yield* Effect.result(dialect.toDataFlow(combined));
    if (Result.isFailure(flows)) {
      return flows.failure instanceof SchemaDiffError
        ? split(flows.failure)
        : yield* Effect.fail(flows.failure);
    }
    return {
      _tag: "Replayed",
      diagnostics: [],
      flows: flows.success.filter((flow) => (flow.document ?? 0) === 1),
    } as const;
  });
