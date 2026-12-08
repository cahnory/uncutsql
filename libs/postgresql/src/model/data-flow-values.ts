// The values, conditions and keys of data statements (ADR 0048 Decision 7): what the data flow
// lowering states about one row. Anything else is left to the caller as unmodeled.
import { Result } from "effect";

import type {
  ColumnRef,
  Condition,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
  ValueExpression,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { subqueryTags } from "../codecs/expression/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { comparesAsKeyType, statesValue } from "../migration/type-change.ts";
import { collateKind } from "./constraints.ts";
import { dataTypeLabel, toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";

export const dataTypeOf = (type: unknown): DataType | undefined =>
  Result.getOrUndefined(toDataType(type as Parameters<typeof toDataType>[0]));

const typeOf = (column: DatabaseColumn) => column.dataType as unknown as DataType;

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
          : value.operator === "-" && value.operand._tag === "NumericLiteral"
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
    const { alias, identity, table } = scoped;
    const column = table.columns.find((item) => item.name === value.column);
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

/** The value of an operand or assignment of `target`; `undefined` when not modeled. */
export const typedValue = (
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

const collationOf = (column: DatabaseColumn) =>
  column.constraints.find((item) => item.kind === collateKind)?.properties["collation"] as
    | string
    | undefined;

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
      const op = comparisons[value.operator];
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

/**
 * Whether `value` reads only the `target` row, and compares with the column `key` as the key's own
 * index does: no conversion of the key's values, no coarser collation.
 */
const comparesAsKey = (
  value: unknown,
  key: DatabaseColumn,
  target: ScopedTable,
  scope: readonly ScopedTable[],
  converted = false,
): boolean => {
  if (Array.isArray(value)) {
    return value.every((item) => comparesAsKey(item, key, target, scope, converted));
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
    Object.values(value).every((item) => comparesAsKey(item, key, target, scope, inner));
  switch (node._tag) {
    case "ColumnReference": {
      const found = bind(node, scope);
      return (
        found?.scoped === target &&
        typed(typeOf(found.column)) &&
        collates(collationOf(found.column))
      );
    }
    // The result has the written type, whatever the operand reads.
    case "CastExpression": {
      return (
        typed(dataTypeOf(node.type)) && comparesAsKey(node.expression, key, target, scope, true)
      );
    }
    case "TypedLiteral": {
      return typed(dataTypeOf(node.type));
    }
    case "FunctionCall": {
      return node.schema === undefined && scalarFunctions.has(node.name) && within(true);
    }
    case "CollateExpression": {
      return collates(node.collation) && within(converted);
    }
    case "BinaryExpression": {
      // `^` of integers is a double precision.
      return (node.operator !== "^" || typed({ name: "double precision" })) && within(converted);
    }
    case "SqlValueFunction": {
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
    item.properties["deferrable"] !== true;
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

/**
 * Whether each `target` row matches at most one `source` row: the top-level conjuncts of `where`
 * equate every column of one key of the source with the target row.
 */
export const matchesOnce = (
  where: Expression,
  target: ScopedTable,
  source: ScopedTable,
  indexes: readonly DatabaseIndex[],
): boolean => {
  const scope = [target, source];
  const equated = new Set(
    operands(where, "AND").flatMap((conjunct) => {
      if (conjunct._tag !== "BinaryExpression" || conjunct.operator !== "=") {
        return [];
      }
      return [
        [conjunct.left, conjunct.right],
        [conjunct.right, conjunct.left],
      ].flatMap(([key, other]) => {
        const found = bind(key!, scope);
        return found?.scoped === source && comparesAsKey(other, found.column, target, scope)
          ? [found.column.name]
          : [];
      });
    }),
  );
  return uniqueKeys(source.table, indexes).some((key) => key.every((name) => equated.has(name)));
};
