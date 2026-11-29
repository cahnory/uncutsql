import type { Codec } from "@uncutsql/codec";

import type { LiteralValue } from "../literal-value.ts";
import type { Query } from "../query/types.ts";
import type { TableReference } from "../table-reference.ts";
import type { BinaryOperator, UnaryOperator } from "./operators.ts";

/*
 * Expression nodes that contain child expressions are generic in `Self`, the
 * type of those children. `Self` defaults to the closed SQLite `Expression`, so
 * `BinaryExpression` still means `BinaryExpression<Expression>`.
 */

export interface ColumnReference {
  readonly _tag: "ColumnReference";
  /** column, table.column, or schema.table.column, in source order. */
  readonly parts: readonly [string] | readonly [string, string] | readonly [string, string, string];
}

export interface UnaryExpression<Self = Expression> {
  readonly _tag: "UnaryExpression";
  readonly operand: Self;
  readonly operator: UnaryOperator;
}

export interface BinaryExpression<Self = Expression> {
  readonly _tag: "BinaryExpression";
  readonly left: Self;
  readonly operator: BinaryOperator;
  readonly right: Self;
}

export interface RaiseIgnoreExpression {
  readonly _tag: "RaiseExpression";
  readonly action: "IGNORE";
  readonly message?: never;
}

export interface RaiseMessageExpression<Self = Expression> {
  readonly _tag: "RaiseExpression";
  readonly action: "ROLLBACK" | "ABORT" | "FAIL";
  readonly message: Self;
}

export type RaiseExpression<Self = Expression> =
  | RaiseIgnoreExpression
  | RaiseMessageExpression<Self>;

export interface RowValueExpression<Self = Expression> {
  readonly _tag: "RowValueExpression";
  readonly values: readonly Self[];
}

export interface BindParameter {
  readonly _tag: "BindParameter";
  readonly value: string;
}

export interface PatternExpression<Self = Expression> {
  readonly _tag: "PatternExpression";
  readonly escape?: Self;
  readonly left: Self;
  readonly operator:
    | "LIKE"
    | "NOT LIKE"
    | "GLOB"
    | "NOT GLOB"
    | "REGEXP"
    | "NOT REGEXP"
    | "MATCH"
    | "NOT MATCH";
  readonly right: Self;
}

export interface CaseExpression<Self = Expression> {
  readonly _tag: "CaseExpression";
  readonly base?: Self;
  readonly branches: readonly { readonly condition: Self; readonly result: Self }[];
  readonly else?: Self;
}

export interface CastExpression<Self = Expression> {
  readonly _tag: "CastExpression";
  readonly operand: Self;
  readonly typeName: string;
}

export interface CollateExpression<Self = Expression> {
  readonly _tag: "CollateExpression";
  readonly collation: string;
  readonly operand: Self;
}

export interface NullTestExpression<Self = Expression> {
  readonly _tag: "NullTestExpression";
  readonly operand: Self;
  readonly operator: "ISNULL" | "NOTNULL";
}

export interface SubqueryExpression<Self = Expression> {
  readonly _tag: "SubqueryExpression";
  readonly query: Query<Self>;
}

export interface ExistsExpression<Self = Expression> {
  readonly _tag: "ExistsExpression";
  readonly query: Query<Self>;
}

export interface InQueryExpression<Self = Expression> {
  readonly _tag: "InQueryExpression";
  readonly operand: Self;
  readonly operator: "IN" | "NOT IN";
  readonly query: Query<Self>;
}

export interface InTableTarget<Self = Expression> {
  /** Absent for a table, present (possibly empty) for a table-valued function. */
  readonly arguments?: readonly Self[];
  readonly table: TableReference;
}

export interface InTableExpression<Self = Expression> {
  readonly _tag: "InTableExpression";
  readonly operand: Self;
  readonly operator: "IN" | "NOT IN";
  readonly target: InTableTarget<Self>;
}

export interface InExpression<Self = Expression> {
  readonly _tag: "InExpression";
  readonly operand: Self;
  readonly operator: "IN" | "NOT IN";
  readonly values: readonly Self[];
}

export interface BetweenExpression<Self = Expression> {
  readonly _tag: "BetweenExpression";
  readonly lower: Self;
  readonly operand: Self;
  readonly operator: "BETWEEN" | "NOT BETWEEN";
  readonly upper: Self;
}

export interface OrderingTerm<Self = Expression> {
  readonly direction?: "ASC" | "DESC";
  readonly expression: Self;
  readonly nulls?: "FIRST" | "LAST";
}

export interface SpecialBoundary {
  readonly _tag: "SpecialBoundary";
  readonly value: "UNBOUNDED PRECEDING" | "UNBOUNDED FOLLOWING" | "CURRENT ROW";
}

