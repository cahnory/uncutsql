import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import type { Expression } from "./codecs/expression/types.ts";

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
export const lacksRequiredDefault = ({ constraints }: ColumnDefinition): boolean => {
  const value = constraints.findLast((constraint) => constraint._tag === "Default")?.value;
  return (
    constraints.some((constraint) => constraint._tag === "NotNull") &&
    (value === undefined || value._tag === "NullLiteral")
  );
};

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
