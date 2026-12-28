// The values, conditions and keys of data statements (ADR 0048 Decision 7): what the data flow
// lowering states about one row. Anything else is left to the caller as unmodeled.
import { Result } from "effect";

import { tableKey, writtenValue } from "@uncutsql/core";
import type {
  ColumnRef,
  Condition,
  DatabaseColumn,
  DatabaseDomain,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  SemanticValueDomain,
  TableIdentity,
  ValueExpression,
} from "@uncutsql/core";
import { isRecord, taggedNodes } from "@uncutsql/core/utils";

import { binaryPrecedence } from "../codecs/expression/precedence.ts";
import { subqueryTags } from "../codecs/expression/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { FromItem } from "../codecs/query/types.ts";
import { assignable, declaredAssignment, lossless, silentlyAlters } from "../migration/casts.ts";
import { comparesAsKeyType, exceedsLength, statesValue } from "../migration/type-change.ts";
import { resolveColumnType } from "../semantic/column-type.ts";
import { collateKind } from "./constraints.ts";
import { dataTypeLabel, toDataType } from "./data-type.ts";
import type { DataType, DataTypeName } from "./data-type.ts";
import { baseOf, domainChecks, notNullOf, throughDomains } from "./domains.ts";
import { visibleOperators } from "./operators.ts";
import { mapChildren } from "./query-nodes.ts";
import { emptyScope, fromLevel, lookupColumn, originsOf } from "./scopes.ts";
import type { Entry, Scope } from "./scopes.ts";
import { dependsOnSettings } from "./value-settings.ts";
import type { ValueSettings } from "./value-settings.ts";

export const dataTypeOf = (type: unknown): DataType | undefined =>
  Result.getOrUndefined(toDataType(type as Parameters<typeof toDataType>[0]));

const typeOf = (column: DatabaseColumn) => column.dataType as unknown as DataType;

/**
 * Whether a call is of one row alone: an aggregate clause or a window makes it read other rows
 * (ADR 0057 Decision 3.3), so no scalar rule applies to it.
 */
export const readsOneRow = (call: {
  readonly filter?: unknown;
  readonly orderBy?: unknown;
  readonly over?: unknown;
  readonly window?: unknown;
  readonly withinGroup?: unknown;
}): boolean =>
  call.filter === undefined &&
  call.orderBy === undefined &&
  call.over === undefined &&
  call.window === undefined &&
  call.withinGroup === undefined;

/** Functions of one row, one value: another may aggregate, multiply or be volatile. */
export const scalarFunctions: ReadonlySet<string> = new Set([
  "btrim",
  "concat",
  "length",
  "lower",
  "substr",
  "substring",
  "upper",
]);

/** The value of a constant as a fallback answer holds it; `undefined` for any other expression. */
export const constant = (value: Expression): SchemaValue | undefined => {
  switch (value._tag) {
    case "BooleanLiteral":
    case "StringLiteral": {
      return value.value;
    }
    case "NullLiteral": {
      return null;
    }
    case "NumericLiteral":
    case "UnaryExpression": {
      const spelling =
        value._tag === "NumericLiteral"
          ? value.value
          : value.operator === "-" &&
              value.explicit === undefined &&
              value.operand._tag === "NumericLiteral"
            ? `-${value.operand.value}`
            : undefined;
      if (spelling === undefined) {
        return undefined;
      }
      // A number only when it keeps the spelling, so that `1` and `1.0` stay different.
      return String(Number(spelling)) === spelling
        ? Number(spelling)
        : (value as unknown as SchemaValue);
    }
    case "ArrayExpression": {
      const items = value.elements.map(constant);
      return items.includes(undefined) ? undefined : (items as SchemaValue);
    }
    default: {
      return undefined;
    }
  }
};

/** A table whose rows an expression reads, under the name the statement gives it. */
export interface ScopedTable {
  readonly alias?: string | undefined;
  /** The alias column list, which renames the first columns. */
  readonly columnAliases?: readonly string[] | undefined;
  readonly identity: TableIdentity;
  /** The enums at the statement. */
  readonly schema: DatabaseSchema;
  readonly table: DatabaseTable;
}

/** The one scoped table and column that a reference names. */
const bind = (value: Expression, scope: readonly ScopedTable[]) => {
  if (value._tag !== "ColumnReference") {
    return undefined;
  }
  const found = scope.flatMap((scoped) => {
    const { alias, columnAliases, identity, table } = scoped;
    const column = table.columns.find(
      (item, at) => (columnAliases?.[at] ?? item.name) === value.column,
    );
    return column &&
      (value.table === undefined || value.table === (alias ?? identity.name)) &&
      (value.schema === undefined || (alias === undefined && value.schema === identity.schema))
      ? [{ column, scoped }]
      : [];
  });
  return found.length === 1 ? found[0] : undefined;
};

const columnValue = ({ column, scoped }: NonNullable<ReturnType<typeof bind>>) =>
  ({ _tag: "Column", column: column.name, table: scoped.identity }) satisfies ValueExpression;

