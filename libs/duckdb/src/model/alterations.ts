import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseColumn, DatabaseTable, SchemaValue } from "@uncutsql/core";

import type { AlterAction, AlterTableAction } from "../codecs/alter-table.ts";
import type { ColumnDefinition } from "../codecs/create-table/types.ts";
import { disjointStructs } from "../migration/alter.ts";
import {
  defaultModel,
  expressionModel,
  keyModel,
  notNullModel,
  sequenceCalls,
  sequenceMessage,
} from "./constraints.ts";
import { toDataType } from "./data-type.ts";
import { termColumns } from "./indexes.ts";
import { foldKey } from "./names.ts";
import { columnRoles, constraintOf, readKeys, renameExpression, strings } from "./references.ts";
import { tableModel } from "./tables.ts";

/*
 * The `ALTER TABLE` actions on a table model, with the refusals of DuckDB 2.0.1 (ADR 0036
 * Decision 3, hypothesis H7). Rows are not checked.
 */

/** Why an action cannot apply. */
export interface Refusal {
  readonly code: string;
  readonly column?: string;
  readonly message: string;
}

export type Altered = { readonly refusals: readonly Refusal[] } | { readonly table: DatabaseTable };

/** What the rest of the script says about the altered table. */
export interface Dependents {
  /** The label of another table whose foreign key references it. */
  readonly child: string | undefined;
  /** The column keys of each index dropped from it in the open transaction. */
  readonly droppedIndexes: readonly ReadonlySet<string>[];
}

/** The column keys an index reads, expression terms included. */
export const indexColumns = (
  table: DatabaseTable,
  index: NonNullable<DatabaseTable["indexes"]>[number],
): ReadonlySet<string> =>
  new Set([...termColumns(index), ...readKeys(index.terms, table.identity.name)]);

const refuse = (code: string, message: string, column?: string): Altered => ({
  refusals: [{ code, message, ...(column === undefined ? {} : { column }) }],
});

/** The actions that an index or a referencing foreign key of the table blocks. */
const blocked = (action: AlterTableAction): boolean => {
  switch (action._tag) {
    case "SetDefault":
    case "DropDefault":
      return false;
    case "AddColumn":
      return action.column.attributes.some(
        (item) => item._tag === "NotNull" || item._tag === "Unique",
      );
    default:
      return true;
  }
};

const addsKey = (action: AlterTableAction): boolean =>
  action._tag === "AddPrimaryKey" ||
  action._tag === "AddUnique" ||
  (action._tag === "AddColumn" && action.column.attributes.some((item) => item._tag === "Unique"));

/** Why the table's dependents block an action that the table itself allows. */
const dependentRefusal = (
  table: DatabaseTable,
  action: AlterTableAction,
  dependents: Dependents,
): Altered | undefined => {
  if (!blocked(action)) {
    return undefined;
  }
  const index = table.indexes?.[0];
  if (index !== undefined) {
    return refuse(
      "DependentObject",
      `index ${index.name} depends on the table; drop its indexes first`,
    );
  }
  if (dependents.child !== undefined) {
    return refuse("DependentObject", `a foreign key of table ${dependents.child} references it`);
  }
  // DuckDB still counts an index dropped in the open transaction for these actions.
  const position = new Map(table.columns.map((column, at) => [column.key, at]));
  const held = dependents.droppedIndexes.some((columns) => {
    if (action._tag === "SetDataType") {
      return columns.has(foldKey(action.column));
    }
    if (action._tag === "DropColumn") {
      const at = position.get(foldKey(action.column))!;
      return [...columns].some((key) => (position.get(key) ?? -1) >= at);
    }
    return addsKey(action);
  });
  return held
    ? refuse(
        "DependentObject",
        "an index dropped earlier in this transaction still blocks it; COMMIT first",
      )
    : undefined;
};

const withColumn = (table: DatabaseTable, next: DatabaseColumn, key = next.key): DatabaseTable => ({
  ...table,
  columns: table.columns.map((column) => (column.key === key ? next : column)),
});

/** A column's constraints with `kind` replaced, in the order `NotNull`, `Default`, `Generated`. */
const withConstraint = (
  column: DatabaseColumn,
  kind: "Default" | "NotNull",
  value: Constraint | undefined,
): DatabaseColumn => ({
  ...column,
  constraints: ["NotNull", "Default", "Generated"].flatMap((item) => {
    const found = item === kind ? value : constraintOf(column, item);
    return found === undefined ? [] : [found];
  }),
});

const unsupportedAttributes: Readonly<Record<string, string>> = {
  Check: "a CHECK",
  Generated: "a generated column",
  PrimaryKey: "a PRIMARY KEY",
  References: "a foreign key",
};

