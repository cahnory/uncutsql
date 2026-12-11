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
 * associative: `a JOIN b ON … JOIN c ON …` and `(a JOIN b ON …) JOIN c ON …` both have the first
 * join as the `left` of the second, and no node keeps the parentheses. A join as `right` comes
 * from a parenthesized join, `a JOIN (b JOIN c ON …) ON …`, and is written in parentheses. A CROSS
 * join has neither `on` nor `using`; every other kind has exactly one.
 */
export interface Join {
  readonly _tag: "Join";
  readonly kind: JoinKind;
  readonly left: FromItem;
  readonly on?: Expression;
  readonly right: FromItem;
  readonly using?: readonly string[];
}

/** What `FROM` reads: one table, or a chain of joins. */
export type FromItem = Join | TableReference;

/**
 * `SELECT [ALL | DISTINCT] [column [, …]] [FROM item] [WHERE expr] [GROUP BY expr [, …]]
 * [HAVING expr]`. `ALL` is the default and is not kept. Only a `DISTINCT` list cannot be empty.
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
 * `left operator [ALL | DISTINCT] right`; `DISTINCT` is the default and is not kept. `INTERSECT` binds tighter than `UNION` and `EXCEPT`, and every
 * operator is left associative. No node keeps parentheses: `(SELECT …)` is its core, and a
 * compound operand is written in parentheses only when precedence needs them (a compound `right`
 * of the same or a looser level, or a `UNION`/`EXCEPT` operand of `INTERSECT`).
 */
export interface CompoundSelect {
  readonly _tag: "CompoundSelect";
  readonly all: boolean;
  readonly left: QueryOperand;
  readonly operator: SetOperator;
  readonly right: QueryOperand;
}

/**
 * `VALUES (expr [, …]) [, …]`: at least one row, every row of the same, non-zero length. Its columns
 * are named `column1`, `column2`, …, as in PostgreSQL.
 */
export interface ValuesBody {
  readonly _tag: "ValuesBody";
  readonly rows: readonly (readonly Expression[])[];
}

/**
 * `TABLE [ONLY] name [*]`: `SELECT * FROM [ONLY] name`. `*` is the default and is not kept.
 * `relation` has no alias.
 */
export interface TableBody {
  readonly _tag: "TableBody";
  readonly only?: true;
  readonly relation: TableReference;
}

/** A SELECT core, `VALUES`, `TABLE` or a compound of them. */
export type QueryBody = CompoundSelect | SelectCore | TableBody | ValuesBody;

/**
 * An operand of a compound: a body, or a parenthesized query with its own `ORDER BY`, `LIMIT` or
 * `OFFSET` (at least one), always written in parentheses.
 */
export type QueryOperand = Query | QueryBody;

/** `expr [ASC | DESC] [NULLS FIRST | LAST]`. */
export interface OrderTerm {
  readonly expression: Expression;
  readonly nulls?: "FIRST" | "LAST";
  readonly order?: "ASC" | "DESC";
}

/**
 * `name [(column [, …])] AS (query)`: a non-recursive common table expression. A FROM reference
 * to `name` without a schema, in the query that holds the `WITH` and in the CTEs after this one,
 * reads the CTE and hides any table of that name. Fewer column names than the query has columns
 * rename the first ones, as in PostgreSQL; more are rejected.
 */
export interface CommonTableExpression {
  readonly _tag: "CommonTableExpression";
  /** At least one name when present. */
  readonly columns?: readonly string[];
  readonly name: string;
  readonly query: Query;
}

/**
 * A query: `[WITH cte [, …]]`, a body, then `[ORDER BY term [, …]] [LIMIT n] [OFFSET n]`. `LIMIT`
 * and `OFFSET` hold unsigned integers as their source text and are written in that order. A query
 * with a `WITH` is always written in parentheses as a compound operand.
 */
export interface Query {
  readonly _tag: "Query";
  readonly body: QueryBody;
  readonly limit?: string;
  readonly offset?: string;
  /** At least one term when present. */
  readonly orderBy?: readonly OrderTerm[];
  /** At least one CTE when present, with distinct names. */
  readonly with?: readonly CommonTableExpression[];
}