/** The declared domain of a type; `undefined` when it has none: opaque without a label. */
export const typeDomain = (
  type: DataType,
  schema: DatabaseSchema,
): SemanticValueDomain | undefined => {
  const { declared } = resolveColumnType(
    type,
    [...(schema.enums ?? []), ...(schema.externals?.enums ?? [])],
    schema.domains ?? [],
  ).type;
  const domain = declared.status === "known" ? declared.value : undefined;
  return domain && (domain.kind !== "opaque" || domain.class !== undefined) ? domain : undefined;
};

/** The base types whose values a domain `CHECK` is compared on exactly. */
const exactCheckTypes: ReadonlySet<string> = new Set([
  "bigint",
  "character varying",
  "integer",
  "numeric",
  "smallint",
  "text",
]);

/**
 * What the domains of `type` require of a written value (ADR 0057 Decision 7.3): whether a `NOT
 * NULL` refuses `NULL`, and the `CHECK` constraints, valid or not, as conditions over
 * `writtenValue`. A constraint that the lowering cannot state, or over a base type compared
 * inexactly (`character` pads, floats have `NaN`, extension types), is an `OpaqueCondition`.
 * `undefined` when `type` is no domain, or an array of one.
 */
export const domainFit = (
  type: DataType,
  schema: DatabaseSchema,
): { readonly checks: readonly Condition[]; readonly notNull: boolean } | undefined => {
  const chain: DatabaseDomain[] = [];
  let current: DataType = type;
  const seen = new Set<string>();
  while (current.kind === "domain") {
    const key = tableKey({ name: current.name, schema: current.schema });
    const found = schema.domains?.find((item) => tableKey(item.identity) === key);
    if (!found || current.dimensions || seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    chain.push(found);
    current = baseOf(found);
  }
  if (chain.length === 0 || current.dimensions) {
    return undefined;
  }
  const base = throughDomains(type, schema.domains);
  const exact = base.schema === undefined && exactCheckTypes.has(base.name);
  const collated = chain.find((item) => item.definition["postgresql:collation"] !== undefined);
  const value = {
    constraints:
      collated === undefined
        ? []
        : [
            {
              kind: collateKind,
              properties: {
                collation: collated.definition["postgresql:collation"] as SchemaValue,
                collationSchema: (collated.definition["postgresql:collationSchema"] ??
                  null) as SchemaValue,
              },
            },
          ],
    dataType: base,
    name: "value",
  };
  const scoped = {
    identity: writtenValue.table,
    schema,
    table: { columns: [value] },
  } as unknown as ScopedTable;
  const reads = () => [];
  return {
    checks: chain.flatMap((domain) =>
      domainChecks(domain).map((check): Condition =>
        exact
          ? loweredCondition(check.expression as unknown as Expression, scoped, reads)
          : { _tag: "OpaqueCondition", reads: [] },
      ),
    ),
    notNull: chain.some((domain) => notNullOf(domain) !== undefined),
  };
};

/** The value of a comparison operand of `target`; `undefined` when not modeled. */
const typedValue = (
  value: Expression,
  target: { readonly column: DatabaseColumn; readonly scoped: ScopedTable },
  scope: readonly ScopedTable[],
): ValueExpression | undefined => {
  if (value._tag === "NullLiteral") {
    return { _tag: "Null" };
  }
  const found = bind(value, scope);
  if (found) {
    return dataTypeLabel(typeOf(found.column)) === dataTypeLabel(typeOf(target.column))
      ? columnValue(found)
      : undefined;
  }
  const literal = constant(value);
  return literal !== undefined && statesValue(typeOf(target.column), value, target.scoped.schema)
    ? { _tag: "Literal", value: literal }
    : undefined;
};

/**
 * The collation of a column as written: a name qualified with a schema other than `pg_catalog`
 * is a declared or host collation, which is never one of the byte-for-byte ones below.
 */
const collationLabel = (name: string | undefined, schema: unknown) =>
  name === undefined || schema === undefined || schema === "pg_catalog"
    ? name
    : `${String(schema)}.${name}`;

const collationOf = (column: DatabaseColumn) => {
  const properties = column.constraints.find((item) => item.kind === collateKind)?.properties;
  return collationLabel(
    properties?.["collation"] as string | undefined,
    properties?.["collationSchema"],
  );
};

/** Whether the collation compares byte for byte, or is the database's: both are deterministic. */
const deterministic = (collation: string | undefined) =>
  collation === undefined || ["C", "POSIX", "default"].includes(collation);

type Comparison = Extract<Condition, { readonly _tag: "Compare" }>["op"];
const comparisons: Readonly<Record<string, Comparison>> = {
  "<": "<",
  "<=": "<=",
  "<>": "!=",
  "=": "=",
  ">": ">",
  ">=": ">=",
};

/** Whether a declared operator of the written name and `arity` is visible: the call may be its. */
const declaresOperator = (
  schema: DatabaseSchema,
  written: { readonly operator: string; readonly schema?: string },
  arity: 1 | 2,
): boolean =>
  visibleOperators(
    schema.operators,
    { name: written.operator, ...(written.schema === undefined ? {} : { schema: written.schema }) },
    arity,
  ).length > 0;

/** The operands of nested `operator` expressions. */
const operands = (value: Expression, operator: "AND" | "OR"): readonly Expression[] =>
  value._tag === "LogicalExpression" && value.operator === operator
    ? [...operands(value.left, operator), ...operands(value.right, operator)]
    : [value];

/** A `WHERE` over the rows of `scoped`. */
export const loweredCondition = (
  value: Expression,
  scoped: ScopedTable,
  reads: (node: unknown) => readonly ColumnRef[],
): Condition => {
  const scope = [scoped];
  const lowered = (item: Expression) => loweredCondition(item, scoped, reads);
  const unmodeled: Condition = { _tag: "OpaqueCondition", reads: reads(value) };
  switch (value._tag) {
    case "IsExpression": {
      const found = value.test === "NULL" ? bind(value.expression, scope) : undefined;
      return found
        ? { _tag: "IsNull", negated: value.negated, value: columnValue(found) }
        : unmodeled;
    }
    case "NotExpression": {
      return { _tag: "Not", condition: lowered(value.operand) };
    }
    case "LogicalExpression": {
      return {
        _tag: value.operator === "AND" ? "And" : "Or",
        conditions: operands(value, value.operator).map(lowered),
      };
    }
    case "BinaryExpression": {
      // `OPERATOR(schema.op)` may name another schema's operator: it is not the comparison. Nor is
      // an operator a declared one may be (ADR 0073 Decision 3.4).
      const op =
        value.explicit === undefined && !declaresOperator(scoped.schema, value, 2)
          ? comparisons[value.operator]
          : undefined;
      const columns = [bind(value.left, scope), bind(value.right, scope)] as const;
      const target = columns[0] ?? columns[1];
      // Collations are not modeled: a nondeterministic one equates different values.
      if (
        !op ||
        !target ||
        columns.some((item) => !deterministic(item && collationOf(item.column)))
      ) {
        return unmodeled;
      }
      const left = columns[0] ? columnValue(columns[0]) : typedValue(value.left, target, scope);
      const right = typedValue(value.right, target, scope);
      return left && right ? { _tag: "Compare", left, op, right } : unmodeled;
    }
    default: {
      return unmodeled;
    }
  }
};

/** What the values of one expression are lowered against. */
export interface ValueContext {
  readonly reads: (node: unknown) => readonly ColumnRef[];
  readonly schema: DatabaseSchema;
  /** The table whose row the expression reads. */
  readonly scoped?: ScopedTable | undefined;
  /** The settings that differ from their start value; absent when none does. */
  readonly settings?: ValueSettings | undefined;
}

interface Typed {
  readonly type: DataType;
  readonly value: ValueExpression;
}

const textType: DataType = { name: "text" };
const integerType: DataType = { name: "integer" };

/** Exactly the literal `value`, as the type states it. */
const literalDomain = (
  type: DataType,
  value: SchemaValue,
  written: Expression,
  schema: DatabaseSchema,
): SemanticValueDomain | undefined => {
  const domain = typeDomain(type, schema);
  switch (domain?.kind) {
    case "text": {
      if (typeof value !== "string") {
        return undefined;
      }
      // The values say more than a length bound; a label stays.
      const { maxLength: _, ...labelled } = domain;
      return { ...labelled, values: [value] };
    }
    case "time":
    case "timestamp": {
      // A stated literal is the printed form, without trailing zeros.
      return { ...domain, fractionalDigits: String(value).split(".")[1]?.length ?? 0 };
    }
    case "decimal":
    case "integer":
    case "real": {
      const decimal =
        written._tag === "StringLiteral" || written._tag === "NumericLiteral"
          ? written.value
          : written._tag === "UnaryExpression" &&
              written.explicit === undefined &&
              written.operand._tag === "NumericLiteral"
            ? `-${written.operand.value}`
            : undefined;
      // The one value is stated, so the type's non-finite values are not its own.
      const { nonFinite: _, ...numeric } = domain;
      return decimal === undefined ? undefined : { ...numeric, maximum: decimal, minimum: decimal };
    }
    default: {
      return domain;
    }
  }
};

/** A constant as a value of `type`; `undefined` when the type would not print it back. */
const stated = (
  written: Expression,
  type: DataType,
  schema: DatabaseSchema,
): ValueExpression | undefined => {
  if (written._tag === "NullLiteral") {
    return { _tag: "Null" };
  }
  const value = constant(written);
  if (value === undefined || !statesValue(type, written, schema)) {
    return undefined;
  }
  const domain = literalDomain(type, value, written, schema);
  return { _tag: "Literal", value, ...(domain ? { domain } : {}) };
};

/** The type PostgreSQL gives a constant that nothing else types. */
const constantType = (written: Expression): DataType => {
  if (written._tag === "BooleanLiteral") {
    return { name: "boolean" };
  }
  if (written._tag === "StringLiteral") {
    return textType;
  }
  const value = constant(written);
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return { name: "numeric" };
  }
  return value >= -2147483648 && value <= 2147483647 ? integerType : { name: "bigint" };
};

