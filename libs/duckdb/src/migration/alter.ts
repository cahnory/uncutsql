import { Effect, Result } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseTable,
  MigrationProcedure,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import type { CreateIndex } from "../codecs/create-index.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { columnAttributes } from "../model/constraints.ts";
import { formatDataType, fromDataType } from "../model/data-type.ts";
import { indexSyntax } from "../model/indexes.ts";
import { foldKey } from "../model/names.ts";
import { columnNames } from "../model/tables.ts";
import type { AlterAction, MigrationDiagnostic, MigrationWarning } from "./plan.ts";

/*
 * In-place alterations of ADR 0014 Decision 1 ("In place or rebuilt") for scalar columns, keys,
 * indexes and table renames. A table that needs a rebuild, or a nested type change, gives the
 * temporary `UnsupportedAlteration` until slice 4 (rebuilds) and the nested-type part of slice 3.
 */

type TableProcedure = Extract<MigrationProcedure, { readonly _tag: "AlterTable" | "RenameTable" }>;

/** What lowering knows about the whole migration, by `tableKey` of the before model. */
export interface AlterContext {
  readonly afterSchema: (key: string) => string;
  readonly beforeSchema: (key: string) => string;
  readonly beforeTables: ReadonlyMap<string, DatabaseTable>;
  /** The column renames of a before table: before key → after key. */
  readonly columnRenames: (table: string) => ReadonlyMap<string, string>;
  /** Before tables the migration drops. */
  readonly dropped: ReadonlySet<string>;
  /** Renamed before tables: before key → after table key (`identity.name`). */
  readonly tableRenames: ReadonlyMap<string, string>;
}

/** The in-place work of one table, by phase of Decision 2. */
export interface InPlaceAlteration {
  readonly _tag: "InPlace";
  /** Phase 8, in action order, one statement each. */
  readonly actions: readonly AlterAction[];
  /** Whether a column changes or the table is renamed, which affects the views reading it. */
  readonly altersColumns: boolean;
  /** Phase 11: new, changed and restored indexes. */
  readonly createIndexes: readonly CreateIndex[];
  /** Phase 4: index names in the before schema. */
  readonly dropIndexes: readonly { readonly name: string; readonly schema: string }[];
  /** Phase 7: the planned before identity and the new name. */
  readonly rename?: { readonly table: TableIdentity; readonly target: string };
  /** The planned identity after the rename. */
  readonly table: TableIdentity;
  readonly warnings: readonly MigrationWarning[];
}

export type TableOutcome =
  | InPlaceAlteration
  | { readonly _tag: "Refused"; readonly diagnostic: MigrationDiagnostic };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const strings = (value: SchemaValue | undefined): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** Nested kinds, and `enum`, whose changes are the nested-type part of slice 3 (fact 5). */
const nestedNames: readonly string[] = ["array", "enum", "list", "map", "struct", "union"];

const isNested = (type: SchemaValue): boolean =>
  isRecord(type) && nestedNames.includes(type["name"] as string);

const constraintOf = (column: DatabaseColumn, kind: string): Constraint | undefined =>
  column.constraints.find((item) => item.kind === kind);

/**
 * An expression model with the column references of a table renamed: the first part, or the
 * second when the first names the table, which then takes its new name.
 */
