import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import type { Expression } from "./codecs/expression/types.ts";
import { foldIdentifier } from "./schema-identity.ts";

/** Whether a default is a literal or a signed number, which ADD COLUMN can write. */
export const literalDefault = (value: Expression): boolean => {
  switch (value._tag) {
    case "NumericLiteral":
    case "StringLiteral":
    case "BlobLiteral":
    case "NullLiteral":
      return true;
    case "UnaryExpression":
      return (
        (value.operator === "+" || value.operator === "-") &&
        value.operand._tag === "NumericLiteral"
      );
    default:
      return false;
  }
};

/** Whether a column that existing rows must fill is NOT NULL without a non-NULL default. */
const lacksRequiredDefault = ({ constraints }: ColumnDefinition): boolean => {
  const value = constraints.findLast((constraint) => constraint._tag === "Default")?.value;
  return (
    constraints.some((constraint) => constraint._tag === "NotNull") &&
    (value === undefined || value._tag === "NullLiteral")
  );
};

/** Why the planner cannot add the column with ADD COLUMN, so that the table is rebuilt. */
export const unsupportedColumn = (column: ColumnDefinition): string | undefined => {
  const unsupported = column.constraints.find(
    (constraint) =>
      constraint._tag !== "Default" &&
      constraint._tag !== "NotNull" &&
      constraint._tag !== "Collate",
  );
  if (unsupported) {
    return `Adding a column with ${unsupported._tag} is not supported by this planner`;
  }
  const defaults = column.constraints.filter((constraint) => constraint._tag === "Default");
  if (defaults.length > 1) {
    return "Adding a column with repeated DEFAULT constraints is not supported";
  }
  const value = defaults[0]?.value;
  if (value && !literalDefault(value)) {
    return "ADD COLUMN requires a literal default or a signed numeric default";
  }
  if (lacksRequiredDefault(column)) {
    return "A new NOT NULL column requires a non-NULL literal default for existing rows";
  }
  return undefined;
};

/** Whether the changes of a kept or renamed table need a rebuild. Index changes never do. */
export const requiresRebuild = (
  changes: readonly { readonly _tag: string; readonly column?: ColumnDefinition }[],
  before: readonly { readonly name: string }[],
  after: readonly { readonly name: string }[],
): boolean =>
  changes.some((item) =>
    item._tag === "ColumnAdded"
      ? unsupportedColumn(item.column!) !== undefined
      : !item._tag.startsWith("Index"),
  ) ||
  before.some(
    (column, index) => foldIdentifier(column.name) !== foldIdentifier(after[index]?.name ?? ""),
  );

/** Why SQLite's ADD COLUMN refuses a column (ADR 0036 Decision 3), or `undefined`. */
export const refusedAddColumn = (column: ColumnDefinition): string | undefined => {
  for (const constraint of column.constraints) {
    if (constraint._tag === "PrimaryKey") {
      return "SQLite cannot add a PRIMARY KEY column";
    }
    if (constraint._tag === "Unique") {
      return "SQLite cannot add a UNIQUE column";
    }
    if (constraint._tag === "Generated" && constraint.storage === "STORED") {
      return "SQLite cannot add a stored generated column";
    }
  }
  return lacksRequiredDefault(column)
    ? "SQLite cannot add a NOT NULL column without a non-NULL default"
    : undefined;
};
