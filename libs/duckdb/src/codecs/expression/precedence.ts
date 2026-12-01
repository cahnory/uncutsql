/**
 * DuckDB 2.0.1's operator precedence as data that drives both parsing and printing (ADR 0013
 * Decision 4). Level 1 binds tightest and 12 loosest; primary forms (literals, references, calls,
 * `CAST(…)`, constructors, `CASE`, parentheses) are level 0. Probe P11 confirmed every adjacent
 * pair natively.
 *
 * 1 subscript `[ ]` (`.` belongs to reference paths); 2 `::`; 3 unary `-`, `+`; 4 `*`, `/`, `//`,
 * `%`; 5 binary `+`, `-`; 6 `||`; 7 `BETWEEN`, `IN`, `LIKE`, `ILIKE`; 8 `=`, `<>`, `<`, `<=`, `>`,
 * `>=`; 9 `IS`; 10 `NOT`; 11 `AND`; 12 `OR`.
 *
 * Two half levels record what P11 found beyond the order. DuckDB chains `IN` (`a IN (…) IN (…)`,
 * `a IN (…) LIKE b`) but nothing else at level 7, and nothing tighter than level 7 may follow an
 * `IN`: an `IN` node counts as `inChain`. `IS NULL` may precede `IS DISTINCT FROM`, which itself
 * never chains: an `IS NULL` node counts as `isNullChain`.
 */
export const precedence = Object.freeze({
  additive: 5,
  and: 11,
  between: 7,
  cast: 2,
  comparison: 8,
  concatenation: 6,
  inChain: 6.5,
  is: 9,
  isNullChain: 8.5,
  multiplicative: 4,
  not: 10,
  or: 12,
  primary: 0,
  subscript: 1,
  unary: 3,
} as const);

/**
 * The binary operators of the subset, by canonical spelling. `==` decodes as `=` and `!=` as
 * `<>`, their synonyms.
 */
export const binaryPrecedence = Object.freeze({
  "-": precedence.additive,
  "*": precedence.multiplicative,
  "/": precedence.multiplicative,
  "//": precedence.multiplicative,
  "%": precedence.multiplicative,
  "+": precedence.additive,
  "<": precedence.comparison,
  "<=": precedence.comparison,
  "<>": precedence.comparison,
  "=": precedence.comparison,
  ">": precedence.comparison,
  ">=": precedence.comparison,
  "||": precedence.concatenation,
} as const);
export type BinaryOperator = keyof typeof binaryPrecedence;

export const logicalPrecedence = Object.freeze({
  AND: precedence.and,
  OR: precedence.or,
} as const);
export type LogicalOperator = keyof typeof logicalPrecedence;
