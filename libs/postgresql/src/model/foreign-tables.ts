import type { Constraint, DatabaseTable, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterTableStatementAction } from "../codecs/alter-table.ts";
import type { TableElement } from "../codecs/create-table/types.ts";
import type { CreateOption } from "../codecs/options.ts";
import { fdwOptionsKind } from "./constraints.ts";
import { foreignOptionsOption, serverOption } from "./table-options.ts";

/*
 * Foreign tables (ADR 0073 Decision 9.1) are tables: `postgresql:server` `{ name }` marks one,
 * `postgresql:options` holds its `OPTIONS` in written order (absent when empty), and the `OPTIONS` of
 * a column are the column entry `FdwOptions`, as `Collate` is stored.
 */

/** The name of the server of a foreign table, `undefined` for any other table. */
export const serverOf = (table: Pick<DatabaseTable, "options"> | undefined): string | undefined => {
  const value = table?.options?.[serverOption];
  return isRecord(value) && typeof value["name"] === "string" ? value["name"] : undefined;
};

/** Whether `table` is a foreign table. */
export const isForeignTable = (table: Pick<DatabaseTable, "options"> | undefined): boolean =>
  serverOf(table) !== undefined;

/** `table` for the messages of PostgreSQL: `foreign table` or `table`. */
export const tableWord = (table: Pick<DatabaseTable, "options"> | undefined): string =>
  isForeignTable(table) ? "foreign table" : "table";

/** The table options of a foreign table on `server` with `options`. */
export const foreignTableOptions = (
  server: string,
  options: readonly CreateOption[],
): Readonly<Record<string, SchemaValue>> => ({
  [serverOption]: { name: server },
  ...(options.length === 0
    ? {}
    : { [foreignOptionsOption]: options.map(({ name, value }) => ({ name, value })) }),
});

/** The `FdwOptions` entry of a column that writes `options`: none for an absent list. */
export const fdwOptionsEntries = (
  options: readonly CreateOption[] | undefined,
): readonly Constraint[] =>
  options === undefined
    ? []
    : [
        {
          kind: fdwOptionsKind,
          properties: { options: options.map(({ name, value }) => ({ name, value })) },
        },
      ];

/** The `OPTIONS` of a foreign table, in written order. */
export const tableOptionList = (
  table: Pick<DatabaseTable, "options"> | undefined,
): readonly CreateOption[] => {
  const value = table?.options?.[foreignOptionsOption];
  return Array.isArray(value)
    ? (value as readonly { readonly name: string; readonly value: string }[]).map((item) => ({
        name: item.name,
        value: item.value,
      }))
    : [];
};

/** The `OPTIONS` of a column of a foreign table, `undefined` when it has none. */
export const columnOptionList = (
  constraints: readonly Constraint[],
): readonly CreateOption[] | undefined => {
  const found = constraints.find((item) => item.kind === fdwOptionsKind)?.properties["options"];
  return Array.isArray(found)
    ? (found as readonly { readonly name: string; readonly value: string }[]).map((item) => ({
        name: item.name,
        value: item.value,
      }))
    : undefined;
};

/**
 * What `CREATE FOREIGN TABLE` refuses in its elements (`transformColumnDefinition` and
 * `transformTableConstraint`, PostgreSQL 18.7): keys and exclusion constraints, 0A000. The first
 * in written order.
 */
export const foreignElementRefusal = (elements: readonly TableElement[]): string | undefined => {
  const word = (tag: string): string | undefined =>
    tag === "PrimaryKey"
      ? "primary key"
      : tag === "Unique"
        ? "unique"
        : tag === "ForeignKey" || tag === "References"
          ? "foreign key"
          : tag === "Exclude"
            ? "exclusion"
            : undefined;
  for (const element of elements) {
    const kinds =
      element._tag === "ColumnDefinition"
        ? element.constraints.map((constraint) => constraint._tag)
        : [element._tag];
    for (const kind of kinds) {
      const found = word(kind);
      if (found !== undefined) {
        return `${found} constraints are not supported on foreign tables`;
      }
    }
  }
  return undefined;
};

