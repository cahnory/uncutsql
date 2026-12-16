import type { Delete, Update } from "../data-statements.ts";
import type { JsonWrapper } from "../expression/json-clauses.ts";
import type {
  Expression,
  FunctionCall,
  JsonBehavior,
  JsonFormat,
  JsonPassing,
  JsonValue,
} from "../expression/types.ts";
import type { Merge } from "../merge.ts";
import type { Insert } from "../session-data.ts";
import type { TypeName } from "../type-name.ts";

/**
 * The query AST of ADR 0003 Decision 4 ("Queries, used only by views"). Optional fields are
 * omitted when absent, never `undefined`, so an AST survives a JSON round trip unchanged.
 */

/** `*` or `[schema.]table.*`. A `schema` needs a `table`. */
export interface AllColumns {
  readonly _tag: "AllColumns";
  readonly schema?: string;
  readonly table?: string;
}

/** `expr [[AS] label]`. The label is always written after `AS`. */
export interface ExpressionColumn {
  readonly _tag: "ExpressionColumn";
  readonly expression: Expression;
  readonly label?: string;
}

/**
 * `(expression).*`: the fields of a composite value, each a result column. The columns are the
 * fields of the expression's type, which only typing knows.
 */
export interface FieldExpansion {
  readonly _tag: "FieldExpansion";
  readonly expression: Expression;
}

/** One result column of a SELECT core. */
export type ResultColumn = AllColumns | ExpressionColumn;

/** One result column of a `SELECT`: `RETURNING` has no field expansion. */
export type SelectColumn = FieldExpansion | ResultColumn;

/** `method (argument [, …]) [REPEATABLE (seed)]` after `TABLESAMPLE`; at least one argument. */
export interface TableSample {
  readonly arguments: readonly Expression[];
  readonly method: string;
  readonly repeatable?: Expression;
  readonly schema?: string;
}

/**
 * `[ONLY] [schema.]table [[AS] alias [(column, …)]] [TABLESAMPLE …]`. The alias is always written
 * after `AS`; `*` and the parentheses of `ONLY (name)` are not kept.
 */
export interface TableReference {
  readonly _tag: "TableReference";
  readonly alias?: string;
  /** At least one name when present, and then `alias` is present. */
  readonly columnAliases?: readonly string[];
  readonly only?: true;
  readonly sample?: TableSample;
  readonly schema?: string;
  readonly table: string;
}

/** `[LATERAL] (query) [[AS] alias [(column, …)]]`; a `VALUES` list is a query. */
export interface DerivedTable {
  readonly _tag: "DerivedTable";
  readonly alias?: string;
  /** At least one name when present, and then `alias` is present. */
  readonly columnAliases?: readonly string[];
  readonly lateral?: true;
  readonly query: Query;
}

/** The join kinds. `JOIN` and `INNER JOIN` are `INNER`; `OUTER` is not kept. */
export type JoinKind = "CROSS" | "FULL" | "INNER" | "LEFT" | "RIGHT";

/**
 * `left [NATURAL] kind JOIN right [ON expr | USING (columns) [AS usingAlias]]`. Joins are left
 * associative: `a JOIN b ON … JOIN c ON …` and `(a JOIN b ON …) JOIN c ON …` both have the first
 * join as the `left` of the second, and no node keeps those parentheses. A join as `right` comes
 * from a parenthesized join, `a JOIN (b JOIN c ON …) ON …`, and is written in parentheses, as is a
 * join with an `alias`: `(a JOIN b ON …) AS j`. A CROSS or NATURAL join has neither `on` nor
 * `using` (and no join is both); every other join has exactly one.
 */
export interface Join {
  readonly _tag: "Join";
  readonly alias?: string;
  /** At least one name when present, and then `alias` is present. */
  readonly columnAliases?: readonly string[];
  readonly kind: JoinKind;
  readonly left: TableExpression;
  readonly natural?: true;
  readonly on?: Expression;
  readonly right: TableExpression;
  readonly using?: readonly string[];
  /** Needs `using`. */
  readonly usingAlias?: string;
}

/** `name type` of a column definition list. */
export interface FunctionColumnDefinition {
  readonly name: string;
  readonly type: TypeName;
}

/** A function of a `TableFunction`, with its column definition list. */
export interface TableFunctionCall {
  readonly call: FunctionCall;
  /** At least one column when present. */
  readonly definitions?: readonly FunctionColumnDefinition[];
}

