/**
 * The document boundaries of a combined AST: the length of each part, kept beside the combined
 * array so that its statements, and what `format` writes, are the plain concatenation.
 */
const boundaries = new WeakMap<readonly unknown[], readonly number[]>();

/** The statements of the parts in order, remembering where each document starts. */
export const combineDocuments = <A>(parts: readonly (readonly A[])[]): readonly A[] => {
  const combined = parts.flat() as A[];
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
  if (lengths === undefined) {
    return { statement: index };
  }
  let statement = index;
  let document = 0;
  while (document < lengths.length - 1 && statement >= lengths[document]!) {
    statement -= lengths[document]!;
    document += 1;
  }
  return { document, statement };
};
