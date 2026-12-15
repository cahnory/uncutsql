import type { OrderTerm, Query, WindowDefinition } from "../query/types.ts";
import type { CastTypeName, TypeName } from "../type-name.ts";
import type { LogicalOperator } from "./precedence.ts";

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

/**
 * `column`, `table.column`, `schema.table.column` or `database.schema.table.column`. `schema`
 * requires `table`, and `database` requires `schema`. The database is recorded as written and not
 * checked (ADR 0057 planning decision D9).
 */
export interface ColumnReference {
  readonly _tag: "ColumnReference";
  readonly column: string;
  readonly database?: string;
  readonly schema?: string;
  readonly table?: string;
}

/**
 * `table.*`, `schema.table.*` or `database.schema.table.*` as an argument of a function call or an
 * element of a row constructor: the whole row of the table, typed as its row type. In a result
 * column the same text is `AllColumns`.
 */
export interface WholeRowReference {
  readonly _tag: "WholeRowReference";
  readonly database?: string;
  readonly schema?: string;
  readonly table: string;
}

/** `$n`: a positional parameter, read in a SQL-standard function body and in `PREPARE`. */
export interface ParameterReference {
  readonly _tag: "ParameterReference";
  /** The parameter number, from 0 to int4's maximum (replay refuses what no parameter has). */
  readonly index: number;
}

/** One `[…]` of a subscript: an element, or a slice with either bound left out. */
export type Subscript =
  | { readonly index: Expression; readonly kind: "index" }
  | { readonly kind: "slice"; readonly lower?: Expression; readonly upper?: Expression };

/**
 * `operand[i]`, `operand[lower:upper]` and chains of them (`m[1][2]`), on a column, a parameter or
 * a parenthesized expression. As in PostgreSQL, one slice makes every subscript of the chain a
 * slice (`a[1:2][3]` reads as `a[1:2][1:3]`).
 */
export interface SubscriptExpression {
  readonly _tag: "SubscriptExpression";
  readonly expression: Expression;
  /** At least one. */
  readonly subscripts: readonly Subscript[];
}

/** `(expression).field`: a field of a composite value. `(expression).*` is not this node. */
export interface FieldSelection {
  readonly _tag: "FieldSelection";
  readonly expression: Expression;
  readonly field: string;
}

/**
 * An argument written `name => value` (`name := value` reads the same), `VARIADIC value` or
 * `VARIADIC name => value`. A plain argument is its expression, not this node; only the arguments
 * of a call hold it.
 */
export interface CallArgument {
  readonly _tag: "CallArgument";
  /** The parameter the argument names; absent for `VARIADIC value`. */
  readonly name?: string;
  readonly value: Expression;
  /** `VARIADIC`: the value is the array of the variadic parameter. */
  readonly variadic?: true;
}

/**
 * `[schema.]name([ALL | DISTINCT] args [ORDER BY …])` or `name(*)`, then `WITHIN GROUP (ORDER BY …)`,
 * `FILTER (WHERE …)` and `OVER window | (definition)`. `ALL` is the default and is not kept.
 */
export interface FunctionCall {
  readonly _tag: "FunctionCall";
  /** `"*"` for `count(*)`; otherwise the arguments, possibly none. */
  readonly arguments: "*" | readonly Expression[];
  /** `DISTINCT` before the arguments; requires at least one argument. */
  readonly distinct?: true;
  /** `FILTER (WHERE condition)`. */
  readonly filter?: Expression;
  readonly name: string;
  /** `ORDER BY` inside the call, after the arguments: at least one term when present. */
  readonly orderBy?: readonly OrderTerm[];
  /** `OVER (definition)`; never with `window`. */
  readonly over?: WindowDefinition;
  readonly schema?: string;
  /** `OVER name`, the window of the `WINDOW` clause by itself; never with `over`. */
  readonly window?: string;
  /** `WITHIN GROUP (ORDER BY …)`: at least one term when present. */
  readonly withinGroup?: readonly OrderTerm[];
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
  "CURRENT_ROLE",
  "CURRENT_CATALOG",
  "SYSTEM_USER",
  "USER",
] as const);

/** The SQL value functions that take an optional precision, `CURRENT_TIME(3)`. */
export const timeValueFunctions: readonly string[] = Object.freeze([
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "LOCALTIME",
  "LOCALTIMESTAMP",
]);

