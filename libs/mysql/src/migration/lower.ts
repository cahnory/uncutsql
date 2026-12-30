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
  schemaValueEqual,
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
  Constraint,
  DatabaseColumn,
  DatabaseMigration,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  Migrated,
  MigrationProcedure,
  SchemaDiffError,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type {
  CheckElement,
  ColumnDefinition,
  CreateTable,
  ForeignKeyElement,
  TableElement,
} from "../codecs/create-table/types.ts";
import type { Update } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { constraintNames } from "../model/constraint-names.ts";
import { indexSyntax } from "../model/constraints.ts";
import { typeLabel, typeOf } from "../model/data-flow-domains.ts";
import { guardName, reservedPrefix } from "../model/drop-guard.ts";
import {
  externalReferencePartKey,
  modelExternals,
  nonAsciiAliasCandidate,
  nonAsciiAliasReason,
} from "../model/externals.ts";
import type { DeclarationEvent, VisibleExternals } from "../model/externals.ts";
import {
  charsetOption,
  collationOption,
  relationIdentity,
  relationLabel,
} from "../model/identity.ts";
import { supportIndexes } from "../model/indexes.ts";
import {
  compareNameParts,
  foldKey,
  isSystemDatabase,
  referencePartKey,
  systemDatabases,
} from "../model/names.ts";
import { namespaceStatement } from "../model/namespaces.ts";
import { optionsPair, tableSyntax } from "../model/tables.ts";
import { viewsInDependencyOrder, viewSyntax } from "../model/views.ts";
import { virtualTablesUnsupported } from "../model/virtual-tables.ts";
import {
  alterActions,
  alterationDiagnostics,
  alterStatement,
  constraintDiff,
  constraintName,
  foreignKeyTarget,
  keysDroppedBy,
  liveConstraints,
  notNullDefinition,
  renamesOf,
} from "./alter.ts";
import type { AlteredTable } from "./alter.ts";
import type { TableRows } from "./baseline.ts";
import { derivedNameCollisions, longDerivedNames, maxNameLength } from "./names.ts";
import { affectedViews, expansionOf, migratedOf, viewReaders, viewReads } from "./phases.ts";
import type { Expansion, Run } from "./phases.ts";
import { MigrationPlanError } from "./plan.ts";
import type {
  AlterAction,
  MigrationDiagnostic,
  MigrationPlan,
  MigrationWarning,
  PlannedStatement,
} from "./plan.ts";
import { mysqlLoweringRules } from "./profile.ts";
import type { LoweringRules } from "./profile.ts";
import {
  fallbackExpression,
  fallbackFill,
  fallbackPath,
  guardPredicates,
  typeChangeRefusal,
  typeConversion,
} from "./type-change.ts";

/*
 * Lowering of ADR 0010 Decisions 1, 2 and 4: drop guards, databases, whole tables, views, table
 * renames, the table alterations of `alter.ts`, and foreign keys dropped in phase 4 and added in
 * phase 9.
 */

/** `IncompatibleForeignKey` for every foreign key of the `after` model. */
const foreignKeyDiagnostics = (
  rules: LoweringRules,
  model: DatabaseSchema,
): readonly MigrationDiagnostic[] => {
  const tables = new Map(model.tables.map((table) => [tableKey(table.identity), table]));
  // An external table is a foreign-key target too, under the walk's precedence: a managed
  // relation or view, even case-matching, comes first, and only a qualified target resolves
  // externally, by exact key. A closed profile reads no external target.
  const views = new Set((model.views ?? []).map((view) => tableKey(view.identity)));
  const managedCaseKeys = new Set(
    [...model.tables, ...(model.views ?? [])].map(({ identity }) =>
      externalReferencePartKey(identity),
    ),
  );
  // Fail-closed non-ASCII: an unresolved target that may alias an external declaration is refused
  // instead of skipped.
  const aliasContext = modelExternals(model);
  const externals = rules.model.supportsExternalTables
    ? aliasContext.externals.byKey
    : new Map<string, DatabaseTable>();
  return model.tables.flatMap((table) =>
    constraintNames(table, rules.derivedNames).flatMap(({ constraint, kind, name }) => {
      const identity = foreignKeyTarget(constraint);
      const key = tableKey(identity);
      const managedGuard = managedCaseKeys.has(externalReferencePartKey(identity));
      const target =
        tables.get(key) ??
        (kind === "ForeignKey" && identity.schema !== undefined && !views.has(key) && !managedGuard
          ? externals.get(key)
          : undefined);
      const columns = constraint.properties["columns"];
      const referenced = constraint.properties["referencedColumns"];
      if (kind !== "ForeignKey" || !Array.isArray(columns) || !Array.isArray(referenced)) {
        return [];
      }
      if (target === undefined) {
        // A target that may alias an external declaration is refused: generate must not emit SQL
        // naming a possible alias. A target proven distinct from every declaration is left to
        // the server.
        if (identity.schema === undefined || views.has(key) || managedGuard) {
          return [];
        }
        const alias = nonAsciiAliasCandidate(aliasContext.externals, aliasContext.events, identity);
        if (alias === undefined) {
          return [];
        }
        return [
          {
            code: "UnprovenCaseAlias",
            message: `Foreign key ${name} of ${relationLabel(table.identity)} refers to ${relationLabel(identity)} ${nonAsciiAliasReason(alias, identity)}`,
            table: table.identity,
          },
        ];
      }
      return columns.flatMap((key, index): MigrationDiagnostic[] => {
        const own = table.columns.find((column) => column.key === key);
        const other = target.columns.find((column) => column.key === referenced[index]);
        return own !== undefined &&
          other !== undefined &&
          rules.incompatibleTypes(own.dataType, other.dataType)
          ? [
              {
                code: "IncompatibleForeignKey",
                column: own.key,
                message: `Foreign key ${name} of ${relationLabel(table.identity)} joins column ${own.name} to ${relationLabel(target.identity)}.${other.name}, whose type differs in size, sign, charset or collation; give both columns compatible types`,
                table: table.identity,
              },
            ]
          : [];
      });
    }),
  );
};

const charsetKeys: ReadonlySet<string> = new Set([charsetOption, collationOption]);

/** The option keys of a model value other than the charset keys. */
const unknownOptions = (options: unknown): readonly string[] =>
  isRecord(options) ? Object.keys(options).filter((key) => !charsetKeys.has(key)) : [];

const foreignKeysOf = (table: DatabaseTable): readonly Constraint[] =>
  table.constraints.filter((item) => item.kind === "ForeignKey");

const databaseOf = (name: string): TableIdentity => ({ name });

/** The diagnostics of a namespace the subset cannot hold. */
const namespaceDiagnostics = (namespace: DatabaseNamespace): readonly MigrationDiagnostic[] => {
  const name = isRecord(namespace) ? String(namespace.name) : "?";
  const reasons = [
    ...(isRecord(namespace.identity) && namespace.identity.catalog !== undefined
      ? ["has a catalog"]
      : []),
    ...unknownOptions(namespace.options).map((key) => `has option ${key}`),
    ...(isSystemDatabase(name) ? [`is a system database (${systemDatabases.join(", ")})`] : []),
  ];
  return reasons.map((reason) => ({
    code: "UnsupportedNamespace",
    message: `Database ${name} ${reason}, which a migration of the subset cannot hold; remove it`,
    table: databaseOf(name),
  }));
};