/**
 * Expressions that share one result type, as the branches of a `CASE` do: constants take the type
 * of the others, and a length or precision stays only when every one of them has it.
 */
const alike = (items: readonly Expression[], context: ValueContext) => {
  const isConstant = (item: Expression) =>
    item._tag === "NullLiteral" || constant(item) !== undefined;
  const typed = items.map((item) => (isConstant(item) ? undefined : lowered(item, context)));
  if (typed.some((item, index) => !item && !isConstant(items[index]!))) {
    return undefined;
  }
  const own = typed.flatMap((item) => (item ? [item.type] : []));
  const types = own.length
    ? own
    : items.filter((item) => item._tag !== "NullLiteral").map(constantType);
  const first = types[0] ?? textType;
  const base = ({ modifiers: _, ...type }: DataType) => dataTypeLabel(type as DataType);
  if (types.some((type) => base(type) !== base(first))) {
    return undefined;
  }
  const exact =
    own.length === items.length &&
    own.every((type) => dataTypeLabel(type) === dataTypeLabel(first));
  const { modifiers: _, ...unmodified } = first;
  const type = exact ? first : (unmodified as DataType);
  const values = items.map(
    (item, index) => typed[index]?.value ?? stated(item, type, context.schema),
  );
  return values.every((value) => value !== undefined) ? { type, values } : undefined;
};

