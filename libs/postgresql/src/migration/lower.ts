import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseMigration,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  MigrationProcedure,
  SchemaDiffError,
  SchemaValue,
  TableAlteration,
  TableIdentity,
} from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { fromDatabaseSchema } from "../database.ts";
import { collateKind, tableConstraintSyntax } from "../model/constraints.ts";
import { fromDataType } from "../model/data-type.ts";
import type { DataType } from "../model/data-type.ts";
import { defaultNamespace, predefinedNamespaces, predefinedOption } from "../model/identity.ts";
import { indexSyntax } from "../model/indexes.ts";
import { columnSyntax, tableSyntax } from "../model/tables.ts";
import { viewSyntax } from "../model/views.ts";
import { applyRenames, physicalConstraints, sameIndexDefinition } from "./canonical.ts";
import { castable, lossless } from "./casts.ts";
import {
  checkName,
  derivedNameCollisions,
  expressionColumns,
  notNullName,
  primaryKeyColumns,
  primaryKeyName,
  resolvedTableKey,
  tableConstraintNames,
  uniqueName,
} from "./names.ts";
import { MigrationPlanError } from "./plan.ts";
import type {
  MigrationDiagnostic,
  MigrationOperation,
  MigrationPlan,
  MigrationWarning,
} from "./plan.ts";

/*
 * Lowering of ADR 0004 Decisions 1 and 2, slices DIA-05-3 and DIA-05-4: namespaces, whole tables
 * (with their indexes and deferred foreign keys), table renames, column additions, removals,
 * renames, type, collation, NOT NULL and default changes, index changes of surviving tables and
 * views. Constraint-set, identity and generation changes fail with the temporary
 * `UnsupportedAlteration` until DIA-05-5. Drop guards (`LockTable`, `CheckEmpty`) are lowered by
 * DIA-05-5.
 */

/** Names reserved for the history table and the drop guard (Decisions 4 and 5). */
const reservedPrefix = "__uncutsql_";

const schemaOf = (identity: TableIdentity): string => identity.schema ?? defaultNamespace;

const qualified = (
  identity: TableIdentity,
): { readonly name: string; readonly schema: string } => ({
  name: identity.name,
  schema: schemaOf(identity),
});