/** The diagnostics of one procedure that cannot be lowered. */
const procedureDiagnostics = (procedure: MigrationProcedure): readonly MigrationDiagnostic[] => {
  switch (procedure._tag) {
    case "CreateNamespace":
    case "DropNamespace":
      return namespaceDiagnostics(procedure.namespace);
    case "AlterNamespace": {
      const unsupported = namespaceDiagnostics(procedure.after);
      if (unsupported.length) {
        return unsupported;
      }
      const options = procedure.after.options ?? {};
      return options[charsetOption] === undefined || options[collationOption] === undefined
        ? [
            {
              code: "UnresolvedCharset",
              message: `Database ${procedure.after.name} loses its CHARACTER SET and COLLATE, and the server's default is not known statically; declare CHARACTER SET and COLLATE explicitly`,
              table: databaseOf(procedure.after.name),
            },
          ]
        : [];
    }
    case "CreateSequence":
    case "DropSequence":
    case "AlterSequence":
    case "RenameSequence": {
      const sequence = "sequence" in procedure ? procedure.sequence : procedure.after;
      return [
        {
          code: "UnsupportedSequence",
          message: `Sequence ${relationLabel(sequence.identity)} cannot be written: the subset has no sequences; remove the sequence`,
          table: sequence.identity,
        },
      ];
    }
    case "CreateFunction":
    case "DropFunction":
    case "ReplaceFunction": {
      const fn = "function" in procedure ? procedure.function : procedure.after;
      return [
        {
          code: "UnsupportedFunction",
          message: `Function ${functionLabel(fn)} cannot be written: the MySQL subset has no functions yet; remove the function`,
          table: fn.identity,
        },
      ];
    }
    case "CreateTrigger":
    case "DropTrigger":
    case "ReplaceTrigger": {
      const trigger = "trigger" in procedure ? procedure.trigger : procedure.after;
      return [
        {
          code: "UnsupportedTrigger",
          message: `Trigger ${relationLabel(trigger.identity)} cannot be migrated: triggers are outside the subset; remove the trigger`,
          table: trigger.identity,
        },
      ];
    }
    case "CreateTable":
      return unknownOptions(procedure.table.options).map((key) => ({
        code: "UnsupportedTableOption",
        message: `Table ${relationLabel(procedure.table.identity)} has option ${key}, which the subset's lowering does not support (only ${charsetOption} and ${collationOption}); remove the option`,
        table: procedure.table.identity,
      }));
    default:
      return [];
  }
};

/** The `ReservedName` diagnostics of a model. */
const reservedNames = (
  rules: LoweringRules,
  model: DatabaseSchema,
): readonly MigrationDiagnostic[] => {
  const diagnostics: MigrationDiagnostic[] = [];
  const check = (table: TableIdentity, kind: string, name: string, column?: string) => {
    if (name.startsWith(reservedPrefix)) {
      diagnostics.push({
        code: "ReservedName",
        ...(column === undefined ? {} : { column }),
        message: `${kind} ${name} starts with ${reservedPrefix}, which uncutsql reserves for its history tables and guards; rename the object`,
        table,
      });
    }
  };
  for (const namespace of model.namespaces ?? []) {
    check(databaseOf(namespace.name), "Database", namespace.name);
  }
  for (const table of model.tables) {
    check(table.identity, "Table", table.name);
    for (const column of table.columns) {
      check(table.identity, "Column", column.name, column.key);
    }
    for (const index of table.indexes ?? []) {
      check(table.identity, "Index", index.name);
    }
    for (const item of foreignKeysOf(table)) {
      if (typeof item.properties["index"] === "string") {
        check(table.identity, "Index", item.properties["index"]);
      }
    }
    for (const item of constraintNames(table, rules.derivedNames)) {
      if (!item.derived) {
        check(table.identity, "Constraint", item.name);
      }
    }
  }
  for (const view of model.views ?? []) {
    check(view.identity, "View", view.name);
  }
  return diagnostics;
};

/** `ViewReferencesMissingRelation` and `ViewCycle` over the views of the `after` model. */
const viewDiagnostics = (model: DatabaseSchema): readonly MigrationDiagnostic[] => {
  const diagnostics: MigrationDiagnostic[] = [];
  const views = new Map((model.views ?? []).map((view) => [tableKey(view.identity), view]));
  const relations = new Set([
    ...model.tables.map((table) => tableKey(table.identity)),
    ...views.keys(),
    // A managed view may read an external table, so the external tables are relations too. They
    // create no cycle or ordering edge.
    ...(model.externals?.tables ?? []).map((table) => tableKey(table.identity)),
  ]);
  // For possible non-ASCII aliases: the alias context of the same model, and
  // the managed part keys for the precedence the replay walk's guard gives a managed relation.
  const aliasContext = modelExternals(model);
  const managedCaseKeys = new Set(
    [...model.tables, ...(model.views ?? [])].map(({ identity }) =>
      externalReferencePartKey(identity),
    ),
  );
  for (const view of views.values()) {
    for (const target of viewReads(view)) {
      if (relations.has(tableKey(target))) {
        continue;
      }
      const managedPrecedence = managedCaseKeys.has(externalReferencePartKey(target));
      // A read that matches no relation exactly and may alias an external declaration is refused
      // with the dedicated diagnostic before the missing-relation one — generate must not emit
      // SQL naming a possible alias. Managed precedence keeps the existing diagnostic, as the
      // replay walk's guard gives it. A read PROVEN DISTINCT from every declaration — a
      // target `compareNameParts` tells apart — keeps the missing-relation diagnostic too.
      const alias = managedPrecedence
        ? undefined
        : nonAsciiAliasCandidate(aliasContext.externals, aliasContext.events, target);
      if (alias !== undefined) {
        diagnostics.push({
          code: "UnprovenCaseAlias",
          message: `View ${relationLabel(view.identity)} reads ${relationLabel(target)} ${nonAsciiAliasReason(alias, target)}`,
          table: view.identity,
        });
        continue;
      }
      diagnostics.push({
        code: "ViewReferencesMissingRelation",
        message: `View ${relationLabel(view.identity)} reads ${relationLabel(target)}, which the desired schema does not have; update the view query`,
        table: view.identity,
      });
    }
  }
  const state = new Map<string, "done" | "visiting">();
  const visit = (key: string, path: readonly string[]): void => {
    const current = state.get(key);
    if (current === "done") {
      return;
    }
    if (current === "visiting") {
      const cycle = [...path.slice(path.indexOf(key)), key].map((item) =>
        relationLabel(views.get(item)!.identity),
      );
      diagnostics.push({
        code: "ViewCycle",
        message: `Views read each other in a cycle (${cycle.join(" → ")}); break the cycle`,
        table: views.get(key)!.identity,
      });
      return;
    }
    state.set(key, "visiting");
    for (const target of viewReads(views.get(key)!)) {
      const next = tableKey(target);
      if (views.has(next)) {
        visit(next, [...path, key]);
      }
    }
    state.set(key, "done");
  };
  for (const key of views.keys()) {
    visit(key, []);
  }
  return diagnostics;
};

/**
 * Orders tables along their foreign keys: referenced tables first, in model order otherwise. The
 * edges that close a cycle (self-references excepted) are returned apart, as `[table, foreign
 * key]`.
 */
const foreignKeyOrder = (
  tables: readonly DatabaseTable[],
): {
  readonly cyclic: readonly (readonly [DatabaseTable, Constraint])[];
  readonly ordered: readonly DatabaseTable[];
} => {
  const byKey = new Map(tables.map((table) => [tableKey(table.identity), table]));
  const state = new Map<string, "done" | "visiting">();
  const ordered: DatabaseTable[] = [];
  const cyclic: (readonly [DatabaseTable, Constraint])[] = [];
  const visit = (key: string): void => {
    state.set(key, "visiting");
    const table = byKey.get(key)!;
    for (const item of foreignKeysOf(table)) {
      const target = tableKey(foreignKeyTarget(item));
      // An external parent is never in `byKey`, so it creates no ordering edge and no cycle.
      if (target === key || !byKey.has(target)) {
        continue;
      }
      const seen = state.get(target);
      if (seen === "visiting") {
        cyclic.push([table, item]);
      } else if (seen === undefined) {
        visit(target);
      }
    }
    state.set(key, "done");
    ordered.push(table);
  };
  for (const key of byKey.keys()) {
    if (!state.has(key)) {
      visit(key);
    }
  }
  return { cyclic, ordered };
};

/**
 * The `CREATE TABLE` of a new table: every `CHECK` table-level and every `CHECK` and foreign key
 * named explicitly, the supporting indexes as plain keys, and no `CHECK` or foreign key of
 * `deferred`, which phase 9 adds. The indexes carry the names, so a foreign key's index name is
 * not written.
 */
