import type { Query } from "../query/types.ts";
import type { CastTypeName, TypeName } from "../type-name.ts";
import type { BinaryOperator, LogicalOperator } from "./precedence.ts";

/**
 * The expression AST of ADR 0003 Decision 4. Optional fields are omitted when absent, never
 * `undefined`, so an AST survives a JSON round trip unchanged. Parentheses are not kept: the
 * encoder writes them from the precedence table.
 */

/** Anything with a tag: what the expression factory dispatches on. */
export interface ExpressionNode {
  readonly _tag: string;
}

/** An unsigned numeric constant, kept as its source text (`1`, `1.5`, `.5e3`). */
export interface NumericLiteral {
  readonly _tag: "NumericLiteral";
  readonly value: string;
}

/** A bit-string constant, `B'…'` or `X'…'`, holding its binary digits (`X'1F'` is `00011111`). */
export interface BitStringLiteral {
  readonly _tag: "BitStringLiteral";
  readonly value: string;
}

/** A string constant, `'…'`, `E'…'`, `U&'…'` or `$…$`, holding its decoded text. */
export interface StringLiteral {
  readonly _tag: "StringLiteral";
  readonly value: string;
}

export interface BooleanLiteral {
  readonly _tag: "BooleanLiteral";
  readonly value: boolean;
}

export interface NullLiteral {
  readonly _tag: "NullLiteral";
}

/** `type 'text'`, such as `DATE '2026-01-01'` or `INTERVAL '1 day'`. Arrays are not allowed. */
export interface TypedLiteral {
  readonly _tag: "TypedLiteral";
  readonly type: TypeName;
  readonly value: string;
}

/** `column`, `table.column` or `schema.table.column`. `schema` requires `table`. */
export interface ColumnReference {
  readonly _tag: "ColumnReference";
  readonly column: string;
  readonly schema?: string;
  readonly table?: string;
}

/** `[schema.]name(args)`, `name(*)` or `name(DISTINCT args)`. */
export interface FunctionCall {
  readonly _tag: "FunctionCall";
  /** `"*"` for `count(*)`; otherwise the arguments, possibly none. */
  readonly arguments: "*" | readonly Expression[];
  /** `DISTINCT` before the arguments; requires at least one argument. */
  readonly distinct?: true;
  readonly name: string;
  readonly schema?: string;
}

export const conditionalFunctions = Object.freeze([
  "COALESCE",
  "GREATEST",
  "LEAST",
  "NULLIF",
] as const);

/** `COALESCE`, `GREATEST`, `LEAST` and `NULLIF`: key words with their own syntax, not functions. */
export interface ConditionalExpression {
  readonly _tag: "ConditionalExpression";
  /** At least one argument; exactly two for `NULLIF`. */
  readonly arguments: readonly Expression[];
  readonly function: (typeof conditionalFunctions)[number];
}

export const sqlValueFunctions = Object.freeze([
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "LOCALTIME",
  "LOCALTIMESTAMP",
  "CURRENT_USER",
  "SESSION_USER",
  "CURRENT_SCHEMA",
] as const);

/** An SQL value function written without parentheses, such as `CURRENT_TIMESTAMP`. */
export interface SqlValueFunction {
  readonly _tag: "SqlValueFunction";
  readonly name: (typeof sqlValueFunctions)[number];
}

/** `merge_action()`, read in the `RETURNING` list of `MERGE` only. */
export interface MergeActionCall {
  readonly _tag: "MergeActionCall";
}

/** `expr::type` (`syntax: "::"`) or `CAST(expr AS type)` (`syntax: "CAST"`). */
export interface CastExpression {
  readonly _tag: "CastExpression";
  readonly expression: Expression;
  readonly syntax: "::" | "CAST";
  readonly type: CastTypeName;
}

/** Unary `+` or `-`. */
export interface UnaryExpression {
  readonly _tag: "UnaryExpression";
  readonly operand: Expression;
  readonly operator: "+" | "-";
}

export interface NotExpression {
  readonly _tag: "NotExpression";
  readonly operand: Expression;
}

/** Arithmetic, `||` and comparison operators. */
export interface BinaryExpression {
  readonly _tag: "BinaryExpression";
  readonly left: Expression;
  readonly operator: BinaryOperator;
  readonly right: Expression;
}

export interface LogicalExpression {
  readonly _tag: "LogicalExpression";
  readonly left: Expression;
  readonly operator: LogicalOperator;
  readonly right: Expression;
}

/** `IS [NOT] NULL`, `IS [NOT] TRUE` or `IS [NOT] FALSE`. */
export interface IsExpression {
  readonly _tag: "IsExpression";
  readonly expression: Expression;
  readonly negated: boolean;
  readonly test: "FALSE" | "NULL" | "TRUE";
}

/** `IS [NOT] DISTINCT FROM`. */
export interface DistinctExpression {
  readonly _tag: "DistinctExpression";
  readonly left: Expression;
  readonly negated: boolean;
  readonly right: Expression;
}

