/**
 * The document boundaries of a combined AST: the length of each part, kept beside the combined
 * array so that its statements, and what `format` writes, are the plain concatenation.
 */
import type { Expression } from "./codecs/expression/types.ts";

const boundaries = new WeakMap<readonly unknown[], readonly number[]>();

/** For an expanded array, the index of each statement in its document before the expansion. */
const origins = new WeakMap<readonly unknown[], readonly number[]>();

/** The role a statement runs as after role switches; an absent value is the migration role. */
export interface RunningRole {
  readonly current?: string;
  readonly session?: string;
}

/** The role of each statement of an array, where one is not the migration role. */
const running = new WeakMap<readonly unknown[], readonly (RunningRole | undefined)[]>();

export const runningRole = (
  statements: readonly unknown[],
  index: number,
): RunningRole | undefined => running.get(statements)?.[index];

/** What a statement does with the prepared statements of its document (ADR 0075 Decision 6). */
export interface PreparedUse {
  /** For a statement that runs a prepared one: what the `EXECUTE` and the `PREPARE` give. */
  readonly call?: {
    readonly arguments: readonly Expression[];
    /** The number of parameters of the prepared statement. */
    readonly parameters: number;
    /** The index of the `PREPARE` in the document. */
    readonly preparedAt: number;
  };
  /** For `EXPLAIN ANALYZE DECLARE`: why the cursor's options are refused, after its query. */
  readonly declaration?: string;
  /** The name of the prepared statement, or of the cursor of `declaration`. */
  readonly name: string;
  /** Why the statement cannot use the name; the statement then stays as written. */
  readonly refusal?: { readonly code: string; readonly message: string };
}

const uses = new WeakMap<readonly unknown[], readonly (PreparedUse | undefined)[]>();

export const preparedUse = (
  statements: readonly unknown[],
  index: number,
): PreparedUse | undefined => uses.get(statements)?.[index];

const explained = new WeakSet<object>();

/**
 * `statement` runs under `EXPLAIN ANALYZE`, where PostgreSQL treats what it creates differently
 * from the statement written in place.
 */
export const markExplained = (statement: object): void => void explained.add(statement);

export const isExplained = (statement: unknown): boolean => explained.has(statement as object);

/** The statements that replay reads in another form than the array holds, by index. */
const settled = new WeakMap<readonly unknown[], Map<number, unknown>>();

/** Replay reads `statement` at `index` of `statements`. */
export const settleStatement = <A>(statements: readonly A[], index: number, statement: A): void => {
  const found = settled.get(statements) ?? new Map<number, unknown>();
  settled.set(statements, found.set(index, statement));
};

/** The statement at `index`, its names resolved when replay has read it (`settleStatement`). */
export const statementAt = <A>(statements: readonly A[], index: number): A =>
  (settled.get(statements)?.get(index) as A | undefined) ?? statements[index]!;

/** `rewritten`, statement by statement `statements`, with what is kept beside them. */
const rewrittenAs = <A>(statements: readonly A[], rewritten: readonly A[]): readonly A[] => {
  const lengths = boundaries.get(statements);
  if (lengths !== undefined) {
    boundaries.set(rewritten, lengths);
  }
  const used = uses.get(statements);
  if (used !== undefined) {
    uses.set(rewritten, used);
  }
  return rewritten;
};

/** `rewritten`, statement by statement `statements`, with their locations and `roles`. */
export const withRunningRoles = <A>(
  statements: readonly A[],
  rewritten: readonly A[],
  roles: readonly (RunningRole | undefined)[],
): readonly A[] => {
  running.set(rewritten, roles);
  return rewrittenAs(statements, rewritten);
};

/** `rewritten`, statement by statement `statements`, with their locations and `prepared`. */
export const withPreparedUses = <A>(
  statements: readonly A[],
  rewritten: readonly A[],
  prepared: readonly (PreparedUse | undefined)[],
): readonly A[] => {
  rewrittenAs(statements, rewritten);
  uses.set(rewritten, prepared);
  return rewritten;
};

/**
 * `statements` with each statement that `expand` replaces by several (a `CREATE SCHEMA` and its
 * elements) written as those, which keep the location of the statement they come from. The first
 * replacement runs as the statement does, the others as `inner` says. The same array when nothing
 * is replaced. The boundaries of a combined array follow.
 */
export const expandStatements = <A>(
  statements: readonly A[],
  expand: (statement: A) => readonly A[] | undefined,
  inner: (statement: A, role: RunningRole | undefined) => RunningRole | undefined,
): readonly A[] => {
  const lengths = boundaries.get(statements);
  const expanded: A[] = [];
  const from: number[] = [];
  const roles: (RunningRole | undefined)[] = [];
  const prepared: (PreparedUse | undefined)[] = [];
  const counts = lengths === undefined ? undefined : lengths.map(() => 0);
  let changed = false;
  for (const [index, statement] of statements.entries()) {
    const { document = 0, statement: at } = statementLocation(statements, index);
    const replaced = expand(statement);
    changed ||= replaced !== undefined;
    const role = runningRole(statements, index);
    for (const [position, item] of (replaced ?? [statement]).entries()) {
      expanded.push(item);
      from.push(at);
      roles.push(position === 0 ? role : inner(statement, role));
      prepared.push(position === 0 ? preparedUse(statements, index) : undefined);
      if (counts !== undefined) {
        counts[document] = counts[document]! + 1;
      }
    }
  }
  if (!changed) {
    return statements;
  }
  if (counts !== undefined) {
    boundaries.set(expanded, counts);
  }
  origins.set(expanded, from);
  if (roles.some((role) => role !== undefined)) {
    running.set(expanded, roles);
  }
  if (uses.has(statements)) {
    uses.set(expanded, prepared);
  }
  return expanded;
};

/** The statements of the parts in order, remembering where each document starts. */
export const combineDocuments = <A>(parts: readonly (readonly A[])[]): readonly A[] => {
  const combined = parts.flat() as A[];
  if (parts.some((part) => origins.has(part))) {
    origins.set(
      combined,
      parts.flatMap((part) => origins.get(part) ?? part.map((_, index) => index)),
    );
  }
  if (parts.some((part) => running.has(part))) {
    running.set(
      combined,
      parts.flatMap((part) => running.get(part) ?? part.map(() => undefined)),
    );
  }
  if (parts.some((part) => uses.has(part))) {
    uses.set(
      combined,
      parts.flatMap((part) => part.map((_, index) => preparedUse(part, index))),
    );
  }
  if (parts.length > 1) {
    boundaries.set(
      combined,
      parts.map((part) => part.length),
    );
  }
  return combined;
};

/**
 * The location of the statement at `index`: its index in its document and, for a combined AST,
 * the index of that document. An array that `combineDocuments` did not build is one document.
 */
export const statementLocation = (
  statements: readonly unknown[],
  index: number,
): { readonly document?: number; readonly statement: number } => {
  const lengths = boundaries.get(statements);
  const origin = origins.get(statements)?.[index];
  if (lengths === undefined) {
    return { statement: origin ?? index };
  }
  let statement = index;
  let document = 0;
  while (document < lengths.length - 1 && statement >= lengths[document]!) {
    statement -= lengths[document]!;
    document += 1;
  }
  return { document, statement: origin ?? statement };
};
