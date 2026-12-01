import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type {
  DatabaseMigration,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  MigrationProcedure,
  SchemaDiffError,
  TableIdentity,
} from "@uncutsql/core";

import type { Query } from "../codecs/query/types.ts";
import { fromDatabaseSchema } from "../database.ts";
import { defaultNamespace, predefinedOption, reservedNamespaces } from "../model/identity.ts";
import { indexSyntax } from "../model/indexes.ts";
import { foldKey } from "../model/names.ts";
import { namespaceStatement } from "../model/namespaces.ts";
import { columnNames, tableSyntax } from "../model/tables.ts";
import {
  candidateIdentities,
  queryRelations,
  viewsInDependencyOrder,
  viewSyntax,
} from "../model/views.ts";
import { alterTable } from "./alter.ts";
import type { InPlaceAlteration } from "./alter.ts";
import { MigrationPlanError } from "./plan.ts";
import type {
  MigrationDiagnostic,
  MigrationDiagnosticCode,
  MigrationPlan,
  MigrationWarning,
  PlannedStatement,
} from "./plan.ts";

/*
 * Lowering of ADR 0014 Decisions 1 and 2: schemas, tables with their constraints inline and their
 * indexes, views with the affected-view closure, and in-place alterations (`alter.ts`). A table
 * that needs a rebuild, a nested type change and drop guards give the temporary
 * `UnsupportedAlteration` until slices 3 (nested types) and 4.
 */

/** Names reserved for the history table and the rebuild copies (Decision 1). */
export const reservedPrefix = "__uncutsql_";

const isReserved = (name: unknown): boolean =>
  typeof name === "string" && foldKey(name).startsWith(reservedPrefix);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The model identity of a relation, as diagnostics report it: folded keys. */
const identityOf = (identity: TableIdentity): TableIdentity => ({
  name: identity.name,
  schema: identity.schema ?? defaultNamespace,
});

/** The declared schema names of a model, by key. */
const namespaceNames = (model: DatabaseSchema): ReadonlyMap<string, string> =>
  new Map((model.namespaces ?? []).map((item) => [item.identity.name, item.name]));

/** `schema.name` in declared spellings, for messages. */
const labelOf = (names: ReadonlyMap<string, string>, identity: TableIdentity, name: string) => {
  const schema = identity.schema ?? defaultNamespace;
  return `${names.get(schema) ?? schema}.${name}`;
};

/** The identity a plan writes: declared spellings, which DuckDB resolves case-insensitively. */
const plannedIdentity = (
  names: ReadonlyMap<string, string>,
  identity: TableIdentity,
  name: string,
): TableIdentity => {
  const schema = identity.schema ?? defaultNamespace;
  return { name, schema: names.get(schema) ?? schema };
};

/** The tables a table's foreign keys reference, by `tableKey`, self-references included. */
const foreignKeyTargets = (table: DatabaseTable): readonly TableIdentity[] =>
  (Array.isArray(table.constraints) ? table.constraints : []).flatMap((item) =>
    isRecord(item) &&
    item.kind === "ForeignKey" &&
    isRecord(item.properties) &&
    typeof item.properties["table"] === "string" &&
    typeof item.properties["schema"] === "string"
      ? [{ name: item.properties["table"], schema: item.properties["schema"] }]
      : [],
  );

/** The relations a view reads, as written, or none for a malformed query. */
const viewRelations = (view: DatabaseView) => {
  try {
    return queryRelations(view.query as unknown as Query);
  } catch {
    return [];
  }
};

/**
 * The keys of the relations a view reads in a model whose relations are `exists`: each FROM
 * table in the view's schema, then in `main` (P12). An unresolved one is `undefined`.
 */
const resolvedReferences = (
  view: DatabaseView,
  exists: (key: string) => boolean,
): readonly { readonly key: string | undefined; readonly written: string }[] =>
  viewRelations(view).map((reference) => ({
    key: candidateIdentities(reference, view.identity.schema ?? defaultNamespace)
      .map(tableKey)
      .find(exists),
    written:
      reference.schema === undefined ? reference.table : `${reference.schema}.${reference.table}`,
  }));

/** Whether a namespace has a catalog, an unknown option, a misplaced mark or an internal name. */
const unsupportedNamespace = (namespace: DatabaseNamespace): boolean => {
  const key = namespace.identity.name;
  const options = Object.entries(namespace.options ?? {});
  return (
    namespace.identity.catalog !== undefined ||
    options.some(([option, value]) => option !== predefinedOption || value !== true) ||
    options.length > 0 !== (key === defaultNamespace) ||
    (key !== defaultNamespace && reservedNamespaces.includes(key))
  );
};

