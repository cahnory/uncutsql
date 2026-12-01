import type { TypeName } from "../type-name.ts";
import type { BinaryOperator, LogicalOperator } from "./precedence.ts";

/**
 * The expression AST of ADR 0013 Decision 4. Optional fields are omitted when absent, never
 * `undefined`, so an AST survives a JSON round trip unchanged. Parentheses are not kept: the
 * encoder writes them from the precedence table.
 */

/** Anything with a tag: what the expression factory dispatches on. */
export interface ExpressionNode {
  readonly _tag: string;
}

/** An unsigned number, kept as its source text (`1`, `1.5`, `.5e3`). A sign is a unary operator. */
export interface NumericLiteral {
  readonly _tag: "NumericLiteral";
  readonly value: string;
}

/** A `'…'` string, holding its decoded text. */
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

/** The types a typed literal takes, by canonical type name. */
export const typedLiteralTypes = Object.freeze([
  "date",
  "time",
  "timestamp",
  "timestamptz",
] as const);

/**
 * `DATE '…'`, `TIME '…'`, `TIMESTAMP '…'` or `TIMESTAMPTZ '…'` (also read as `TIMESTAMP WITH TIME
 * ZONE '…'`). The type is a type-name value, written by the grammar's type codec.
 */
export interface TypedLiteral {
  readonly _tag: "TypedLiteral";
  readonly type: { readonly name: (typeof typedLiteralTypes)[number] };
  readonly value: string;
}

/** `[e, …]`; `[]` is the empty list. */
export interface ListConstructor {
  readonly _tag: "ListConstructor";
  readonly items: readonly Expression[];
}

/** One `'key': value` entry of a struct constructor. */
export interface StructEntry {
  readonly key: string;
  readonly value: Expression;
}

/** `{'key': e, …}`: at least one entry, keys distinct under ASCII case folding. */
export interface StructConstructor {
  readonly _tag: "StructConstructor";
  readonly entries: readonly StructEntry[];
}

/** One `key: value` entry of a map constructor. */
export interface MapEntry {
  readonly key: Expression;
  readonly value: Expression;
}

/** `MAP {k: v, …}`; `MAP {}` is the empty map. */
export interface MapConstructor {
  readonly _tag: "MapConstructor";
  readonly entries: readonly MapEntry[];
}

/**
 * `name`, `a.b`, `a.b.c`…: a dotted path with no interpretation. DuckDB resolves table, column
 * and struct field itself. Each part keeps its spelling.
 */
export interface ColumnReference {
  readonly _tag: "ColumnReference";
  readonly path: readonly string[];
}

/** `e[i]`. */
export interface SubscriptExpression {
  readonly _tag: "SubscriptExpression";
  readonly expression: Expression;
  readonly index: Expression;
}

/** `name(args)`, `count(*)` or `name(DISTINCT args)`. */
export interface FunctionCall {
  readonly _tag: "FunctionCall";
  /** `"*"` for `count(*)`; otherwise the arguments, possibly none. */
  readonly arguments: "*" | readonly Expression[];
  /** `DISTINCT` before the arguments; requires at least one argument. */
  readonly distinct?: true;
  /** As spelled. */
  readonly name: string;
}

export const keywordFunctions = Object.freeze([
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "LOCALTIME",
  "LOCALTIMESTAMP",
] as const);

/** A keyword function without parentheses: `CURRENT_TIMESTAMP`. */
export interface KeywordFunction {
  readonly _tag: "KeywordFunction";
  readonly name: (typeof keywordFunctions)[number];
}

/** `CAST(e AS type)` (`syntax: "CAST"`) or `e::type` (`syntax: "::"`). */
export interface CastExpression {
  readonly _tag: "CastExpression";
  readonly expression: Expression;
  readonly syntax: "::" | "CAST";
  readonly type: TypeName;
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

/** `AND` and `OR`. */
export interface LogicalExpression {
  readonly _tag: "LogicalExpression";
  readonly left: Expression;
  readonly operator: LogicalOperator;
  readonly right: Expression;
}

/** `IS [NOT] NULL`. */
export interface IsNullExpression {
  readonly _tag: "IsNullExpression";
  readonly expression: Expression;
  readonly negated: boolean;
}

/** `IS [NOT] DISTINCT FROM`. */
export interface IsDistinctExpression {
  readonly _tag: "IsDistinctExpression";
  readonly left: Expression;
  readonly negated: boolean;
  readonly right: Expression;
}

/** `[NOT] IN (list)`, with at least one item. */
export interface InExpression {
  readonly _tag: "InExpression";
  readonly expression: Expression;
  readonly list: readonly Expression[];
  readonly negated: boolean;
}

/** `[NOT] LIKE | ILIKE pattern [ESCAPE escape]`. */
export interface LikeExpression {
  readonly _tag: "LikeExpression";
  readonly escape?: Expression;
  readonly expression: Expression;
  readonly negated: boolean;
  readonly operator: "ILIKE" | "LIKE";
  readonly pattern: Expression;
}

/** `[NOT] BETWEEN low AND high`. */
export interface BetweenExpression {
  readonly _tag: "BetweenExpression";
  readonly expression: Expression;
  readonly high: Expression;
  readonly low: Expression;
  readonly negated: boolean;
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

/** A DuckDB expression of the ADR 0013 subset. */
export type Expression =
  | BetweenExpression
  | BinaryExpression
  | BooleanLiteral
  | CaseExpression
  | CastExpression
  | ColumnReference
  | FunctionCall
  | InExpression
  | IsDistinctExpression
  | IsNullExpression
  | KeywordFunction
  | LikeExpression
  | ListConstructor
  | LogicalExpression
  | MapConstructor
  | NotExpression
  | NullLiteral
  | NumericLiteral
  | StringLiteral
  | StructConstructor
  | SubscriptExpression
  | TypedLiteral
  | UnaryExpression;
