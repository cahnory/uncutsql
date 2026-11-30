import type { Expression } from "../expression/types.ts";

/**
 * The query AST of ADR 0003 Decision 4 ("Queries, used only by views"). Optional fields are
 * omitted when absent, never `undefined`, so an AST survives a JSON round trip unchanged.
 */

/** `*` or `table.*`. */
export interface AllColumns {
  readonly _tag: "AllColumns";
  readonly table?: string;
}

/** `expr [[AS] label]`. The label is always written after `AS`. */
export interface ExpressionColumn {
  readonly _tag: "ExpressionColumn";
  readonly expression: Expression;
  readonly label?: string;
}

/** One result column of a SELECT core. */
export type ResultColumn = AllColumns | ExpressionColumn;

/** `[schema.]table [[AS] alias]`. The alias is always written after `AS`. */
export interface TableReference {
  readonly _tag: "TableReference";
  readonly alias?: string;
  readonly schema?: string;
  readonly table: string;
}

/** The join kinds. `JOIN` and `INNER JOIN` are `INNER`; `OUTER` is not kept. */
export type JoinKind = "CROSS" | "FULL" | "INNER" | "LEFT" | "RIGHT";

/**
 * `left kind JOIN right ON expr | USING (columns)`, or `left CROSS JOIN right`. Joins are left
 * associative, so `right` is always a table: `a JOIN b ON … JOIN c ON …` has the first join as the
 * `left` of the second. A CROSS join has neither `on` nor `using`; every other kind has exactly one.
 */
export interface Join {
  readonly _tag: "Join";
  readonly kind: JoinKind;
  readonly left: FromItem;
  readonly on?: Expression;
  readonly right: TableReference;
  readonly using?: readonly string[];
}

/** What `FROM` reads: one table, or a chain of joins. */
export type FromItem = Join | TableReference;

/**
 * `SELECT [ALL | DISTINCT] column [, …] [FROM item] [WHERE expr] [GROUP BY expr [, …]]
 * [HAVING expr]`. `ALL` is the default and is not kept.
 */
export interface SelectCore {
  readonly _tag: "SelectCore";
  readonly columns: readonly ResultColumn[];
  readonly distinct: boolean;
  readonly from?: FromItem;
  /** At least one expression when present. */
  readonly groupBy?: readonly Expression[];
  readonly having?: Expression;
  readonly where?: Expression;
}

export type SetOperator = "EXCEPT" | "INTERSECT" | "UNION";

/**
 * `left operator [ALL] right`. `INTERSECT` binds tighter than `UNION` and `EXCEPT`, and every
 * operator is left associative. Parenthesized operands are out of the subset, so a tree that would
 * need them (a compound `right` of the same or a looser level, or a `UNION`/`EXCEPT` operand of
 * `INTERSECT`) cannot be written.
 */
export interface CompoundSelect {
  readonly _tag: "CompoundSelect";
  readonly all: boolean;
  readonly left: QueryBody;
  readonly operator: SetOperator;
  readonly right: QueryBody;
}

/** A SELECT core or a compound of cores. */
export type QueryBody = CompoundSelect | SelectCore;

/** `expr [ASC | DESC] [NULLS FIRST | LAST]`. */
export interface OrderTerm {
  readonly expression: Expression;
  readonly nulls?: "FIRST" | "LAST";
  readonly order?: "ASC" | "DESC";
}

/**
 * A query: a body followed by `[ORDER BY term [, …]] [LIMIT n] [OFFSET n]`. `LIMIT` and `OFFSET`
 * hold unsigned integers as their source text and are written in that order.
 */
export interface Query {
  readonly _tag: "Query";
  readonly body: QueryBody;
  readonly limit?: string;
  readonly offset?: string;
  /** At least one term when present. */
  readonly orderBy?: readonly OrderTerm[];
}