/** The diagnostics of one procedure that this slice refuses whatever the models. */
const procedureDiagnostics = (procedure: MigrationProcedure): readonly MigrationDiagnostic[] => {
  const diagnostic = (
    code: MigrationDiagnosticCode,
    table: TableIdentity,
    message: string,
  ): MigrationDiagnostic => ({ code, message, table });
  switch (procedure._tag) {
    case "CreateNamespace":
    case "DropNamespace": {
      const { namespace } = procedure;
      const table = { name: namespace.identity.name };
      if (unsupportedNamespace(namespace)) {
        return [
          diagnostic(
            "UnsupportedNamespace",
            table,
            `Schema ${namespace.name} has a catalog, an option other than ${predefinedOption} on ${defaultNamespace}, or the name of a DuckDB internal schema; remove it`,
          ),
        ];
      }
      return procedure._tag === "DropNamespace" && namespace.identity.name === defaultNamespace
        ? [
            diagnostic(
              "PredefinedNamespace",
              table,
              `Schema ${namespace.name} exists in every DuckDB database and cannot be dropped; keep ${defaultNamespace} in the schema`,
            ),
          ]
        : [];
    }
    case "AlterNamespace":
      return [
        diagnostic(
          "UnsupportedNamespaceChange",
          { name: procedure.before.identity.name },
          `Schema ${procedure.before.name} changes options, which DuckDB cannot alter; drop and recreate the schema`,
        ),
      ];
    case "CreateTrigger":
    case "DropTrigger":
    case "ReplaceTrigger": {
      const trigger = "trigger" in procedure ? procedure.trigger : procedure.after;
      return [
        diagnostic(
          "UnsupportedTrigger",
          identityOf(trigger.identity),
          `Trigger ${trigger.name} cannot be migrated: triggers are outside the DuckDB subset; remove the trigger`,
        ),
      ];
    }
    case "CreateTable":
      return Object.keys(procedure.table.options ?? {}).length
        ? [
            diagnostic(
              "UnsupportedTableOption",
              identityOf(procedure.table.identity),
              `Table ${procedure.table.name} has options, which a DuckDB model does not have; remove the option`,
            ),
          ]
        : [];
    case "AlterTable":
    case "RenameTable":
      return procedure.changes.some((change) => change._tag === "TableOptionsChanged")
        ? [
            diagnostic(
              "UnsupportedTableOption",
              identityOf(procedure.after.identity),
              `Table ${procedure.after.name} changes options, which a DuckDB model does not have; remove the option`,
            ),
          ]
        : [];
    default:
      return [];
  }
};

/** The reserved-name diagnostics of a model: schemas, tables, columns, indexes and views. */
const reservedNames = (model: DatabaseSchema): readonly MigrationDiagnostic[] => {
  const diagnostics: MigrationDiagnostic[] = [];
  const report = (table: TableIdentity, kind: string, name: string, column?: string) =>
    diagnostics.push({
      code: "ReservedName",
      ...(column === undefined ? {} : { column }),
      message: `${kind} ${JSON.stringify(name)} starts with ${reservedPrefix}, which uncutsql reserves for its history table and rebuild copies; rename the object`,
      table,
    });
  for (const namespace of model.namespaces ?? []) {
    if (isReserved(namespace.name)) {
      report({ name: namespace.identity.name }, "Schema", namespace.name);
    }
  }
  for (const table of model.tables) {
    const identity = identityOf(table.identity);
    if (isReserved(table.name)) {
      report(identity, "Table", table.name);
    }
    for (const column of table.columns ?? []) {
      if (isReserved(column.name)) {
        report(identity, "Column", column.name, column.name);
      }
    }
    for (const index of table.indexes ?? []) {
      if (isReserved(index.name)) {
        report(identity, "Index", index.name);
      }
    }
  }
  for (const view of model.views ?? []) {
    if (isReserved(view.name)) {
      report(identityOf(view.identity), "View", view.name);
    }
  }
  return diagnostics;
};

/** Drop guards wait for the rebuild slice, which also declares `supportsDropGuards`. */
const guardDiagnostics = (migration: DatabaseMigration): readonly MigrationDiagnostic[] =>
  (migration.dropGuards ?? []).map((guard) => ({
    code: "UnsupportedAlteration",
    ...(guard.column === undefined ? {} : { column: guard.column }),
    message: `A drop guard on ${guard.table.schema ?? defaultNamespace}.${guard.table.name}${guard.column === undefined ? "" : `.${guard.column}`} cannot be lowered: DuckDB drop guards are not supported yet; resolve the removal with drop instead of drop_if_empty`,
    table: identityOf(guard.table),
  }));

