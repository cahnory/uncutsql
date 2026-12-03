import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseTable, TableIdentity } from "@uncutsql/core";

import { relationIdentity } from "./identity.ts";
import type { RenameRule } from "./rename.ts";

/*
 * The effects of `RENAME TABLE` on the model (ADR 0036 Decision 3): the renamed table's declared
 * constraint names follow the profile's rename rule, and foreign keys follow the table. A name
 * the model does not declare is derived from the table's name. Index names are unchanged, and
 * views keep their queries.
 */

/** The table under its new identity, with its declared `CHECK` and foreign-key names. */
export const renameTableModel = (
  table: DatabaseTable,
  to: TableIdentity,
  renameRule: RenameRule,
): DatabaseTable => {
  const renamed = (item: Constraint): Constraint => {
    const name = item.properties["name"];
    return (item.kind === "Check" || item.kind === "ForeignKey") && typeof name === "string"
      ? { ...item, properties: { ...item.properties, name: renameRule(name, table.name, to.name) } }
      : item;
  };
  return {
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map(renamed),
    })),
    constraints: table.constraints.map(renamed),
    identity: to,
    name: to.name,
  };
};

/** The table with its foreign keys to `from` referencing `to`. */
export const renameReferences = (
  table: DatabaseTable,
  from: TableIdentity,
  to: TableIdentity,
): DatabaseTable => {
  const source = tableKey(from);
  const refers = (item: Constraint): boolean =>
    item.kind === "ForeignKey" &&
    tableKey(
      relationIdentity(
        item.properties["database"] as string | undefined,
        item.properties["table"] as string,
      ),
    ) === source;
  if (!table.constraints.some(refers)) {
    return table;
  }
  return {
    ...table,
    constraints: table.constraints.map((item) => {
      if (!refers(item)) {
        return item;
      }
      const { database: _, ...properties } = item.properties;
      return {
        ...item,
        properties: {
          ...properties,
          ...(to.schema === undefined ? {} : { database: to.schema }),
          table: to.name,
        },
      };
    }),
  };
};