export interface OffsetBoundary<Self = Expression> {
  readonly _tag: "OffsetBoundary";
  readonly direction: "PRECEDING" | "FOLLOWING";
  readonly value: Self;
}

export type FrameBoundary<Self = Expression> = SpecialBoundary | OffsetBoundary<Self>;

export interface WindowFrame<Self = Expression> {
  readonly end?: FrameBoundary<Self>;
  readonly exclude?: "NO OTHERS" | "CURRENT ROW" | "GROUP" | "TIES";
  readonly start: FrameBoundary<Self>;
  readonly unit: "ROWS" | "RANGE" | "GROUPS";
}

export interface WindowDefinition<Self = Expression> {
  readonly _tag: "WindowDefinition";
  /** Original identifier token, including quotes: SQLite window lookup preserves them. */
  readonly base?: string;
  readonly frame?: WindowFrame<Self>;
  readonly orderBy?: readonly OrderingTerm<Self>[];
  readonly partitionBy?: readonly Self[];
}

export interface NamedWindow {
  readonly _tag: "NamedWindow";
  readonly name: string;
}

/** Named-window names retain their original identifier token, including quotes. */
export type WindowReference<Self = Expression> = WindowDefinition<Self> | NamedWindow;

export interface FunctionCall<Self = Expression> {
  readonly _tag: "FunctionCall";
  readonly arguments: readonly Self[];
  readonly filter?: Self;
  readonly modifier?: "DISTINCT" | "ALL";
  readonly name: string;
  readonly orderBy?: readonly OrderingTerm<Self>[];
  readonly over?: WindowReference<Self>;
  readonly star?: true;
}

/**
 * Every SQLite expression node kind, with child expressions of type `Self`.
 *
 * Use this to describe SQLite nodes inside another expression type. It cannot
 * close a fixpoint directly: `type X = SqliteExpressionNode<X>` is rejected as
 * a circular alias, because type arguments of a type alias are resolved eagerly.
 * Type arguments of interfaces are deferred, so a fixpoint lists each member
 * interface instantiated with itself, as {@link Expression} does.
 *
 * A derived dialect that adds node kinds declares its own fixpoint the same way,
 * once, and passes it as the explicit type argument at the recursion knot:
 *
 * ```ts
 * interface ArrayExpression<Self> {
 *   readonly _tag: "ArrayExpression";
 *   readonly elements: readonly Self[];
 * }
 *
 * type MiniExpression =
 *   // Same members as `Expression`, instantiated with `MiniExpression`.
 *   | RaiseIgnoreExpression
 *   | RaiseMessageExpression<MiniExpression>
 *   | BinaryExpression<MiniExpression>
 *   // ...
 *   | ArrayExpression<MiniExpression>;
 * ```
 *
 * `SqliteExpressionNode<MiniExpression>` is then assignable to `MiniExpression`,
 * and `Query<MiniExpression>` carries `MiniExpression` in every expression field.
 */
export type SqliteExpressionNode<Self> =
  | RaiseExpression<Self>
  | RowValueExpression<Self>
  | BindParameter
  | PatternExpression<Self>
  | CaseExpression<Self>
  | CastExpression<Self>
  | CollateExpression<Self>
  | InExpression<Self>
  | InTableExpression<Self>
  | InQueryExpression<Self>
  | SubqueryExpression<Self>
  | ExistsExpression<Self>
  | BetweenExpression<Self>
  | FunctionCall<Self>
  | LiteralValue
  | ColumnReference
  | UnaryExpression<Self>
  | BinaryExpression<Self>
  | NullTestExpression<Self>;

/**
 * The closed SQLite expression fixpoint, equal to `SqliteExpressionNode<Expression>`.
 * Parentheses affect tree shape and source spans, not semantic node kinds.
 */
export type Expression =
  | RaiseIgnoreExpression
  | RaiseMessageExpression<Expression>
  | RowValueExpression<Expression>
  | BindParameter
  | PatternExpression<Expression>
  | CaseExpression<Expression>
  | CastExpression<Expression>
  | CollateExpression<Expression>
  | InExpression<Expression>
  | InTableExpression<Expression>
  | InQueryExpression<Expression>
  | SubqueryExpression<Expression>
  | ExistsExpression<Expression>
  | BetweenExpression<Expression>
  | FunctionCall<Expression>
  | LiteralValue
  | ColumnReference
  | UnaryExpression<Expression>
  | BinaryExpression<Expression>
  | NullTestExpression<Expression>;

/**
 * The least an expression type must provide: a `_tag` that selects its member
 * when encoding. Every SQLite node and every derived node satisfies it.
 */
export interface ExpressionNode {
  readonly _tag: string;
}

export type ExpressionAt<Self = Expression> = (minimumPrecedence: number) => Codec<Self>;