const addColumn = (table: DatabaseTable, definition: ColumnDefinition, label: string): Altered => {
  const key = foldKey(definition.name);
  const existing = table.columns.find((column) => column.key === key);
  if (existing !== undefined) {
    return refuse("DuplicateColumn", `column ${existing.name} already exists`, definition.name);
  }
  const attribute = definition.attributes.find((item) => item._tag in unsupportedAttributes);
  if (attribute !== undefined) {
    return refuse(
      "IncompatibleChange",
      `DuckDB cannot add a column with ${unsupportedAttributes[attribute._tag]}`,
      definition.name,
    );
  }
  const refusals: Refusal[] = [];
  const added = tableModel(
    { _tag: "CreateTable", elements: [definition], ifNotExists: false, name: table.name },
    table.identity,
    label,
    () => undefined,
    (code, message, column) =>
      refusals.push({ code, message, ...(column === undefined ? {} : { column }) }),
  );
  return refusals.length
    ? { refusals }
    : {
        table: {
          ...table,
          columns: [...table.columns, ...added.columns],
          constraints: [...table.constraints, ...added.constraints],
        },
      };
};

const addKey = (
  table: DatabaseTable,
  kind: "PrimaryKey" | "Unique",
  names: readonly string[],
): Altered => {
  const columns: DatabaseColumn[] = [];
  for (const name of names) {
    const column = table.columns.find((item) => item.key === foldKey(name));
    if (column === undefined) {
      return refuse("UndeclaredColumn", `column ${name} does not exist`, name);
    }
    if (columns.includes(column)) {
      return refuse("IncompatibleChange", `column ${name} appears twice in the key`, name);
    }
    if (constraintOf(column, "Generated") !== undefined) {
      return refuse("IncompatibleChange", `column ${column.name} is generated`, column.name);
    }
    columns.push(column);
  }
  const added = keyModel(kind, names);
  if (kind === "PrimaryKey" && table.constraints.some((item) => item.kind === "PrimaryKey")) {
    return refuse("IncompatibleChange", "the table already has a primary key");
  }
  if (
    table.constraints.some(
      (item) =>
        item.kind === kind &&
        schemaValueEqual(item.properties as SchemaValue, added.properties as SchemaValue),
    )
  ) {
    return refuse("DuplicateConstraintName", "the table already has this unique constraint");
  }
  const keyed = new Set(kind === "PrimaryKey" ? columns.map((column) => column.key) : []);
  return {
    table: {
      ...table,
      columns: table.columns.map((column) =>
        keyed.has(column.key) ? withConstraint(column, "NotNull", notNullModel()) : column,
      ),
      constraints: [...table.constraints, added],
    },
  };
};

const dropColumn = (table: DatabaseTable, column: DatabaseColumn): Altered => {
  const { key, name } = column;
  const rest = table.columns.filter((item) => item !== column);
  if (!rest.some((item) => constraintOf(item, "Generated") === undefined)) {
    return refuse(
      "IncompatibleChange",
      rest.length
        ? "the table would be left with generated columns only"
        : "the table would be left without a column",
      name,
    );
  }
  const later = new Set(
    table.columns.slice(table.columns.indexOf(column) + 1).map((item) => item.key),
  );
  const kept: Constraint[] = [];
  for (const item of table.constraints) {
    if (item.kind === "Check") {
      const read = readKeys(item.properties["expression"], table.identity.name);
      if (!read.has(key)) {
        kept.push(item);
      } else if (table.columns.some((other) => other.key !== key && read.has(other.key))) {
        return refuse("DependentObject", `a CHECK reads column ${name} and another column`, name);
      }
      // A CHECK that reads only the dropped column goes with it.
      continue;
    }
    const columns = strings(item.properties["columns"]);
    const what = item.kind === "ForeignKey" ? "a foreign key" : "a key";
    if (columns.includes(key)) {
      return refuse("DependentObject", `${what} uses column ${name}`, name);
    }
    if (columns.some((other) => later.has(other))) {
      return refuse("DependentObject", `${what} uses a column after ${name}`, name);
    }
    kept.push(item);
  }
  const reader = rest.find((item) => {
    const generated = constraintOf(item, "Generated");
    return (
      generated !== undefined &&
      readKeys(generated.properties["expression"], table.identity.name).has(key)
    );
  });
  return reader === undefined
    ? { table: { ...table, columns: rest, constraints: kept } }
    : refuse("DependentObject", `generated column ${reader.name} reads column ${name}`, name);
};

/** A table whose column references, in constraints and generations, are renamed. */
const renamed = (
  table: DatabaseTable,
  rename: (key: string) => string,
  target: string,
): DatabaseTable => {
  const own = table.identity.name;
  const expressions = (item: Constraint): Constraint =>
    Object.hasOwn(item.properties, "expression")
      ? {
          ...item,
          properties: {
            ...item.properties,
            expression: renameExpression(item.properties["expression"]!, rename, own, target),
          },
        }
      : item;
  return {
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map(expressions),
    })),
    constraints: table.constraints.map((item) => {
      if (item.kind === "Check") {
        return expressions(item);
      }
      const { properties } = item;
      const self =
        item.kind === "ForeignKey" &&
        properties["table"] === own &&
        properties["schema"] === table.identity.schema;
      return {
        ...item,
        properties: {
          ...properties,
          columns: strings(properties["columns"]).map(rename),
          ...(self
            ? {
                referencedColumns: strings(properties["referencedColumns"]).map(rename),
                table: target,
              }
            : {}),
        },
      };
    }),
  };
};

