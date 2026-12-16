/**
 * The document boundaries of a combined AST: the length of each part, kept beside the combined
 * array so that its statements, and what `format` writes, are the plain concatenation.
 */
const boundaries = new WeakMap<readonly unknown[], readonly number[]>();

/** For an expanded array, the index of each statement in its document before the expansion. */
const origins = new WeakMap<readonly unknown[], readonly number[]>();

/**
 * `statements` with each statement that `expand` replaces by several (a `CREATE SCHEMA` and its
 * elements) written as those, which keep the location of the statement they come from. The same
 * array when nothing is replaced. The boundaries of a combined array follow.
 */
export const expandStatements = <A>(
  statements: readonly A[],
  expand: (statement: A) => readonly A[] | undefined,
): readonly A[] => {
  const lengths = boundaries.get(statements);
  const expanded: A[] = [];
  const from: number[] = [];
  const counts = lengths === undefined ? undefined : lengths.map(() => 0);
  let changed = false;
  for (const [index, statement] of statements.entries()) {
    const { document = 0, statement: at } = statementLocation(statements, index);
    const replaced = expand(statement);
    changed ||= replaced !== undefined;
    for (const item of replaced ?? [statement]) {
      expanded.push(item);
      from.push(at);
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
