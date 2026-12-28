import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  accessMethodObjects,
  castObjects,
  commentObjects,
  conversionObjects,
  declaresDefaultPrivileges,
  enumObjects,
  eventTriggerObjects,
  extensionObjects,
  externalObjects,
  foreignDataLabel,
  foreignDataObjects,
  functionLabel,
  languageObjects,
  operatorFamilyLabel,
  operatorFamilyObjects,
  operatorLabel,
  operatorObjects,
  policyObjects,
  privilegeObjects,
  procedureMembers,
  publicationMemberLabel,
  publicationMemberObjects,
  publicationObjects,
  ruleObjects,
  securityLabelObjects,
  statisticsObjects,
  subscriptionObjects,
  tableKey,
  textSearchLabel,
  textSearchObjects,
  transformObjects,
  virtualTableObjects,
} from "@uncutsql/core";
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
import { isRecord } from "@uncutsql/core/utils";

import type { Query } from "../codecs/query/types.ts";
import { fromDatabaseSchema, virtualTablesUnsupported } from "../database.ts";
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
import type { TableAlteration } from "./alter.ts";
import { MigrationPlanError } from "./plan.ts";
import type {
  MigrationDiagnostic,
  MigrationDiagnosticCode,
  MigrationPlan,
  MigrationWarning,
  PlannedStatement,
} from "./plan.ts";
import { copyPrefix, rebuildCopy } from "./rebuild.ts";

/*
 * Lowering of ADR 0014 Decisions 1 and 2: schemas, tables with their constraints inline and their
 * indexes, views with the affected-view closure, in-place alterations (`alter.ts`), nested types
 * included, rebuilds with the referencing closure (`rebuild.ts`), and drop guards (Decision 4).
 */

/** Names reserved for the history table and the rebuild copies (Decision 1). */
export const reservedPrefix = "__uncutsql_";