const columnAction = (
  table: DatabaseTable,
  action: Exclude<AlterAction, { readonly _tag: "AddColumn" | "AddPrimaryKey" | "AddUnique" }>,
  label: string,
): Altered => {
  const column = table.columns.find((item) => item.key === foldKey(action.column));
  if (column === undefined) {
    return refuse("UndeclaredColumn", `column ${action.column} does not exist`, action.column);
  }
  const { key, name } = column;
  const roles = columnRoles(table);
  const generated = constraintOf(column, "Generated") !== undefined;
  const incompatible = (reason: string) => refuse("IncompatibleChange", reason, name);
  switch (action._tag) {
    case "DropColumn":
      return dropColumn(table, column);
    case "RenameColumn": {
      const target = foldKey(action.target);
      const other = table.columns.find((item) => item.key === target && item !== column);
      if (other !== undefined) {
        return refuse("DuplicateColumn", `column ${other.name} already exists`, action.target);
      }
      const referenced = table.constraints.some(
        (item) =>
          item.kind === "ForeignKey" &&
          item.properties["table"] === table.identity.name &&
          strings(item.properties["referencedColumns"]).includes(key),
      );
      if (roles.foreignKeyColumns.has(key) || referenced) {
        return incompatible(`column ${name} is in a foreign key`);
      }
      const next = renamed(table, (item) => (item === key ? target : item), table.identity.name);
      return {
        table: {
          ...next,
          columns: next.columns.map((item) =>
            item.key === key ? { ...item, key: target, name: action.target } : item,
          ),
        },
      };
    }
    case "SetDefault":
    case "DropDefault": {
      if (generated) {
        return incompatible(`column ${name} is generated and takes no default`);
      }
      if (action._tag !== "SetDefault") {
        return { table: withColumn(table, withConstraint(column, "Default", undefined)) };
      }
      const [call] = sequenceCalls(expressionModel(action.value));
      return call === undefined
        ? {
            table: withColumn(table, withConstraint(column, "Default", defaultModel(action.value))),
          }
        : refuse(
            "SequenceNotSupported",
            sequenceMessage(`The DEFAULT of ${label}.${name}`, call),
            name,
          );
    }
    case "SetNotNull":
      return generated
        ? incompatible(`column ${name} is generated and takes no constraint`)
        : { table: withColumn(table, withConstraint(column, "NotNull", notNullModel())) };
    case "DropNotNull":
      return roles.primaryKey.has(key)
        ? incompatible(`column ${name} is in the primary key`)
        : { table: withColumn(table, withConstraint(column, "NotNull", undefined)) };
    case "SetDataType": {
      if (generated) {
        return incompatible(`column ${name} is generated`);
      }
      if (roles.keyColumns.has(key) || roles.foreignKeyColumns.has(key)) {
        return incompatible(`column ${name} is in a key or foreign key`);
      }
      if (roles.checked.has(key)) {
        return incompatible(`a CHECK reads column ${name}`);
      }
      if (roles.generationReads.has(key)) {
        return refuse("DependentObject", `a generated column reads column ${name}`, name);
      }
      const dataType = toDataType(action.type);
      const [struct] = disjointStructs(column.dataType, dataType, name);
      return struct === undefined
        ? { table: withColumn(table, { ...column, dataType }) }
        : incompatible(`the new type keeps no field of ${struct}`);
    }
  }
};

/**
 * Applies one action to a table of the script. `RenameTo` keeps the table in its schema; whether
 * the new name is free is the caller's check. The table's own refusals come before those of its
 * dependents.
 */
export const alterTableModel = (
  table: DatabaseTable,
  action: AlterTableAction,
  label: string,
  dependents: Dependents,
): Altered => {
  const apply = (): Altered => {
    switch (action._tag) {
      case "RenameTo": {
        const name = foldKey(action.target);
        const next = renamed(table, (key) => key, name);
        return {
          table: { ...next, identity: { ...table.identity, name }, name: action.target },
        };
      }
      case "AddColumn":
        return addColumn(table, action.column, label);
      case "AddPrimaryKey":
      case "AddUnique":
        return addKey(
          table,
          action._tag === "AddPrimaryKey" ? "PrimaryKey" : "Unique",
          action.columns,
        );
      default:
        return columnAction(table, action, label);
    }
  };
  const result = apply();
  return "refusals" in result ? result : (dependentRefusal(table, action, dependents) ?? result);
};

/** The tables other than `key` whose foreign keys reference it. */
export const referencing = (
  tables: ReadonlyMap<string, DatabaseTable>,
  key: string,
): readonly (readonly [string, DatabaseTable])[] =>
  [...tables].filter(
    ([other, table]) => other !== key && foreignKeyTargets(table).some((target) => target === key),
  );

/** The `tableKey` of every table that a foreign key of `table` references. */
export const foreignKeyTargets = (table: DatabaseTable): readonly string[] =>
  table.constraints.flatMap((item) =>
    item.kind === "ForeignKey"
      ? [
          tableKey({
            name: item.properties["table"] as string,
            schema: item.properties["schema"] as string,
          }),
        ]
      : [],
  );
