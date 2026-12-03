/**
 * PostgreSQL's operator precedence (`gram.y`, and the table in the documentation, section 4.1.6),
 * as one table that drives both parsing and printing. A larger number binds tighter. `subscript`
 * and `at` hold their place in the table but no form uses them: subscripts and `AT TIME ZONE`
 * are rejected (ADR 0003, Decision 4).
 *
 * From highest to lowest: primary forms (17), `.` (16), `::` (15), `[ ]` (14), unary `+` `-`
 * (13), `COLLATE` (12), `AT` (11), `^` (10), `* / %` (9), binary `+` `-` (8), other operators
 * including `||`, the JSON operators `-> ->> #> @> ?`, the regular expression operators
 * `~ ~* !~ !~*` and the operator spellings of `LIKE` and `ILIKE`, `~~ ~~* !~~ !~~*`, which
 * `pg_get_*def` writes (7), `BETWEEN IN LIKE ILIKE SIMILAR` (6), `< > = <= >= <>` (5),
 * `IS` (4), `NOT` (3), `AND` (2) and `OR` (1).
 */
export const precedence = Object.freeze({
  additive: 8,
  and: 2,
  at: 11,
  cast: 15,
  collate: 12,
  comparison: 5,
  dot: 16,
  exponent: 10,
  is: 4,
  multiplicative: 9,
  not: 3,
  or: 1,
  other: 7,
  predicate: 6,
  primary: 17,
  subscript: 14,
  unary: 13,
} as const);

/** The binary operators of the subset. `!=` decodes as `<>`, as PostgreSQL's scanner does. */
export const binaryPrecedence = Object.freeze({
  "-": precedence.additive,
  "->": precedence.other,
  "->>": precedence.other,
  "!~": precedence.other,
  "!~*": precedence.other,
  "!~~": precedence.other,
  "!~~*": precedence.other,
  "?": precedence.other,
  "@>": precedence.other,
  "*": precedence.multiplicative,
  "/": precedence.multiplicative,
  "#>": precedence.other,
  "%": precedence.multiplicative,
  "^": precedence.exponent,
  "+": precedence.additive,
  "<": precedence.comparison,
  "<=": precedence.comparison,
  "<>": precedence.comparison,
  "=": precedence.comparison,
  ">": precedence.comparison,
  ">=": precedence.comparison,
  "||": precedence.other,
  "~": precedence.other,
  "~*": precedence.other,
  "~~": precedence.other,
  "~~*": precedence.other,
} as const);
export type BinaryOperator = keyof typeof binaryPrecedence;

export const logicalPrecedence = Object.freeze({ AND: precedence.and, OR: precedence.or } as const);
export type LogicalOperator = keyof typeof logicalPrecedence;

/**
 * Levels whose operators cannot follow one another without parentheses (`%nonassoc` in
 * `gram.y`): `a = b = c` and `a LIKE b IN (c)` are syntax errors. Their operands are written
 * one level higher on both sides.
 */
export const nonAssociative: ReadonlySet<number> = new Set([
  precedence.is,
  precedence.comparison,
  precedence.predicate,
]);

/** The precedence an infix node's left operand is written at. */
export const leftOperand = (binding: number): number =>
  nonAssociative.has(binding) ? binding + 1 : binding;
