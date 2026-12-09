// The rebase decision document of ADR 0037 Decisions 3 and 4. It holds file names and statement
// numbers, which core does not know, so it is decoded, validated and merged here.

import { Effect } from "effect";

import { ApplicationError } from "./chain.ts";

export type RebaseResolution =
  | { readonly action: "pending" }
  | { readonly action: "skip" }
  | { readonly action: "retarget"; readonly target: string }
  /** `from`, a branch migration's up file name, answers the final decision only. */
  | { readonly action: "regenerate"; readonly from?: string }
  /** Carries the statement as is; answers a decision about a carried statement. */
  | { readonly action: "keep" }
  /** Answer an `overlap`: the carried statement, or the regenerated one. */
  | { readonly action: "keep_carried" }
  | { readonly action: "keep_regenerated" };

export interface RebaseDecision {
  readonly code: string;
  /**
   * `<branch file sha256>/<statement>`, `<branch file sha256>/parse` or `final`; about a carried
   * statement, `<branch file sha256>/<up|down>/<statement key>/<concurrent|overlap|analysis>` (ADR 0050).
   */
  readonly id: string;
  readonly message: string;
  /** The branch migration's up file name; absent on the final decision. */
  readonly migration?: string;
  readonly resolution: RebaseResolution;
  /** 1-based, counted in the branch's original file; absent on the parse and final decisions. */
  readonly statement?: number;
}

/** The ids of the questions about carried statements end with their kind. */
const carriedId = /^[^/]+\/(up|down)\/[^/]+\/(concurrent|overlap|analysis)$/;

export const decisionKind = (id: string) =>
  id === "final"
    ? "final"
    : id.endsWith("/parse")
      ? "parse"
      : ((carriedId.exec(id)?.[2] as "analysis" | "concurrent" | "overlap" | undefined) ??
        "statement");

/** How messages name what a decision is about. */
export const decisionSubject = ({ id, migration, statement }: RebaseDecision) =>
  decisionKind(id) === "final"
    ? "final check"
    : statement === undefined
      ? migration!
      : `${carriedId.exec(id)?.[1] === "down" ? migration!.replace(/up\.sql$/, "down.sql") : migration} statement ${statement}`;

export interface RebaseDecisions {
  readonly decisions: readonly RebaseDecision[];
  /** The migration decisions document of a `regenerate`, validated and merged by core. */
  readonly migration?: object;
  /** The hash of the target's tip migration. */
  readonly onto: string;
  readonly version: 1;
}

/** Only these failures name a missing object that a `retarget` can replace. */
export const retargetable = (code: string) => /^Undeclared[A-Z]/.test(code);

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

const expected = {
  analysis: "pending, keep, skip, or retarget with a target",
  concurrent: "pending, keep or skip",
  final: "pending, or regenerate with from",
  overlap: "pending, keep_carried or keep_regenerated",
  parse: "pending or regenerate",
  statement: "pending, skip, retarget with a target, or regenerate",
};

const invalid = (message: string) => Effect.fail(new ApplicationError({ message }));

const decodeResolution = (
  value: unknown,
  id: string,
): Effect.Effect<RebaseResolution, ApplicationError> => {
  const kind = decisionKind(id);
  if (record(value)) {
    const { action, from, target } = value;
    if (action === "pending" && onlyKeys(value, ["action"])) {
      return Effect.succeed({ action });
    }
    if (action === "regenerate") {
      if ((kind === "statement" || kind === "parse") && onlyKeys(value, ["action"])) {
        return Effect.succeed({ action });
      }
      if (kind === "final" && text(from) && onlyKeys(value, ["action", "from"])) {
        return Effect.succeed({ action, from });
      }
    }
    if (
      (action === "keep_carried" || action === "keep_regenerated") &&
      kind === "overlap" &&
      onlyKeys(value, ["action"])
    ) {
      return Effect.succeed({ action });
    }
    const carried = kind === "analysis" || kind === "concurrent";
    if (action === "skip" && (carried || kind === "statement") && onlyKeys(value, ["action"])) {
      return Effect.succeed({ action });
    }
    if (action === "keep" && carried && onlyKeys(value, ["action"])) {
      return Effect.succeed({ action });
    }
    if (
      (kind === "statement" || kind === "analysis") &&
      action === "retarget" &&
      text(target) &&
      onlyKeys(value, ["action", "target"])
    ) {
      return Effect.succeed({ action, target });
    }
  }
  return invalid(`Decision ${id}: the resolution must be ${expected[kind]}`);
};

const decodeDecision = (value: unknown) =>
  Effect.gen(function* () {
    if (record(value) && text(value.id) && text(value.code) && typeof value.message === "string") {
      const kind = decisionKind(value.id);
      const { migration, statement } = value;
      const numbered = kind !== "final" && kind !== "parse";
      const keys = [
        "id",
        "code",
        "message",
        "resolution",
        ...(kind === "final" ? [] : ["migration"]),
        ...(numbered ? ["statement"] : []),
      ];
      if (
        onlyKeys(value, keys) &&
        (kind === "final" || text(migration)) &&
        (!numbered || (Number.isSafeInteger(statement) && (statement as number) >= 1))
      ) {
        return {
          code: value.code,
          id: value.id,
          message: value.message,
          ...(kind !== "final" && { migration: migration as string }),
          resolution: yield* decodeResolution(value.resolution, value.id),
          ...(numbered && { statement: statement as number }),
        } satisfies RebaseDecision;
      }
    }
    return yield* invalid("Invalid rebase decision");
  });

/** Fails on anything that is not a rebase decision document. */
export const decodeRebaseDecisions = (value: unknown) =>
  Effect.gen(function* () {
    if (
      !record(value) ||
      !onlyKeys(value, ["$schema", "version", "onto", "decisions", "migration"]) ||
      value.version !== 1 ||
      !text(value.onto) ||
      !Array.isArray(value.decisions) ||
      (value.migration !== undefined && !record(value.migration))
    ) {
      return yield* invalid("Invalid rebase decision document");
    }
    const decisions = yield* Effect.forEach(value.decisions, decodeDecision);
    const ids = new Set<string>();
    for (const { id } of decisions) {
      if (ids.has(id)) {
        return yield* invalid(`Decision ${id} appears twice`);
      }
      ids.add(id);
    }
    return {
      decisions,
      ...(value.migration !== undefined && { migration: value.migration as object }),
      onto: value.onto,
      version: 1,
    } satisfies RebaseDecisions;
  });

/**
 * The resolution that a merge keeps for a failure: the previous answer of the same id. A
 * `retarget` does not outlive a failure that no longer names a missing object; `code` is the one
 * that names it, the failure's own except on an `analysis` decision.
 */
export const keptResolution = (
  previous: RebaseDecisions,
  failure: RebaseDecision,
  code = failure.code,
): RebaseResolution => {
  const resolution = previous.decisions.find(({ id }) => id === failure.id)?.resolution;
  return resolution === undefined || (resolution.action === "retarget" && !retargetable(code))
    ? failure.resolution
    : resolution;
};
