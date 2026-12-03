// The rebase decision document of ADR 0037 Decisions 3 and 4. It holds file names and statement
// numbers, which core does not know, so it is decoded, validated and merged here.

export type RebaseResolution =
  | { readonly action: "pending" }
  | { readonly action: "skip" }
  | { readonly action: "retarget"; readonly target: string };

export interface RebaseDecision {
  readonly code: string;
  /** `<branch file sha256>/<statement>`. */
  readonly id: string;
  readonly message: string;
  /** The branch migration's original file name. */
  readonly migration: string;
  readonly resolution: RebaseResolution;
  /** 1-based, counted in the branch's original file. */
  readonly statement: number;
}

export interface RebaseDecisions {
  readonly decisions: readonly RebaseDecision[];
  /** Migration decisions of a `regenerate`, which is not supported yet: nothing reads it. */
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

const decodeResolution = (value: unknown, id: string): RebaseResolution => {
  if (record(value)) {
    const { action, target } = value;
    if ((action === "pending" || action === "skip") && onlyKeys(value, ["action"])) {
      return { action };
    }
    if (action === "retarget" && text(target) && onlyKeys(value, ["action", "target"])) {
      return { action, target };
    }
    if (action === "regenerate") {
      throw new Error(`Decision ${id}: regenerate is not supported yet`);
    }
  }
  throw new Error(
    `Decision ${id}: the resolution must be pending, skip, or retarget with a target`,
  );
};

const decodeDecision = (value: unknown): RebaseDecision => {
  if (
    !record(value) ||
    !onlyKeys(value, ["id", "migration", "statement", "code", "message", "resolution"]) ||
    !text(value.id) ||
    !text(value.migration) ||
    !text(value.code) ||
    typeof value.message !== "string" ||
    !Number.isSafeInteger(value.statement) ||
    (value.statement as number) < 1
  ) {
    throw new Error("Invalid rebase decision");
  }
  return {
    code: value.code,
    id: value.id,
    message: value.message,
    migration: value.migration,
    resolution: decodeResolution(value.resolution, value.id),
    statement: value.statement as number,
  };
};

/** Throws on anything that is not a rebase decision document. */
export const decodeRebaseDecisions = (value: unknown): RebaseDecisions => {
  if (
    !record(value) ||
    !onlyKeys(value, ["$schema", "version", "onto", "decisions", "migration"]) ||
    value.version !== 1 ||
    !text(value.onto) ||
    !Array.isArray(value.decisions) ||
    (value.migration !== undefined && !record(value.migration))
  ) {
    throw new Error("Invalid rebase decision document");
  }
  const decisions = value.decisions.map(decodeDecision);
  const ids = new Set<string>();
  for (const { id } of decisions) {
    if (ids.has(id)) {
      throw new Error(`Decision ${id} appears twice`);
    }
    ids.add(id);
  }
  return {
    decisions,
    ...(value.migration !== undefined && { migration: value.migration as object }),
    onto: value.onto,
    version: 1,
  };
};

/**
 * The resolution that a merge keeps for a failure: the previous answer of the same id. A
 * `retarget` does not outlive a failure that no longer names a missing object.
 */
export const keptResolution = (
  previous: RebaseDecisions,
  failure: RebaseDecision,
): RebaseResolution => {
  const resolution = previous.decisions.find(({ id }) => id === failure.id)?.resolution;
  return resolution === undefined ||
    (resolution.action === "retarget" && !retargetable(failure.code))
    ? failure.resolution
    : resolution;
};