const renameExpression = (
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
const readKeys = (value: SchemaValue | undefined, table: string): ReadonlySet<string> => {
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
const columnRoles = (table: DatabaseTable) => {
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

/** `(a, b)` in declared spellings. */
const columnList = (keys: readonly string[], names: (key: string) => string | undefined) =>
  keys.map((key) => names(key) ?? key);

/**
 * Decides whether one altered or renamed table goes in place (Decision 1) and plans its actions,
 * indexes and warnings. Any change outside the in-place table, a heavy change or a rename of a
 * table that a foreign key references, and a nested type change give `Refused` with the
 * temporary `UnsupportedAlteration`.
 */
export const alterTable = (
  procedure: TableProcedure,
  context: AlterContext,
): Effect.Effect<TableOutcome, EncodeError> =>
  Effect.gen(function* () {
    const { after, before } = procedure;
    const beforeKey = tableKey(before.identity);
    const beforeSchema = context.beforeSchema(before.identity.schema!);
    const afterSchema = context.afterSchema(after.identity.schema!);
    const label = `${afterSchema}.${after.name}`;
    const table: TableIdentity = { name: after.name, schema: afterSchema };
    const reasons = new Set<string>();
    const afterName = columnNames(after);
    const renames = context.columnRenames(beforeKey);
    const rename = (key: string) => renames.get(key) ?? key;
    const renamedExpression = (value: SchemaValue) =>
      renameExpression(value, rename, before.identity.name, after.identity.name);
    const beforeRoles = columnRoles(before);
    const afterRoles = columnRoles(after);

    // Tables that keep a foreign key to this one: they block heavy changes and renames (fact 2).
    const referencing = [...context.beforeTables].filter(
      ([key, other]) =>
        !context.dropped.has(key) &&
        other.constraints.some(
          (item) =>
            item.kind === "ForeignKey" &&
            tableKey({
              name: item.properties["table"] as string,
              schema: item.properties["schema"] as string,
            }) === beforeKey,
        ),
    );

    // The physical constraint set, before entries renamed (ADR 0004 Decision 1).
    const renamedEntry = (item: Constraint): Constraint => {
      const { properties } = item;
      switch (item.kind) {
        case "Check":
          return {
            kind: "Check",
            properties: { expression: renamedExpression(properties["expression"] ?? null) },
          };
        case "ForeignKey": {
          const target = tableKey({
            name: properties["table"] as string,
            schema: properties["schema"] as string,
          });
          const targetRenames = context.columnRenames(target);
          return {
            kind: "ForeignKey",
            properties: {
              columns: strings(properties["columns"]).map(rename),
              referencedColumns: strings(properties["referencedColumns"]).map(
                (key) => targetRenames.get(key) ?? key,
              ),
              schema: properties["schema"] ?? null,
              table: context.tableRenames.get(target) ?? properties["table"] ?? null,
            },
          };
        }
        default:
          return {
            kind: item.kind,
            properties: { columns: strings(properties["columns"]).map(rename) },
          };
      }
    };
    const unmatched = before.constraints.map(renamedEntry);
    const added: Constraint[] = [];
    for (const item of after.constraints) {
      const index = unmatched.findIndex(
        (entry) => entry.kind === item.kind && schemaValueEqual(entry.properties, item.properties),
      );
      if (index >= 0) {
        unmatched.splice(index, 1);
      } else {
        added.push(item);
      }
    }
    const hadPrimaryKey = before.constraints.some((item) => item.kind === "PrimaryKey");
    for (const item of unmatched) {
      reasons.add(`it removes or changes a ${item.kind} constraint`);
    }
    for (const item of added) {
      if (item.kind === "Unique" || (item.kind === "PrimaryKey" && !hadPrimaryKey)) {
        continue;
      }
      reasons.add(`it adds a ${item.kind} constraint`);
    }

    // Column changes.
    const drops: { action: AlterAction; warning: MigrationWarning }[] = [];
    const renamesOut: AlterAction[] = [];
    const types: { action: AlterAction; warning: MigrationWarning }[] = [];
    const defaults: AlterAction[] = [];
    const notNulls: { action: AlterAction; warning?: MigrationWarning }[] = [];
    const adds: { action: AlterAction; position: number; warning?: MigrationWarning }[] = [];
    const warn = (
      code: MigrationWarning["code"],
      column: string,
      message: string,
    ): MigrationWarning => ({ code, column, message, table });
    const survivingAfter = new Set(
      before.columns
        .filter((column) =>
          procedure.changes.every(
            (change) => change._tag !== "ColumnRemoved" || change.column.key !== column.key,
          ),
        )
        .map((column) => rename(column.key)),
    );
    const lastSurvivor = after.columns.findLastIndex((column) => survivingAfter.has(column.key));
    const beforeOrder = before.columns
      .map((column) => rename(column.key))
      .filter((key) => survivingAfter.has(key));
    const afterOrder = after.columns
      .map((column) => column.key)
      .filter((key) => survivingAfter.has(key));
    if (!schemaValueEqual(beforeOrder, afterOrder)) {
      reasons.add("its column order changes");
    }

    const changed = (previous: DatabaseColumn, next: DatabaseColumn) =>
      Effect.gen(function* () {
        const name = next.name;
        if (!schemaValueEqual(previous.dataType, next.dataType)) {
          if (isNested(previous.dataType) || isNested(next.dataType)) {
            reasons.add(`column ${name} changes a nested or ENUM type`);
          } else if (
            beforeRoles.keyColumns.has(previous.key) ||
            beforeRoles.foreignKeyColumns.has(previous.key) ||
            beforeRoles.checked.has(previous.key) ||
            beforeRoles.generationReads.has(previous.key) ||
            constraintOf(previous, "Generated") !== undefined
          ) {
            reasons.add(
              `column ${name} changes type while a key, foreign key, CHECK or generation involves it`,
            );
          } else {
            const type = fromDataType(next.dataType);
            if (Result.isFailure(type)) {
              return yield* Effect.fail(type.failure);
            }
            types.push({
              action: { _tag: "SetDataType", column: name, type: type.success },
              warning: warn(
                "TypeConversion",
                name,
                `Changing column ${label}.${name} from ${yield* formatDataType(previous.dataType)} to ${yield* formatDataType(next.dataType)}: rows that do not convert fail the migration.`,
              ),
            });
          }
        }
        const generatedBefore = constraintOf(previous, "Generated");
        const generatedAfter = constraintOf(next, "Generated");
        if (
          (generatedBefore === undefined) !== (generatedAfter === undefined) ||
          (generatedBefore !== undefined &&
            !schemaValueEqual(
              renamedExpression(generatedBefore.properties["expression"] ?? null),
              generatedAfter!.properties["expression"] ?? null,
            ))
        ) {
          reasons.add(`column ${name} changes its generation`);
        }
        const defaultBefore = constraintOf(previous, "Default");
        const defaultAfter = constraintOf(next, "Default");
        if (defaultAfter === undefined) {
          if (defaultBefore !== undefined) {
            defaults.push({ _tag: "DropDefault", column: name });
          }
        } else if (
          defaultBefore === undefined ||
          !schemaValueEqual(defaultBefore.properties, defaultAfter.properties)
        ) {
          defaults.push({
            _tag: "SetDefault",
            column: name,
            value: defaultAfter.properties["expression"] as unknown as Expression,
          });
        }
        const notNullBefore = constraintOf(previous, "NotNull") !== undefined;
        const notNullAfter = constraintOf(next, "NotNull") !== undefined;
        if (notNullAfter && !notNullBefore) {
          notNulls.push({
            action: { _tag: "SetNotNull", column: name },
            warning: warn(
              "RowsMayFail",
              name,
              `Setting NOT NULL on ${label}.${name} fails the migration if a row holds NULL.`,
            ),
          });
        } else if (notNullBefore && !notNullAfter) {
          if (beforeRoles.primaryKey.has(previous.key)) {
            reasons.add(`column ${name} leaves the primary key`);
          } else {
            notNulls.push({ action: { _tag: "DropNotNull", column: name } });
          }
        }
      });

    let altersColumns = procedure._tag === "RenameTable";
    const indexChanges = { added: new Set<string>(), removed: new Set<string>() };
    for (const change of procedure.changes) {
      switch (change._tag) {
        case "ColumnAdded": {
          altersColumns = true;
          const { column, position } = change;
          if (position <= lastSurvivor) {
            reasons.add(`column ${column.name} is not added after every existing column`);
          }
          if (
            constraintOf(column, "Generated") !== undefined ||
            afterRoles.generationReads.has(column.key)
          ) {
            reasons.add(`column ${column.name} is generated or read by a generation`);
          }
          if (
            afterRoles.primaryKey.has(column.key) ||
            afterRoles.foreignKeyColumns.has(column.key) ||
            afterRoles.checked.has(column.key)
          ) {
            reasons.add(`column ${column.name} is added in a primary key, foreign key or CHECK`);
          }
          const type = fromDataType(column.dataType);
          if (Result.isFailure(type)) {
            return yield* Effect.fail(type.failure);
          }
          const notNull = constraintOf(column, "NotNull") !== undefined;
          const withDefault = constraintOf(column, "Default") !== undefined;
          adds.push({
            action: {
              _tag: "AddColumn",
              column: {
                _tag: "ColumnDefinition",
                attributes: yield* columnAttributes(
                  column.constraints.filter((item) => item.kind !== "Generated"),
                  false,
                ),
                name: column.name,
                type: type.success,
              },
            },
            position,
            ...(notNull && !withDefault
              ? {
                  warning: warn(
                    "RowsMayFail",
                    column.name,
                    `Adding column ${label}.${column.name} NOT NULL without a default fails the migration if the table has rows.`,
                  ),
                }
              : {}),
          });
          break;
        }
        case "ColumnRemoved": {
          altersColumns = true;
          const { column, position } = change;
          if (
            beforeRoles.keyColumns.has(column.key) ||
            beforeRoles.foreignKeyColumns.has(column.key) ||
            beforeRoles.checked.has(column.key) ||
            beforeRoles.generationReads.has(column.key)
          ) {
            reasons.add(
              `column ${column.name} is removed while a key, foreign key, CHECK or generation involves it`,
            );
          }
          const later = new Set(before.columns.slice(position + 1).map((item) => item.key));
          if ([...beforeRoles.keyColumns].some((key) => later.has(key))) {
            reasons.add(`column ${column.name} is removed before a key column`);
          }
          drops.push({
            action: { _tag: "DropColumn", column: column.name },
            warning: warn(
              "ColumnDataLoss",
              column.name,
              `Dropping column ${label}.${column.name} removes its data.`,
            ),
          });
          break;
        }
        case "ColumnRenamed":
          altersColumns = true;
          if (
            beforeRoles.foreignKeyColumns.has(change.before.key) ||
            afterRoles.foreignKeyColumns.has(change.after.key)
          ) {
            reasons.add(`foreign-key column ${change.before.name} is renamed`);
          }
          renamesOut.push({
            _tag: "RenameColumn",
            column: change.before.name,
            target: change.after.name,
          });
          yield* changed(change.before, change.after);
          break;
        case "ColumnChanged":
          altersColumns = true;
          yield* changed(change.before, change.after);
          break;
        case "ColumnOrderChanged":
          altersColumns = true;
          reasons.add("its column order changes");
          break;
        case "IndexAdded":
          indexChanges.added.add(change.index.key);
          break;
        case "IndexRemoved":
          indexChanges.removed.add(change.index.key);
          break;
        case "IndexChanged":
          indexChanges.added.add(change.after.key);
          indexChanges.removed.add(change.before.key);
          break;
        default:
          // Constraints come from the physical set; options were refused earlier.
          break;
      }
    }

    // Keys from the physical set, after every column action.
    const keys: { action: AlterAction; warning: MigrationWarning }[] = [];
    for (const item of added) {
      if (item.kind !== "PrimaryKey" && item.kind !== "Unique") {
        continue;
      }
      const columns = columnList(strings(item.properties["columns"]), afterName);
      const keyword = item.kind === "PrimaryKey" ? "PRIMARY KEY" : "UNIQUE";
      keys.push({
        action: { _tag: item.kind === "PrimaryKey" ? "AddPrimaryKey" : "AddUnique", columns },
        warning: warn(
          "RowsMayFail",
          columns[0]!,
          `Adding ${keyword} (${columns.join(", ")}) to ${label} fails the migration if rows hold duplicates.`,
        ),
      });
    }
    keys.sort((left, right) =>
      left.action._tag === right.action._tag ? 0 : left.action._tag === "AddPrimaryKey" ? -1 : 1,
    );

    const ordered: readonly { action: AlterAction; warning?: MigrationWarning }[] = [
      ...drops,
      ...renamesOut.map((action) => ({ action })),
      ...types,
      ...defaults.map((action) => ({ action })),
      ...notNulls,
      ...adds.toSorted((left, right) => left.position - right.position),
      ...keys,
    ];
    const actions = ordered.map((item) => item.action);
    // An index blocks ADD COLUMN … NOT NULL too, so that form is heavy.
    const light = (action: AlterAction) =>
      action._tag === "AddColumn"
        ? action.column.attributes.every((item) => item._tag !== "NotNull")
        : action._tag === "SetDefault" || action._tag === "DropDefault";
    const renamed = procedure._tag === "RenameTable";
    const heavy = renamed || !actions.every(light);

    // An index dropped earlier in the same transaction still blocks ADD PRIMARY KEY and
    // ADD UNIQUE, though not the other actions, so a table with indexes takes keys by a rebuild.
    if (keys.length && (before.indexes ?? []).length) {
      reasons.add("it gets a key while it has an index");
    }
    if (renamed && before.constraints.some((item) => item.kind === "ForeignKey")) {
      reasons.add("it is renamed while it holds a foreign key");
    }
    if (heavy && referencing.length) {
      const names = referencing.map(([, other]) => other.name).join(", ");
      reasons.add(`a foreign key of ${names} references it`);
    }
    if (reasons.size) {
      return {
        _tag: "Refused",
        diagnostic: {
          code: "UnsupportedAlteration",
          message: `Table ${label} cannot be altered in place (${[...reasons].join(", ")}): rebuilding a DuckDB table and changing nested types are not supported yet; drop the table and create it again`,
          table: { name: after.identity.name, schema: after.identity.schema! },
        },
      };
    }

    // Indexes: a heavy change drops and restores every index of the table (fact 2).
    const dropIndexes = (before.indexes ?? [])
      .filter((index) => heavy || indexChanges.removed.has(index.key))
      .map((index) => ({ name: index.name, schema: beforeSchema }));
    const createIndexes = (yield* indexSyntax(after, afterSchema, afterName)).filter(
      (index) => heavy || indexChanges.added.has(foldKey(index.name)),
    );

    return {
      _tag: "InPlace",
      actions,
      altersColumns,
      createIndexes,
      dropIndexes,
      ...(renamed
        ? {
            rename: {
              table: { name: before.name, schema: beforeSchema },
              target: after.name,
            },
          }
        : {}),
      table,
      warnings: ordered.flatMap((item) => (item.warning === undefined ? [] : [item.warning])),
    };
  });