const call = (
  name: string,
  args: readonly (ValueExpression | undefined)[],
  type: DataType,
  mayError = false,
): Typed | undefined =>
  args.every((arg) => arg !== undefined)
    ? { type, value: { _tag: "Call", args, function: name, mayError, volatile: false } }
    : undefined;

const textArgument = (item: Expression, context: ValueContext): Typed | undefined => {
  if (item._tag === "NullLiteral" || item._tag === "StringLiteral") {
    const value = stated(item, textType, context.schema);
    return value && { type: textType, value };
  }
  const found = lowered(item, context);
  return found &&
    found.type.schema === undefined &&
    found.type.dimensions === undefined &&
    ["character", "character varying", "text"].includes(found.type.name)
    ? found
    : undefined;
};

const integerArgument = (item: Expression, context: ValueContext) => {
  if (item._tag === "NullLiteral" || constant(item) !== undefined) {
    return stated(item, integerType, context.schema);
  }
  const found = lowered(item, context);
  return found && ["integer", "smallint"].includes(found.type.name) && !found.type.dimensions
    ? found.value
    : undefined;
};

/** The built-in functions of text that core knows, by their PostgreSQL name. */
const textFunctions: Readonly<Record<string, { core: string; most: number }>> = {
  btrim: { core: "trim", most: 2 },
  char_length: { core: "length", most: 1 },
  length: { core: "length", most: 1 },
  lower: { core: "lower", most: 1 },
  ltrim: { core: "ltrim", most: 2 },
  rtrim: { core: "rtrim", most: 2 },
  upper: { core: "upper", most: 1 },
};

/** The types of the clock values (ADR 0049 encoding E4). */
const clockTypes: Readonly<Record<string, DataTypeName>> = {
  CURRENT_DATE: "date",
  CURRENT_TIME: "time with time zone",
  CURRENT_TIMESTAMP: "timestamp with time zone",
};

/** The volatile clock value of `type`: the conversion to its own type states its domain. */
const clockValue = (name: DataTypeName, schema: DatabaseSchema): Typed => {
  const type: DataType = { name };
  const read: ValueExpression = {
    _tag: "Call",
    args: [],
    function: "now",
    mayError: false,
    volatile: true,
  };
  return { type, value: converted(read, type, type, "implicit", schema, false) };
};

const functionValue = (
  value: Extract<Expression, { readonly _tag: "FunctionCall" }>,
  context: ValueContext,
): Typed | undefined => {
  const { arguments: args, distinct, name, schema } = value;
  if (
    args === "*" ||
    distinct ||
    !readsOneRow(value) ||
    (schema !== undefined && schema !== "pg_catalog")
  ) {
    return undefined;
  }
  if (name === "now" && args.length === 0) {
    return clockValue("timestamp with time zone", context.schema);
  }
  if (name === "substr" || name === "substring") {
    const [source, start, count, ...rest] = args;
    if (!source || !start || rest.length) {
      return undefined;
    }
    const length = count && constant(count);
    return call(
      "substr",
      [
        textArgument(source, context)?.value,
        ...[start, ...(count ? [count] : [])].map((item) => integerArgument(item, context)),
      ],
      textType,
      // A negative length raises.
      count !== undefined && !(typeof length === "number" && length >= 0),
    );
  }
  const found = Object.hasOwn(textFunctions, name) ? textFunctions[name] : undefined;
  if (!found || args.length === 0 || args.length > found.most) {
    return undefined;
  }
  // What PostgreSQL's signatures add to core's function table (ADR 0048 Decision 7): neither
  // conversion can fail.
  const signature = (value: ValueExpression, from: DataType, to: DataType) =>
    converted(value, from, to, "implicit", context.schema, false, context.settings);
  // `upper` and `lower` can lengthen a value, so their argument keeps no length bound.
  const lengthens = found.core === "lower" || found.core === "upper";
  const result = call(
    found.core,
    args.map((item) => {
      const argument = textArgument(item, context);
      return (
        argument &&
        (lengthens ? signature(argument.value, argument.type, textType) : argument.value)
      );
    }),
    found.core === "length" ? integerType : textType,
  );
  return result && found.core === "length"
    ? { type: integerType, value: signature(result.value, integerType, integerType) }
    : result;
};

