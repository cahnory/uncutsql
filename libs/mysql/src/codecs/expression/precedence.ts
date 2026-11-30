/**
 * MySQL 8.4's operator precedence (`operator-precedence.html`) as data that drives both parsing
 * and printing. The numbers are the manual's levels: 1 binds tightest and 16 loosest. Levels that
 * only out-of-scope operators occupy keep their number, so adding them later renumbers nothing.
 * Primary forms (literals, names, calls, `CAST`, parentheses) are level 0.
 *
 * 1 `INTERVAL` (out); 2 `COLLATE` and `BINARY` (out); 3 `!` (out); 4 unary `-`, `+` and `~`
 * (out); 5 `^` (out); 6 `*`, `/`, `DIV`, `%`, `MOD`; 7 binary `-`, `+`; 8 `<<`, `>>` (out); 9 `&`
 * (out); 10 `|` (out); 11 `=`, `<=>`, `>=`, `>`, `<=`, `<`, `<>`, `!=`, `IS`, `LIKE`, `IN` (and
 * `REGEXP`, `MEMBER OF`, out); 12 `BETWEEN`, `CASE`, `WHEN`, `THEN`, `ELSE`; 13 `NOT`; 14 `AND`;
 * 15 `XOR`; 16 `OR`.
 */
export const precedence = Object.freeze({
  additive: 7,
  and: 14,
  bang: 3,
  between: 12,
  bitAnd: 9,
  bitOr: 10,
  bitXor: 5,
  collate: 2,
  comparison: 11,
  interval: 1,
  multiplicative: 6,
  not: 13,
  or: 16,
  primary: 0,
  shift: 8,
  unary: 4,
  xor: 15,
} as const);

/**
 * The binary operators of the subset, by canonical spelling. `!=` decodes as `<>` and `MOD` as
 * `%`, their synonyms.
 */
export const binaryPrecedence = Object.freeze({
  "-": precedence.additive,
  "*": precedence.multiplicative,
  "/": precedence.multiplicative,
  "%": precedence.multiplicative,
  "+": precedence.additive,
  "<": precedence.comparison,
  "<=": precedence.comparison,
  "<=>": precedence.comparison,
  "<>": precedence.comparison,
  "=": precedence.comparison,
  ">": precedence.comparison,
  ">=": precedence.comparison,
  DIV: precedence.multiplicative,
} as const);
export type BinaryOperator = keyof typeof binaryPrecedence;

export const logicalPrecedence = Object.freeze({
  AND: precedence.and,
  OR: precedence.or,
  XOR: precedence.xor,
} as const);
export type LogicalOperator = keyof typeof logicalPrecedence;