/** An SQL value function written without parentheses, such as `CURRENT_TIMESTAMP`. */
export interface SqlValueFunction {
  readonly _tag: "SqlValueFunction";
  readonly name: (typeof sqlValueFunctions)[number];
  /** `CURRENT_TIME(p)` and the other time functions: the fractional digits, as written. */
  readonly precision?: number;
}

/** `POSITION(substring IN string)`: a call of `position(string, substring)`. */
export interface PositionCall {
  readonly _tag: "PositionCall";
  readonly string: Expression;
  readonly substring: Expression;
}

/**
 * The special forms of `SUBSTRING`, calls of `substring`: `string FROM from [FOR for]`,
 * `string FOR for [FROM from]` (`forFirst` when `FOR` is written first, with both) and
 * `string SIMILAR pattern ESCAPE escape` (`pattern` and `escape`, nothing else). The plain list
 * `substring(a, b)` is a `FunctionCall`.
 */
export interface SubstringCall {
  readonly _tag: "SubstringCall";
  readonly escape?: Expression;
  readonly for?: Expression;
  readonly forFirst?: true;
  readonly from?: Expression;
  readonly pattern?: Expression;
  readonly string: Expression;
}

export const trimSides = Object.freeze(["BOTH", "LEADING", "TRAILING"] as const);

/**
 * `TRIM([side] [characters FROM] string [, …])` and `TRIM([side] FROM string [, …])`: a call of
 * `btrim` (`BOTH`, or no side), `ltrim` (`LEADING`) or `rtrim` (`TRAILING`) with `arguments`, then
 * `characters`. `from` marks `FROM` written without `characters`; at least one argument.
 */
export interface TrimCall {
  readonly _tag: "TrimCall";
  readonly arguments: readonly Expression[];
  readonly characters?: Expression;
  readonly from?: true;
  readonly side?: (typeof trimSides)[number];
}

/** `OVERLAY(string PLACING placing FROM from [FOR for])`; the plain list is a `FunctionCall`. */
export interface OverlayCall {
  readonly _tag: "OverlayCall";
  readonly for?: Expression;
  readonly from: Expression;
  readonly placing: Expression;
  readonly string: Expression;
}

/** `COLLATION FOR (expression)`: a call of `pg_collation_for`. */
export interface CollationFor {
  readonly _tag: "CollationFor";
  readonly expression: Expression;
}

/** `EXTRACT(field FROM source)`: a call of `extract` with the field as a text constant. */
export interface ExtractCall {
  readonly _tag: "ExtractCall";
  /** The field's text, lowercased when written as a bare word (`YEAR` is `year`). */
  readonly field: string;
  readonly source: Expression;
}

/** `expression AT TIME ZONE zone`: a call of `timezone(zone, expression)`. */
export interface AtTimeZone {
  readonly _tag: "AtTimeZone";
  readonly expression: Expression;
  readonly zone: Expression;
}

/** `expression AT LOCAL`: a call of `timezone(expression)`. */
export interface AtLocal {
  readonly _tag: "AtLocal";
  readonly expression: Expression;
}

/** `(a, b) OVERLAPS (c, d)`, each side a row of two: a call of `overlaps(a, b, c, d)`. */
export interface OverlapsExpression {
  readonly _tag: "OverlapsExpression";
  readonly left: RowExpression;
  readonly right: RowExpression;
}