/** An explicit cast of `inner`, which a constant string enters as text. */
const castValue = (
  value: Extract<Expression, { readonly _tag: "CastExpression" }>,
  context: ValueContext,
): Typed | undefined => {
  const type = dataTypeOf(value.type);
  const inner = value.expression;
  if (!type) {
    return undefined;
  }
  if (inner._tag === "NullLiteral") {
    return { type, value: { _tag: "Null" } };
  }
  const found =
    inner._tag === "StringLiteral"
      ? { type: textType, value: stated(inner, textType, context.schema) }
      : lowered(inner, context);
  if (found?.value) {
    return {
      type,
      value: converted(
        found.value,
        found.type,
        type,
        "explicit",
        context.schema,
        undefined,
        context.settings,
      ),
    };
  }
  // An operand that is not modeled has no known type: the cast may raise or alter any value.
  const domain = typeDomain(type, context.schema);
  return {
    type,
    value: {
      _tag: "Convert",
      ...(domain ? { domain } : {}),
      failure: "garbage",
      from: "unknown",
      kind: "explicit",
      mayError: true,
      to: dataTypeLabel(type),
      value: { _tag: "Opaque", reads: context.reads(inner) },
    },
  };
};

/**
 * `type 'text'` is the input function of `type` on the text (ADR 0057 Decision 3.4). A type with a
 * checked domain keeps today's rule: a `Literal` when the text is valid input that prints back
 * equal, else the explicit conversion of the text. A type whose input the dialect does not check
 * gives a `Literal` without `domain`, from which no fit is proven.
 */
const typedLiteralValue = (
  value: Extract<Expression, { readonly _tag: "TypedLiteral" }>,
  context: ValueContext,
): Typed | undefined => {
  const type = dataTypeOf(value.type);
  if (!type) {
    return undefined;
  }
  const text: Expression = { _tag: "StringLiteral", value: value.value };
  if (typeDomain(type, context.schema) === undefined) {
    return { type, value: { _tag: "Literal", value: value.value } };
  }
  const exact = stated(text, type, context.schema);
  if (exact) {
    return { type, value: exact };
  }
  const found = stated(text, textType, context.schema);
  return (
    found && {
      type,
      value: converted(
        found,
        textType,
        type,
        "explicit",
        context.schema,
        undefined,
        context.settings,
      ),
    }
  );
};

/** The columns a value reads. */
export const valueReads = (value: ValueExpression): readonly ColumnRef[] => [
  ...taggedNodes(value, "Column").map(
    (node) => ({ column: node["column"], table: node["table"] }) as ColumnRef,
  ),
  ...taggedNodes(value, "Opaque").flatMap((node) => node["reads"] as readonly ColumnRef[]),
];

/**
 * A `Convert` with PostgreSQL's failure behavior and the target's domain. One whose value follows
 * a setting that differs from its start value has no domain and may fail or alter any value.
 */
export const converted = (
  value: ValueExpression,
  from: DataType,
  to: DataType,
  kind: "explicit" | "implicit",
  schema: DatabaseSchema,
  mayError = !lossless(from, to),
  settings?: ValueSettings,
): ValueExpression => {
  // A declared cast runs its own function, or its own conversion: opaque over its input, from which
  // no fit is proven (ADR 0073 Decision 5.3).
  if (declaredAssignment(from, to, schema.casts, kind === "explicit")) {
    return {
      _tag: "Opaque",
      reads: valueReads(value),
    };
  }
  const varies =
    settings !== undefined &&
    dependsOnSettings(
      throughDomains(from, schema.domains),
      throughDomains(to, schema.domains),
      value._tag === "Literal" && typeof value.value === "string" ? value.value : undefined,
      settings,
    );
  const domain = varies ? undefined : typeDomain(to, schema);
  return {
    _tag: "Convert",
    ...(domain ? { domain } : {}),
    failure: varies || silentlyAlters(from, to, kind) ? "garbage" : "error",
    from: dataTypeLabel(from),
    kind,
    mayError: varies || mayError,
    to: dataTypeLabel(to),
    value,
  };
};

/**
 * The operands of a SQL/JSON constructor, or `undefined` for any other node. The query functions
 * and the aggregates read rows and are not constructors.
 */
const jsonOperands = (value: Expression): readonly Expression[] | undefined => {
  switch (value._tag) {
    case "JsonObjectCall": {
      return value.entries.flatMap((entry) => [entry.key, entry.value.expression]);
    }
    case "JsonArrayCall": {
      return value.elements.map((item) => item.expression);
    }
    case "JsonParseCall": {
      return [value.value.expression];
    }
    case "JsonScalarCall": {
      return [value.expression];
    }
    case "JsonSerializeCall": {
      return [value.value.expression];
    }
    case "XmlElementCall": {
      return [...(value.attributes ?? []).map((item) => item.expression), ...(value.content ?? [])];
    }
    case "XmlForestCall": {
      return value.items.map((item) => item.expression);
    }
    case "XmlConcatCall": {
      return value.arguments;
    }
    case "XmlPiCall": {
      return value.content === undefined ? [] : [value.content];
    }
    case "XmlRootCall": {
      return [value.xml, ...(value.version === "NO VALUE" ? [] : [value.version])];
    }
    case "XmlParseCall":
    case "XmlSerializeCall": {
      return [value.expression];
    }
    default: {
      return undefined;
    }
  }
};

