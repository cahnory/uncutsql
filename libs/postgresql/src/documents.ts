/**
 * The document boundaries of a combined AST: the length of each part, kept beside the combined
 * array so that its statements, and what `format` writes, are the plain concatenation.
 */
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

/** `rewritten`, statement by statement `statements`, with their locations and `roles`. */
export const withRunningRoles = <A>(
  statements: readonly A[],
  rewritten: readonly A[],
  roles: readonly (RunningRole | undefined)[],
): readonly A[] => {
  const lengths = boundaries.get(statements);
  if (lengths !== undefined) {
    boundaries.set(rewritten, lengths);
  }
  running.set(rewritten, roles);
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