/**
 * Visits `keys` depth first, each after its `edges`, and returns them in that order. A key met
 * again while it is being visited closes a cycle, which `cycle` receives as the path from that key.
 */
const dependencyOrder = (
  keys: Iterable<string>,
  edges: (key: string) => Iterable<string>,
  cycle?: (path: readonly string[]) => void,
): readonly string[] => {
  const state = new Map<string, "done" | "visiting">();
  const ordered: string[] = [];
  const visit = (key: string, path: readonly string[]) => {
    const current = state.get(key);
    if (current === "done") {
      return;
    }
    if (current === "visiting") {
      cycle?.(path.slice(path.indexOf(key)));
      return;
    }
    state.set(key, "visiting");
    for (const next of edges(key)) {
      visit(next, [...path, key]);
    }
    state.set(key, "done");
    ordered.push(key);
  };
  for (const key of keys) {
    visit(key, []);
  }
  return ordered;
};

/**
 * The diagnostics of the after model's graphs: foreign keys to removed tables and their cycles,
 * views over missing relations and their cycles. `fromDatabaseSchema` would refuse these models
 * with a less precise `EncodeError`, so they run before it.
 */
const graphDiagnostics = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly MigrationDiagnostic[] => {
  const diagnostics: MigrationDiagnostic[] = [];
  const names = namespaceNames(after);
  const beforeTables = new Set(before.tables.map((table) => tableKey(identityOf(table.identity))));
  const tables = new Map(
    after.tables.map((table) => [tableKey(identityOf(table.identity)), table]),
  );
  const views = new Map(
    (after.views ?? []).map((view) => [tableKey(identityOf(view.identity)), view]),
  );
  for (const table of after.tables) {
    for (const target of foreignKeyTargets(table)) {
      const key = tableKey(target);
      if (!tables.has(key) && beforeTables.has(key)) {
        diagnostics.push({
          code: "RetainedForeignKey",
          message: `A foreign key of ${labelOf(names, table.identity, table.name)} still references ${target.schema}.${target.name}, which is dropped; update REFERENCES in the desired schema, then refresh decisions with --merge-decisions`,
          table: identityOf(table.identity),
        });
      }
    }
  }
  dependencyOrder(
    tables.keys(),
    (key) =>
      foreignKeyTargets(tables.get(key)!)
        .map(tableKey)
        .filter((target) => target !== key && tables.has(target)),
    (path) => {
      const cycle = [...path, path[0]!].map((key) => {
        const table = tables.get(key)!;
        return labelOf(names, table.identity, table.name);
      });
      diagnostics.push({
        code: "ForeignKeyCycle",
        message: `Tables reference each other in a cycle (${cycle.join(" → ")}), which DuckDB cannot create; remove one foreign key`,
        table: identityOf(tables.get(path[0]!)!.identity),
      });
    },
  );
  const exists = (key: string) => tables.has(key) || views.has(key);
  for (const view of views.values()) {
    for (const reference of resolvedReferences(view, exists)) {
      if (reference.key === undefined) {
        diagnostics.push({
          code: "ViewReferencesMissingRelation",
          message: `View ${labelOf(names, view.identity, view.name)} reads ${reference.written}, which the desired schema does not declare; update the view query`,
          table: identityOf(view.identity),
        });
      }
    }
  }
  dependencyOrder(
    views.keys(),
    (key) =>
      resolvedReferences(views.get(key)!, exists).flatMap((reference) =>
        reference.key !== undefined && views.has(reference.key) ? [reference.key] : [],
      ),
    (path) => {
      const cycle = [...path, path[0]!].map((key) => {
        const view = views.get(key)!;
        return labelOf(names, view.identity, view.name);
      });
      diagnostics.push({
        code: "ViewCycle",
        message: `Views read each other in a cycle (${cycle.join(" → ")}); break the cycle`,
        table: identityOf(views.get(path[0]!)!.identity),
      });
    },
  );
  return diagnostics;
};

/**
 * Lowers caller-approved logical procedures to a physical plan in the execution order of ADR 0014
 * Decision 2. Unsupported changes fail with `MigrationPlanError` before any SQL is written; model
 * values the subset cannot write fail as `fromDatabaseSchema` refuses them.
 */