/**
 * `[LATERAL] f(…) [WITH ORDINALITY] [alias]`, `[LATERAL] f(…) [AS [alias]] (name type, …)`, or
 * `[LATERAL] ROWS FROM (f(…) [AS (name type, …)] [, …]) [WITH ORDINALITY] [alias]`. Without
 * `rowsFrom` there is one function, and its definition list excludes `ordinality` and
 * `columnAliases`.
 */
export interface TableFunction {
  readonly _tag: "TableFunction";
  readonly alias?: string;
  /** At least one name when present, and then `alias` is present. */
  readonly columnAliases?: readonly string[];
  /** At least one function. */
  readonly functions: readonly TableFunctionCall[];
  readonly lateral?: true;
  readonly ordinality?: true;
  readonly rowsFrom?: true;
}

/** `name FOR ORDINALITY`: a row number, `integer`. */
export interface JsonTableOrdinalityColumn {
  readonly _tag: "JsonTableOrdinalityColumn";
  readonly name: string;
}

/**
 * `name type [FORMAT JSON [ENCODING …]] [PATH 'path'] [wrapper WRAPPER] [KEEP | OMIT QUOTES]
 * [behavior ON EMPTY] [behavior ON ERROR]`. The noise words `ARRAY` of a wrapper and
 * `ON SCALAR STRING` of the quotes are not kept.
 */
export interface JsonTableValueColumn {
  readonly _tag: "JsonTableValueColumn";
  readonly format?: JsonFormat;
  readonly name: string;
  readonly onEmpty?: JsonBehavior;
  readonly onError?: JsonBehavior;
  readonly path?: string;
  readonly quotes?: "KEEP" | "OMIT";
  readonly type: TypeName;
  readonly wrapper?: JsonWrapper;
}

/** `name type EXISTS [PATH 'path'] [behavior ON ERROR]`. */
export interface JsonTableExistsColumn {
  readonly _tag: "JsonTableExistsColumn";
  readonly name: string;
  readonly onError?: JsonBehavior;
  readonly path?: string;
  readonly type: TypeName;
}

/** `NESTED [PATH] 'path' [AS name] COLUMNS (…)`: its columns join the row of the parent. */
export interface JsonTableNestedPath {
  readonly _tag: "JsonTableNestedPath";
  /** At least one column. */
  readonly columns: readonly JsonTableColumn[];
  readonly path: string;
  readonly pathName?: string;
}

/** One entry of a `COLUMNS` clause. */
export type JsonTableColumn =
  | JsonTableExistsColumn
  | JsonTableNestedPath
  | JsonTableOrdinalityColumn
  | JsonTableValueColumn;

/**
 * `[LATERAL] JSON_TABLE(context, path [AS name] [PASSING …] COLUMNS (…) [behavior ON ERROR])
 * [[AS] alias [(column, …)]]`. The path is a string constant (checked when typed), and the
 * table-level behavior is `ERROR` or `EMPTY ARRAY` (`EMPTY` alone is `EMPTY ARRAY`).
 */
export interface JsonTable {
  readonly _tag: "JsonTable";
  readonly alias?: string;
  /** At least one name when present, and then `alias` is present. */
  readonly columnAliases?: readonly string[];
  /** At least one column. */
  readonly columns: readonly JsonTableColumn[];
  readonly context: JsonValue;
  readonly lateral?: true;
  readonly onError?: JsonBehavior;
  readonly passing?: readonly JsonPassing[];
  readonly path: Expression;
  readonly pathName?: string;
}

/** `name FOR ORDINALITY`. */
export interface XmlTableOrdinalityColumn {
  readonly _tag: "XmlTableOrdinalityColumn";
  readonly name: string;
}

/**
 * An option of an `XMLTABLE` column, as written and in order. PostgreSQL refuses an option written
 * twice, `NULL` with `NOT NULL`, and any `OPTION` (`name value`) when the table is typed.
 */
export type XmlTableOption =
  | { readonly kind: "DEFAULT"; readonly value: Expression }
  | { readonly kind: "NOT NULL" }
  | { readonly kind: "NULL" }
  | { readonly kind: "OPTION"; readonly name: string; readonly value: Expression }
  | { readonly kind: "PATH"; readonly value: Expression };

/** `name type [option …]`. */
export interface XmlTableValueColumn {
  readonly _tag: "XmlTableValueColumn";
  readonly name: string;
  /** At least one option when present. */
  readonly options?: readonly XmlTableOption[];
  readonly type: TypeName;
}

