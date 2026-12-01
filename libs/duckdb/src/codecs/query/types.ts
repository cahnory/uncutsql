import type { Expression } from "../expression/types.ts";

/**
 * The query AST of ADR 0013 Decision 4 ("Queries, used only by views"). Optional fields are
 * omitted when absent, never `undefined`, so an AST survives a JSON round trip unchanged.
 */

/** `*` or `table.*`. */
export interface AllColumns {
  readonly _tag: "AllColumns";
  readonly table?: string;
}

/** `expr [[AS] alias]`. The alias is always written after `AS`. */
export interface ExpressionColumn {
  readonly _tag: "ExpressionColumn";
  readonly alias?: string;
  readonly expression: Expression;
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

/** The join kinds. `JOIN` is `INNER`, and `OUTER` is not kept. */
export type JoinKind = "CROSS" | "FULL" | "INNER" | "LEFT" | "RIGHT";

/**
 * `left kind JOIN right [ON expr | USING (columns)]`. Joins are left associative, so `right` is
 * always a table. A `CROSS` join has neither `on` nor `using`; every other join has exactly one.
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
 * `SELECT [ALL | DISTINCT] column [, …] FROM item [WHERE expr] [GROUP BY expr [, …]]
 * [HAVING expr]`. `ALL` is the default and is not kept. `FROM` is required: a SELECT without it
 * is out of the subset.
 */
export interface SelectCore {
  readonly _tag: "SelectCore";
  readonly columns: readonly ResultColumn[];
  readonly distinct: boolean;
  readonly from: FromItem;
  /** At least one expression when present. */
  readonly groupBy?: readonly Expression[];
  readonly having?: Expression;
  readonly where?: Expression;
}

export type SetOperator = "EXCEPT" | "INTERSECT" | "UNION";

/**
 * `left operator [ALL] right`. `DISTINCT` is the default and is not kept. `INTERSECT` binds
 * tighter than `UNION` and `EXCEPT`, and every operator is left associative. Parenthesized
 * operands are out of the subset, so a tree that would need them cannot be written.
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

/** `expr [ASC | DESC] [NULLS FIRST | NULLS LAST]`. */
export interface OrderTerm {
  readonly expression: Expression;
  readonly nulls?: "FIRST" | "LAST";
  readonly order?: "ASC" | "DESC";
}

/**
 * A query: a body followed by `[ORDER BY term [, …]] [LIMIT n [OFFSET m]]`. `limit` and `offset`
 * hold unsigned integers as their source text; `offset` is present only with `limit`.
 */
export interface Query {
  readonly _tag: "Query";
  readonly body: QueryBody;
  readonly limit?: string;
  readonly offset?: string;
  /** At least one term when present. */
  readonly orderBy?: readonly OrderTerm[];
}

/** The committed errors of the query forms outside the subset (ADR 0013 Decision 4). */
export const queryMessages = Object.freeze({
  anti: "ANTI joins are not supported",
  asof: "ASOF joins are not supported",
  byName: "UNION BY NAME is not supported",
  commaJoin: "a comma-separated FROM list is not supported: write CROSS JOIN",
  derivedTable: "derived tables (subqueries in FROM) are not supported",
  distinctOn: "DISTINCT ON is not supported",
  filePath: "file paths in FROM are not supported",
  fromFirst: "FROM-first queries are not supported: write SELECT … FROM …",
  groupByAll: "GROUP BY ALL is not supported: list the expressions",
  lateral: "LATERAL is not supported",
  natural: "NATURAL joins are not supported",
  noFrom: "SELECT without FROM is not supported",
  offsetWithoutLimit: "OFFSET without LIMIT is not supported",
  orderByAll: "ORDER BY ALL is not supported: list the expressions",
  parenthesizedJoin: "parenthesized joins are not supported",
  parenthesizedOperand: "parenthesized query operands are not supported",
  pivot: "PIVOT and UNPIVOT are not supported",
  positional: "POSITIONAL joins are not supported",
  qualify: "QUALIFY is not supported",
  rowCount:
    "LIMIT and OFFSET take an unsigned integer (LIMIT ALL, percentages and expressions are not supported)",
  sample: "USING SAMPLE and TABLESAMPLE are not supported",
  semi: "SEMI joins are not supported",
  tableColumnAliases: "column aliases after a table alias are not supported",
  tableFunction: "table functions in FROM are not supported",
  tableStatement: "TABLE name is not supported: write SELECT * FROM name",
  values: "VALUES is not supported",
  window: "WINDOW is not supported",
  with: "WITH is not supported",
} as const);