const isReserved = (name: unknown): boolean =>
  typeof name === "string" && foldKey(name).startsWith(reservedPrefix);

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
    case "CreateSequence":
    case "DropSequence":
    case "AlterSequence":
    case "RenameSequence": {
      const sequence = "sequence" in procedure ? procedure.sequence : procedure.after;
      return [
        diagnostic(
          "UnsupportedSequence",
          identityOf(sequence.identity),
          `Sequence ${[sequence.identity.schema, sequence.identity.name].filter((part) => part !== undefined).join(".")} cannot be written: the DuckDB subset has no sequences yet; remove the sequence`,
        ),
      ];
    }
    case "CreateFunction":
    case "DropFunction":
    case "ReplaceFunction": {
      const fn = "function" in procedure ? procedure.function : procedure.after;
      return [
        diagnostic(
          "UnsupportedFunction",
          identityOf(fn.identity),
          `Function ${functionLabel(fn)} cannot be written: the DuckDB subset has no functions yet; remove the function`,
        ),
      ];
    }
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
    case "RenameTable": {
      const diagnostics: MigrationDiagnostic[] = [];
      if (
        procedure._tag === "RenameTable" &&
        identityOf(procedure.before.identity).schema !== identityOf(procedure.after.identity).schema
      ) {
        const { after, before } = procedure;
        diagnostics.push(
          diagnostic(
            "UnsupportedNamespaceChange",
            identityOf(after.identity),
            `Table ${before.identity.schema}.${before.name} cannot move to schema ${after.identity.schema}: DuckDB cannot move a table between schemas; answer drop instead of rename`,
          ),
        );
      }
      if (procedure.changes.some((change) => change._tag === "TableOptionsChanged")) {
        diagnostics.push(
          diagnostic(
            "UnsupportedTableOption",
            identityOf(procedure.after.identity),
            `Table ${procedure.after.name} changes options, which a DuckDB model does not have; remove the option`,
          ),
        );
      }
      return diagnostics;
    }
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
    const virtualTables = virtualTableObjects(before, after);
    if (virtualTables.length) {
      return yield* Effect.fail(
        new EncodeError({ message: virtualTablesUnsupported(virtualTables) }),
      );
    }
    // ADR 0074: privileges are refused, in the models and in `SetPrivileges` procedures.
    const privileged = privilegeObjects(
      [before, after],
      procedures.flatMap((procedure) => (procedure._tag === "SetPrivileges" ? [procedure] : [])),
    );
    if (privileged.length) {
      return yield* Effect.fail(
        new EncodeError({ message: "Database model declares privileges unsupported by DuckDB" }),
      );
    }
    if (declaresDefaultPrivileges([before, after], procedures)) {
      return yield* Effect.fail(
        new EncodeError({
          message: "Database model declares default privileges unsupported by DuckDB",
        }),
      );
    }
    const early = [
      ...procedures.flatMap(procedureDiagnostics),
      // ADR 0028: external enums never produce procedures, so the models are checked.
      ...enumObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedEnum",
        message: `${item.label} cannot be written: the DuckDB subset has no enum types yet; remove the enum`,
        table: identityOf(item.identity),
      })),
      // ADR 0029: comments are refused by name, in the models and in `SetComment` procedures.
      ...commentObjects(
        [before, after],
        procedures.flatMap((procedure) =>
          procedure._tag === "SetComment" ? [procedure.target] : [],
        ),
      ).map((item): MigrationDiagnostic => ({
        code: "UnsupportedComment",
        message: `${item.label}: comments are not supported in DuckDB yet; remove the comment`,
        table: identityOf(item.identity),
      })),
      ...eventTriggerObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedEventTrigger",
        message: `Event trigger ${item.name} cannot be written: the DuckDB subset has no event triggers yet; remove the event trigger`,
        table: { name: item.name },
      })),
      ...languageObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedLanguage",
        message: `Language ${item.name} cannot be written: the DuckDB subset has no procedural languages yet; remove the language`,
        table: { name: item.name },
      })),
      ...transformObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedTransform",
        message: `Transform for ${JSON.stringify(item.type)} language ${item.language} cannot be written: the DuckDB subset has no transforms yet; remove the transform`,
        table: { name: item.language },
      })),
      ...accessMethodObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedAccessMethod",
        message: `Access method ${item.name} cannot be written: the DuckDB subset has no access methods yet; remove the access method`,
        table: { name: item.name },
      })),
      // ADR 0073 Decision 13.6: security labels are refused by their object, in the models and in
      // `SetSecurityLabel` procedures.
      ...securityLabelObjects(
        [before, after],
        procedures.flatMap((procedure) =>
          procedure._tag === "SetSecurityLabel" ? [procedure] : [],
        ),
      ).map((item): MigrationDiagnostic => ({
        code: "UnsupportedSecurityLabel",
        message: `Security label on ${item.description} cannot be written: the DuckDB subset has no security labels yet; remove it`,
        table: identityOf(item.identity),
      })),
      ...publicationObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedPublication",
        message: `Publication ${item.name} cannot be written: the DuckDB subset has no publications yet; remove it`,
        table: { name: item.name },
      })),
      ...publicationMemberObjects([before, after], procedureMembers(procedures)).map(
        (item): MigrationDiagnostic => ({
          code: "UnsupportedPublication",
          message: `Member ${publicationMemberLabel(item)} of publication ${item.publication} cannot be written: the DuckDB subset has no publications yet; remove it`,
          table: item.table,
        }),
      ),
      ...subscriptionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedSubscription",
        message: `Subscription ${item.name} cannot be written: the DuckDB subset has no subscriptions yet; remove it`,
        table: { name: item.name },
      })),
      ...conversionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedConversion",
        message: `Conversion ${item.name} cannot be written: the DuckDB subset has no conversions yet; remove the conversion`,
        table: { name: item.name },
      })),
      ...operatorObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedOperator",
        message: `Operator ${operatorLabel(item)} cannot be written: the DuckDB subset has no operators yet; remove the operator`,
        table: item.identity,
      })),
      ...castObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedCast",
        message: `Cast from type ${JSON.stringify(item.source)} to type ${JSON.stringify(item.target)} cannot be written: the DuckDB subset has no casts yet; remove the cast`,
        table: { name: JSON.stringify(item.source) },
      })),
      ...operatorFamilyObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedOperatorFamily",
        message: `Operator family ${operatorFamilyLabel(item)} cannot be written: the DuckDB subset has no operator families yet; remove the operator family`,
        table: item.identity,
      })),
      ...textSearchObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedTextSearch",
        message: `${textSearchLabel(item).replace("text search", "Text search")} cannot be written: the DuckDB subset has no text search objects yet; remove it`,
        table: item.identity,
      })),
      ...foreignDataObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedForeignData",
        message: `${foreignDataLabel(item)} cannot be written: the DuckDB subset has no foreign data yet; remove it`,
        table: { name: item.kind === "userMapping" ? item.server : item.name },
      })),
      ...ruleObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedRule",
        message: `Rule ${item.name} on ${item.target.name} cannot be written: the DuckDB subset has no rules yet; remove the rule`,
        table: item.identity,
      })),
      ...policyObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedPolicy",
        message: `Policy ${item.name} on ${item.target.name} cannot be written: the DuckDB subset has no policies yet; remove the policy`,
        table: item.identity,
      })),
      ...statisticsObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedStatistics",
        message: `Statistics ${item.name} on ${item.target.name} cannot be written: the DuckDB subset has no extended statistics; remove the statistics`,
        table: item.identity,
      })),
      // ADR 0026: external extensions never produce procedures, so the models are checked.
      ...extensionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedExtension",
        message: `Extension ${item.name} cannot be written: the DuckDB subset has no extensions yet; remove the extension`,
        table: identityOf(item),
      })),
      // ADR 0024: externals never produce procedures, so the models are checked.
      ...externalObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedExternal",
        message: `${item.label} cannot be written: the DuckDB subset has no external objects yet; remove the external declaration`,
        table: identityOf(item.identity),
      })),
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
        columnRenames: (key) => columnRenames.get(key) ?? new Map(),
        tableRenames,
      }),
    );
    const refused = outcomes.flatMap((item) => (item._tag === "Refused" ? item.diagnostics : []));
    if (refused.length) {
      return yield* fail(refused);
    }
    const alterationOf = new Map(
      altered.map((procedure, index) => [
        tableKey(procedure.before.identity),
        { alteration: outcomes[index] as TableAlteration, procedure },
      ]),
    );
    const rebuiltAfterKey = (key: string) => {
      const entry = alterationOf.get(key);
      return entry === undefined ? key : tableKey(entry.procedure.after.identity);
    };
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

    // The rebuild closure (Decision 1): a table with a reason, and every table that references a
    // rebuilt table or one with a heavy change, transitively. Foreign keys stay in one schema (P9).
    const referencing = (key: string) =>
      [...beforeTables].flatMap(([other, table]) =>
        !dropped.has(other) && foreignKeyTargets(table).some((target) => tableKey(target) === key)
          ? [other]
          : [],
      );
    const rebuilt = new Map<string, readonly string[]>();
    const spreading: string[] = [];
    for (const [key, { alteration }] of alterationOf) {
      if (alteration.reasons.length) {
        rebuilt.set(key, alteration.reasons);
        spreading.push(key);
      } else if (alteration.heavy) {
        spreading.push(key);
      }
    }
    while (spreading.length) {
      const key = spreading.shift()!;
      const parent = beforeTables.get(key)!;
      for (const child of referencing(key)) {
        if (!rebuilt.has(child)) {
          rebuilt.set(child, [
            child === key
              ? "a foreign key references the table itself"
              : `it references ${labelOf(beforeNames, parent.identity, parent.name)}, which ${rebuilt.has(key) ? "is rebuilt" : "gets a change that foreign keys block"}`,
          ]);
          spreading.push(child);
        }
      }
    }
    const alterations = [...alterationOf]
      .filter(([key]) => !rebuilt.has(key))
      .map(([, { alteration }]) => alteration);
    // Rebuilt tables by before key: both sides of the model and their copy, parents first.
    const rebuilds = yield* Effect.forEach(
      parentsFirst(
        afterOrder.filter((afterKey) =>
          [...rebuilt.keys()].some((key) => rebuiltAfterKey(key) === afterKey),
        ),
        afterTables,
      ),
      (afterKey, index) =>
        Effect.gen(function* () {
          const key = [...rebuilt.keys()].find((item) => rebuiltAfterKey(item) === afterKey)!;
          const entry = alterationOf.get(key);
          const beforeTable = beforeTables.get(key)!;
          const afterTable = afterTables.get(afterKey)!;
          return {
            after: afterTable,
            before: beforeTable,
            copy: `${copyPrefix}${index + 1}`,
            ...(yield* rebuildCopy(
              beforeTable,
              afterTable,
              columnRenames.get(key) ?? new Map(),
              entry?.alteration.removed ?? new Set(),
            )),
            key,
            reasons: rebuilt.get(key)!,
            warnings: entry?.alteration.rebuildWarnings ?? [],
          };
        }),
    );
    const rebuiltAfter = new Set(rebuilds.map((item) => tableKey(item.after.identity)));

    const statements: PlannedStatement[] = [];
    const warnings: MigrationWarning[] = [];

    // Phase 1: drop guards on the before state (Decision 4). A guard fails on the first row, which
    // aborts the transaction with its message. A column guard of a renamed table may name it after
    // the rename.
    for (const guard of migration.dropGuards ?? []) {
      const key = tableKey(identityOf(guard.table));
      const table =
        beforeTables.get(key) ??
        altered.find((procedure) => tableKey(identityOf(procedure.after.identity)) === key)?.before;
      const identity =
        table === undefined
          ? identityOf(guard.table)
          : plannedIdentity(beforeNames, table.identity, table.name);
      const column =
        guard.column === undefined
          ? undefined
          : (table?.columns.find((item) => item.key === foldKey(guard.column!))?.name ??
            guard.column);
      statements.push({
        _tag: "Guard",
        ...(column === undefined ? {} : { column }),
        message: `drop_if_empty: ${identity.schema}.${identity.name}${column === undefined ? "" : `.${column}`} contains data`,
        table: identity,
      });
    }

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
    const pending: string[] = [...dropped, ...rebuilt.keys()];
    for (const [key, { alteration }] of alterationOf) {
      if (alteration.altersColumns) {
        pending.push(key);
      }
    }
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

    // Phase 4: drop removed and changed indexes, and every index of a table with a heavy change or
    // a rebuild.
    for (const alteration of alterations) {
      for (const index of alteration.dropIndexes) {
        statements.push({ _tag: "DropIndex", ...index });
      }
    }
    for (const { before: table } of rebuilds) {
      for (const index of table.indexes ?? []) {
        statements.push({
          _tag: "DropIndex",
          name: index.name,
          schema: plannedIdentity(beforeNames, table.identity, table.name).schema!,
        });
      }
    }

    // Phase 5: copy out the rebuilt tables, parents first.
    for (const rebuild of rebuilds) {
      const identity = plannedIdentity(afterNames, rebuild.after.identity, rebuild.after.name);
      warnings.push(
        {
          code: "TableRebuilt",
          message: `Rebuilding table ${identity.schema}.${identity.name} copies every row (${rebuild.reasons.join(", ")}).`,
          table: identity,
        },
        ...rebuild.warnings,
      );
      // DuckDB checks a foreign key against rows of earlier statements only, so one INSERT
      // cannot refill rows that reference each other.
      if (
        rebuild.copied.length &&
        foreignKeyTargets(rebuild.after).map(tableKey).includes(tableKey(rebuild.after.identity))
      ) {
        warnings.push({
          code: "RowsMayFail",
          message: `Rebuilding table ${identity.schema}.${identity.name} fails the migration if a row references a row of the same table, which DuckDB cannot refill in one statement.`,
          table: identity,
        });
      }
      if (rebuild.copied.length) {
        statements.push({
          _tag: "CopyOut",
          columns: rebuild.copied,
          copy: rebuild.copy,
          table: plannedIdentity(beforeNames, rebuild.before.identity, rebuild.before.name),
        });
      }
    }

    // Phase 6: drop dropped and rebuilt tables, one per statement, children before parents.
    const droppedInOrder = parentsFirst(
      [...beforeTables.keys()].filter((key) => dropped.has(key) || rebuilt.has(key)),
      beforeTables,
    ).toReversed();
    for (const key of droppedInOrder) {
      const table = beforeTables.get(key)!;
      const identity = plannedIdentity(beforeNames, table.identity, table.name);
      statements.push({ _tag: "DropTable", table: identity });
      if (dropped.has(key)) {
        warnings.push({
          code: "TableDataLoss",
          message: `Dropping table ${identity.schema}.${identity.name} removes all its data.`,
          table: identity,
        });
      }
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

    // Phase 9: create new and rebuilt tables in foreign-key order, parents first, every constraint
    // inline, rebuilt ones under their final name.
    const createdInOrder = parentsFirst(
      [...afterTables.keys()].filter((key) => created.has(key) || rebuiltAfter.has(key)),
      afterTables,
    ).map((key) => afterTables.get(key)!);
    const context = {
      namespace: (key: string) => afterNames.get(key),
      table: (key: string) => afterTables.get(key),
    };
    for (const table of createdInOrder) {
      statements.push({ _tag: "CreateTable", definition: yield* tableSyntax(table, context) });
    }

    // Phase 10: copy in, parents first, then drop the copies.
    const copied = rebuilds.filter((rebuild) => rebuild.copied.length);
    for (const rebuild of copied) {
      statements.push({
        _tag: "CopyIn",
        columns: rebuild.columns,
        copy: rebuild.copy,
        table: plannedIdentity(afterNames, rebuild.after.identity, rebuild.after.name),
        values: rebuild.values,
      });
    }
    for (const rebuild of copied) {
      statements.push({ _tag: "DropCopy", copy: rebuild.copy });
    }

    // Phase 11: the indexes of created and rebuilt tables, then new, changed and restored indexes.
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