/** One entry of the `COLUMNS` clause of `XMLTABLE`. */
export type XmlTableColumn = XmlTableOrdinalityColumn | XmlTableValueColumn;

/** `uri AS name`, or `DEFAULT uri` (no `name`), of `XMLNAMESPACES`. */
export interface XmlNamespace {
  readonly name?: string;
  readonly uri: Expression;
}

/**
 * `[LATERAL] XMLTABLE([XMLNAMESPACES(…),] path PASSING value COLUMNS …) [[AS] alias [(column, …)]]`.
 * The noise words `BY REF` and `BY VALUE` of `PASSING` are not kept.
 */
export interface XmlTable {
  readonly _tag: "XmlTable";
  readonly alias?: string;
  /** At least one name when present, and then `alias` is present. */
  readonly columnAliases?: readonly string[];
  /** At least one column. */
  readonly columns: readonly XmlTableColumn[];
  readonly lateral?: true;
  /** At least one namespace when present. */
  readonly namespaces?: readonly XmlNamespace[];
  readonly passing: Expression;
  readonly path: Expression;
}

/** One item of a FROM list: a table, a derived table, a table function, or a chain of joins. */
export type TableExpression =
  | DerivedTable
  | Join
  | JsonTable
  | TableFunction
  | TableReference
  | XmlTable;

/** `item, item [, …]`: at least two items. */
export interface FromList {
  readonly _tag: "FromList";
  readonly items: readonly TableExpression[];
}

/** What `FROM` reads. */
export type FromItem = FromList | TableExpression;

/** `(expr, expr [, …])` in `GROUP BY`: at least two expressions; `(expr)` is its expression. */
export interface GroupingList {
  readonly _tag: "GroupingList";
  readonly expressions: readonly Expression[];
}

/** What `ROLLUP` and `CUBE` list. */
export type GroupingItem = Expression | GroupingList;

/** One element of `GROUP BY`. Every list holds at least one item. */
export type GroupingElement =
  | GroupingItem
  | { readonly _tag: "Cube"; readonly items: readonly GroupingItem[] }
  | { readonly _tag: "EmptyGroupingSet" }
  | { readonly _tag: "GroupingSets"; readonly elements: readonly GroupingElement[] }
  | { readonly _tag: "Rollup"; readonly items: readonly GroupingItem[] };

/** A bound of a window frame. `offset` is present exactly for `PRECEDING` and `FOLLOWING`. */
export interface FrameBound {
  readonly bound:
    | "CURRENT ROW"
    | "FOLLOWING"
    | "PRECEDING"
    | "UNBOUNDED FOLLOWING"
    | "UNBOUNDED PRECEDING";
  readonly offset?: Expression;
}

/** `mode start` or `mode BETWEEN start AND end`, with its exclusion. */
export interface WindowFrame {
  readonly end?: FrameBound;
  readonly exclude?: "CURRENT ROW" | "GROUP" | "TIES";
  readonly mode: "GROUPS" | "RANGE" | "ROWS";
  readonly start: FrameBound;
}

/** What a window holds between its parentheses. Lists hold at least one item. */
export interface WindowDefinition {
  /** The window this one copies. */
  readonly existing?: string;
  readonly frame?: WindowFrame;
  readonly orderBy?: readonly OrderTerm[];
  readonly partitionBy?: readonly Expression[];
}

/** `name AS (definition)` of a `WINDOW` clause. */
export interface NamedWindow {
  readonly definition: WindowDefinition;
  readonly name: string;
}

/** `INTO [TEMPORARY | TEMP | UNLOGGED] [TABLE] [schema.]name`; `TABLE`, `GLOBAL` and `LOCAL` are not kept. */
export interface IntoClause {
  readonly name: string;
  readonly persistence?: "TEMP" | "TEMPORARY" | "UNLOGGED";
  readonly schema?: string;
}

/**
 * `SELECT [ALL | DISTINCT [ON (expr [, …])]] [column [, …]] [FROM item] [WHERE expr]
 * [GROUP BY [ALL | DISTINCT] element [, …]] [HAVING expr] [WINDOW name AS (…) [, …]]`. `ALL` is
 * the default and is not kept. Only a `DISTINCT` list cannot be empty.
 */