/** `[NOT] BETWEEN low AND high`. */
export interface BetweenExpression {
  readonly _tag: "BetweenExpression";
  readonly expression: Expression;
  readonly high: Expression;
  readonly low: Expression;
  readonly negated: boolean;
}

/** `[NOT] IN (list)`, with at least one item. */
export interface InExpression {
  readonly _tag: "InExpression";
  readonly expression: Expression;
  readonly list: readonly Expression[];
  readonly negated: boolean;
}

/** `[NOT] LIKE | ILIKE pattern [ESCAPE escape]`. */
export interface PatternExpression {
  readonly _tag: "PatternExpression";
  readonly escape?: Expression;
  readonly expression: Expression;
  readonly negated: boolean;
  readonly operator: "ILIKE" | "LIKE";
  readonly pattern: Expression;
}

/** `WHEN condition THEN result`. */
export interface CaseBranch {
  readonly condition: Expression;
  readonly result: Expression;
}

/** Simple (`operand` present) or searched `CASE`, with at least one `WHEN`. */
export interface CaseExpression {
  readonly _tag: "CaseExpression";
  readonly branches: readonly CaseBranch[];
  readonly else?: Expression;
  readonly operand?: Expression;
}

/** `expr COLLATE [schema.]collation`. */
export interface CollateExpression {
  readonly _tag: "CollateExpression";
  readonly collation: string;
  readonly expression: Expression;
  readonly schema?: string;
}

/** `ARRAY[…]`. */
export interface ArrayExpression {
  readonly _tag: "ArrayExpression";
  readonly elements: readonly Expression[];
}

/**
 * `ROW(expression, …)` and `ROW()`: the explicit row constructor (ADR 0057 planning decision D1).
 * The implicit `(a, b)` form is not this node.
 */
export interface RowExpression {
  readonly _tag: "RowExpression";
  readonly elements: readonly Expression[];
}

/** `(query)`: a scalar subquery. */
export interface ScalarSubquery {
  readonly _tag: "ScalarSubquery";
  readonly query: Query;
}

/** `EXISTS (query)`. `NOT EXISTS` is a `NotExpression` around it. */
export interface ExistsExpression {
  readonly _tag: "ExistsExpression";
  readonly query: Query;
}

/** `ARRAY(query)`. */
export interface ArraySubquery {
  readonly _tag: "ArraySubquery";
  readonly query: Query;
}

/** `expr [NOT] IN (query)`. */
export interface InSubquery {
  readonly _tag: "InSubquery";
  readonly expression: Expression;
  readonly negated: boolean;
  readonly query: Query;
}

/** The comparison operators a quantified comparison accepts (`!=` reads as `<>`). */
export type QuantifiedOperator = "<" | "<=" | "<>" | "=" | ">" | ">=";

/** `ANY`, `SOME` or `ALL`, as written: `SOME` is not normalized to `ANY`. */
export type Quantifier = "ALL" | "ANY" | "SOME";

/** `expr op ANY | SOME | ALL (array_expr)`. */
export interface QuantifiedComparison {
  readonly _tag: "QuantifiedComparison";
  readonly array: Expression;
  readonly expression: Expression;
  readonly operator: QuantifiedOperator;
  readonly quantifier: Quantifier;
}

/** `expr op ANY | SOME | ALL (query)`. */
export interface QuantifiedSubquery {
  readonly _tag: "QuantifiedSubquery";
  readonly expression: Expression;
  readonly operator: QuantifiedOperator;
  readonly quantifier: Quantifier;
  readonly query: Query;
}

/**
 * The tags of the nodes that read a query. PostgreSQL accepts them in view queries only: CHECK,
 * DEFAULT, generated columns and index expressions and predicates reject them.
 */
export const subqueryTags: ReadonlySet<string> = new Set([
  "ArraySubquery",
  "ExistsExpression",
  "InSubquery",
  "QuantifiedSubquery",
  "ScalarSubquery",
]);

/** A PostgreSQL expression of the ADR 0003 subset. */
export type Expression =
  | ArrayExpression
  | ArraySubquery
  | BetweenExpression
  | BinaryExpression
  | BitStringLiteral
  | BooleanLiteral
  | CaseExpression
  | CastExpression
  | CollateExpression
  | ColumnReference
  | ConditionalExpression
  | DistinctExpression
  | ExistsExpression
  | FunctionCall
  | InExpression
  | InSubquery
  | IsExpression
  | LogicalExpression
  | MergeActionCall
  | NotExpression
  | NullLiteral
  | NumericLiteral
  | PatternExpression
  | QuantifiedComparison
  | QuantifiedSubquery
  | RowExpression
  | ScalarSubquery
  | SqlValueFunction
  | StringLiteral
  | TypedLiteral
  | UnaryExpression;