const label = (identity: TableIdentity): string => `${schemaOf(identity)}.${identity.name}`;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The relations a view reads: every FROM table reference, always schema-qualified in a model. */
export const viewReferences = (view: DatabaseView): readonly TableIdentity[] => {
  const found = new Map<string, TableIdentity>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (isRecord(node)) {
      if (node["_tag"] === "TableReference" && typeof node["table"] === "string") {
        const identity = {
          name: node["table"],
          schema: typeof node["schema"] === "string" ? node["schema"] : defaultNamespace,
        };
        found.set(resolvedTableKey(identity), identity);
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(view.query);
  return [...found.values()];
};

/** The tables a table's foreign keys reference, with the referencing column if column-level. */
const foreignKeyTargets = (
  table: DatabaseTable,
): readonly { readonly column?: string; readonly target: TableIdentity }[] => {
  const target = (item: Constraint) => ({
    name: String(item.properties["table"]),
    schema: String(item.properties["schema"]),
  });
  return [
    ...(table.columns ?? []).flatMap((column) =>
      (column.constraints ?? [])
        .filter((item) => item.kind === "References")
        .map((item) => ({ column: column.name, target: target(item) })),
    ),
    ...(table.constraints ?? [])
      .filter((item) => item.kind === "ForeignKey")
      .map((item) => ({ target: target(item) })),
  ];
};

/** Whether a namespace has a catalog or an option other than `postgresql:predefined`. */
const unsupportedNamespace = (namespace: DatabaseNamespace): boolean =>
  namespace.identity.catalog !== undefined ||
  Object.entries(namespace.options ?? {}).some(
    ([key, value]) => key !== predefinedOption || value !== true,
  );

const isPredefined = (namespace: DatabaseNamespace): boolean =>
  predefinedNamespaces.includes(namespace.name) || namespace.options?.[predefinedOption] === true;

const withName = (item: Constraint, derive: () => string): Constraint =>
  typeof item.properties["name"] === "string"
    ? item
    : { kind: item.kind, properties: { ...item.properties, name: derive() } };

/**
 * A table model with every constraint named explicitly (derived names for unnamed ones),
 * the NOT NULL implied by a primary key or an identity column declared with its derived name,
 * and no foreign key: those are added once every table exists (Decision 2, phase 11).
 */
const namedTable = (table: DatabaseTable): DatabaseTable => {
  const name = table.name;
  const keyColumns = new Set(primaryKeyColumns(table) ?? []);
  const notNullNames = new Map(
    tableConstraintNames(table)
      .filter((item) => item.kind === "NotNull")
      .map((item) => [item.column!, item.name]),
  );
  return {
    ...table,
    columns: table.columns.map((column) => {
      const notNull = notNullNames.get(column.name) ?? notNullName(name, column.name);
      const constraints = column.constraints
        .filter((item) => item.kind !== "References")
        .map((item) => {
          switch (item.kind) {
            case "Check":
              return withName(item, () => checkName(name, item.properties["expression"]));
            case "PrimaryKey":
              return withName(item, () => primaryKeyName(name));
            case "Unique":
              return withName(item, () => uniqueName(name, [column.name]));
            case "NotNull":
              return withName(item, () => notNull);
            default:
              return item;
          }
        });
      const implied =
        !constraints.some((item) => item.kind === "NotNull") &&
        (keyColumns.has(column.name) || constraints.some((item) => item.kind === "Identity"));
      return {
        ...column,
        constraints: implied
          ? [
              ...constraints.filter((item) => item.kind !== "Null"),
              { kind: "NotNull", properties: { name: notNull } },
            ]
          : constraints,
      };
    }),
    constraints: table.constraints
      .filter((item) => item.kind !== "ForeignKey")
      .map((item) => {
        const columns = Array.isArray(item.properties["columns"])
          ? item.properties["columns"].filter(
              (column): column is string => typeof column === "string",
            )
          : [];
        switch (item.kind) {
          case "Check":
            return withName(item, () => checkName(name, item.properties["expression"]));
          case "PrimaryKey":
            return withName(item, () => primaryKeyName(name));
          case "Unique":
            return withName(item, () => uniqueName(name, columns));
          default:
            return item;
        }
      }),
  };
};

/** The reserved-name diagnostics of a model: relations, constraints and namespaces. */
const reservedNames = (model: DatabaseSchema): readonly MigrationDiagnostic[] => {
  const diagnostics: MigrationDiagnostic[] = [];
  const reserved = (name: string) => name.startsWith(reservedPrefix);
  const report = (table: TableIdentity, kind: string, name: string) =>
    diagnostics.push({
      code: "ReservedName",
      message: `${kind} ${JSON.stringify(name)} starts with ${reservedPrefix}, which uncutsql reserves for its history table and drop guard; rename the object`,
      table,
    });
  for (const namespace of model.namespaces ?? []) {
    if (reserved(namespace.name)) {
      report({ name: namespace.name }, "Schema", namespace.name);
    }
  }
  for (const table of model.tables) {
    const identity = qualified(table.identity);
    if (reserved(table.name)) {
      report(identity, "Table", table.name);
    }
    for (const index of table.indexes ?? []) {
      if (reserved(index.name)) {
        report(identity, "Index", index.name);
      }
    }
    for (const item of tableConstraintNames(table)) {
      if (!item.derived && reserved(item.name)) {
        report(identity, "Constraint", item.name);
      }
    }
  }
  for (const view of model.views ?? []) {
    if (reserved(view.name)) {
      report(qualified(view.identity), "View", view.name);
    }
  }
  return diagnostics;
};

/** The diagnostics of procedures this slice cannot lower. */
const procedureDiagnostics = (procedure: MigrationProcedure): readonly MigrationDiagnostic[] => {
  switch (procedure._tag) {
    case "CreateNamespace":
    case "DropNamespace": {
      const namespace = procedure.namespace;
      const table = { name: namespace.name };
      if (unsupportedNamespace(namespace)) {
        return [
          {
            code: "UnsupportedNamespace",
            message: `Namespace ${namespace.name} has a catalog or an option other than ${predefinedOption}; remove it (PostgreSQL has one catalog per connection)`,
            table,
          },
        ];
      }
      return procedure._tag === "DropNamespace" && isPredefined(namespace)
        ? [
            {
              code: "PredefinedNamespace",
              message: `Namespace ${namespace.name} exists in every PostgreSQL database and cannot be dropped; keep ${namespace.name} in the schema`,
              table,
            },
          ]
        : [];
    }
    case "AlterNamespace":
      return [
        {
          code: "UnsupportedNamespaceChange",
          message: `Namespace ${procedure.before.name} changes options, which PostgreSQL cannot alter; drop and recreate the namespace`,
          table: { name: procedure.before.name },
        },
      ];
    case "CreateTrigger":
    case "DropTrigger":
    case "ReplaceTrigger": {
      const trigger = "trigger" in procedure ? procedure.trigger : procedure.after;
      return [
        {
          code: "UnsupportedTrigger",
          message: `Trigger ${label(trigger.identity)} cannot be migrated: triggers are outside the PostgreSQL subset; remove the trigger`,
          table: qualified(trigger.identity),
        },
      ];
    }
    case "CreateTable":
      return Object.keys(procedure.table.options ?? {}).length
        ? [
            {
              code: "UnsupportedTableOption",
              message: `Table ${label(procedure.table.identity)} has options, which a PostgreSQL model does not have; remove the option`,
              table: qualified(procedure.table.identity),
            },
          ]
        : [];
    case "RenameTable":
    case "AlterTable": {
      const table = qualified(procedure.after.identity);
      return procedure.changes.flatMap((change): MigrationDiagnostic[] => {
        switch (change._tag) {
          case "TableOptionsChanged":
            return [
              {
                code: "UnsupportedTableOption",
                message: `Table ${label(table)} changes options, which a PostgreSQL model does not have; remove the option`,
                table,
              },
            ];
          case "ColumnOrderChanged":
            return [
              {
                code: "UnsupportedColumnOrder",
                message: `Table ${label(table)} reorders its columns, which PostgreSQL cannot do; keep the existing order`,
                table,
              },
            ];
          default:
            return [];
        }
      });
    }
    default:
      return [];
  }
};

// ---------------------------------------------------------------------------
// Surviving tables (ADR 0004 Decision 1, `RenameTable` and `AlterTable`).

const stringList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const findKind = (column: DatabaseColumn, kind: string): Constraint | undefined =>
  (column.constraints ?? []).find((item) => item.kind === kind);

/** The collation of a column, `undefined` for the type's default. */
const collationOf = (column: DatabaseColumn): string | undefined => {
  const collation = findKind(column, collateKind)?.properties["collation"];
  return typeof collation === "string" && collation !== "default" ? collation : undefined;
};

/** Whether a column is NOT NULL: declared, or implied by a primary key or an identity. */
const notNullOf = (column: DatabaseColumn, keyColumns: ReadonlySet<string>): boolean =>
  findKind(column, "NotNull") !== undefined ||
  findKind(column, "Identity") !== undefined ||
  keyColumns.has(column.name);

/** A column property without its name, which PostgreSQL does not store. */
const unnamed = (item: Constraint | undefined): SchemaValue => {
  if (item === undefined) {
    return null;
  }
  const { name: _name, ...properties } = item.properties;
  return properties;
};

const same = (left: Constraint, right: Constraint): boolean =>
  schemaValueEqual(left as unknown as SchemaValue, right as unknown as SchemaValue);

/** The columns of the table a physical constraint uses. */
const constraintColumns = (item: Constraint): readonly string[] =>
  item.kind === "Check"
    ? expressionColumns(item.properties["expression"])
    : stringList(item.properties["columns"]);

const typeLabel = (type: DataType): string =>
  `${type.name}${type.modifiers === undefined ? "" : `(${type.modifiers.join(", ")})`}${"[]".repeat(type.dimensions ?? 0)}`;

/** A surviving table: its before, renamed-before and after models, and its alterations. */
interface SurvivingTable {
  readonly after: DatabaseTable;
  readonly before: DatabaseTable;
  readonly changes: readonly TableAlteration[];
  readonly renamed: DatabaseTable;
}

/**
 * Lowers caller-approved logical procedures to a physical plan in the execution order of
 * ADR 0004 Decision 2. Unsupported changes fail with `MigrationPlanError` before any SQL is
 * written; model values the subset cannot write fail as `fromDatabaseSchema` refuses them.
 */
export const lowerMigration = (
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<MigrationPlan, EncodeError | MigrationPlanError | SchemaDiffError> =>
  Effect.gen(function* () {
    const fail = (diagnostics: readonly MigrationDiagnostic[]) =>
      Effect.fail(new MigrationPlanError({ diagnostics }));
    const procedures = migration.procedures;
    const early = [...procedures.flatMap(procedureDiagnostics), ...reservedNames(after)];
    if (early.length) {
      return yield* fail(early);
    }
    // Lowering refuses exactly what materialization refuses.
    yield* fromDatabaseSchema(before);
    yield* fromDatabaseSchema(after);

    const declared = new Set((after.namespaces ?? []).map((namespace) => namespace.name));
    const afterTables = new Map(
      after.tables.map((table) => [resolvedTableKey(table.identity), table]),
    );
    const beforeViews = new Map(
      (before.views ?? []).map((view) => [resolvedTableKey(view.identity), view]),
    );
    const afterViews = new Map(
      (after.views ?? []).map((view) => [resolvedTableKey(view.identity), view]),
    );
    const created = new Set<string>();
    const dropped: TableIdentity[] = [];
    for (const procedure of procedures) {
      if (procedure._tag === "CreateTable") {
        created.add(resolvedTableKey(procedure.table.identity));
      } else if (procedure._tag === "DropTable") {
        dropped.push(qualified(procedure.table.identity));
      }
    }
    const droppedKeys = new Set(dropped.map(resolvedTableKey));

    // Renames, and the before model as it is once they are applied (phase 8).
    const tableRenames = new Map<string, string>();
    const columnRenames = new Map<string, Map<string, string>>();
    const procedureByAfter = new Map<
      string,
      MigrationProcedure & { readonly before: DatabaseTable }
    >();
    for (const procedure of procedures) {
      if (procedure._tag !== "AlterTable" && procedure._tag !== "RenameTable") {
        continue;
      }
      const key = resolvedTableKey(procedure.before.identity);
      procedureByAfter.set(resolvedTableKey(procedure.after.identity), procedure);
      if (procedure._tag === "RenameTable") {
        tableRenames.set(key, procedure.after.name);
      }
      for (const change of procedure.changes) {
        if (change._tag === "ColumnRenamed") {
          const columns = columnRenames.get(key) ?? new Map<string, string>();
          columns.set(change.before.name, change.after.name);
          columnRenames.set(key, columns);
        }
      }
    }
    const renamedAway = new Set(tableRenames.keys());
    const renamedBefore = applyRenames(before, { columns: columnRenames, tables: tableRenames });
    const beforeIndex = new Map(
      before.tables.map((table, index) => [resolvedTableKey(table.identity), index]),
    );
    const surviving: SurvivingTable[] = after.tables.flatMap((table) => {
      const key = resolvedTableKey(table.identity);
      if (created.has(key)) {
        return [];
      }
      const procedure = procedureByAfter.get(key);
      const index = beforeIndex.get(
        procedure === undefined ? key : resolvedTableKey(procedure.before.identity),
      );
      if (index === undefined) {
        return [];
      }
      return [
        {
          after: table,
          before: before.tables[index]!,
          changes: procedure !== undefined && "changes" in procedure ? procedure.changes : [],
          renamed: renamedBefore.tables[index]!,
        },
      ];
    });

    // Foreign keys to a dropped or renamed table fail first: they cannot be resolved.
    const retained: MigrationDiagnostic[] = [];
    for (const table of after.tables) {
      for (const { column, target } of foreignKeyTargets(table)) {
        const key = resolvedTableKey(target);
        if (droppedKeys.has(key) || (renamedAway.has(key) && !afterTables.has(key))) {
          retained.push({
            code: "RetainedForeignKey",
            ...(column === undefined ? {} : { column }),
            message: `A foreign key of ${label(table.identity)} still references ${label(target)}, which is scheduled for removal or renamed; update REFERENCES in the desired schema, then refresh decisions with --merge-decisions`,
            table: qualified(table.identity),
          });
        }
      }
    }
    if (retained.length) {
      return yield* fail(retained);
    }

    // Surviving tables: diagnostics and the operations of phases 4 to 6, 8, 9, 11 and 12.
    const diagnostics: MigrationDiagnostic[] = [];
    const warnings: MigrationWarning[] = [];
    const indexDrops: MigrationOperation[] = [];
    const foreignKeyDrops: MigrationOperation[] = [];
    const constraintDrops: MigrationOperation[] = [];
    const tableRenameOps: MigrationOperation[] = [];
    const columnRenameOps: MigrationOperation[] = [];
    const constraintRenames: { readonly key: string; readonly operation: MigrationOperation }[] =
      [];
    const columnWork: MigrationOperation[] = [];
    const foreignKeyAdds: MigrationOperation[] = [];
    const indexCreates: MigrationOperation[] = [];
    /** Before keys of tables whose readers join the phase-3 view closure. */
    const viewSeeds = new Set<string>();
    /** After keys of tables whose derived names are checked for collisions. */
    const touched = new Set<string>(created);
    /** After key → after names of the columns `ALTER COLUMN TYPE` rewrites. */
    const retyped = new Map<string, Set<string>>();
    const keptForeignKeys: {
      readonly item: Constraint;
      readonly name: string;
      readonly old: TableIdentity;
      readonly table: TableIdentity;
    }[] = [];
    for (const { after: afterTable, before: beforeTable, changes, renamed } of surviving) {
      const oldId = qualified(beforeTable.identity);
      const newId = qualified(afterTable.identity);
      const oldKey = resolvedTableKey(oldId);
      const newKey = resolvedTableKey(newId);
      const on = (
        table: TableIdentity,
        action: Extract<MigrationOperation, { _tag: "AlterTable" }>["action"],
      ): MigrationOperation => ({ _tag: "AlterTable", action, table });
      const report = (code: MigrationDiagnostic["code"], message: string, column?: string) =>
        diagnostics.push({
          code,
          ...(column === undefined ? {} : { column }),
          message,
          table: newId,
        });
      const addedNames = new Set(
        changes.flatMap((change) => (change._tag === "ColumnAdded" ? [change.column.name] : [])),
      );
      const removed = changes.flatMap((change) =>
        change._tag === "ColumnRemoved" ? [change.column] : [],
      );
      const removedNames = new Set(removed.map((column) => column.name));
      const added = afterTable.columns.filter((column) => addedNames.has(column.name));
      const renamedByName = new Map(
        renamed.columns.map((column, index) => [
          column.name,
          { before: beforeTable.columns[index]!, renamed: column },
        ]),
      );
      const pairs = afterTable.columns.flatMap((column) => {
        const found = addedNames.has(column.name) ? undefined : renamedByName.get(column.name);
        return found === undefined ? [] : [{ ...found, after: column }];
      });

      // Phase 8: the table, then its columns.
      if (oldId.name !== newId.name) {
        tableRenameOps.push({ _tag: "RenameTable", table: oldId, target: newId.name });
        touched.add(newKey);
        viewSeeds.add(oldKey);
      }
      for (const change of changes) {
        if (change._tag === "ColumnRenamed") {
          columnRenameOps.push(
            on(newId, {
              _tag: "RenameColumn",
              column: change.before.name,
              target: change.after.name,
            }),
          );
          touched.add(newKey);
          viewSeeds.add(oldKey);
        }
      }
      if (added.length) {
        touched.add(newKey);
      }
      if (removed.length) {
        viewSeeds.add(oldKey);
      }

      // Column positions: PostgreSQL appends columns and never reorders them.
      const lastExisting = afterTable.columns.findLastIndex(
        (column) => !addedNames.has(column.name),
      );
      for (const [position, column] of afterTable.columns.entries()) {
        if (addedNames.has(column.name) && position < lastExisting) {
          report(
            "UnsupportedColumnPosition",
            `PostgreSQL appends columns; declare ${column.name} after the last existing column of ${label(newId)}`,
            column.name,
          );
        }
      }
      const keptOrder = renamed.columns
        .filter((column) => !removedNames.has(column.name))
        .map((column) => column.name);
      const afterOrder = afterTable.columns
        .filter((column) => !addedNames.has(column.name))
        .map((column) => column.name);
      if (
        !changes.some((change) => change._tag === "ColumnOrderChanged") &&
        !schemaValueEqual(keptOrder, afterOrder)
      ) {
        report(
          "UnsupportedColumnOrder",
          `Table ${label(newId)} reorders its columns, which PostgreSQL cannot do; keep the existing order`,
        );
      }

      // Column properties: type and collation, NOT NULL, default.
      const beforeKeys = new Set(primaryKeyColumns(renamed) ?? []);
      const afterKeys = new Set(primaryKeyColumns(afterTable) ?? []);
      const beforeNames = tableConstraintNames(beforeTable);
      const renamedNames = tableConstraintNames(renamed);
      const afterNames = tableConstraintNames(afterTable);
      const resolvedNotNull = (
        names: readonly {
          readonly column?: string;
          readonly kind: string;
          readonly name: string;
        }[],
        column: string,
      ) => names.find((item) => item.kind === "NotNull" && item.column === column)?.name;
      const types: MigrationOperation[] = [];
      const nulls: MigrationOperation[] = [];
      const defaults: MigrationOperation[] = [];
      /** Renames of NOT NULL constraints, after the other constraints as `tableConstraintNames`. */
      const notNullRenames: typeof constraintRenames = [];
      /** Warnings of column alterations, after those of removed and added columns. */
      const alterationWarnings: MigrationWarning[] = [];
      for (const pair of pairs) {
        const name = pair.after.name;
        const beforeType = pair.renamed.dataType as DataType;
        const afterType = pair.after.dataType as DataType;
        const typeChanged = !schemaValueEqual(pair.renamed.dataType, pair.after.dataType);
        const collation = collationOf(pair.after);
        const collationChanged = collationOf(pair.renamed) !== collation;
        if (typeChanged && !castable(beforeType, afterType)) {
          const dimensions = [beforeType.dimensions ?? 0, afterType.dimensions ?? 0];
          report(
            "UnsupportedTypeChange",
            dimensions[0] === dimensions[1]
              ? `Column ${name} of ${label(newId)}: no assignment cast from ${typeLabel(beforeType)} to ${typeLabel(afterType)}; add a new column, copy the data outside uncutsql, then remove the old column`
              : `Column ${name} of ${label(newId)} changes its array dimension count from ${dimensions[0]} to ${dimensions[1]}; add a new column, copy the data outside uncutsql, then remove the old column`,
            name,
          );
        } else if (typeChanged || collationChanged) {
          const readers = renamed.columns.filter((column) => {
            const generated = findKind(column, "Generated");
            return (
              generated !== undefined &&
              expressionColumns(generated.properties["expression"]).includes(name)
            );
          });
          for (const reader of readers) {
            report(
              "GeneratedDependency",
              `Column ${name} of ${label(newId)} is read by generated column ${reader.name}, so PostgreSQL cannot change its type; change the generated column first, in a separate migration`,
              name,
            );
          }
          const type = fromDataType(pair.after.dataType);
          if (Result.isFailure(type)) {
            return yield* Effect.fail(
              new EncodeError({ message: `Column ${name}: ${type.failure.message}` }),
            );
          }
          const target = collation ?? (collationChanged && !typeChanged ? "default" : undefined);
          types.push(
            on(newId, {
              _tag: "AlterColumnType",
              column: name,
              ...(target === undefined ? {} : { collation: target }),
              type: type.success,
            }),
          );
          retyped.set(newKey, (retyped.get(newKey) ?? new Set()).add(name));
          viewSeeds.add(oldKey);
          if (typeChanged && !lossless(beforeType, afterType)) {
            alterationWarnings.push({
              code: "TypeConversion",
              column: name,
              message: `Changing ${label(newId)}.${name} from ${typeLabel(beforeType)} to ${typeLabel(afterType)} may round, truncate or reject existing values.`,
              table: newId,
            });
          }
        }
        for (const kind of ["Identity", "Generated"]) {
          if (
            !schemaValueEqual(
              unnamed(findKind(pair.renamed, kind)),
              unnamed(findKind(pair.after, kind)),
            )
          ) {
            report(
              "UnsupportedAlteration",
              `Column ${name} of ${label(newId)} changes its ${kind === "Identity" ? "identity" : "generation"}, which PostgreSQL lowering does not support yet; keep the column definition unchanged`,
              name,
            );
          }
        }
        const wasNotNull = notNullOf(pair.renamed, beforeKeys);
        const isNotNull = notNullOf(pair.after, afterKeys);
        const targetNotNull = resolvedNotNull(afterNames, name);
        if (!wasNotNull && isNotNull) {
          nulls.push(on(newId, { _tag: "SetNotNull", column: name }));
          const derived = notNullName(newId.name, name);
          if (targetNotNull !== undefined && targetNotNull !== derived) {
            nulls.push(
              on(newId, { _tag: "RenameConstraint", name: derived, target: targetNotNull }),
            );
          }
          alterationWarnings.push({
            code: "RowsMayFail",
            column: name,
            message: `Setting NOT NULL on ${label(newId)}.${name} fails if a row holds NULL.`,
            table: newId,
          });
        } else if (wasNotNull && !isNotNull) {
          nulls.push(on(newId, { _tag: "DropNotNull", column: name }));
        } else if (wasNotNull) {
          const current = resolvedNotNull(beforeNames, pair.before.name);
          if (current !== undefined && targetNotNull !== undefined && current !== targetNotNull) {
            notNullRenames.push({
              key: JSON.stringify([newKey, current]),
              operation: on(newId, {
                _tag: "RenameConstraint",
                name: current,
                target: targetNotNull,
              }),
            });
          }
        }
        const beforeDefault = findKind(pair.renamed, "Default");
        const afterDefault = findKind(pair.after, "Default");
        if (!schemaValueEqual(unnamed(beforeDefault), unnamed(afterDefault))) {
          defaults.push(
            afterDefault === undefined
              ? on(newId, { _tag: "DropDefault", column: name })
              : on(newId, {
                  _tag: "SetDefault",
                  column: name,
                  expression: afterDefault.properties["expression"] as unknown as Expression,
                }),
          );
        }
      }

      // The physical constraint set, modulo renames: constraints that use a removed column are
      // dropped first, and those of added columns come with them. Any other difference is a
      // constraint-set change.
      const beforeSet = yield* physicalConstraints(renamed, renamedBefore);
      const afterSet = yield* physicalConstraints(afterTable, after);
      const inline = added.length
        ? yield* physicalConstraints({ ...afterTable, columns: added, constraints: [] }, after)
        : [];
      const uses = (item: Constraint): boolean =>
        constraintColumns(item).some((column) => removedNames.has(column)) ||
        (item.kind === "ForeignKey" &&
          resolvedTableKey({
            name: String(item.properties["table"]),
            schema: String(item.properties["schema"]),
          }) === newKey &&
          stringList(item.properties["referencedColumns"]).some((column) =>
            removedNames.has(column),
          ));
      const droppedConstraints = beforeSet.filter(uses);
      const kept = beforeSet.filter((item) => !uses(item));
      const desired = afterSet.filter((item) => !inline.some((entry) => same(entry, item)));
      if (
        kept.length !== desired.length ||
        !desired.every((item) => kept.some((entry) => same(entry, item)))
      ) {
        report(
          "UnsupportedAlteration",
          `Table ${label(newId)} changes its UNIQUE, PRIMARY KEY, CHECK or FOREIGN KEY constraints, which PostgreSQL lowering does not support yet; keep the constraints unchanged`,
        );
      }
      const originals = new Map(
        renamedNames.flatMap((item, index) =>
          item.kind === "NotNull" ? [] : [[item.name, beforeNames[index]!.name] as const],
        ),
      );
      const originalName = (item: Constraint): string => {
        const name = String(item.properties["name"]);
        return originals.get(name) ?? name;
      };
      for (const item of droppedConstraints) {
        (item.kind === "ForeignKey" ? foreignKeyDrops : constraintDrops).push(
          on(oldId, { _tag: "DropConstraint", name: originalName(item) }),
        );
      }
      const droppedNames = new Set(
        droppedConstraints.map((item) => String(item.properties["name"])),
      );
      for (const [index, item] of renamedNames.entries()) {
        const current = beforeNames[index]!.name;
        if (item.kind !== "NotNull" && current !== item.name && !droppedNames.has(item.name)) {
          constraintRenames.push({
            key: JSON.stringify([newKey, item.name]),
            operation: on(newId, { _tag: "RenameConstraint", name: current, target: item.name }),
          });
        }
      }
      constraintRenames.push(...notNullRenames);
      for (const item of inline.filter((entry) => entry.kind === "ForeignKey")) {
        foreignKeyAdds.push(
          on(newId, { _tag: "AddConstraint", constraint: yield* tableConstraintSyntax(item) }),
        );
      }
      for (const item of desired.filter((entry) => entry.kind === "ForeignKey")) {
        keptForeignKeys.push({ item, name: originalName(item), old: oldId, table: newId });
      }

      // Phases 4 and 12: removed and changed indexes, unless equal modulo renames, and indexes
      // on a removed column.
      const droppedIndexes = new Set<string>();
      const dropIndex = (name: string) => {
        if (!droppedIndexes.has(name)) {
          droppedIndexes.add(name);
          indexDrops.push({ _tag: "DropIndex", index: { name, schema: oldId.schema } });
        }
      };
      for (const change of changes) {
        if (change._tag === "IndexChanged") {
          const current = (renamed.indexes ?? []).find(
            (index) => index.name === change.before.name,
          );
          if (current !== undefined && sameIndexDefinition(current, change.after)) {
            continue;
          }
        }
        if (change._tag === "IndexRemoved" || change._tag === "IndexChanged") {
          dropIndex(change._tag === "IndexRemoved" ? change.index.name : change.before.name);
        }
        if (change._tag === "IndexAdded" || change._tag === "IndexChanged") {
          const index = change._tag === "IndexAdded" ? change.index : change.after;
          indexCreates.push({
            _tag: "CreateIndex",
            definition: yield* indexSyntax(index, newId.schema!, newId.name),
          });
        }
      }
      for (const index of renamed.indexes ?? []) {
        if (
          expressionColumns([index.terms, index.where]).some((column) => removedNames.has(column))
        ) {
          dropIndex(index.name);
        }
      }

      // Phase 9: drop columns (generated ones first), add columns, then alter columns.
      for (const column of [
        ...removed.filter((item) => findKind(item, "Generated") !== undefined),
        ...removed.filter((item) => findKind(item, "Generated") === undefined),
      ]) {
        columnWork.push(on(newId, { _tag: "DropColumn", column: column.name }));
        warnings.push({
          code: "ColumnDataLoss",
          column: column.name,
          message: `Dropping column ${label(newId)}.${column.name} removes its data.`,
          table: newId,
        });
      }
      if (added.length) {
        const named = namedTable(afterTable);
        for (const column of added) {
          const definition = yield* columnSyntax(
            named.columns.find((item) => item.name === column.name)!,
          );
          columnWork.push(on(newId, { _tag: "AddColumn", column: definition }));
          if (
            notNullOf(column, afterKeys) &&
            ["Default", "Identity", "Generated"].every(
              (kind) => findKind(column, kind) === undefined,
            )
          ) {
            warnings.push({
              code: "RowsMayFail",
              column: column.name,
              message: `Adding NOT NULL column ${column.name} without a default to ${label(newId)} fails if the table has rows.`,
              table: newId,
            });
          }
        }
      }
      columnWork.push(...types, ...nulls, ...defaults);
      warnings.push(...alterationWarnings);
    }

    // Phases 5 and 11: foreign keys that use a retyped column on either side are dropped and
    // added again, and are not renamed in between.
    const redropped = new Set<string>();
    for (const { item, name, old, table } of keptForeignKeys) {
      const own = retyped.get(resolvedTableKey(table));
      const target = retyped.get(
        resolvedTableKey({
          name: String(item.properties["table"]),
          schema: String(item.properties["schema"]),
        }),
      );
      if (
        constraintColumns(item).some((column) => own?.has(column)) ||
        stringList(item.properties["referencedColumns"]).some((column) => target?.has(column))
      ) {
        foreignKeyDrops.push({
          _tag: "AlterTable",
          action: { _tag: "DropConstraint", name },
          table: old,
        });
        foreignKeyAdds.push({
          _tag: "AlterTable",
          action: { _tag: "AddConstraint", constraint: yield* tableConstraintSyntax(item) },
          table,
        });
        redropped.add(JSON.stringify([resolvedTableKey(table), String(item.properties["name"])]));
      }
    }
    const constraintRenameOps = constraintRenames
      .filter((item) => !redropped.has(item.key))
      .map((item) => item.operation);

    // Graph diagnostics on the after model.
    for (const view of afterViews.values()) {
      for (const reference of viewReferences(view)) {
        const key = resolvedTableKey(reference);
        if (!afterTables.has(key) && !afterViews.has(key)) {
          diagnostics.push({
            code: "ViewReferencesMissingRelation",
            message: `View ${label(view.identity)} reads ${label(reference)}, which the desired schema does not declare; update the view query`,
            table: qualified(view.identity),
          });
        }
      }
    }
    // Views of the after model, dependencies first; a cycle is a diagnostic.
    const afterOrder: string[] = [];
    {
      const state = new Map<string, "done" | "visiting">();
      const visit = (key: string, path: readonly string[]): void => {
        const current = state.get(key);
        if (current === "done") {
          return;
        }
        if (current === "visiting") {
          const view = afterViews.get(key)!;
          const cycle = [...path.slice(path.indexOf(key)), key].map((item) =>
            label(afterViews.get(item)!.identity),
          );
          diagnostics.push({
            code: "ViewCycle",
            message: `Views read each other in a cycle (${cycle.join(" → ")}); break the cycle`,
            table: qualified(view.identity),
          });
          return;
        }
        state.set(key, "visiting");
        for (const reference of viewReferences(afterViews.get(key)!)) {
          const next = resolvedTableKey(reference);
          if (afterViews.has(next)) {
            visit(next, [...path, key]);
          }
        }
        state.set(key, "done");
        afterOrder.push(key);
      };
      for (const key of afterViews.keys()) {
        visit(key, []);
      }
    }
    for (const collision of derivedNameCollisions(after)) {
      if (touched.has(resolvedTableKey(collision.table))) {
        diagnostics.push({
          code: "DerivedNameCollision",
          ...(collision.column === undefined ? {} : { column: collision.column }),
          message: `The derived constraint name ${collision.name} of ${label(collision.table)} is already used in schema ${schemaOf(collision.table)}; name the constraint explicitly with CONSTRAINT name`,
          table: collision.table,
        });
      }
    }
    if (diagnostics.length) {
      return yield* fail(diagnostics);
    }

    // Phase 3: affected views, dependents first.
    const affected = new Set<string>();
    for (const procedure of procedures) {
      if (procedure._tag === "DropView") {
        affected.add(resolvedTableKey(procedure.view.identity));
      } else if (procedure._tag === "ReplaceView") {
        affected.add(resolvedTableKey(procedure.before.identity));
      }
    }
    const readers = new Map<string, string[]>();
    for (const [key, view] of beforeViews) {
      for (const reference of viewReferences(view)) {
        const target = resolvedTableKey(reference);
        readers.set(target, [...(readers.get(target) ?? []), key]);
        if (droppedKeys.has(target) || viewSeeds.has(target)) {
          affected.add(key);
        }
      }
    }
    for (const key of affected) {
      const pending = [key];
      while (pending.length) {
        for (const reader of readers.get(pending.pop()!) ?? []) {
          if (!affected.has(reader)) {
            affected.add(reader);
            pending.push(reader);
          }
        }
      }
    }
    const viewDrops: string[] = [];
    {
      const done = new Set<string>();
      const visit = (key: string): void => {
        if (done.has(key)) {
          return;
        }
        done.add(key);
        for (const reader of readers.get(key) ?? []) {
          if (affected.has(reader)) {
            visit(reader);
          }
        }
        viewDrops.push(key);
      };
      for (const key of beforeViews.keys()) {
        if (affected.has(key)) {
          visit(key);
        }
      }
    }

    // Phase 12 views: created, replaced, and dropped in phase 3 but still desired.
    const viewCreates = new Set<string>([...affected].filter((key) => afterViews.has(key)));
    for (const procedure of procedures) {
      if (procedure._tag === "CreateView") {
        viewCreates.add(resolvedTableKey(procedure.view.identity));
      } else if (procedure._tag === "ReplaceView") {
        viewCreates.add(resolvedTableKey(procedure.after.identity));
      }
    }

    const operations: MigrationOperation[] = [];

    // Phase 2: create namespaces.
    for (const procedure of procedures) {
      if (procedure._tag === "CreateNamespace" && !isPredefined(procedure.namespace)) {
        operations.push({ _tag: "CreateSchema", name: procedure.namespace.name });
      }
    }
    // Phase 3: drop affected views.
    for (const key of viewDrops) {
      operations.push({ _tag: "DropView", view: qualified(beforeViews.get(key)!.identity) });
    }
    // Phases 4 to 6: drop indexes, then foreign keys, then other constraints of surviving tables.
    operations.push(...indexDrops, ...foreignKeyDrops, ...constraintDrops);
    // Phase 7: drop tables in one statement; self-references and cycles need no special case.
    if (dropped.length) {
      operations.push({ _tag: "DropTables", tables: dropped });
      for (const table of dropped) {
        warnings.push({
          code: "TableDataLoss",
          message: `Dropping table ${label(table)} removes all its data.`,
          table,
        });
      }
    }
    // Phase 8: renames of tables, then columns, then derived constraint names.
    operations.push(...tableRenameOps, ...columnRenameOps, ...constraintRenameOps);
    // Phase 9: column work on surviving tables, per table in model order.
    operations.push(...columnWork);
    // Phase 10: create tables in model order, without foreign keys.
    const createdTables = after.tables.filter((table) =>
      created.has(resolvedTableKey(table.identity)),
    );
    for (const table of createdTables) {
      operations.push({
        _tag: "CreateTable",
        definition: yield* tableSyntax(namedTable(table), declared),
      });
    }
    // Phase 11: every foreign key of the created tables, once all referenced keys exist.
    for (const table of createdTables) {
      const constraints = yield* physicalConstraints(table, after);
      for (const item of constraints.filter((entry) => entry.kind === "ForeignKey")) {
        operations.push({
          _tag: "AlterTable",
          action: { _tag: "AddConstraint", constraint: yield* tableConstraintSyntax(item) },
          table: qualified(table.identity),
        });
      }
    }
    // Phase 11, continued: foreign keys of added columns and those dropped for a retype.
    operations.push(...foreignKeyAdds);
    // Phase 12: indexes, then views with their dependencies first.
    for (const table of createdTables) {
      const identity = qualified(table.identity);
      for (const index of table.indexes ?? []) {
        operations.push({
          _tag: "CreateIndex",
          definition: yield* indexSyntax(index, identity.schema!, identity.name),
        });
      }
    }
    operations.push(...indexCreates);
    for (const key of afterOrder) {
      if (viewCreates.has(key)) {
        operations.push({
          _tag: "CreateView",
          definition: yield* viewSyntax(afterViews.get(key)!, declared),
        });
      }
    }
    // Phase 13: drop namespaces after every object they contained.
    for (const procedure of procedures) {
      if (procedure._tag === "DropNamespace") {
        operations.push({ _tag: "DropSchema", name: procedure.namespace.name });
      }
    }
    return { operations, warnings };
  });
