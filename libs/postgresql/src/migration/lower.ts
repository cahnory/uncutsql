import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type {
  Constraint,
  DatabaseMigration,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  MigrationProcedure,
  SchemaDiffError,
  TableIdentity,
} from "@uncutsql/core";

import { fromDatabaseSchema } from "../database.ts";
import { tableConstraintSyntax } from "../model/constraints.ts";
import { defaultNamespace, predefinedNamespaces, predefinedOption } from "../model/identity.ts";
import { indexSyntax } from "../model/indexes.ts";
import { tableSyntax } from "../model/tables.ts";
import { viewSyntax } from "../model/views.ts";
import { physicalConstraints } from "./canonical.ts";
import {
  checkName,
  derivedNameCollisions,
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
 * Lowering of ADR 0004 Decisions 1 and 2, slice DIA-05-3: namespaces, whole tables (with their
 * indexes and deferred foreign keys), index changes of surviving tables and views. Other table
 * alterations and renames fail with the temporary `UnsupportedAlteration` until DIA-05-4 and
 * DIA-05-5. Drop guards (`LockTable`, `CheckEmpty`) are lowered by DIA-05-5.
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
      return [
        {
          code: "UnsupportedAlteration",
          message: `Renaming table ${label(procedure.before.identity)} to ${procedure.after.name} is not supported by PostgreSQL lowering yet; keep the table name`,
          table: qualified(procedure.before.identity),
        },
      ];
    case "AlterTable": {
      const table = qualified(procedure.after.identity);
      return procedure.changes.flatMap((change): MigrationDiagnostic[] => {
        switch (change._tag) {
          case "IndexAdded":
          case "IndexRemoved":
          case "IndexChanged":
            return [];
          case "TableOptionsChanged":
            return [
              {
                code: "UnsupportedTableOption",
                message: `Table ${label(table)} changes options, which a PostgreSQL model does not have; remove the option`,
                table,
              },
            ];
          default: {
            const column =
              change._tag === "ColumnAdded" || change._tag === "ColumnRemoved"
                ? change.column.name
                : change._tag === "ColumnChanged" || change._tag === "ColumnRenamed"
                  ? change.before.name
                  : undefined;
            return [
              {
                code: "UnsupportedAlteration",
                ...(column === undefined ? {} : { column }),
                message: `${change._tag} on table ${label(table)} is not supported by PostgreSQL lowering yet; keep the table definition unchanged`,
                table,
              },
            ];
          }
        }
      });
    }
    default:
      return [];
  }
};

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

    // Graph diagnostics on the after model.
    const diagnostics: MigrationDiagnostic[] = [];
    for (const table of after.tables) {
      for (const { column, target } of foreignKeyTargets(table)) {
        if (droppedKeys.has(resolvedTableKey(target))) {
          diagnostics.push({
            code: "RetainedForeignKey",
            ...(column === undefined ? {} : { column }),
            message: `A foreign key of ${label(table.identity)} still references ${label(target)}, which is scheduled for removal; update REFERENCES in the desired schema, then refresh decisions with --merge-decisions`,
            table: qualified(table.identity),
          });
        }
      }
    }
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
      if (created.has(resolvedTableKey(collision.table))) {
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
        if (droppedKeys.has(target)) {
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
    const warnings: MigrationWarning[] = [];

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
    // Phase 4: drop removed and changed indexes of surviving tables.
    const indexCreates: MigrationOperation[] = [];
    for (const procedure of procedures) {
      if (procedure._tag !== "AlterTable") {
        continue;
      }
      const table = qualified(procedure.after.identity);
      for (const change of procedure.changes) {
        if (change._tag === "IndexRemoved" || change._tag === "IndexChanged") {
          const index = change._tag === "IndexRemoved" ? change.index : change.before;
          operations.push({ _tag: "DropIndex", index: { name: index.name, schema: table.schema } });
        }
        if (change._tag === "IndexAdded" || change._tag === "IndexChanged") {
          const index = change._tag === "IndexAdded" ? change.index : change.after;
          indexCreates.push({
            _tag: "CreateIndex",
            definition: yield* indexSyntax(index, table.schema!, table.name),
          });
        }
      }
    }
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