/**
 * A SQL/JSON constructor of literals only is a `Literal` without `domain` (ADR 0057 Decision 9.3):
 * the document is a fixed value, but the dialect does not print it, so no fit is proven. Its value
 * is the node itself, equal when the call is written equal. Any other SQL/JSON call is not modeled,
 * so that its value is `Opaque` over what it reads.
 */
const jsonLiteralValue = (value: Expression): Typed | undefined => {
  const operands = jsonOperands(value);
  if (operands === undefined || !operands.every((item) => constant(item) !== undefined)) {
    return undefined;
  }
  const returning =
    value._tag === "JsonScalarCall" || value._tag === "JsonParseCall"
      ? undefined
      : value._tag === "XmlSerializeCall"
        ? { type: value.type }
        : (value as { readonly returning?: { readonly type: unknown } }).returning;
  const type =
    returning === undefined
      ? {
          name:
            value._tag === "JsonSerializeCall"
              ? "text"
              : value._tag.startsWith("Xml")
                ? "xml"
                : "json",
        }
      : dataTypeOf(returning.type);
  return (
    type && { type: type as DataType, value: { _tag: "Literal", value: JSON.stringify(value) } }
  );
};

/** An expression with its type; `undefined` when not modeled. */
const lowered = (value: Expression, context: ValueContext): Typed | undefined => {
  const { reads, scoped } = context;
  switch (value._tag) {
    case "ColumnReference": {
      const found = scoped && bind(value, [scoped]);
      return found && { type: typeOf(found.column), value: columnValue(found) };
    }
    case "CastExpression": {
      return castValue(value, context);
    }
    case "TypedLiteral": {
      return typedLiteralValue(value, context);
    }
    case "CaseExpression": {
      const results = alike(
        [...value.branches.map((item) => item.result), value.else ?? { _tag: "NullLiteral" }],
        context,
      );
      if (!results) {
        return undefined;
      }
      const when = (condition: Expression): Condition =>
        value.operand === undefined && scoped
          ? loweredCondition(condition, scoped, reads)
          : {
              _tag: "OpaqueCondition",
              reads: reads(value.operand ? [value.operand, condition] : condition),
            };
      return {
        type: results.type,
        value: {
          _tag: "Case",
          branches: value.branches.map((item, index) => ({
            // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
            then: results.values[index]!,
            when: when(item.condition),
          })),
          else: results.values.at(-1)!,
        },
      };
    }
    case "ConditionalExpression": {
      if (value.function !== "COALESCE" && value.function !== "NULLIF") {
        return undefined;
      }
      const args = alike(value.arguments, context);
      return args && call(value.function.toLowerCase(), args.values, args.type);
    }
    case "FunctionCall": {
      return functionValue(value, context);
    }
    case "SqlValueFunction": {
      // A precision rounds the clock: the value is not the exact one of the full-precision type.
      const type = value.precision === undefined ? clockTypes[value.name] : undefined;
      return type && clockValue(type, context.schema);
    }
    case "JsonArrayCall":
    case "JsonObjectCall":
    case "JsonParseCall":
    case "JsonScalarCall":
    case "JsonSerializeCall":
    case "XmlConcatCall":
    case "XmlElementCall":
    case "XmlForestCall":
    case "XmlParseCall":
    case "XmlPiCall":
    case "XmlRootCall":
    case "XmlSerializeCall": {
      return jsonLiteralValue(value);
    }
    case "BinaryExpression": {
      return value.operator === "||" &&
        value.explicit === undefined &&
        !declaresOperator(context.schema, value, 2)
        ? call(
            "concat",
            [value.left, value.right].map((item) => textArgument(item, context)?.value),
            textType,
          )
        : undefined;
    }
    default: {
      const own = constant(value) === undefined ? undefined : alike([value], context);
      return own && { type: own.type, value: own.values[0]! };
    }
  }
};

/** What an assignment of `value` stores in `column`; `undefined` when not modeled. */
export const assignedValue = (
  value: Expression,
  column: DatabaseColumn,
  context: ValueContext,
): ValueExpression | undefined => {
  // A domain column holds the values of its base type (ADR 0057 Decision 7.3).
  const target = throughDomains(typeOf(column), context.schema.domains);
  if (value._tag === "NullLiteral") {
    return { _tag: "Null" };
  }
  if (constant(value) !== undefined) {
    // A string the column refuses stays that text, which never fits.
    return (
      stated(value, target, context.schema) ??
      (value._tag === "StringLiteral" && exceedsLength(target, value.value)
        ? {
            _tag: "Literal",
            domain: { kind: "text", values: [value.value] },
            value: value.value,
          }
        : undefined)
    );
  }
  const found = lowered(value, context);
  if (!found) {
    return undefined;
  }
  if (dataTypeLabel(found.type) === dataTypeLabel(target)) {
    return found.value;
  }
  return assignable(found.type, target, context.schema.casts)
    ? converted(
        found.value,
        found.type,
        target,
        "implicit",
        context.schema,
        undefined,
        context.settings,
      )
    : undefined;
};