export interface SelectCore {
  readonly _tag: "SelectCore";
  readonly columns: readonly SelectColumn[];
  readonly distinct: boolean;
  /** At least one expression when present, and then `distinct` is true. */
  readonly distinctOn?: readonly Expression[];
  readonly from?: FromItem;
  /** At least one element when present. */
  readonly groupBy?: readonly GroupingElement[];
  /** `GROUP BY DISTINCT`. */
  readonly groupByDistinct?: true;
  readonly having?: Expression;
  /** `INTO`, only in the query of a top-level statement (ADR 0054 Decision 6). */
  readonly into?: IntoClause;
  readonly where?: Expression;
  /** At least one window when present, with distinct names. */
  readonly windows?: readonly NamedWindow[];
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

/** The operator of `USING`, which is not resolved. `!=` reads as `<>`. */
export interface SortOperator {
  readonly operator: string;
  readonly schema?: string;
}

/** `expr [ASC | DESC | USING operator] [NULLS FIRST | LAST]`. */
export interface OrderTerm {
  readonly expression: Expression;
  readonly nulls?: "FIRST" | "LAST";
  readonly order?: "ASC" | "DESC";
  /** Never with `order`. */
  readonly using?: SortOperator;
}

/** `FOR strength [OF name [, …]] [NOWAIT | SKIP LOCKED]`. */
export interface LockingClause {
  /** At least one `FROM` item name of the query when present. */
  readonly of?: readonly string[];
  readonly strength: "KEY SHARE" | "NO KEY UPDATE" | "SHARE" | "UPDATE";
  readonly wait?: "NOWAIT" | "SKIP LOCKED";
}

/** `SEARCH {DEPTH | BREADTH} FIRST BY column [, …] SET set`: adds the sequence column `set`. */
export interface SearchClause {
  /** At least one column of the CTE. */
  readonly by: readonly string[];
  readonly order: "BREADTH" | "DEPTH";
  readonly set: string;
}

/**
 * `CYCLE column [, …] SET set [TO value DEFAULT value] USING using`: adds the mark column `set` and
 * the path column `using`.
 */
export interface CycleClause {
  /** At least one column of the CTE. */
  readonly columns: readonly string[];
  /** The constants of `TO` and `DEFAULT`; without them the mark is boolean. */
  readonly mark?: { readonly default: Expression; readonly to: Expression };
  readonly set: string;
  readonly using: string;
}

/**
 * `name [(column [, …])] AS [[NOT] MATERIALIZED] (query) [SEARCH …] [CYCLE …]`: a common table
 * expression. A FROM reference to `name` without a schema, in the statement that holds the `WITH`
 * and in the CTEs after this one (in all of them with `RECURSIVE`), reads the CTE and hides any
 * table of that name. Fewer column names than the query has columns rename the first ones, as in
 * PostgreSQL; more are rejected.
 */
export interface CommonTableExpression {
  readonly _tag: "CommonTableExpression";
  /** At least one name when present. */
  readonly columns?: readonly string[];
  readonly cycle?: CycleClause;
  /** `MATERIALIZED` or `NOT MATERIALIZED` (`false`). */
  readonly materialized?: boolean;
  readonly name: string;
  /** A query, or a data-modifying statement (ADR 0054 Decision 4.2). */
  readonly query: CteBody;
  readonly search?: SearchClause;
}

/** The data-modifying statements a CTE may hold. */
export type CteWrite = Delete | Insert | Merge | Update;

/** What a CTE holds. */
export type CteBody = CteWrite | Query;

/** Whether a CTE body modifies data. */
export const isCteWrite = (body: CteBody): body is CteWrite => body._tag !== "Query";

/** `[WITH [RECURSIVE] cte [, …]]`. */
export interface WithClause {
  /** Needs `with`. */
  readonly recursive?: true;
  /** At least one CTE when present, with distinct names. */
  readonly with?: readonly CommonTableExpression[];
}

/**
 * A query: `[WITH [RECURSIVE] cte [, …]]`, a body, then `[ORDER BY term [, …]] [LIMIT expr] [OFFSET expr]
 * [locking …]`, written in that order. `FETCH … ONLY` is the `limit`; `LIMIT ALL` is no limit.
 * With `withTies` the limit is written `FETCH FIRST count ROWS WITH TIES`, after `OFFSET`. A query
 * with a `WITH` is always written in parentheses as a compound operand.
 */
export interface Query extends WithClause {
  readonly _tag: "Query";
  readonly body: QueryBody;
  readonly limit?: Expression;
  /** At least one clause when present. */
  readonly locking?: readonly LockingClause[];
  readonly offset?: Expression;
  /** At least one term when present. */
  readonly orderBy?: readonly OrderTerm[];
  /** Needs `limit` and `orderBy`. */
  readonly withTies?: true;
}
