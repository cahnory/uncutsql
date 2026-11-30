import type { CastType } from "./cast-type.ts";
import type { BinaryOperator, LogicalOperator } from "./precedence.ts";

/**
 * The expression AST of ADR 0009 Decision 4. Optional fields are omitted when absent, never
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

export const typedLiteralTypes = Object.freeze(["DATE", "TIME", "TIMESTAMP"] as const);

/** `DATE '…'`, `TIME '…'` or `TIMESTAMP '…'`. */
export interface TypedLiteral {
  readonly _tag: "TypedLiteral";
  readonly type: (typeof typedLiteralTypes)[number];
  readonly value: string;
}

/** `column`, `table.column` or `database.table.column`. `database` requires `table`. */
export interface ColumnReference {
  readonly _tag: "ColumnReference";
  readonly column: string;
  readonly database?: string;
  readonly table?: string;
}

/** `[database.]name(args)`, `COUNT(*)` or `name(DISTINCT args)`. */
export interface FunctionCall {
  readonly _tag: "FunctionCall";
  /** `"*"` for `COUNT(*)`; otherwise the arguments, possibly none. */
  readonly arguments: "*" | readonly Expression[];
  readonly database?: string;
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
  "UTC_DATE",
  "UTC_TIME",
  "UTC_TIMESTAMP",
  "CURRENT_USER",
] as const);

/** The keyword functions that take a fractional-seconds precision: `CURRENT_TIMESTAMP(3)`. */
export const fspKeywordFunctions: ReadonlySet<string> = new Set([
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "LOCALTIME",
  "LOCALTIMESTAMP",
  "UTC_TIME",
  "UTC_TIMESTAMP",
]);

/**
 * A keyword function, with or without `()`: `CURRENT_TIMESTAMP` and `CURRENT_TIMESTAMP()` are the
 * same node. `fsp` is the precision of `CURRENT_TIMESTAMP(3)`.
 */
export interface KeywordFunction {
  readonly _tag: "KeywordFunction";
  readonly fsp?: number;
  readonly name: (typeof keywordFunctions)[number];
}

/** `CAST(expr AS cast_type)`. */
export interface CastExpression {
  readonly _tag: "CastExpression";
  readonly expression: Expression;
  readonly type: CastType;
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

/** Arithmetic and comparison operators. */
export interface BinaryExpression {
  readonly _tag: "BinaryExpression";
  readonly left: Expression;
  readonly operator: BinaryOperator;
  readonly right: Expression;
}

/** `AND`, `XOR` and `OR`. */
export interface LogicalExpression {
  readonly _tag: "LogicalExpression";
  readonly left: Expression;
  readonly operator: LogicalOperator;
  readonly right: Expression;
}

/** `IS [NOT] NULL | TRUE | FALSE | UNKNOWN`. */
export interface IsExpression {
  readonly _tag: "IsExpression";
  readonly expression: Expression;
  readonly negated: boolean;
  readonly test: "FALSE" | "NULL" | "TRUE" | "UNKNOWN";
}

/** `[NOT] IN (list)`, with at least one item. */
export interface InExpression {
  readonly _tag: "InExpression";
  readonly expression: Expression;
  readonly list: readonly Expression[];
  readonly negated: boolean;
}

/** `[NOT] LIKE pattern [ESCAPE escape]`. */
export interface LikeExpression {
  readonly _tag: "LikeExpression";
  readonly escape?: Expression;
  readonly expression: Expression;
  readonly negated: boolean;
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

/** `expr COLLATE collation`, with the collation name in lower case. */
export interface CollateExpression {
  readonly _tag: "CollateExpression";
  readonly collation: string;
  readonly expression: Expression;
}

/** A MySQL expression of the ADR 0009 subset. */
export type Expression =
  | BetweenExpression
  | BinaryExpression
  | BooleanLiteral
  | CaseExpression
  | CastExpression
  | CollateExpression
  | ColumnReference
  | FunctionCall
  | InExpression
  | IsExpression
  | KeywordFunction
  | LikeExpression
  | LogicalExpression
  | NotExpression
  | NullLiteral
  | NumericLiteral
  | StringLiteral
  | TypedLiteral
  | UnaryExpression;