/**
 * Whether `value` reads only rows of `matched` tables, and compares with the column `key` as the
 * key's own index does: no conversion of the key's values, no coarser collation.
 */
const comparesAsKey = (
  value: unknown,
  key: DatabaseColumn,
  matched: ReadonlySet<ScopedTable>,
  scope: readonly ScopedTable[],
  converted = false,
): boolean => {
  if (Array.isArray(value)) {
    return value.every((item) => comparesAsKey(item, key, matched, scope, converted));
  }
  if (!isRecord(value)) {
    return true;
  }
  const node = value as unknown as Expression;
  const collates = (collation: string | undefined) =>
    deterministic(collation) || collation === collationOf(key);
  const typed = (type: DataType | undefined) =>
    converted || (type !== undefined && comparesAsKeyType(typeOf(key), type));
  const within = (inner: boolean) =>
    Object.values(value).every((item) => comparesAsKey(item, key, matched, scope, inner));
  switch (node._tag) {
    case "ColumnReference": {
      const found = bind(node, scope);
      return (
        found !== undefined &&
        matched.has(found.scoped) &&
        typed(typeOf(found.column)) &&
        collates(collationOf(found.column))
      );
    }
    // The result has the written type, whatever the operand reads.
    case "CastExpression":
    case "TreatExpression": {
      return (
        typed(dataTypeOf(node.type)) && comparesAsKey(node.expression, key, matched, scope, true)
      );
    }
    case "TypedLiteral": {
      return typed(dataTypeOf(node.type));
    }
    case "FunctionCall": {
      return (
        node.schema === undefined &&
        readsOneRow(node) &&
        scalarFunctions.has(node.name) &&
        within(true)
      );
    }
    case "CollateExpression": {
      return collates(collationLabel(node.collation, node.schema)) && within(converted);
    }
    case "BinaryExpression": {
      // `^` of integers is a double precision.
      // Only the operators of the arithmetic and comparison subset keep the key's comparison.
      return (
        node.explicit === undefined &&
        Object.hasOwn(binaryPrecedence, node.operator) &&
        !scope.some((item) => declaresOperator(item.schema, node, 2)) &&
        (node.operator !== "^" || typed({ name: "double precision" })) &&
        within(converted)
      );
    }
    case "SqlValueFunction": {
      return false;
    }
    // A special-syntax call computes a value of its own from its operands.
    case "AtLocal":
    case "AtTimeZone":
    case "CollationFor":
    case "ExtractCall":
    case "GroupingCall":
    case "IsDocumentExpression":
    case "IsJsonExpression":
    case "JsonArrayAggCall":
    case "JsonArrayCall":
    case "JsonExistsCall":
    case "JsonObjectAggCall":
    case "JsonObjectCall":
    case "JsonParseCall":
    case "JsonQueryCall":
    case "JsonScalarCall":
    case "JsonSerializeCall":
    case "JsonValueCall":
    case "OverlapsExpression":
    case "OverlayCall":
    case "PositionCall":
    case "SubstringCall":
    case "TrimCall":
    case "XmlConcatCall":
    case "XmlElementCall":
    case "XmlExistsCall":
    case "XmlForestCall":
    case "XmlParseCall":
    case "XmlPiCall":
    case "XmlRootCall":
    case "XmlSerializeCall": {
      return false;
    }
    // A record compares field by field: it is not a key value, whatever its fields read.
    case "RowExpression":
    case "WholeRowReference": {
      return false;
    }
    // A selected element or field is not the operand's value, and a parameter is no row's.
    case "FieldSelection":
    case "ParameterReference":
    case "SubscriptExpression": {
      return false;
    }
    default: {
      // Only an expression node has a tag to refuse.
      return !subqueryTags.has(node._tag) && within(converted);
    }
  }
};

/** The column lists of the `PRIMARY KEY`s, `UNIQUE`s and plain unique indexes that always hold. */
const uniqueKeys = (
  table: DatabaseTable,
  indexes: readonly DatabaseIndex[],
): readonly (readonly string[])[] => {
  const holds = (item: DatabaseTable["constraints"][number]) =>
    (item.kind === "PrimaryKey" || item.kind === "Unique") &&
    // A deferrable key may be violated until the commit.
    item.properties["deferrable"] !== true &&
    // A key WITHOUT OVERLAPS lets rows share its scalar columns: it is not unique on its columns.
    item.properties["withoutOverlaps"] === undefined;
  return [
    ...table.columns.flatMap((column) => (column.constraints.some(holds) ? [[column.name]] : [])),
    ...table.constraints.filter(holds).map((item) => item.properties["columns"] as string[]),
    ...indexes.flatMap((index) => {
      if (!index.unique || index.where !== null) {
        return [];
      }
      const columns = (index.terms as readonly Record<string, unknown>[]).flatMap((term) => {
        const expression = term["expression"] as Expression;
        return expression._tag === "ColumnReference" &&
          term["collation"] === undefined &&
          term["opclass"] === undefined
          ? [expression.column]
          : [];
      });
      return columns.length === index.terms.length ? [columns] : [];
    }),
  ];
};

/** A table of a `FROM` with the unique indexes that may key it. */
export type KeyedTable = ScopedTable & { readonly indexes: readonly DatabaseIndex[] };

