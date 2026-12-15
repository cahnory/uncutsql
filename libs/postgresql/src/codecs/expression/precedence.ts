/**
 * PostgreSQL's operator precedence (`gram.y`, and the table in the documentation, section 4.1.6),
 * as one table that drives both parsing and printing. A larger number binds tighter. `subscript`
 * and `at` hold their place in the table but no form uses them: subscripts and `AT TIME ZONE`
 * are rejected (ADR 0003, Decision 4).
 *
 * From highest to lowest: primary forms (17), `.` (16), `::` (15), `[ ]` (14), unary `+` `-`
 * (13), `COLLATE` (12), `AT` (11), `^` (10), `* / %` (9), binary `+` `-` (8), other operators
 * including `||`, the bitwise operators `& | # << >>`, the prefix operators `|/ ||/ @ ~`, the JSON
 * operators `-> ->> #> @> ?`, the regular expression operators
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

/**
 * The operators with a level of their own. `!=` decodes as `<>`, as PostgreSQL's scanner does;
 * every other operator token is at the `other` level (`binaryBinding`), and so is any prefix
 * operator other than the signs: its operand is read above that level, so `|/ 4 + 5` is
 * `|/ (4 + 5)`.
 */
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
  "&": precedence.other,
  "#": precedence.other,
  "#>": precedence.other,
  "%": precedence.multiplicative,
  "^": precedence.exponent,
  "+": precedence.additive,
  "<": precedence.comparison,
  "<<": precedence.other,
  "<=": precedence.comparison,
  "<>": precedence.comparison,
  "=": precedence.comparison,
  ">": precedence.comparison,
  ">=": precedence.comparison,
  ">>": precedence.other,
  "|": precedence.other,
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

/**
 * The precedence of an infix operator token: the fixed levels of `binaryPrecedence`, and the
 * `other` level for every other operator, as `%left Op OPERATOR` in `gram.y`.
 */
export const binaryBinding = (operator: string): number =>
  Object.hasOwn(binaryPrecedence, operator)
    ? binaryPrecedence[operator as BinaryOperator]
    : precedence.other;

/**
 * The operator tokens `gram.y` returns as themselves or as their own token rather than `Op`:
 * `qual_Op a_expr` does not take them as a prefix (`+` and `-` are the signs).
 */
const notPrefix: ReadonlySet<string> = new Set([
  "*",
  "/",
  "%",
  "^",
  "<",
  ">",
  "=",
  "<=",
  ">=",
  "<>",
]);

/** Whether `operator` can be written before its operand (`qual_Op a_expr`). */
export const isPrefixOperator = (operator: string): boolean =>
  operator === "+" || operator === "-" || !notPrefix.has(operator);
