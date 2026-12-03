import type { Constraint, DatabaseColumn, DatabaseTable, SchemaValue } from "@uncutsql/core";

/* The columns that a table's constraints and expressions involve, and their renames. */

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const strings = (value: SchemaValue | undefined): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export const constraintOf = (column: DatabaseColumn, kind: string): Constraint | undefined =>
  column.constraints.find((item) => item.kind === kind);

/**
 * An expression model with the column references of a table renamed: the first part, or the
 * second when the first names the table, which then takes its new name.
 */
export const renameExpression = (
  value: SchemaValue,
  rename: (key: string) => string,
  table: string,
  target: string,
): SchemaValue => {
  if (Array.isArray(value)) {
    return value.map((item) => renameExpression(item, rename, table, target));
  }
  if (!isRecord(value)) {
    return value;
  }
  const result: Record<string, SchemaValue> = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = renameExpression(item as SchemaValue, rename, table, target);
  }
  if (value["_tag"] === "ColumnReference" && Array.isArray(value["path"])) {
    const path = strings(value["path"] as SchemaValue);
    result["path"] =
      path.length > 1 && path[0] === table
        ? [target, rename(path[1]!), ...path.slice(2)]
        : [rename(path[0]!), ...path.slice(1)];
  }
  return result;
};

/** The column keys an expression model may read: each first part, and the second after the table. */
export const readKeys = (value: SchemaValue | undefined, table: string): ReadonlySet<string> => {
  const found = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (isRecord(node)) {
      if (node["_tag"] === "ColumnReference" && Array.isArray(node["path"])) {
        const path = strings(node["path"] as SchemaValue);
        found.add(path[0]!);
        if (path.length > 1 && path[0] === table) {
          found.add(path[1]!);
        }
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(value);
  return found;
};

/** Facts about a table's columns from its physical set and generations. */
export const columnRoles = (table: DatabaseTable) => {
  const keyColumns = new Set<string>();
  const foreignKeyColumns = new Set<string>();
  const primaryKey = new Set<string>();
  const checked = new Set<string>();
  const generationReads = new Set<string>();
  for (const item of table.constraints) {
    const columns = strings(item.properties["columns"]);
    if (item.kind === "PrimaryKey" || item.kind === "Unique") {
      columns.forEach((column) => keyColumns.add(column));
      if (item.kind === "PrimaryKey") {
        columns.forEach((column) => primaryKey.add(column));
      }
    } else if (item.kind === "ForeignKey") {
      columns.forEach((column) => foreignKeyColumns.add(column));
    } else if (item.kind === "Check") {
      readKeys(item.properties["expression"], table.identity.name).forEach((key) =>
        checked.add(key),
      );
    }
  }
  for (const column of table.columns) {
    const generated = constraintOf(column, "Generated");
    if (generated !== undefined) {
      readKeys(generated.properties["expression"], table.identity.name).forEach((key) =>
        generationReads.add(key),
      );
    }
  }
  return { checked, foreignKeyColumns, generationReads, keyColumns, primaryKey };
};