/** `key = other`, which holds, or leaves the table of `key` one `NULL` row, in every result row. */
type Equality = readonly [key: Expression, other: Expression];

/**
 * Whether each `target` row matches at most one row of `from`: every table of it has one key whose
 * columns are equated with the target row or with tables already matched once. The equalities are
 * the top-level conjuncts of `where` and the `USING` or `NATURAL` columns of its joins; in a
 * `LEFT` join those match only the right side. Any other join, `FROM` item or view may multiply.
 * `from` has its names qualified, and `tableOf` reads one of its table references.
 */
export const matchesOnce = (
  where: Expression | undefined,
  target: ScopedTable,
  from: FromItem,
  tableOf: (reference: {
    readonly schema?: string;
    readonly table: string;
  }) => KeyedTable | undefined,
): boolean => {
  const { identity } = target;
  const written: Entry = {
    columns: target.table.columns.map((column) => column.name),
    name: target.alias ?? identity.name,
    relation: tableKey(identity),
    ...(target.alias === undefined ? { schema: identity.schema } : {}),
  };
  const { level } = fromLevel(
    from,
    emptyScope,
    { columnsOf: (schema, table) => tableOf({ schema, table })?.table.columns.map((c) => c.name) },
    [written],
  );
  // Each table under a name of its own, which its references are rewritten to.
  const own: ScopedTable = { ...target, alias: "\u00000" };
  const tables = new Map<Entry, ScopedTable>([[written, own]]);
  const sources: KeyedTable[] = [];
  const pairs: Equality[] = [];
  const scope: Scope = { ctes: new Map(), levels: [level] };
  /** A reference as its table and column; a merged column only when both sides type it alike. */
  const canonical = (node: Expression): Expression => {
    if (node._tag !== "ColumnReference") {
      return mapChildren(node, (item) => canonical(item as Expression)) as Expression;
    }
    const found = lookupColumn(node as unknown as Readonly<Record<string, unknown>>, scope);
    const bound = found.row
      ? []
      : found.origins.map(({ column, entry }) => {
          const scoped = tables.get(entry);
          const definition = scoped?.table.columns.find((item) => item.name === column);
          return scoped && definition && { definition, scoped };
        });
    const first = bound[0];
    const alike = bound.every(
      (item) =>
        item &&
        first &&
        dataTypeLabel(typeOf(item.definition)) === dataTypeLabel(typeOf(first.definition)) &&
        collationOf(item.definition) === collationOf(first.definition),
    );
    return first && alike
      ? { _tag: "ColumnReference", column: first.definition.name, table: first.scoped.alias! }
      : { _tag: "ColumnReference", column: node.column, table: "\u0000" };
  };
  const collect = (item: FromItem, entry: Entry): boolean => {
    const read = entry.renames?.item ?? entry;
    if (item._tag === "TableReference") {
      const found = item.sample === undefined ? tableOf(item) : undefined;
      if (!found) {
        return false;
      }
      const source = { ...found, alias: `\u0000${tables.size}` };
      tables.set(read, source);
      sources.push(source);
      return true;
    }
    const join = read.join;
    if (
      item._tag !== "Join" ||
      !join?.merged ||
      !(item.natural || item.using) ||
      item.kind === "FULL" ||
      item.kind === "RIGHT" ||
      !collect(item.left, join.left) ||
      !collect(item.right, join.right)
    ) {
      return false;
    }
    for (const column of join.merged) {
      const [left, right] = [join.left, join.right].map((side) => {
        const origin = originsOf(side, column)[0];
        const scoped = origin && tables.get(origin.entry);
        return scoped && origin.column !== undefined
          ? ({ _tag: "ColumnReference", column: origin.column, table: scoped.alias! } as const)
          : undefined;
      });
      if (left && right) {
        pairs.push([right, left]);
        if (item.kind === "INNER") {
          pairs.push([left, right]);
        }
      }
    }
    return true;
  };
  const items = from._tag === "FromList" ? from.items : [from];
  if (!items.every((item, at) => collect(item, level.items[at + 1]!))) {
    return false;
  }
  const equalities: readonly Equality[] = [
    ...pairs,
    ...(where ? operands(where, "AND") : []).flatMap((conjunct): readonly Equality[] => {
      if (
        conjunct._tag !== "BinaryExpression" ||
        conjunct.operator !== "=" ||
        conjunct.explicit !== undefined
      ) {
        return [];
      }
      const [left, right] = [canonical(conjunct.left), canonical(conjunct.right)];
      return [
        [left, right],
        [right, left],
      ];
    }),
  ];
  const all = [own, ...sources];
  const matched = new Set<ScopedTable>([own]);
  const once = (source: KeyedTable) => {
    const equated = new Set(
      equalities.flatMap(([key, other]) => {
        const found = bind(key, all);
        return found?.scoped === source && comparesAsKey(other, found.column, matched, all)
          ? [found.column.name]
          : [];
      }),
    );
    return uniqueKeys(source.table, source.indexes).some((key) =>
      key.every((name) => equated.has(name)),
    );
  };
  let pending = sources;
  for (let next = pending.find(once); next; next = pending.find(once)) {
    matched.add(next);
    pending = pending.filter((source) => source !== next);
  }
  return pending.length === 0;
};