export const lowerMigration = (
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<MigrationPlan, EncodeError | MigrationPlanError | SchemaDiffError> =>
  Effect.gen(function* () {
    const fail = (diagnostics: readonly MigrationDiagnostic[]) =>
      Effect.fail(new MigrationPlanError({ diagnostics }));
    const { procedures } = migration;
    const early = [
      ...procedures.flatMap(procedureDiagnostics),
      ...guardDiagnostics(migration),
      ...reservedNames(after),
    ];
    if (early.length) {
      return yield* fail(early);
    }
    // Lowering refuses exactly what materialization refuses.
    yield* fromDatabaseSchema(before);
    const graph = graphDiagnostics(before, after);
    if (graph.length) {
      return yield* fail(graph);
    }
    yield* fromDatabaseSchema(after);

    const beforeNames = namespaceNames(before);
    const afterNames = namespaceNames(after);
    const afterTables = new Map(after.tables.map((table) => [tableKey(table.identity), table]));
    const beforeTables = new Map(before.tables.map((table) => [tableKey(table.identity), table]));
    const beforeViews = new Map(
      (before.views ?? []).map((view) => [tableKey(view.identity), view]),
    );
    const afterViews = new Map((after.views ?? []).map((view) => [tableKey(view.identity), view]));
    const created = new Set<string>();
    const dropped = new Set<string>();
    for (const procedure of procedures) {
      if (procedure._tag === "CreateTable") {
        created.add(tableKey(procedure.table.identity));
      } else if (procedure._tag === "DropTable") {
        dropped.add(tableKey(procedure.table.identity));
      }
    }

    // Decision 1: in-place alterations, in after-model order.
    const tableRenames = new Map<string, string>();
    const columnRenames = new Map<string, Map<string, string>>();
    const altered: (MigrationProcedure & { readonly _tag: "AlterTable" | "RenameTable" })[] = [];
    for (const procedure of procedures) {
      if (procedure._tag === "AlterTable" || procedure._tag === "RenameTable") {
        const key = tableKey(procedure.before.identity);
        altered.push(procedure);
        if (procedure._tag === "RenameTable") {
          tableRenames.set(key, procedure.after.identity.name);
        }
        const renames = new Map<string, string>();
        for (const change of procedure.changes) {
          if (change._tag === "ColumnRenamed") {
            renames.set(change.before.key, change.after.key);
          }
        }
        columnRenames.set(key, renames);
      }
    }
    const afterOrder = [...afterTables.keys()];
    altered.sort(
      (left, right) =>
        afterOrder.indexOf(tableKey(left.after.identity)) -
        afterOrder.indexOf(tableKey(right.after.identity)),
    );
    const outcomes = yield* Effect.forEach(altered, (procedure) =>
      alterTable(procedure, {
        afterSchema: (key) => afterNames.get(key) ?? key,
        beforeSchema: (key) => beforeNames.get(key) ?? key,
        beforeTables,
        columnRenames: (key) => columnRenames.get(key) ?? new Map(),
        dropped,
        tableRenames,
      }),
    );
    const refused = outcomes.flatMap((item) => (item._tag === "Refused" ? [item.diagnostic] : []));
    if (refused.length) {
      return yield* fail(refused);
    }
    const alterations = outcomes.filter((item) => item._tag === "InPlace");

    const statements: PlannedStatement[] = [];
    const warnings: MigrationWarning[] = [];

    // Phase 2: create schemas; `main` is predefined and skipped.
    for (const procedure of procedures) {
      if (procedure._tag === "CreateNamespace") {
        for (const definition of yield* namespaceStatement(procedure.namespace)) {
          statements.push({ _tag: "CreateSchema", definition });
        }
      }
    }

    // Phase 3: drop affected views, dependents first. A view is affected when it is dropped or
    // replaced, or reads a dropped, renamed or column-altered relation, directly or through views.
    const beforeExists = (key: string) => beforeTables.has(key) || beforeViews.has(key);
    const readers = new Map<string, string[]>();
    for (const [key, view] of beforeViews) {
      for (const reference of resolvedReferences(view, beforeExists)) {
        if (reference.key !== undefined) {
          readers.set(reference.key, [...(readers.get(reference.key) ?? []), key]);
        }
      }
    }
    const affected = new Set<string>();
    const pending: string[] = [...dropped];
    altered.forEach((procedure, index) => {
      if ((outcomes[index] as InPlaceAlteration).altersColumns) {
        pending.push(tableKey(procedure.before.identity));
      }
    });
    for (const procedure of procedures) {
      if (procedure._tag === "DropView" || procedure._tag === "ReplaceView") {
        const key = tableKey(("view" in procedure ? procedure.view : procedure.before).identity);
        affected.add(key);
        pending.push(key);
      }
    }
    while (pending.length) {
      for (const reader of readers.get(pending.pop()!) ?? []) {
        if (!affected.has(reader)) {
          affected.add(reader);
          pending.push(reader);
        }
      }
    }
    // Readers come first: the order visits each view after the views that read it.
    const viewDrops = dependencyOrder(
      [...beforeViews.keys()].filter((key) => affected.has(key)),
      (key) => (readers.get(key) ?? []).filter((reader) => affected.has(reader)),
    );
    for (const key of viewDrops) {
      const view = beforeViews.get(key)!;
      statements.push({
        _tag: "DropView",
        view: plannedIdentity(beforeNames, view.identity, view.name),
      });
    }

    // Phase 4: drop removed and changed indexes, and every index of a table with a heavy change.
    for (const alteration of alterations) {
      for (const index of alteration.dropIndexes) {
        statements.push({ _tag: "DropIndex", ...index });
      }
    }

    // Phase 6: drop tables, one per statement, children before parents.
    const parentsFirst = (
      keys: readonly string[],
      tables: ReadonlyMap<string, DatabaseTable>,
    ): readonly string[] => {
      const members = new Set(keys);
      return dependencyOrder(keys, (key) =>
        foreignKeyTargets(tables.get(key)!)
          .map(tableKey)
          .filter((target) => target !== key && members.has(target)),
      );
    };
    const droppedInOrder = parentsFirst(
      [...beforeTables.keys()].filter((key) => dropped.has(key)),
      beforeTables,
    ).toReversed();
    for (const key of droppedInOrder) {
      const table = beforeTables.get(key)!;
      const identity = plannedIdentity(beforeNames, table.identity, table.name);
      statements.push({ _tag: "DropTable", table: identity });
      warnings.push({
        code: "TableDataLoss",
        message: `Dropping table ${identity.schema}.${identity.name} removes all its data.`,
        table: identity,
      });
    }

    // Phase 7: rename tables in place.
    for (const alteration of alterations) {
      if (alteration.rename !== undefined) {
        statements.push({ _tag: "RenameTable", ...alteration.rename });
      }
    }

    // Phase 8: alter tables in place, per table in model order, one action per statement.
    for (const alteration of alterations) {
      for (const action of alteration.actions) {
        statements.push({ _tag: "AlterTable", action, table: alteration.table });
      }
      warnings.push(...alteration.warnings);
    }

    // Phase 9: create tables in foreign-key order, parents first, every constraint inline.
    const createdInOrder = parentsFirst(
      [...afterTables.keys()].filter((key) => created.has(key)),
      afterTables,
    ).map((key) => afterTables.get(key)!);
    const context = {
      namespace: (key: string) => afterNames.get(key),
      table: (key: string) => afterTables.get(key),
    };
    for (const table of createdInOrder) {
      statements.push({ _tag: "CreateTable", definition: yield* tableSyntax(table, context) });
    }

    // Phase 11: the indexes of created tables, then new, changed and restored indexes.
    for (const table of createdInOrder) {
      const schema = afterNames.get(table.identity.schema!)!;
      for (const definition of yield* indexSyntax(table, schema, columnNames(table))) {
        statements.push({ _tag: "CreateIndex", definition });
      }
    }
    for (const alteration of alterations) {
      for (const definition of alteration.createIndexes) {
        statements.push({ _tag: "CreateIndex", definition });
      }
    }

    // Phase 12: views created, replaced, or dropped in phase 3 and kept, dependencies first.
    const viewCreates = new Set([...affected].filter((key) => afterViews.has(key)));
    for (const procedure of procedures) {
      if (procedure._tag === "CreateView" || procedure._tag === "ReplaceView") {
        viewCreates.add(
          tableKey(("view" in procedure ? procedure.view : procedure.after).identity),
        );
      }
    }
    const allViews = yield* viewsInDependencyOrder(
      yield* Effect.forEach(afterViews.values(), (view) =>
        viewSyntax(view, (key) => afterNames.get(key)),
      ),
    );
    for (const definition of allViews) {
      const key = tableKey({
        name: foldKey(definition.name),
        schema: foldKey(definition.schema ?? defaultNamespace),
      });
      if (viewCreates.has(key)) {
        statements.push({ _tag: "CreateView", definition });
      }
    }

    // Phase 13: drop schemas after everything they contained.
    for (const procedure of procedures) {
      if (procedure._tag === "DropNamespace") {
        statements.push({ _tag: "DropSchema", name: procedure.namespace.name });
      }
    }
    return { statements, warnings };
  });