const createTableSyntax = (
  rules: LoweringRules,
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  deferred: ReadonlySet<Constraint>,
): Effect.Effect<CreateTable, EncodeError> =>
  Effect.gen(function* () {
    const base = yield* tableSyntax(table, declared, rules.model.charsets, rules.model.indexTypes);
    const label = relationLabel(table.identity);
    const elements = base.elements as readonly TableElement[];
    const names = constraintNames(table, rules.derivedNames);
    const nameOf = new Map(names.map((item) => [item.constraint, item.name]));
    const columns = elements.flatMap((element): ColumnDefinition[] =>
      element._tag === "ColumnDefinition"
        ? [
            {
              ...element,
              attributes: element.attributes.filter((attribute) => attribute._tag !== "Check"),
            },
          ]
        : [],
    );
    const columnChecks = names.flatMap((item): CheckElement[] =>
      item.column === undefined || deferred.has(item.constraint)
        ? []
        : [
            {
              _tag: "Check",
              constraint: item.name,
              expression: item.constraint.properties["expression"] as unknown as Expression,
            },
          ],
    );
    // Non-key constraints of the syntax are the table's, in model order.
    const others = table.constraints.filter((item) => item.kind !== "PrimaryKey");
    const otherElements = elements.filter(
      (element) => element._tag === "Check" || element._tag === "ForeignKey",
    );
    const constraints = others.flatMap((item, index): TableElement[] => {
      const element = otherElements[index]!;
      if (deferred.has(item)) {
        return [];
      }
      if (element._tag === "ForeignKey") {
        const { name: _index, ...rest } = element;
        return [{ ...rest, constraint: nameOf.get(item)! }];
      }
      return element._tag === "Check" ? [{ ...element, constraint: nameOf.get(item)! }] : [];
    });
    const support = yield* Effect.forEach(
      supportIndexes(table, rules.model.usableKeyPart),
      (index) => indexSyntax(label, index, rules.model.indexTypes),
    );
    return {
      ...base,
      elements: [
        ...columns,
        ...elements.filter(
          (element) =>
            element._tag === "PrimaryKey" || element._tag === "Unique" || element._tag === "Index",
        ),
        ...support,
        ...columnChecks,
        ...constraints,
      ],
    };
  });

/** A foreign key of a table as a named `ADD FOREIGN KEY` element. */
const foreignKeySyntax = (
  rules: LoweringRules,
  table: DatabaseTable,
  item: Constraint,
  declared: ReadonlySet<string>,
): Effect.Effect<ForeignKeyElement, EncodeError> =>
  Effect.gen(function* () {
    const syntax = yield* createTableSyntax(rules, table, declared, new Set());
    const position = foreignKeysOf(table).indexOf(item);
    const element = syntax.elements.filter((entry) => entry._tag === "ForeignKey")[position]!;
    return element as ForeignKeyElement;
  });

/** A model without namespaces, tables or views as the empty MySQL model; others unchanged. */
const emptyBaseline = (model: DatabaseSchema): DatabaseSchema =>
  model.namespaces === undefined && model.tables.length === 0 && !model.views?.length
    ? { ...model, namespaces: [] }
    : model;

/** The per-model target registries of `externalProcedureDiagnostics`. */
interface TargetRegistries {
  readonly events: readonly DeclarationEvent[];
  readonly externals: VisibleExternals;
  readonly externalSchemaCaseKeys: ReadonlySet<string>;
  readonly externalSchemas: ReadonlySet<string>;
  readonly managedCaseKeys: ReadonlySet<string>;
  readonly managedKeys: ReadonlySet<string>;
  readonly managedNamespaceCaseKeys: ReadonlySet<string>;
  readonly managedNamespaces: ReadonlySet<string>;
}

const targetRegistries = (model: DatabaseSchema): TargetRegistries => {
  const externalSchemas = new Set(
    (model.externals?.tables ?? []).flatMap(({ identity }) =>
      identity.schema === undefined ? [] : [identity.schema],
    ),
  );
  const managed = [...model.tables, ...(model.views ?? [])].map(({ identity }) => identity);
  const namespaces = (model.namespaces ?? []).map(({ name }) => name);
  return {
    ...modelExternals(model),
    externalSchemaCaseKeys: new Set([...externalSchemas].map(referencePartKey)),
    externalSchemas,
    managedCaseKeys: new Set(managed.map(externalReferencePartKey)),
    managedKeys: new Set(managed.map(tableKey)),
    managedNamespaceCaseKeys: new Set(namespaces.map(referencePartKey)),
    managedNamespaces: new Set(namespaces),
  };
};

/**
 * The diagnostics of procedures and drop guards that target an external table or namespace.
 * Diff procedures never do (ADR 0024), but lowering accepts caller-supplied ones, which would
 * emit SQL naming an external object or silently plan nothing. Each endpoint resolves in the
 * model its phase operates on (before endpoints and drop guards in `before`, after endpoints in
 * `after`), where a managed object, exact or case-matching, wins over an external one (ADR 0065
 * Decision 10.4).
 */