/** The `ALTER` action as PostgreSQL's `alter_table_type_to_string` writes the ones it refuses on a foreign table. */
const refusedActionWord = (action: AlterTableStatementAction): string | undefined => {
  switch (action._tag) {
    case "AlterConstraint":
    case "SetConstraintInheritance":
      return "ALTER CONSTRAINT";
    case "AttachPartition":
      return "ATTACH PARTITION";
    case "ClusterOn":
      return "CLUSTER ON";
    case "DetachPartition":
      return "DETACH PARTITION";
    case "NotOf":
      return "NOT OF";
    case "Of":
      return "OF";
    case "ReplicaIdentity":
      return "REPLICA IDENTITY";
    case "ResetParameters":
      return "RESET";
    case "SetAccessMethod":
      return "SET ACCESS METHOD";
    case "SetCompression":
      return "ALTER COLUMN ... SET COMPRESSION";
    case "SetForceRowSecurity":
      return action.forced ? "FORCE ROW SECURITY" : "NO FORCE ROW SECURITY";
    case "SetParameters":
      return "SET";
    case "SetPersistence":
      return `SET ${action.persistence}`;
    case "SetRowSecurity":
      return action.enabled ? "ENABLE ROW SECURITY" : "DISABLE ROW SECURITY";
    case "SetRule":
      return action.mode === "DISABLE"
        ? "DISABLE RULE"
        : action.mode === "ENABLE"
          ? "ENABLE RULE"
          : `ENABLE ${action.mode} RULE`;
    case "SetTablespace":
      return "SET TABLESPACE";
    case "SetWithoutCluster":
      return "SET WITHOUT CLUSTER";
    default:
      return undefined;
  }
};

/**
 * What PostgreSQL 18.7 refuses of `action` on the foreign table `name` (checked natively, `ATPrepCmd`
 * and `ATSimplePermissions`): the actions of a table it does not run on a foreign one, 42809; keys
 * and exclusion constraints, 0A000; and `TYPE … USING`, 42809.
 */
export const foreignActionRefusal = (
  action: AlterTableStatementAction,
  name: string,
):
  | { readonly code: "IncompatibleChange" | "WrongObjectKind"; readonly reason: string }
  | undefined => {
  const keyed =
    action._tag === "AddColumn"
      ? foreignElementRefusal([action.column])
      : action._tag === "AddConstraint"
        ? foreignElementRefusal([action.constraint])
        : action._tag === "AddConstraintUsingIndex"
          ? `${action.key === "PrimaryKey" ? "primary key" : "unique"} constraints are not supported on foreign tables`
          : undefined;
  if (keyed !== undefined) {
    return { code: "IncompatibleChange", reason: keyed };
  }
  if (action._tag === "AlterColumnType" && action.using !== undefined) {
    return { code: "WrongObjectKind", reason: `"${name}" is not a table` };
  }
  const word = refusedActionWord(action);
  return word === undefined
    ? undefined
    : {
        code: "WrongObjectKind",
        reason: `ALTER action ${word} cannot be performed on relation "${name}". This operation is not supported for foreign tables.`,
      };
};

/**
 * What PostgreSQL 18.7 says of `OPTIONS` on a table that is not foreign (checked natively): the
 * action's word, as for the other actions it refuses.
 */
export const optionsOnTableRefusal = (
  action: { readonly _tag: "AlterColumnOptions" | "SetOptions" },
  name: string,
  partitioned: boolean,
): string =>
  `ALTER action ${action._tag === "SetOptions" ? "OPTIONS" : "ALTER COLUMN ... OPTIONS"} cannot be performed on relation "${name}". This operation is not supported for ${partitioned ? "partitioned tables" : "tables"}.`;