/** `GROUPING(expression, …)`: an integer bit mask, with at least one argument. */
export interface GroupingCall {
  readonly _tag: "GroupingCall";
  readonly arguments: readonly Expression[];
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

/**
 * A prefix operator: a sign, or any other operator token. `explicit` marks the form
 * `OPERATOR([schema.]op)`, which the catalog resolves in `schema` (ADR 0057 Decision 2.6).
 */
export interface UnaryExpression {
  readonly _tag: "UnaryExpression";
  readonly explicit?: true;
  readonly operand: Expression;
  /** The operator token; `!=` reads as `<>`. */
  readonly operator: string;
  readonly schema?: string;
}

export interface NotExpression {
  readonly _tag: "NotExpression";
  readonly operand: Expression;
}

/**
 * An infix operator other than the keyword ones: any operator token, or `OPERATOR([schema.]op)`
 * (`explicit`, always at the `other` precedence level). The catalog resolves it by name and operand
 * types.
 */
export interface BinaryExpression {
  readonly _tag: "BinaryExpression";
  readonly explicit?: true;
  readonly left: Expression;
  /** The operator token; `!=` reads as `<>`. */
  readonly operator: string;
  readonly right: Expression;
  readonly schema?: string;
}

export interface LogicalExpression {
  readonly _tag: "LogicalExpression";
  readonly left: Expression;
  readonly operator: LogicalOperator;
  readonly right: Expression;
}

/** `IS [NOT] NULL | TRUE | FALSE | UNKNOWN`; `ISNULL` and `NOTNULL` read as `IS NULL` and `IS NOT NULL`. */
export interface IsExpression {
  readonly _tag: "IsExpression";
  readonly expression: Expression;
  readonly negated: boolean;
  readonly test: "FALSE" | "NULL" | "TRUE" | "UNKNOWN";
}

export const normalForms = Object.freeze(["NFC", "NFD", "NFKC", "NFKD"] as const);
export type NormalForm = (typeof normalForms)[number];

/** `expr IS [NOT] [form] NORMALIZED`. */
export interface NormalizedExpression {
  readonly _tag: "NormalizedExpression";
  readonly expression: Expression;
  readonly form?: NormalForm;
  readonly negated: boolean;
}

/** `NORMALIZE(expr [, form])`: a call of `normalize` whose form is a key word. */
export interface NormalizeCall {
  readonly _tag: "NormalizeCall";
  readonly expression: Expression;
  readonly form?: NormalForm;
}

/** `IS [NOT] DISTINCT FROM`. */
export interface DistinctExpression {
  readonly _tag: "DistinctExpression";
  readonly left: Expression;
  readonly negated: boolean;
  readonly right: Expression;
}

/** `[NOT] BETWEEN [SYMMETRIC] low AND high`; `ASYMMETRIC` is the default and is not kept. */
export interface BetweenExpression {
  readonly _tag: "BetweenExpression";
  readonly expression: Expression;
  readonly high: Expression;
  readonly low: Expression;
  readonly negated: boolean;
  readonly symmetric?: true;
}

/** `[NOT] IN (list)`, with at least one item. */
export interface InExpression {
  readonly _tag: "InExpression";
  readonly expression: Expression;
  readonly list: readonly Expression[];
  readonly negated: boolean;
}

/** `[NOT] LIKE | ILIKE | SIMILAR TO pattern [ESCAPE escape]`. */
export interface PatternExpression {
  readonly _tag: "PatternExpression";
  readonly escape?: Expression;
  readonly expression: Expression;
  readonly negated: boolean;
  readonly operator: "ILIKE" | "LIKE" | "SIMILAR TO";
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

/**
 * `ARRAY[…]`. A multidimensional constructor nests arrays written without the key word:
 * `ARRAY[[1, 2], [3, 4]]` holds two `nested` arrays, and all the elements are nested or none is.
 */
export interface ArrayExpression {
  readonly _tag: "ArrayExpression";
  readonly elements: readonly Expression[];
  /** An element array of a multidimensional constructor, written `[…]`. */
  readonly nested?: true;
}

/** `TREAT(expression AS type)`: a call of the function that PostgreSQL names after the type. */
export interface TreatExpression {
  readonly _tag: "TreatExpression";
  readonly expression: Expression;
  readonly type: CastTypeName;
}

/**
 * `ROW(expression, …)` and `ROW()`: the explicit row constructor (ADR 0057 planning decision D1),
 * and the implicit `(a, b)` form, which has at least two elements.
 */
export interface RowExpression {
  readonly _tag: "RowExpression";
  readonly elements: readonly Expression[];
  /** Written `(a, b)` without `ROW`. */
  readonly implicit?: true;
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

/** `ANY`, `SOME` or `ALL`, as written: `SOME` is not normalized to `ANY`. */
export type Quantifier = "ALL" | "ANY" | "SOME";

/**
 * `expr op ANY | SOME | ALL (array_expr)`. `operator` is any operator token (`!=` reads as `<>`),
 * `LIKE`, `ILIKE`, `NOT LIKE` or `NOT ILIKE`, or the operator of `OPERATOR([schema.]op)`
 * (`explicit`).
 */
export interface QuantifiedComparison {
  readonly _tag: "QuantifiedComparison";
  readonly array: Expression;
  readonly explicit?: true;
  readonly expression: Expression;
  readonly operator: string;
  readonly quantifier: Quantifier;
  readonly schema?: string;
}

/** `expr op ANY | SOME | ALL (query)`; the operator is written as in {@link QuantifiedComparison}. */
export interface QuantifiedSubquery {
  readonly _tag: "QuantifiedSubquery";
  readonly explicit?: true;
  readonly expression: Expression;
  readonly operator: string;
  readonly quantifier: Quantifier;
  readonly query: Query;
  readonly schema?: string;
}

export const jsonEncodings = Object.freeze(["UTF8", "UTF16", "UTF32"] as const);

/** `FORMAT JSON [ENCODING encoding]`; the encoding is only for `bytea` values. */
export interface JsonFormat {
  readonly encoding?: (typeof jsonEncodings)[number];
}

/** `expression [FORMAT JSON [ENCODING …]]`: a value of a SQL/JSON constructor or query function. */
export interface JsonValue {
  readonly expression: Expression;
  readonly format?: JsonFormat;
}

/** `RETURNING type [FORMAT JSON [ENCODING …]]`. */
export interface JsonReturning {
  readonly format?: JsonFormat;
  readonly type: TypeName;
}

/** `key VALUE value` or `key : value`, written `key VALUE value`. */
export interface JsonKeyValue {
  readonly key: Expression;
  readonly value: JsonValue;
}

/** `NULL ON NULL` or `ABSENT ON NULL`. */
export type JsonNullHandling = "ABSENT" | "NULL";

/**
 * `JSON_OBJECT([entry, …] [NULL | ABSENT ON NULL] [WITH | WITHOUT UNIQUE KEYS] [RETURNING …])`.
 * `uniqueKeys` is true for `WITH UNIQUE KEYS` and false for `WITHOUT UNIQUE KEYS`. The clauses
 * need at least one entry; the call of the function `json_object(text[])` is a `FunctionCall`.
 */
export interface JsonObjectCall {
  readonly _tag: "JsonObjectCall";
  readonly entries: readonly JsonKeyValue[];
  readonly nullHandling?: JsonNullHandling;
  readonly returning?: JsonReturning;
  readonly uniqueKeys?: boolean;
}

/** `JSON_ARRAY([value, …] [NULL | ABSENT ON NULL] [RETURNING …])`. */
export interface JsonArrayCall {
  readonly _tag: "JsonArrayCall";
  readonly elements: readonly JsonValue[];
  readonly nullHandling?: JsonNullHandling;
  readonly returning?: JsonReturning;
}

/** `JSON_ARRAY(query [FORMAT JSON [ENCODING …]] [RETURNING …])`, the query of one column. */
export interface JsonArraySubquery {
  readonly _tag: "JsonArraySubquery";
  readonly format?: JsonFormat;
  readonly query: Query;
  readonly returning?: JsonReturning;
}

/** `JSON_OBJECTAGG(entry [NULL | ABSENT ON NULL] [WITH | WITHOUT UNIQUE KEYS] [RETURNING …])`, then the aggregate clauses. */
export interface JsonObjectAggCall {
  readonly _tag: "JsonObjectAggCall";
  readonly entry: JsonKeyValue;
  readonly filter?: Expression;
  readonly nullHandling?: JsonNullHandling;
  readonly over?: WindowDefinition;
  readonly returning?: JsonReturning;
  readonly uniqueKeys?: boolean;
  readonly window?: string;
}

/** `JSON_ARRAYAGG(value [ORDER BY …] [NULL | ABSENT ON NULL] [RETURNING …])`, then the aggregate clauses. */
export interface JsonArrayAggCall {
  readonly _tag: "JsonArrayAggCall";
  readonly filter?: Expression;
  readonly nullHandling?: JsonNullHandling;
  readonly orderBy?: readonly OrderTerm[];
  readonly over?: WindowDefinition;
  readonly returning?: JsonReturning;
  readonly value: JsonValue;
  readonly window?: string;
}

/** `JSON(value [WITH | WITHOUT UNIQUE KEYS])`. */
export interface JsonParseCall {
  readonly _tag: "JsonParseCall";
  readonly uniqueKeys?: boolean;
  readonly value: JsonValue;
}

/** `JSON_SCALAR(expression)`. */
export interface JsonScalarCall {
  readonly _tag: "JsonScalarCall";
  readonly expression: Expression;
}

/** `JSON_SERIALIZE(value [RETURNING …])`. */
export interface JsonSerializeCall {
  readonly _tag: "JsonSerializeCall";
  readonly returning?: JsonReturning;
  readonly value: JsonValue;
}

/** `expr IS [NOT] JSON [VALUE | ARRAY | OBJECT | SCALAR] [WITH | WITHOUT UNIQUE KEYS]`. */
export interface IsJsonExpression {
  readonly _tag: "IsJsonExpression";
  readonly expression: Expression;
  /** `JSON` alone, or the written kind; `VALUE` is kept as written. */
  readonly kind?: "ARRAY" | "OBJECT" | "SCALAR" | "VALUE";
  readonly negated: boolean;
  readonly uniqueKeys?: boolean;
}

/**
 * An `ON EMPTY` or `ON ERROR` behavior. `EMPTY` alone is `EMPTY ARRAY`. Which behaviors a function
 * takes is checked when the call is typed.
 */
export type JsonBehavior =
  | { readonly kind: "DEFAULT"; readonly value: Expression }
  | {
      readonly kind:
        | "EMPTY ARRAY"
        | "EMPTY OBJECT"
        | "ERROR"
        | "FALSE"
        | "NULL"
        | "TRUE"
        | "UNKNOWN";
    };

/** `value AS name` of a `PASSING` clause. */
export interface JsonPassing {
  readonly name: string;
  readonly value: JsonValue;
}

/** `JSON_EXISTS(context, path [PASSING …] [behavior ON ERROR])`. */
export interface JsonExistsCall {
  readonly _tag: "JsonExistsCall";
  readonly context: JsonValue;
  readonly onError?: JsonBehavior;
  readonly passing?: readonly JsonPassing[];
  readonly path: Expression;
}

/** `JSON_VALUE(context, path [PASSING …] [RETURNING type] [behavior ON EMPTY] [behavior ON ERROR])`. */
export interface JsonValueCall {
  readonly _tag: "JsonValueCall";
  readonly context: JsonValue;
  readonly onEmpty?: JsonBehavior;
  readonly onError?: JsonBehavior;
  readonly passing?: readonly JsonPassing[];
  readonly path: Expression;
  readonly returning?: JsonReturning;
}

export const jsonWrappers = Object.freeze([
  "WITH",
  "WITH CONDITIONAL",
  "WITH UNCONDITIONAL",
  "WITHOUT",
] as const);

/**
 * `JSON_QUERY(context, path [PASSING …] [RETURNING …] [wrapper WRAPPER] [KEEP | OMIT QUOTES] [behavior ON EMPTY] [behavior ON ERROR])`.
 * The noise words `ARRAY` of a wrapper and `ON SCALAR STRING` of the quotes are not kept.
 */
export interface JsonQueryCall {
  readonly _tag: "JsonQueryCall";
  readonly context: JsonValue;
  readonly onEmpty?: JsonBehavior;
  readonly onError?: JsonBehavior;
  readonly passing?: readonly JsonPassing[];
  readonly path: Expression;
  readonly quotes?: "KEEP" | "OMIT";
  readonly returning?: JsonReturning;
  readonly wrapper?: (typeof jsonWrappers)[number];
}

/** `value [AS name]` of `XMLATTRIBUTES` and `XMLFOREST`. */
export interface XmlNamedValue {
  readonly expression: Expression;
  readonly name?: string;
}

/**
 * `XMLELEMENT(NAME name [, XMLATTRIBUTES(…)] [, content, …])`. Attributes and content are at least
 * one item when present.
 */
export interface XmlElementCall {
  readonly _tag: "XmlElementCall";
  readonly attributes?: readonly XmlNamedValue[];
  readonly content?: readonly Expression[];
  readonly name: string;
}

/** `XMLFOREST(value [AS name], …)`: at least one item. */
export interface XmlForestCall {
  readonly _tag: "XmlForestCall";
  readonly items: readonly XmlNamedValue[];
}

/** `XMLCONCAT(xml, …)`: at least one argument. */
export interface XmlConcatCall {
  readonly _tag: "XmlConcatCall";
  readonly arguments: readonly Expression[];
}

/** `XMLPI(NAME name [, content])`. */
export interface XmlPiCall {
  readonly _tag: "XmlPiCall";
  readonly content?: Expression;
  readonly name: string;
}

/**
 * `XMLROOT(xml, VERSION version | NO VALUE [, STANDALONE YES | NO | NO VALUE])`. Without
 * `STANDALONE`, the standalone declaration is left as it is.
 */
export interface XmlRootCall {
  readonly _tag: "XmlRootCall";
  readonly standalone?: "NO" | "NO VALUE" | "YES";
  readonly version: Expression | "NO VALUE";
  readonly xml: Expression;
}

/** `XMLPARSE(DOCUMENT | CONTENT value [PRESERVE | STRIP WHITESPACE])`. */
export interface XmlParseCall {
  readonly _tag: "XmlParseCall";
  readonly expression: Expression;
  readonly option: "CONTENT" | "DOCUMENT";
  readonly whitespace?: "PRESERVE" | "STRIP";
}

/** `XMLSERIALIZE(DOCUMENT | CONTENT value AS type [INDENT | NO INDENT])`; `indent` is true for `INDENT`. */
export interface XmlSerializeCall {
  readonly _tag: "XmlSerializeCall";
  readonly expression: Expression;
  readonly indent?: boolean;
  readonly option: "CONTENT" | "DOCUMENT";
  readonly type: TypeName;
}

/**
 * `XMLEXISTS(path PASSING value)`. The noise words `BY REF` and `BY VALUE` of the argument are not
 * kept.
 */
export interface XmlExistsCall {
  readonly _tag: "XmlExistsCall";
  readonly passing: Expression;
  readonly path: Expression;
}

/** `expr IS [NOT] DOCUMENT`. */
export interface IsDocumentExpression {
  readonly _tag: "IsDocumentExpression";
  readonly expression: Expression;
  readonly negated: boolean;
}

/**
 * The tags of the nodes that read a query. PostgreSQL accepts them in view queries only: CHECK,
 * DEFAULT, generated columns and index expressions and predicates reject them.
 */
export const subqueryTags: ReadonlySet<string> = new Set([
  "ArraySubquery",
  "ExistsExpression",
  "InSubquery",
  "JsonArraySubquery",
  "QuantifiedSubquery",
  "ScalarSubquery",
]);

/** A PostgreSQL expression of the ADR 0003 subset. */
export type Expression =
  | ArrayExpression
  | ArraySubquery
  | AtLocal
  | AtTimeZone
  | BetweenExpression
  | BinaryExpression
  | BitStringLiteral
  | BooleanLiteral
  | CallArgument
  | CaseExpression
  | CastExpression
  | CollateExpression
  | CollationFor
  | ColumnReference
  | ConditionalExpression
  | DistinctExpression
  | ExistsExpression
  | ExtractCall
  | FieldSelection
  | FunctionCall
  | GroupingCall
  | InExpression
  | InSubquery
  | IsDocumentExpression
  | IsExpression
  | IsJsonExpression
  | JsonArrayAggCall
  | JsonArrayCall
  | JsonArraySubquery
  | JsonExistsCall
  | JsonObjectAggCall
  | JsonObjectCall
  | JsonParseCall
  | JsonQueryCall
  | JsonScalarCall
  | JsonSerializeCall
  | JsonValueCall
  | LogicalExpression
  | MergeActionCall
  | NormalizedExpression
  | NormalizeCall
  | NotExpression
  | NullLiteral
  | NumericLiteral
  | OverlapsExpression
  | OverlayCall
  | ParameterReference
  | PatternExpression
  | PositionCall
  | QuantifiedComparison
  | QuantifiedSubquery
  | RowExpression
  | ScalarSubquery
  | SqlValueFunction
  | StringLiteral
  | SubscriptExpression
  | SubstringCall
  | TreatExpression
  | TrimCall
  | TypedLiteral
  | UnaryExpression
  | WholeRowReference
  | XmlConcatCall
  | XmlElementCall
  | XmlExistsCall
  | XmlForestCall
  | XmlParseCall
  | XmlPiCall
  | XmlRootCall
  | XmlSerializeCall;