const externalProcedureDiagnostics = (
  rules: LoweringRules,
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly MigrationDiagnostic[] => {
  if (!rules.model.supportsExternalTables) {
    return [];
  }
  const beforeRegistries = targetRegistries(before);
  const afterRegistries = targetRegistries(after);
  const isManagedTable = (registries: TargetRegistries, identity: TableIdentity): boolean =>
    registries.managedKeys.has(tableKey(identity)) ||
    registries.managedCaseKeys.has(externalReferencePartKey(identity));
  const isManagedNamespace = (registries: TargetRegistries, name: string): boolean =>
    registries.managedNamespaces.has(name) ||
    registries.managedNamespaceCaseKeys.has(referencePartKey(name));
  const diagnostics: MigrationDiagnostic[] = [];
  const seen = new Set<string>();
  const table = (registries: TargetRegistries, identity: TableIdentity): void => {
    const key = tableKey(identity);
    // Managed precedence, as the replay walk's guard gives it: a target that matches a managed
    // relation exactly or on the fail-closed part key is a managed procedure, never an alias.
    if (seen.has(`table ${key}`) || isManagedTable(registries, identity)) {
      return;
    }
    if (
      registries.externals.byKey.has(key) ||
      registries.externals.byCaseKey.has(externalReferencePartKey(identity))
    ) {
      seen.add(`table ${key}`);
      diagnostics.push({
        code: "UnsupportedExternal",
        message: `External table ${relationLabel(identity)} cannot be lowered: no procedure targets an external table in the ${rules.model.subsetName} subset; remove the procedure`,
        table: identity,
      });
      return;
    }
    // Fail-closed non-ASCII: a target that matches no registry key but may alias an external
    // declaration — the part key intentionally keeps non-ASCII spellings exact, so the registries
    // alone cannot see the alias — is refused with the dedicated diagnostic. No SQL naming a
    // possible alias is ever emitted, and no requested operation returns an empty success. A
    // target proven distinct from every declaration (`compareNameParts`) stays allowed.
    const alias = nonAsciiAliasCandidate(registries.externals, registries.events, identity);
    if (alias !== undefined) {
      seen.add(`table ${key}`);
      diagnostics.push({
        code: "UnprovenCaseAlias",
        message: `Cannot lower ${relationLabel(identity)} ${nonAsciiAliasReason(alias, identity)}`,
        table: identity,
      });
    }
  };
  const namespace = (registries: TargetRegistries, name: string): void => {
    if (seen.has(`database ${name}`) || isManagedNamespace(registries, name)) {
      return; // managed precedence, as the replay walk's guard gives it
    }
    if (
      registries.externalSchemas.has(name) ||
      registries.externalSchemaCaseKeys.has(referencePartKey(name))
    ) {
      seen.add(`database ${name}`);
      diagnostics.push({
        code: "UnsupportedExternal",
        message: `External database ${name} cannot be lowered: no procedure targets an external database in the ${rules.model.subsetName} subset; remove the procedure`,
        table: { name },
      });
      return;
    }
    // Fail-closed non-ASCII: a namespace target that matches no registry key but may alias an
    // external database — compared by the fail-closed name relation in both directions — is
    // refused with the dedicated diagnostic.
    const alias = [...registries.externalSchemas].find(
      (schema) => compareNameParts(schema, name) === "unproven",
    );
    if (alias !== undefined) {
      seen.add(`database ${name}`);
      diagnostics.push({
        code: "UnprovenCaseAlias",
        message: `Cannot lower database ${name}: it may alias the external database ${alias}, whose non-ASCII spelling no Unicode fold can compare, so the possible case alias is refused; write the exact stored spelling`,
        table: { name },
      });
    }
  };
  for (const procedure of migration.procedures) {
    switch (procedure._tag) {
      case "CreateTable":
        table(afterRegistries, procedure.table.identity);
        break;
      case "DropTable":
        table(beforeRegistries, procedure.table.identity);
        break;
      case "AlterTable":
      case "RenameTable":
        table(beforeRegistries, procedure.before.identity);
        table(afterRegistries, procedure.after.identity);
        break;
      case "CreateView":
        table(afterRegistries, procedure.view.identity);
        break;
      case "DropView":
        table(beforeRegistries, procedure.view.identity);
        break;
      case "ReplaceView":
        table(beforeRegistries, procedure.before.identity);
        table(afterRegistries, procedure.after.identity);
        break;
      case "CreateNamespace":
        namespace(afterRegistries, procedure.namespace.name);
        break;
      case "DropNamespace":
        namespace(beforeRegistries, procedure.namespace.name);
        break;
      case "AlterNamespace":
        namespace(beforeRegistries, procedure.before.name);
        namespace(afterRegistries, procedure.after.name);
        break;
      default:
        break;
    }
  }
  for (const guard of migration.dropGuards ?? []) {
    table(beforeRegistries, guard.table);
  }
  return diagnostics;
};

const droppedTablesOf = (procedures: readonly MigrationProcedure[]): readonly DatabaseTable[] =>
  procedures.flatMap((procedure) => (procedure._tag === "DropTable" ? [procedure.table] : []));

/** The altered and renamed tables, by `after` table key. */
const alteredOf = (procedures: readonly MigrationProcedure[]): ReadonlyMap<string, AlteredTable> =>
  new Map(
    procedures.flatMap((procedure): (readonly [string, AlteredTable])[] =>
      procedure._tag === "AlterTable" || procedure._tag === "RenameTable"
        ? [[tableKey(procedure.after.identity), procedure]]
        : [],
    ),
  );

/**
 * Lowers caller-approved logical procedures to a physical plan in the execution order of
 * ADR 0010 Decision 2. Unsupported changes fail with `MigrationPlanError` before any SQL is
 * written; model values the subset cannot write fail as `fromDatabaseSchema` refuses them.
 * Under a profile with data statements, a migration answered `migrate` or carrying statements is
 * laid out in expand, fill and contract (ADR 0065 Decision 8).
 */
export const lowerMigration = (
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<MigrationPlan, EncodeError | MigrationPlanError | SchemaDiffError> =>
  lowerMigrationOf(mysqlLoweringRules, migration, before, after);

/** A type-change guard; a `late` one opens contract, under the names that expand gives. */
interface TypeGuard {
  readonly key: string;
  readonly late?: boolean;
  readonly predicate: Expression;
  readonly table: TableIdentity;
}

/** Column keys by previous table key. */
type Filled = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The `UPDATE` that writes a fallback into `column`. Each other `ON UPDATE` column is assigned to
 * itself, so that the write does not change it.
 */
const fallbackUpdate = (
  table: DatabaseTable,
  column: string,
  { assigned, where }: { readonly assigned: Expression; readonly where?: Expression },
): Update => {
  const { name, schema: database } = table.identity;
  const written = foldKey(column);
  return {
    _tag: "Update",
    assignments: [
      { column, value: assigned },
      ...table.columns
        .filter(
          (item) =>
            item.key !== written && item.constraints.some(({ kind }) => kind === "OnUpdate"),
        )
        .map((item) => ({
          column: item.name,
          value: { _tag: "ColumnReference" as const, column: item.name },
        })),
    ],
    table: database === undefined ? { name } : { database, name },
    ...(where ? { where } : {}),
  };
};

/**
 * The guards of the retyped columns of a guarded profile, in the order of the `after` model, and
 * the changes that are refused or lack an answer (ADR 0065 Decision 6). A change answered
 * `migrate` is the fill's. With an `expansion`, a fallback runs in contract.
 */
const typeChangeGuards = (
  rules: LoweringRules,
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
  altered: ReadonlyMap<string, AlteredTable>,
  { expansion, filled }: { readonly expansion?: Expansion | undefined; readonly filled: Filled },
) => {
  const diagnostics: MigrationDiagnostic[] = [];
  const guards: TypeGuard[] = [];
  // The generated fill of each column that takes the layout, and its loss guard, which precedes it.
  const fills: Update[] = [];
  const fillGuards: TypeGuard[] = [];
  // Each fallback's UPDATE, on the names it runs under, and the failure guard it precedes.
  const fallbacks: (TypeGuard & { readonly update: Update })[] = [];
  if (rules.typeChanges !== "guarded") {
    return { diagnostics, fallbacks, fillGuards, fills, guards };
  }
  const answers = new Map(
    (migration.typeChanges ?? []).map((answer) => [
      JSON.stringify([tableKey(answer.table), answer.column]),
      answer,
    ]),
  );
  for (const { identity } of after.tables) {
    const key = tableKey(identity);
    const table = altered.get(key);
    if (!table) {
      continue;
    }
    const retyped = new Map(
      table.changes.flatMap((change) =>
        change._tag === "ColumnChanged" || change._tag === "ColumnRenamed"
          ? [[change.after.key, change] as const]
          : [],
      ),
    );
    for (const { key: column } of table.after.columns) {
      const pair = retyped.get(column);
      if (!pair) {
        continue;
      }
      const answer = answers.get(
        JSON.stringify([tableKey(table.before.identity), pair.before.key]),
      );
      if (answer?.migrate) {
        continue;
      }
      // The column as expand leaves it, which a fallback and a late guard work on.
      const renamed = expansion?.renamed(table.before.identity, pair.before.key);
      const source = expansion?.expand.after.tables.find(
        ({ identity: item }) => tableKey(item) === key,
      );
      const live = source ?? table.before;
      const liveColumn =
        source?.columns.find((item) => item.key === foldKey(renamed ?? pair.before.name)) ??
        pair.before;
      const change = {
        after: { column: pair.after, schema: after, table: table.after },
        before:
          renamed === undefined
            ? { column: pair.before, schema: before, table: table.before }
            : { column: liveColumn, schema: expansion!.expand.after, table: live },
      };
      const report = (code: "UnresolvedTypeChange" | "UnsupportedTypeChange", reason: string) =>
        diagnostics.push({
          code,
          column: pair.after.name,
          message: `Column ${pair.after.name} of ${relationLabel(identity)}: ${reason}`,
          table: identity,
        });
      const refusal = typeChangeRefusal(change);
      if (refusal !== undefined) {
        report("UnsupportedTypeChange", refusal);
        continue;
      }
      const conversion = typeConversion(change);
      if (typeof conversion !== "object") {
        continue;
      }
      const failure = answer?.failure;
      if ((conversion.convertible && !failure) || (conversion.kept && !answer?.loss)) {
        report(
          "UnresolvedTypeChange",
          `cannot change ${typeLabel(typeOf(pair.before))} to ${typeLabel(typeOf(pair.after))} without a type-change decision; resolve migration decisions with dialect.typeChange (ADR 0042)`,
        );
        continue;
      }
      const fallback = failure && "fallback" in failure ? failure.fallback : undefined;
      const fill = filled.get(tableKey(table.before.identity))?.has(pair.before.key) === true;
      const found = guardPredicates(conversion, {
        failure: !fallback,
        loss: answer?.loss === "guard",
      });
      if (fill) {
        fillGuards.push(...found.map((predicate) => ({ key, predicate, table: live.identity })));
      } else {
        guards.push(
          ...found.map((predicate) =>
            renamed === undefined
              ? { key, predicate, table: table.before.identity }
              : { key, late: true, predicate, table: live.identity },
          ),
        );
      }
      if (fill && fallback && conversion.convertible) {
        fills.push(
          fallbackUpdate(live, pair.after.name, {
            assigned: fallbackFill(
              liveColumn.name,
              conversion.convertible,
              fallbackExpression(fallback.literal, typeOf(pair.before), typeOf(pair.after)),
            ),
          }),
        );
      } else if (fallback && conversion.convertible) {
        fallbacks.push({
          key,
          predicate: conversion.convertible,
          table: live.identity,
          update: fallbackUpdate(live, liveColumn.name, {
            assigned: fallbackExpression(fallback.literal, typeOf(pair.before), typeOf(pair.after)),
            where: { _tag: "NotExpression", operand: conversion.convertible },
          }),
        });
      }
    }
  }
  return { diagnostics, fallbacks, fillGuards, fills, guards };
};

/**
 * The retyped columns, as column keys by previous table key, whose fallback the source type cannot
 * hold: each takes the expand/fill/contract layout (ADR 0065 Decision 8, Precision k).
 */
const filledColumns = (
  rules: LoweringRules,
  migration: DatabaseMigration,
  altered: ReadonlyMap<string, AlteredTable>,
): Filled => {
  const filled = new Map<string, Set<string>>();
  if (rules.typeChanges !== "guarded" || !rules.dataStatements) {
    return filled;
  }
  const tables = new Map(
    [...altered.values()].map((table) => [tableKey(table.before.identity), table]),
  );
  for (const { column, failure, migrate, table } of migration.typeChanges ?? []) {
    const key = tableKey(table);
    const pair = tables
      .get(key)
      ?.changes.find(
        (change) =>
          (change._tag === "ColumnChanged" || change._tag === "ColumnRenamed") &&
          change.before.key === column,
      );
    if (
      !migrate &&
      failure &&
      "fallback" in failure &&
      (pair?._tag === "ColumnChanged" || pair?._tag === "ColumnRenamed") &&
      fallbackPath(typeOf(pair.before), typeOf(pair.after), failure.fallback.literal) === "fill"
    ) {
      filled.set(key, (filled.get(key) ?? new Set()).add(column));
    }
  }
  return filled;
};

/** The subjects of the layout: the migrated ones, and the columns that a generated fill writes. */
const layoutOf = (migrated: Migrated | undefined, filled: Filled): Migrated | undefined => {
  if (!filled.size) {
    return migrated;
  }
  const columns = new Map(migrated?.columns);
  for (const [table, keys] of filled) {
    columns.set(table, new Set([...(columns.get(table) ?? []), ...keys]));
  }
  return { recreated: [], subjects: [], tables: new Set(), ...migrated, columns };
};

/**
 * The statements of phases 2 to 11 of one migration between two schemas. `fallbacks` follow the
 * foreign-key drops, `typeGuards` names the guards each table's `ALTER TABLE` drops,
 * `splitAdditions` adds columns, with their keys, in a statement of their own, and the columns of
 * `notNullFirst` are made `NOT NULL` before their table's `ALTER TABLE`.
 */
const phaseStatements = (
  rules: LoweringRules,
  { after, before, procedures }: Run,
  {
    fallbacks = [],
    notNullFirst = new Map(),
    rows = [],
    splitAdditions = false,
    typeGuards = new Map(),
  }: {
    readonly fallbacks?: readonly PlannedStatement[];
    readonly notNullFirst?: ReadonlyMap<string, readonly DatabaseColumn[]>;
    /** The rows of created tables, each entry with at least one. */
    readonly rows?: readonly TableRows[];
    readonly splitAdditions?: boolean;
    readonly typeGuards?: ReadonlyMap<string, readonly string[]>;
  },
) =>
  Effect.gen(function* () {
    const droppedTables = droppedTablesOf(procedures);
    const droppedKeys = new Set(droppedTables.map((table) => tableKey(table.identity)));
    const altered = alteredOf(procedures);
    const renames = renamesOf([...altered.values()]);
    const declared = new Set((after.namespaces ?? []).map((namespace) => namespace.name));
    const statements: PlannedStatement[] = [];
    const warnings: MigrationWarning[] = [];

    // Phase 2: create and alter databases.
    for (const procedure of procedures) {
      if (procedure._tag === "CreateNamespace") {
        statements.push({
          _tag: "CreateDatabase",
          definition: yield* namespaceStatement(procedure.namespace, rules.model.charsets),
        });
      } else if (procedure._tag === "AlterNamespace") {
        const pair = yield* optionsPair(
          `Database ${procedure.after.name}`,
          procedure.after.options,
          rules.model.charsets,
        );
        statements.push({ _tag: "AlterDatabase", name: procedure.after.name, ...pair! });
      }
    }

    // Phase 3: affected views, dependents first, in one statement.
    const beforeViews = new Map(
      (before.views ?? []).map((view) => [tableKey(view.identity), view]),
    );
    const afterViews = new Map((after.views ?? []).map((view) => [tableKey(view.identity), view]));
    const seed = new Set<string>();
    for (const procedure of procedures) {
      if (procedure._tag === "DropView") {
        seed.add(tableKey(procedure.view.identity));
      } else if (procedure._tag === "ReplaceView") {
        seed.add(tableKey(procedure.before.identity));
      }
    }
    // Relations whose readers are affected: dropped, renamed, or with any column added, removed,
    // renamed or changed, since a view's definition is frozen at creation.
    const changedKeys = new Set(droppedKeys);
    for (const table of altered.values()) {
      if (
        table.before.name !== table.after.name ||
        table.changes.some((change) =>
          ["ColumnAdded", "ColumnChanged", "ColumnRemoved", "ColumnRenamed"].includes(change._tag),
        )
      ) {
        changedKeys.add(tableKey(table.before.identity));
      }
    }
    const readers = viewReaders(beforeViews);
    const affected = affectedViews(readers, changedKeys, seed);
    const viewDrops: TableIdentity[] = [];
    {
      const done = new Set<string>();
      const visit = (key: string): void => {
        if (done.has(key)) {
          return;
        }
        done.add(key);
        for (const reader of readers.get(key) ?? []) {
          visit(reader);
        }
        viewDrops.push(beforeViews.get(key)!.identity);
      };
      for (const key of beforeViews.keys()) {
        if (affected.has(key)) {
          visit(key);
        }
      }
    }
    if (viewDrops.length) {
      statements.push({ _tag: "DropViews", views: viewDrops });
    }

    // Phase 4: foreign keys dropped, one statement per table in `before` order, under their
    // `before` names. Those of surviving tables that phase 9 adds back are kept by `after` key
    // and folded `after` name.
    const foreignKeyDrops = new Map<string, string[]>();
    const foreignKeyAdds = new Map<string, Set<string>>();
    const dropForeignKey = (table: TableIdentity, name: string) => {
      const key = tableKey(table);
      foreignKeyDrops.set(key, [...(foreignKeyDrops.get(key) ?? []), name]);
    };
    const addForeignKey = (table: TableIdentity, name: string) => {
      const key = tableKey(table);
      foreignKeyAdds.set(key, new Set([...(foreignKeyAdds.get(key) ?? []), foldKey(name)]));
    };
    // Changed foreign keys: removed, changed or recreated ones (the physical diff), and equal
    // ones that use a retyped column on either side or reference a key phase 7 drops.
    const byBefore = new Map(
      [...altered.values()].map((table) => [tableKey(table.before.identity), table]),
    );
    const afterTables = new Map(after.tables.map((table) => [tableKey(table.identity), table]));
    const retyped = new Map<string, Set<string>>();
    const keysDropped = new Map<string, readonly (readonly string[])[]>();
    for (const [key, table] of altered) {
      retyped.set(
        key,
        new Set(
          table.changes.flatMap((change) =>
            (change._tag === "ColumnChanged" || change._tag === "ColumnRenamed") &&
            !schemaValueEqual(change.before.dataType, change.after.dataType)
              ? [change.after.key]
              : [],
          ),
        ),
      );
      keysDropped.set(key, keysDroppedBy(rules, table, renames));
    }
    for (const table of before.tables) {
      const beforeKey = tableKey(table.identity);
      if (droppedKeys.has(beforeKey)) {
        continue;
      }
      const alteration = byBefore.get(beforeKey);
      const target = alteration?.after ?? afterTables.get(beforeKey);
      if (target === undefined) {
        continue;
      }
      const afterKey = tableKey(target.identity);
      const diff =
        alteration === undefined ? undefined : constraintDiff(rules, alteration, renames);
      const changed = new Set<string>();
      for (const entry of diff?.drops ?? []) {
        if (entry.constraint.kind === "ForeignKey") {
          changed.add(foldKey(entry.name));
          dropForeignKey(table.identity, entry.original);
        }
      }
      for (const item of diff?.adds ?? []) {
        if (item.kind === "ForeignKey") {
          addForeignKey(target.identity, constraintName(item));
        }
      }
      for (const entry of liveConstraints(rules, table, target, renames)) {
        const item = entry.constraint;
        if (item.kind !== "ForeignKey" || changed.has(foldKey(entry.name))) {
          continue;
        }
        const columns = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
        const referencedKey = tableKey(foreignKeyTarget(item));
        const own = columns(item.properties["columns"]);
        const referenced = columns(item.properties["referencedColumns"]);
        const usesRetyped =
          own.some((column) => retyped.get(afterKey)?.has(column)) ||
          referenced.some((column) => retyped.get(referencedKey)?.has(column));
        const losesKey = (keysDropped.get(referencedKey) ?? []).some(
          (key) =>
            key.length >= referenced.length &&
            referenced.every((column, index) => key[index] === column),
        );
        if (usesRetyped || losesKey) {
          dropForeignKey(table.identity, entry.original);
          addForeignKey(target.identity, entry.name);
        }
      }
    }
    // Foreign keys that connect dropped tables in a cycle.
    const drops = foreignKeyOrder(droppedTables);
    for (const [table, item] of drops.cyclic) {
      dropForeignKey(
        table.identity,
        constraintNames(table, rules.derivedNames).find((entry) => entry.constraint === item)!.name,
      );
    }
    for (const table of before.tables) {
      const names = foreignKeyDrops.get(tableKey(table.identity));
      if (names !== undefined) {
        statements.push({
          _tag: "AlterTable",
          actions: names.map((name) => ({ _tag: "DropForeignKey", name })),
          table: table.identity,
        });
      }
    }

    // Then the type-change fallbacks: no foreign key is left to fire, and nothing is dropped yet.
    statements.push(...fallbacks);

    // Phase 5: drop tables, children first, in one statement or one per table (the profile's
    // `dropTables` form).
    if (droppedTables.length) {
      const tables = drops.ordered.toReversed().map((table) => table.identity);
      if (rules.dropTables === "perTable") {
        statements.push(
          ...tables.map((table): PlannedStatement => ({ _tag: "DropTables", tables: [table] })),
        );
      } else {
        statements.push({ _tag: "DropTables", tables });
      }
      for (const table of tables) {
        warnings.push({
          code: "TableDataLoss",
          message: `Dropping table ${relationLabel(table)} removes all its data.`,
          table,
        });
      }
    }

    // Phase 6: rename tables, in one statement. A rename never moves a table between databases.
    const renamed = [...altered.values()].filter((table) => table.before.name !== table.after.name);
    if (renamed.length) {
      statements.push({
        _tag: "RenameTables",
        pairs: renamed.map((table) => [table.before.identity, table.after.name] as const),
      });
    }

    // Phase 7: alter surviving tables, one statement each, in model order. The supporting
    // indexes of the foreign keys phase 9 adds back are rebuilt explicitly, so the server keeps
    // their names (an index it generated would take the constraint's name).
    const beforeTables = new Map(before.tables.map((table) => [tableKey(table.identity), table]));
    for (const table of after.tables) {
      const key = tableKey(table.identity);
      const added = foreignKeyAdds.get(key) ?? new Set<string>();
      const keyColumns = constraintNames(table, rules.derivedNames).flatMap(
        ({ constraint, kind, name }) =>
          kind === "ForeignKey" &&
          added.has(foldKey(name)) &&
          Array.isArray(constraint.properties["columns"])
            ? [constraint.properties["columns"].map(String)]
            : [],
      );
      const rebuilt = new Set(
        supportIndexes(table, rules.model.usableKeyPart)
          .filter((index) => {
            const columns = index.terms.map((term) =>
              isRecord(term) ? String(term["column"]) : "",
            );
            return keyColumns.some((own) => own.every((column, at) => columns[at] === column));
          })
          .map((index) => foldKey(index.name)),
      );
      const source = beforeTables.get(key);
      const alteration =
        altered.get(key) ??
        (rebuilt.size && source !== undefined
          ? { after: table, before: source, changes: [] }
          : undefined);
      if (alteration !== undefined) {
        const result = yield* alterActions(rules, alteration, renames, rebuilt);
        const actions = [
          ...(typeGuards.get(key) ?? []).map((name) => ({ _tag: "DropCheck" as const, name })),
          ...result.actions,
        ];
        // A column added in the statement that renames another takes that column's key parts. The
        // key of an added `AUTO_INCREMENT` column is the only primary key or new index there.
        const replaced = new Set(
          actions.flatMap((action) => (action._tag === "DropIndex" ? [foldKey(action.name)] : [])),
        );
        const addition = (action: AlterAction) =>
          action._tag === "AddColumn" ||
          action._tag === "AddPrimaryKey" ||
          (action._tag === "AddIndex" && !replaced.has(foldKey(action.element.name!)));
        const groups = splitAdditions
          ? [actions.filter((action) => !addition(action)), actions.filter(addition)]
          : [actions];
        for (const column of notNullFirst.get(key) ?? []) {
          statements.push({
            _tag: "AlterTable",
            actions: [{ _tag: "ModifyColumn", column: yield* notNullDefinition(rules, column) }],
            table: table.identity,
          });
        }
        for (const group of groups) {
          const statement = alterStatement(table.identity, group);
          if (statement !== undefined) {
            statements.push(statement);
          }
        }
        warnings.push(...result.warnings);
      }
    }

    // Phase 8: create tables, referenced tables first. Foreign keys to tables that exist by
    // then are inline; those that close a cycle among new tables wait for phase 9, as do all the
    // `CHECK`s and foreign keys of a table with rows.
    const createdKeys = new Set(
      procedures.flatMap((procedure) =>
        procedure._tag === "CreateTable" ? [tableKey(procedure.table.identity)] : [],
      ),
    );
    const creates = foreignKeyOrder(
      after.tables.filter((table) => createdKeys.has(tableKey(table.identity))),
    );
    const deferred = new Set(creates.cyclic.map(([, item]) => item));
    const inserts = creates.ordered.map((table) => ({
      entries: rows.filter((entry) => tableKey(entry.table) === tableKey(table.identity)),
      table,
    }));
    const filled = new Set<DatabaseTable>();
    for (const { entries, table } of inserts) {
      if (entries.length) {
        filled.add(table);
        for (const { constraint } of constraintNames(table, rules.derivedNames)) {
          deferred.add(constraint);
        }
      }
    }
    for (const table of creates.ordered) {
      statements.push({
        _tag: "CreateTable",
        definition: yield* createTableSyntax(rules, table, declared, deferred),
      });
    }

    // The rows of a baseline, referenced tables first.
    for (const { entries, table } of inserts) {
      for (const { columns, values } of entries) {
        const { name, schema } = table.identity;
        statements.push({
          _tag: "Insert",
          definition: {
            _tag: "Insert",
            columns,
            table: schema === undefined ? { name } : { database: schema, name },
            values,
          },
        });
      }
    }

    // Phase 9: foreign keys added, one statement per table: the deferred ones of new tables in
    // creation order, after the `CHECK`s of a table with rows, then those of surviving tables in
    // model order.
    const surviving = after.tables.filter((table) => !createdKeys.has(tableKey(table.identity)));
    for (const table of [...creates.ordered, ...surviving]) {
      const added = foreignKeyAdds.get(tableKey(table.identity)) ?? new Set<string>();
      const names = new Map(
        constraintNames(table, rules.derivedNames).map((item) => [item.constraint, item.name]),
      );
      const items = foreignKeysOf(table).filter(
        (item) => deferred.has(item) || added.has(foldKey(names.get(item)!)),
      );
      const checks = filled.has(table)
        ? (yield* createTableSyntax(rules, table, declared, new Set())).elements.filter(
            (element): element is CheckElement => element._tag === "Check",
          )
        : [];
      const foreignKeys = yield* Effect.forEach(items, (item) =>
        foreignKeySyntax(rules, table, item, declared),
      );
      const actions: AlterAction[] = [
        ...checks.map((element) => ({ _tag: "AddCheck" as const, element })),
        ...foreignKeys.map((element) => ({ _tag: "AddForeignKey" as const, element })),
      ];
      if (actions.length) {
        statements.push({ _tag: "AlterTable", actions, table: table.identity });
      }
    }

    // Phase 10: create views, dependencies first: new, replaced, and dropped in phase 3 but
    // still desired.
    const viewCreates = new Set([...affected].filter((key) => afterViews.has(key)));
    for (const procedure of procedures) {
      if (procedure._tag === "CreateView") {
        viewCreates.add(tableKey(procedure.view.identity));
      } else if (procedure._tag === "ReplaceView") {
        viewCreates.add(tableKey(procedure.after.identity));
      }
    }
    const views = yield* viewsInDependencyOrder(
      yield* Effect.forEach([...afterViews.values()], (view) => viewSyntax(view, declared)),
    );
    for (const definition of views) {
      if (viewCreates.has(tableKey(relationIdentity(definition.database, definition.name)))) {
        statements.push({ _tag: "CreateView", definition });
      }
    }

    // Phase 11: drop databases after every object they contained.
    for (const procedure of procedures) {
      if (procedure._tag === "DropNamespace") {
        statements.push({ _tag: "DropDatabase", name: procedure.namespace.name });
      }
    }
    return { statements, warnings };
  });

/** `lowerMigration` under a lowering profile; `rows` are those of a baseline. */
export const lowerMigrationOf = (
  rules: LoweringRules,
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
  rows?: readonly TableRows[],
): Effect.Effect<MigrationPlan, EncodeError | MigrationPlanError | SchemaDiffError> =>
  Effect.gen(function* () {
    const fail = (diagnostics: readonly MigrationDiagnostic[]) =>
      Effect.fail(new MigrationPlanError({ diagnostics }));
    // External targets are refused before any other diagnostic or phase construction.
    const externalProcedures = externalProcedureDiagnostics(rules, migration, before, after);
    if (externalProcedures.length) {
      return yield* fail(externalProcedures);
    }
    const migrated = rules.dataStatements ? migratedOf(migration) : undefined;
    const procedures = migration.procedures;
    const virtualTables = virtualTableObjects(before, after);
    if (virtualTables.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: virtualTablesUnsupported(virtualTables, rules.model.subsetName),
        }),
      );
    }
    // ADR 0074: privileges are refused, in the models and in `SetPrivileges` procedures.
    const privileged = privilegeObjects(
      [before, after],
      procedures.flatMap((procedure) => (procedure._tag === "SetPrivileges" ? [procedure] : [])),
    );
    if (privileged.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: `Database model declares privileges unsupported by ${rules.model.subsetName}`,
        }),
      );
    }
    if (declaresDefaultPrivileges([before, after], procedures)) {
      return yield* Effect.fail(
        new EncodeError({
          message: `Database model declares default privileges unsupported by ${rules.model.subsetName}`,
        }),
      );
    }
    const droppedKeys = new Set(
      droppedTablesOf(procedures).map((table) => tableKey(table.identity)),
    );
    const altered = alteredOf(procedures);

    const early: MigrationDiagnostic[] = [
      ...procedures.flatMap(procedureDiagnostics),
      ...[...altered.values()].flatMap(alterationDiagnostics),
      // ADR 0028: external enums never produce procedures, so the models are checked.
      ...enumObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedEnum",
        message: `${item.label} cannot be written: the ${rules.model.subsetName} subset has no enum types yet; remove the enum`,
        table: item.identity,
      })),
      // ADR 0029: comments are refused by name, in the models and in `SetComment` procedures.
      ...commentObjects(
        [before, after],
        procedures.flatMap((procedure) =>
          procedure._tag === "SetComment" ? [procedure.target] : [],
        ),
      ).map((item): MigrationDiagnostic => ({
        code: "UnsupportedComment",
        message: `${item.label}: comments are not supported in ${rules.model.subsetName} yet; remove the comment`,
        table: item.identity,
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
        message: `Security label on ${item.description} cannot be written: the ${rules.model.subsetName} subset has no security labels yet; remove it`,
        table: item.identity,
      })),
      ...eventTriggerObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedEventTrigger",
        message: `Event trigger ${item.name} cannot be written: the ${rules.model.subsetName} subset has no event triggers yet; remove the event trigger`,
        table: { name: item.name },
      })),
      ...languageObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedLanguage",
        message: `Language ${item.name} cannot be written: the ${rules.model.subsetName} subset has no procedural languages yet; remove the language`,
        table: { name: item.name },
      })),
      ...transformObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedTransform",
        message: `Transform for ${JSON.stringify(item.type)} language ${item.language} cannot be written: the ${rules.model.subsetName} subset has no transforms yet; remove the transform`,
        table: { name: item.language },
      })),
      ...accessMethodObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedAccessMethod",
        message: `Access method ${item.name} cannot be written: the ${rules.model.subsetName} subset has no access methods yet; remove the access method`,
        table: { name: item.name },
      })),
      ...publicationObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedPublication",
        message: `Publication ${item.name} cannot be written: the ${rules.model.subsetName} subset has no publications yet; remove it`,
        table: { name: item.name },
      })),
      ...publicationMemberObjects([before, after], procedureMembers(procedures)).map(
        (item): MigrationDiagnostic => ({
          code: "UnsupportedPublication",
          message: `Member ${publicationMemberLabel(item)} of publication ${item.publication} cannot be written: the ${rules.model.subsetName} subset has no publications yet; remove it`,
          table: item.table,
        }),
      ),
      ...subscriptionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedSubscription",
        message: `Subscription ${item.name} cannot be written: the ${rules.model.subsetName} subset has no subscriptions yet; remove it`,
        table: { name: item.name },
      })),
      ...conversionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedConversion",
        message: `Conversion ${item.name} cannot be written: the ${rules.model.subsetName} subset has no conversions yet; remove the conversion`,
        table: { name: item.name },
      })),
      ...operatorObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedOperator",
        message: `Operator ${operatorLabel(item)} cannot be written: the ${rules.model.subsetName} subset has no operators yet; remove the operator`,
        table: item.identity,
      })),
      ...castObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedCast",
        message: `Cast from type ${JSON.stringify(item.source)} to type ${JSON.stringify(item.target)} cannot be written: the ${rules.model.subsetName} subset has no casts yet; remove the cast`,
        table: { name: JSON.stringify(item.source) },
      })),
      ...operatorFamilyObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedOperatorFamily",
        message: `Operator family ${operatorFamilyLabel(item)} cannot be written: the ${rules.model.subsetName} subset has no operator families yet; remove the operator family`,
        table: item.identity,
      })),
      ...textSearchObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedTextSearch",
        message: `${textSearchLabel(item).replace("text search", "Text search")} cannot be written: the ${rules.model.subsetName} subset has no text search objects yet; remove it`,
        table: item.identity,
      })),
      ...foreignDataObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedForeignData",
        message: `${foreignDataLabel(item)} cannot be written: the ${rules.model.subsetName} subset has no foreign data yet; remove it`,
        table: { name: item.kind === "userMapping" ? item.server : item.name },
      })),
      ...ruleObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedRule",
        message: `Rule ${item.name} on ${item.target.name} cannot be written: the ${rules.model.subsetName} subset has no rules yet; remove the rule`,
        table: item.identity,
      })),
      ...policyObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedPolicy",
        message: `Policy ${item.name} on ${item.target.name} cannot be written: the ${rules.model.subsetName} subset has no policies yet; remove the policy`,
        table: item.identity,
      })),
      ...statisticsObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedStatistics",
        message: `Statistics ${item.name} on ${item.target.name} cannot be written: the ${rules.model.subsetName} subset has no extended statistics; remove the statistics`,
        table: item.identity,
      })),
      // ADR 0026: external extensions never produce procedures, so the models are checked.
      ...extensionObjects(before, after).map((item): MigrationDiagnostic => ({
        code: "UnsupportedExtension",
        message: `Extension ${item.name} cannot be written: the ${rules.model.subsetName} subset has no extensions yet; remove the extension`,
        table:
          item.schema === undefined
            ? { name: item.name }
            : { name: item.name, schema: item.schema },
      })),
      // ADR 0024: externals never produce procedures, so the models are checked. Every external
      // but a table is refused by name under every profile; an external table is refused under a
      // closed profile, and under an open one proceeds to the strict `rules.fromDatabaseSchema`
      // validation below. No external is ever lowered.
      ...externalObjects(before, after).flatMap((item): MigrationDiagnostic[] => {
        if (item.function !== undefined) {
          return [
            {
              code: "UnsupportedExternal",
              message: `${item.label} cannot be written: the ${rules.model.subsetName} subset has no external functions yet; remove the external declaration`,
              table: item.identity,
            },
          ];
        }
        const isTable = [before, after].some(({ externals }) =>
          externals?.tables?.some(({ identity }) => identity === item.identity),
        );
        return rules.model.supportsExternalTables && isTable
          ? []
          : [
              {
                code: "UnsupportedExternal",
                message: `${item.label} cannot be written: the ${rules.model.subsetName} subset has no external objects yet; remove the external declaration`,
                table: item.identity,
              },
            ];
      }),
      ...reservedNames(rules, after),
      ...foreignKeyDiagnostics(rules, after),
    ];
    // A surviving foreign key cannot reference a dropped table.
    for (const table of after.tables) {
      for (const item of foreignKeysOf(table)) {
        const target = foreignKeyTarget(item);
        if (droppedKeys.has(tableKey(target))) {
          early.push({
            code: "RetainedForeignKey",
            message: `A foreign key of ${relationLabel(table.identity)} still references ${relationLabel(target)}, which is dropped; update REFERENCES in the desired schema, then refresh decisions with --merge-decisions`,
            table: table.identity,
          });
        }
      }
    }
    early.push(...viewDiagnostics(after));
    if (early.length) {
      return yield* fail(early);
    }
    // Lowering refuses exactly what materialization refuses. Core's default baseline
    // `{ tables: [] }` is the empty database (ADR 0010 Decision 6). Under an open
    // profile these calls also validate the externals strictly, through `fromDatabaseSchema`'s
    // shared gateway. Their returned statements — `DECLARE EXTERNAL` included — are validation
    // only and are never appended: DECLARE EXTERNAL stays outside the migration statement
    // allowlist (ADR 0065 Decision 10.4), and no external CREATE, ALTER, DROP or RENAME is
    // lowered. The plan holds managed procedures and qualified references only.
    yield* rules.fromDatabaseSchema(emptyBaseline(before));
    yield* rules.fromDatabaseSchema(emptyBaseline(after));
    const nameScope = rules.model.constraintNameScope;
    const derived: MigrationDiagnostic[] = [
      ...longDerivedNames(after, rules.derivedNames).map((issue): MigrationDiagnostic => ({
        code: "DerivedNameTooLong",
        message: `The derived ${issue.kind === "Check" ? "CHECK" : "foreign-key"} name ${issue.name} of ${relationLabel(issue.table)} exceeds ${maxNameLength} characters; name the constraint with CONSTRAINT name`,
        table: issue.table,
      })),
      ...derivedNameCollisions(after, rules.derivedNames, nameScope).map(
        (issue): MigrationDiagnostic => ({
          code: "DerivedNameCollision",
          message: `The derived ${issue.kind === "Check" ? "CHECK" : "foreign-key"} name ${issue.name} of ${relationLabel(issue.table)} is another constraint's name in ${nameScope.within}; name the constraint with CONSTRAINT name`,
          table: issue.table,
        }),
      ),
    ];
    if (derived.length) {
      return yield* fail(derived);
    }
    const filled = filledColumns(rules, migration, altered);
    const layout = layoutOf(migrated, filled);
    const expansion =
      layout === undefined ? undefined : expansionOf(rules, migration, layout, before, after);
    if (expansion?.diagnostics.length) {
      return yield* fail(expansion.diagnostics);
    }
    const typeChanges = typeChangeGuards(rules, migration, before, after, altered, {
      expansion,
      filled,
    });
    if (typeChanges.diagnostics.length) {
      return yield* fail(typeChanges.diagnostics);
    }

    const declaredGuards = [...(migration.dropGuards ?? []).entries()].map(
      // Drop guards are numbered per script. The check fails on a row or a non-NULL value and
      // keeps data out until the drop, which removes it.
      ([index, guard]): PlannedStatement => ({
        _tag: "Guard",
        ...(guard.column === undefined ? {} : { column: guard.column }),
        name: guardName(index + 1),
        table: guard.table,
      }),
    );
    // Then the type-change guards, in the same sequence: on the names before the migration, except
    // those of a column that expand renames, which open contract. The ALTER TABLE that converts
    // the column drops them.
    const typeGuards = new Map<string, string[]>();
    let guards = declaredGuards.length;
    const numbered = ({ predicate, table }: TypeGuard) => {
      guards += 1;
      return { _tag: "Guard" as const, name: guardName(guards), predicate, table };
    };
    const guard = (item: TypeGuard): PlannedStatement => {
      const statement = numbered(item);
      typeGuards.set(item.key, [...(typeGuards.get(item.key) ?? []), statement.name]);
      return statement;
    };
    const leading = [
      ...declaredGuards,
      ...typeChanges.guards.filter((item) => !item.late).map(guard),
    ];
    // A loss guard of a generated fill follows expand, on the column that contract drops with it.
    const fills = [
      ...typeChanges.fillGuards.map(numbered),
      ...typeChanges.fills.map((definition) => ({ _tag: "Update" as const, definition })),
    ];
    const late = typeChanges.guards.filter((item) => item.late).map(guard);
    // Each fallback with its failure guard, which can only be added once every value converts.
    const fallbacks = typeChanges.fallbacks.flatMap(({ update, ...item }) => [
      { _tag: "Update" as const, definition: update },
      guard(item),
    ]);

    if (expansion === undefined) {
      const plan = yield* phaseStatements(
        rules,
        { after, before, procedures },
        { fallbacks, ...(rows === undefined ? {} : { rows }), typeGuards },
      );
      return { statements: [...leading, ...plan.statements], warnings: plan.warnings };
    }
    const expand = yield* phaseStatements(rules, expansion.expand, { splitAdditions: true });
    const contract = yield* phaseStatements(rules, expansion.contract, {
      fallbacks,
      notNullFirst: expansion.unfilled,
      typeGuards,
    });
    return {
      phases: {
        contract: leading.length + expand.statements.length + fills.length,
        ...(migrated === undefined ? { generated: true } : {}),
        ...(expansion.recreated.length ? { recreated: expansion.recreated } : {}),
        subjects: expansion.subjects,
      },
      statements: [...leading, ...expand.statements, ...fills, ...late, ...contract.statements],
      warnings: [...expand.warnings, ...contract.warnings, ...expansion.warnings],
    };
  });
