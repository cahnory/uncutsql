import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  functionKey,
  operatorClassKey,
  operatorKey,
  policyKey,
  ruleKey,
  schemaValueEqual,
  statisticsKey,
  tableKey,
  temporaryName,
  textSearchKey,
  triggerKey,
  virtualTableObjects,
} from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseEnum,
  DatabaseExtension,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseMigration,
  DatabaseNamespace,
  DatabaseOperator,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseType,
  DatabaseView,
  MigrationProcedure,
  SchemaDiffError,
  SchemaValue,
  TableAlteration,
  TableIdentity,
  TypeChangeAnswer,
} from "@uncutsql/core";
import { compareCodePoints, isRecord, stringList } from "@uncutsql/core/utils";

import type { AlterFunctionOption } from "../codecs/alter-function.ts";
import type { IdentityColumnConstraint, SequenceOption } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { fromDatabaseSchema } from "../database.ts";
import { aggregateRefusals, aggregateSignatureOf, routineSyntax } from "../model/aggregates.ts";
import { indexUsesColumn, keyUsesColumn, plainIndexProperties } from "../model/alter-index.ts";
import { ownerKey } from "../model/alter-types.ts";
import {
  collateKind,
  columnConstraintSyntax,
  foreignKeyReferences,
  hasOwnIndex,
  tableConstraintSyntax,
} from "../model/constraints.ts";
import { dataTypeLabel, fromDataType, isEnumDataType } from "../model/data-type.ts";
import type { DataType } from "../model/data-type.ts";
import { castFunction, isCastFunction } from "../model/declared-casts.ts";
import { dependencyOrder, referencedTypes } from "../model/domains.ts";
import type { CreationGroup } from "../model/domains.ts";
import { enumTypeSyntax, orderEnums } from "../model/enums.ts";
import { extensionByName } from "../model/extensions/catalog.ts";
import {
  extensionSchema,
  fixedExtensionSchema,
  orderExtensions,
} from "../model/extensions/declarations.ts";
import type { ExtensionEntry } from "../model/extensions/entry.ts";
import { wrapperReference } from "../model/foreign-data.ts";
import { isForeignTable } from "../model/foreign-tables.ts";
import {
  calledFunctionKeys,
  calledOperatorKeys,
  functionDependents,
  operatorDependents,
  textSearchDependents,
} from "../model/function-calls.ts";
import type { FunctionDependent } from "../model/function-calls.ts";
import { resolveSetting } from "../model/function-settings.ts";
import {
  argumentsOf,
  isAggregate,
  isProcedure,
  isProperties,
  lateFunctionKeys,
  orderFunctions,
  replaceableInPlace,
  typeSyntax,
} from "../model/functions.ts";
import {
  defaultNamespace,
  isPredefined,
  ownerOption,
  predefinedOption,
} from "../model/identity.ts";
import {
  attachedToOption,
  includeOption,
  indexSyntax,
  termColumn,
  withoutAlterOptions,
} from "../model/indexes.ts";
import { parentsFirst, parentsOf } from "../model/inheritance.ts";
import { functionText } from "../model/labels.ts";
import { languageFunctionNames } from "../model/languages.ts";
import { materializedPropertyStatements } from "../model/materialized-views.ts";
import { modelClassUses } from "../model/operator-class-uses.ts";
import type { ClassRef } from "../model/operator-class-uses.ts";
import { isMemberFunction, isMemberOperator } from "../model/operator-family-members.ts";
import { isOperatorFunction, operatorFunctions } from "../model/operators.ts";
import { hasDerivedName, indexWritings, writingKey } from "../model/partition-index-writing.ts";
import type { IndexWriting } from "../model/partition-index-writing.ts";
import { attachedToOf } from "../model/partition-indexes.ts";
import { isPartitioned } from "../model/partitioning.ts";
import { transformId, transformText, transformUsers } from "../model/routine-transforms.ts";
import { defaultSyntax, integerLimits, sequenceSyntax } from "../model/sequences.ts";
import {
  accessMethodOf,
  accessMethodOption,
  knownKeys,
  partitionByOption,
  propertyActionsOf,
  unloggedOption,
  unsupportedOptionKeys,
} from "../model/table-options.ts";
import {
  columnSyntax,
  foreignTableSyntax,
  indexPropertyStatements,
  tableAdditionConstraints,
  tableSyntax,
  withWrittenTablespace,
} from "../model/tables.ts";
import { namedTextSearchKeys, textSearchScopeOf } from "../model/text-search-uses.ts";
import {
  clauseTransforms,
  cycleFunctions,
  functionsOf,
  orderWithTransforms,
  withoutClause,
} from "../model/transform-order.ts";
import { triggerStateOf, withTriggerState } from "../model/trigger-states.ts";
import {
  orderTriggers,
  triggerStatements,
  withoutUnreproducibleStates,
} from "../model/triggers.ts";
import { ofTypeOf } from "../model/typed-tables.ts";
import { createTypeStatements, ownerOf } from "../model/types.ts";
import { viewIndexes } from "../model/view-indexes.ts";
import {
  isMaterialized,
  rewriteReferences,
  viewDefaultStatements,
  viewSyntax,
} from "../model/views.ts";
import { virtualTablesUnsupported } from "../model/virtual-tables.ts";
import { accessMethodOperations, splitMethodSettings } from "./access-methods.ts";
import {
  applyRenames,
  identitySequence,
  physicalConstraints,
  sameDefinition,
  sameIndexDefinition,
} from "./canonical.ts";
import { castName, castOperations } from "./cast-objects.ts";
import {
  castable,
  declaredAssignment,
  enumRetype,
  involvesExtensionType,
  keepsEveryValue,
  migrationCastable,
  outsideClosedList,
} from "./casts.ts";
import type { DeclaredCastList } from "./casts.ts";
import { collationOperations } from "./collation-changes.ts";
import { columnPropertyChanges } from "./column-properties.ts";
import {
  columnSlot,
  commentOperations,
  constraintSlot,
  indexSlot,
  splitIndexComments,
} from "./comments.ts";
import type { CommentPhase } from "./comments.ts";
import { indexSteps, inTransaction, optedIn } from "./concurrent.ts";
import type { AddedForeignKey, IndexCreate, IndexDrop } from "./concurrent.ts";
import { conversionOperations } from "./conversions.ts";
import { domainOperations, placeDomains } from "./domain-changes.ts";
import {
  bodyNames,
  carriedProcedures,
  enumKeyOf,
  enumRenames,
  newValueDiagnostics,
  rebuiltEnums,
  removedLabelDiagnostics,
  usesEnum,
} from "./enum-changes.ts";
import type { RebuiltEnum } from "./enum-changes.ts";
import { eventTriggerOperations } from "./event-triggers.ts";
import { planMembers } from "./extension-members.ts";
import { foreignDataOperations } from "./foreign-data.ts";
import {
  columnOptionChanges,
  tableOptionChanges,
  withRecreatedForeignTables,
} from "./foreign-tables.ts";
import { alterActions, routineOwner } from "./function-changes.ts";
import {
  indexAlterations,
  isKeyConstraint,
  keyPropertiesOf,
  withoutIndexProperties,
  withoutKeyIndexProperties,
} from "./index-properties.ts";
import { childrenFirst, planInheritance } from "./inheritance.ts";
import { languageOperations } from "./languages.ts";
import {
  checkName,
  derivedNameCollisions,
  excludeColumns,
  expressionColumns,
  identitySequenceNameOf,
  implicitSequenceCollisions,
  label,
  namedConstraints,
  notNullName,
  primaryKeyColumns,
  primaryKeyName,
  resolvedIdentity,
  resolvedTableKey,
  schemaOf,
  sequencePersistenceProperty,
  tableConstraintNames,
  uniqueName,
} from "./names.ts";
import { operatorFamilyOperations } from "./operator-families.ts";
import { operatorName, operatorOperations } from "./operators.ts";
import { attachOperation } from "./partition-indexes.ts";
import type { AttachedCreate } from "./partition-indexes.ts";
import { afterRenames, fillSubjects, relaxedColumn, takenNames, temporaryNames } from "./phases.ts";
import type { RetypedColumn } from "./phases.ts";
import { MigrationPlanError } from "./plan.ts";
import type {
  FunctionSignature,
  Generation,
  MigrationDiagnostic,
  MigrationOperation,
  MigrationPlan,
  MigrationStep,
  MigrationWarning,
} from "./plan.ts";
import { policyOperations } from "./policies.ts";
import { defaultPrivilegeOperations, privilegeOperations } from "./privileges.ts";
import { publicationOperations } from "./publications.ts";
import { ruleOperations } from "./rules.ts";
import { schemaRename } from "./schema-renames.ts";
import { securityLabelOperations } from "./security-labels.ts";
import { statisticsOperations } from "./statistics.ts";
import { subscriptionOperations } from "./subscriptions.ts";
import { namedIndex, propertyChanges } from "./table-properties.ts";
import { columnNumberWarnings, copyColumn, tailNames } from "./tail.ts";
import { textSearchOperations } from "./text-search.ts";
import { transformOperations } from "./transforms.ts";
import { triggerStateOperations } from "./trigger-states.ts";
import { typeAlterations, withoutTypedColumns } from "./type-alterations.ts";
import { generatedReaders, typeChangeAction, typeConversion } from "./type-change.ts";
import { materializedChanges, viewInPlace } from "./view-changes.ts";
import type { MaterializedStatement } from "./view-changes.ts";
import type { ViewInPlace } from "./view-changes.ts";

/*
 * Lowering of ADR 0004 Decisions 1, 2 and 4: drop guards, namespaces, whole tables (with their
 * indexes and deferred foreign keys), table renames, column additions, removals, renames, type,
 * collation, NOT NULL, default, identity and generation changes, the physical constraint set
 * compared modulo renames, index changes of surviving tables and views, the sequence phases
 * 6a, 7b, 8b and 11b of ADR 0022 Decision 5, and the function phases 7c, 8c and 9b of ADR 0023
 * Decision 6 with the rules they add to phases 3, 4, 6, 6a, 9, 11 and 12, the extension
 * phases 2b and 12b of ADR 0026 Decision 5, the trigger phases 2c and 12a of ADR 0027
 * Decision 4, the enum phases 2d and 9c of ADR 0028 Decision 4, and the comment phase 12c of
 * ADR 0029 Decision 3. A removal answered `migrate` splits the same operations into the expand
 * and contract of ADR 0047 Decision 2.
 */

/** Names reserved for the history table and the drop guard (Decisions 4 and 5). */

const reservedPrefix = "__uncutsql_";

/**
 * The relations a view reads: every FROM table reference, always schema-qualified in a model. A
 * reference to a CTE of the query reads no relation; the tables in the CTE bodies do.
 */
export const viewReferences = (view: DatabaseView): readonly TableIdentity[] => {
  const found = new Map<string, TableIdentity>();
  rewriteReferences(view.query, (node, cte) => {
    if (!cte && typeof node["table"] === "string") {
      const identity = {
        name: node["table"],
        schema: typeof node["schema"] === "string" ? node["schema"] : defaultNamespace,
      };
      found.set(resolvedTableKey(identity), identity);
    }
    return node;
  });
  return [...found.values()];
};

/** Whether a namespace has a catalog or an option other than `postgresql:predefined` and the owner. */
const unsupportedNamespace = (namespace: DatabaseNamespace): boolean =>
  namespace.identity.catalog !== undefined ||
  Object.entries(namespace.options ?? {}).some(
    ([key, value]) =>
      !(key === predefinedOption && value === true) &&
      !(key === ownerOption && typeof value === "string"),
  );

/** The owner a namespace records, or `undefined` for the running role. */
const namespaceOwner = (namespace: DatabaseNamespace): string | undefined => {
  const role = namespace.options?.[ownerOption];
  return typeof role === "string" ? role : undefined;
};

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
  /** The names of the constraints the model leaves unnamed, collisions between them included. */
  const derivedNames = new Map(
    namedConstraints(table).flatMap((item) =>
      item.constraint === undefined ? [] : [[item.constraint, item.name] as const],
    ),
  );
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
          case "Exclude":
            return withName(item, () => derivedNames.get(item) ?? "");
          case "PrimaryKey":
            return withName(item, () => primaryKeyName(name));
          case "Unique":
            return withName(item, () =>
              uniqueName(name, [...columns, ...stringList(item.properties["include"])]),
            );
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
    const identity = resolvedIdentity(table.identity);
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
      report(resolvedIdentity(view.identity), "View", view.name);
    }
  }
  for (const item of model.enums ?? []) {
    if (reserved(item.name)) {
      report(resolvedIdentity(item.identity), "Type", item.name);
    }
  }
  return diagnostics;
};

/**
 * The owners of a JSON-restored model that PostgreSQL refuses (ADR 0022 Decision 2): a table in
 * another schema (`SequenceOwnerSchema`), or a view or an index (`SequenceOwnerNotTable`).
 */
const sequenceOwnerDiagnostics = (
  model: DatabaseSchema,
  skip: ReadonlySet<string> = new Set(),
): readonly MigrationDiagnostic[] => {
  const tables = new Set(model.tables.map((table) => resolvedTableKey(table.identity)));
  const others = new Map<string, string>();
  for (const view of model.views ?? []) {
    others.set(
      resolvedTableKey(view.identity),
      isMaterialized(view) ? "a materialized view" : "a view",
    );
  }
  for (const table of model.tables) {
    for (const index of table.indexes ?? []) {
      others.set(
        resolvedTableKey({
          name: index.name,
          schema: schemaOf(table.identity),
        }),
        "an index",
      );
    }
  }
  return (model.sequences ?? []).flatMap((sequence): MigrationDiagnostic[] => {
    const owner = sequence.owner;
    if (owner === undefined || skip.has(resolvedTableKey(sequence.identity))) {
      return [];
    }
    const identity = resolvedIdentity(sequence.identity);
    const ownerLabel = `${label(owner.table)}.${owner.column}`;
    if (schemaOf(owner.table) !== identity.schema) {
      return [
        {
          code: "SequenceOwnerSchema",
          message: `Sequence ${label(identity)} is owned by ${ownerLabel}, in another schema, which PostgreSQL refuses; own it by a column of schema ${identity.schema} or remove the owner`,
          table: identity,
        },
      ];
    }
    const key = resolvedTableKey(owner.table);
    const other = tables.has(key) ? undefined : others.get(key);
    return other === undefined
      ? []
      : [
          {
            code: "SequenceOwnerNotTable",
            message: `Sequence ${label(identity)} is owned by ${ownerLabel}, but ${owner.table.name} is ${other}, not a table; own it by a table column or remove the owner`,
            table: identity,
          },
        ];
  });
};

/** Whether a sequence model is unlogged (the `unlogged: true` key of its definition). */
const sequenceUnlogged = (sequence: DatabaseSequence): boolean =>
  (sequence.definition as { readonly unlogged?: unknown })["unlogged"] === true;

/** The role a sequence model records as its owner (Decision 2.5), or `undefined`. */
const sequenceRole = (sequence: DatabaseSequence): string | undefined => {
  const role = (sequence.definition as { readonly [key: string]: unknown })[ownerOption];
  return typeof role === "string" ? role : undefined;
};

/** The role a table of `model` records as its owner, or `undefined`. */
const tableRole = (model: DatabaseSchema, identity: TableIdentity): unknown =>
  model.tables.find((item) => resolvedTableKey(item.identity) === resolvedTableKey(identity))
    ?.options?.[ownerOption];

/** The resolved parameters of a sequence definition, or `undefined` for a malformed one. */
const resolvedSequence = (definition: { readonly [key: string]: SchemaValue }) =>
  identitySequence(definition, { name: String(definition["dataType"]) });

/**
 * The `ALTER SEQUENCE` parameters that turn one sequence definition into another (Decision 5,
 * phase 8b): `AS` when the type changes, then every resolved parameter that differs from what
 * PostgreSQL keeps. Changing the type resets a bound that was the old type's limit to the new
 * type's (P7b), so such a bound needs no clause. An omitted bound is reset with
 * `NO MINVALUE`/`NO MAXVALUE`; `START` moves with the bounds in the same statement.
 */
const sequenceChange = (
  before: { readonly [key: string]: SchemaValue },
  after: { readonly [key: string]: SchemaValue },
): {
  readonly options: readonly SequenceOption[];
  readonly start: boolean;
  readonly type?: string;
} => {
  const old = resolvedSequence(before);
  const next = resolvedSequence(after);
  const type = before["dataType"] === after["dataType"] ? undefined : String(after["dataType"]);
  if (old === undefined || next === undefined) {
    return {
      options: [],
      start: false,
      ...(type === undefined ? {} : { type }),
    };
  }
  const oldLimits = integerLimits[String(before["dataType"])];
  const newLimits = integerLimits[String(after["dataType"])];
  const kept = { ...old };
  if (type !== undefined && oldLimits !== undefined && newLimits !== undefined) {
    if (old.minValue === oldLimits[0]) {
      kept.minValue = newLimits[0];
    }
    if (old.maxValue === oldLimits[1]) {
      kept.maxValue = newLimits[1];
    }
  }
  const options: SequenceOption[] = [];
  if (kept.increment !== next.increment) {
    options.push({ _tag: "Increment", value: String(next.increment) });
  }
  if (kept.minValue !== next.minValue) {
    options.push(
      after["minValue"] === undefined
        ? { _tag: "NoMinValue" }
        : { _tag: "MinValue", value: String(next.minValue) },
    );
  }
  if (kept.maxValue !== next.maxValue) {
    options.push(
      after["maxValue"] === undefined
        ? { _tag: "NoMaxValue" }
        : { _tag: "MaxValue", value: String(next.maxValue) },
    );
  }
  const start = kept.start !== next.start;
  if (start) {
    options.push({ _tag: "Start", value: String(next.start) });
  }
  if (kept.cache !== next.cache) {
    options.push({ _tag: "Cache", value: String(next.cache) });
  }
  if (kept.cycle !== next.cycle) {
    options.push({ _tag: "Cycle", cycle: next.cycle });
  }
  return { options, start, ...(type === undefined ? {} : { type }) };
};

/** The sequence a `nextval` default reads, or `undefined`. */
const nextValueOf = (column: DatabaseColumn): TableIdentity | undefined => {
  const expression = findKind(column, "Default")?.properties["expression"];
  if (
    typeof expression !== "object" ||
    expression === null ||
    Array.isArray(expression) ||
    (expression as { readonly [key: string]: SchemaValue })["_tag"] !== "NextValue"
  ) {
    return undefined;
  }
  const sequence = (expression as { readonly [key: string]: SchemaValue })["sequence"];
  if (typeof sequence !== "object" || sequence === null || Array.isArray(sequence)) {
    return undefined;
  }
  const { name, schema } = sequence as { readonly [key: string]: SchemaValue };
  return typeof name === "string" && typeof schema === "string" ? { name, schema } : undefined;
};

const ownerKeyOf = (sequence: DatabaseSequence): string | undefined =>
  sequence.owner === undefined
    ? undefined
    : JSON.stringify([resolvedTableKey(sequence.owner.table), sequence.owner.column]);

// ---------------------------------------------------------------------------
// Functions (ADR 0023 Decision 6).

/**
 * The `UnsupportedFunction` diagnostics of a JSON-restored function outside ADR 0023 Decision 3:
 * another language, a type outside the subset, or a configuration parameter PostgreSQL refuses.
 */
const functionDiagnostics = (fn: DatabaseFunction): readonly MigrationDiagnostic[] => {
  const problems: string[] = [];
  const language = fn.definition["language"];
  // An aggregate has no language, result or settings of its own: its arguments are what is checked.
  if (!isAggregate(fn) && (typeof language !== "string" || language === "")) {
    problems.push("has no language");
  }
  const returns = fn.definition["returns"];
  const resultTypes = isAggregate(fn)
    ? []
    : isProperties(returns)
      ? Array.isArray(returns["table"])
        ? returns["table"].map((column) => (isProperties(column) ? column["type"] : null))
        : [returns["type"]]
      : [];
  const argumentTypes = argumentsOf(fn).map((argument) => argument["type"]);
  if (
    resultTypes.some((type) => typeSyntax(type) === undefined) ||
    argumentTypes.some((type) => typeSyntax(type) === undefined)
  ) {
    problems.push("uses a type outside the PostgreSQL subset; use a supported type");
  }
  const configuration = fn.definition["set"];
  if (
    configuration !== undefined &&
    (!isProperties(configuration) ||
      Object.entries(configuration).some(
        ([name, value]) =>
          !("name" in resolveSetting(name)) ||
          (typeof value !== "string" && !(isProperties(value) && value["fromCurrent"] === true)),
      ))
  ) {
    problems.push("sets a configuration parameter PostgreSQL does not accept; remove the setting");
  }
  return problems.map((problem) => ({
    code: "UnsupportedFunction" as const,
    message: `Function ${functionText(fn)} ${problem}`,
    table: resolvedIdentity(fn.identity),
  }));
};

/** Whether a change can change what the function returns: anything but cost, rows or parallel. */
export const changesResults = (before: DatabaseFunction, after: DatabaseFunction): boolean => {
  const behavior = (fn: DatabaseFunction) => {
    const {
      cost: _cost,
      [ownerOption]: _owner,
      parallel: _parallel,
      rows: _rows,
      ...rest
    } = fn.definition;
    return rest;
  };
  return !schemaValueEqual(behavior(before), behavior(after));
};

/** The `DROP FUNCTION` name and input types of a function. */
const functionSignature = (fn: DatabaseFunction): Effect.Effect<FunctionSignature, EncodeError> =>
  Effect.gen(function* () {
    if (isAggregate(fn)) {
      return {
        aggregate: yield* aggregateSignatureOf(fn),
        identity: resolvedIdentity(fn.identity),
        types: [],
      };
    }
    const types: TypeName[] = [];
    for (const entry of fn.signature) {
      const type = fromDataType(entry);
      // A pseudo-type (`internal`, `anyelement`) is no data type: the subset writes it as it is.
      const written = Result.isFailure(type) ? typeSyntax(entry) : type.success;
      if (written === undefined) {
        return yield* Effect.fail(
          new EncodeError({
            message: `Function ${functionText(fn)}: ${Result.isFailure(type) ? type.failure.message : "unsupported type"}`,
          }),
        );
      }
      types.push(written as TypeName);
    }
    return {
      identity: resolvedIdentity(fn.identity),
      ...(isProcedure(fn) ? { procedure: true as const } : {}),
      types,
    };
  });

/** A move of an extension the catalog marks not relocatable is refused (ADR 0061 Decision 13.4). */
export const extensionMoveDiagnostics = (
  procedure: Extract<MigrationProcedure, { readonly _tag: "MoveExtension" }>,
  lookup: (name: string) => ExtensionEntry | undefined = extensionByName,
): readonly MigrationDiagnostic[] => {
  const { name } = procedure.before;
  const schema = extensionSchema(procedure.before);
  return lookup(name)?.relocatable === false
    ? [
        {
          code: "UnsupportedExtensionChange",
          message: `Extension ${name} moves from schema ${schema} to ${extensionSchema(procedure.after)}: the extension is not relocatable, so PostgreSQL refuses ALTER EXTENSION … SET SCHEMA`,
          table: { name, schema },
        },
      ]
    : [];
};

/**
 * The extension operations of ADR 0026 Decision 5: `ensure` (creates and version updates) in
 * requirement then name order, and `drop` in the reverse order. External extensions never produce
 * procedures. `lookup` is replaceable because no catalog entry requires another.
 */
export const extensionOperations = (
  procedures: readonly MigrationProcedure[],
  lookup: (name: string) => ExtensionEntry | undefined = extensionByName,
): {
  readonly drop: readonly MigrationOperation[];
  readonly ensure: readonly MigrationOperation[];
} => {
  const ensured = new Map<DatabaseExtension, MigrationOperation[]>();
  const removed: DatabaseExtension[] = [];
  for (const procedure of procedures) {
    if (procedure._tag === "CreateExtension") {
      const { name, schema, version } = procedure.extension;
      ensured.set(procedure.extension, [
        {
          _tag: "CreateExtension",
          definition: {
            _tag: "CreateExtension",
            ifNotExists: false,
            name,
            // An extension with a fixed schema (`plpgsql`, the procedural languages) lives in
            // `pg_catalog`, which `SCHEMA` cannot name here (ADR 0061 Decision 13.4, ADR 0073 15.3).
            ...(schema === undefined && fixedExtensionSchema(name) !== undefined
              ? {}
              : { schema: schema ?? defaultNamespace }),
            ...(version === undefined ? {} : { version: { kind: "string", value: version } }),
          },
        },
      ]);
    } else if (procedure._tag === "UpdateExtension") {
      // An update is only reported when the new model pins a version.
      const { name, version } = procedure.after;
      ensured.set(procedure.after, [
        ...(ensured.get(procedure.after) ?? []),
        { _tag: "UpdateExtension", name, version: version! },
      ]);
    } else if (procedure._tag === "MoveExtension") {
      // The members and what the catalog provides follow it (Decision 13.4).
      ensured.set(procedure.after, [
        ...(ensured.get(procedure.after) ?? []),
        {
          _tag: "SetExtensionSchema",
          name: procedure.after.name,
          schema: extensionSchema(procedure.after),
        },
      ]);
    } else if (procedure._tag === "DropExtension") {
      removed.push(procedure.extension);
    }
  }
  return {
    drop: orderExtensions(removed, lookup)
      .toReversed()
      .map((extension) => ({ _tag: "DropExtension", name: extension.name })),
    ensure: orderExtensions([...ensured.keys()], lookup).flatMap((extension) =>
      ensured.get(extension)!,
    ),
  };
};

// ---------------------------------------------------------------------------
// Enum types (ADR 0028 Decision 4).

type EnumAlteration = Extract<MigrationProcedure, { readonly _tag: "AlterEnum" | "RenameEnum" }>;

/**
 * The `RENAME VALUE` and `ADD VALUE` operations of one surviving enum, or the refusal of a change
 * that PostgreSQL cannot make: a removed label, or kept labels in another relative order.
 */
const labelChanges = ({
  after,
  before,
  values,
}: EnumAlteration): {
  readonly adds: readonly MigrationOperation[];
  readonly diagnostics: readonly MigrationDiagnostic[];
  readonly renames: readonly MigrationOperation[];
} => {
  const identity = resolvedIdentity(after.identity);
  const targets = new Map(values.map((value) => [value.before, value.after]));
  /** The before labels, as they are once renamed. */
  const mapped = before.values.map((value) => targets.get(value) ?? value);
  const present = new Set(mapped);
  const kept = after.values.filter((value) => present.has(value));
  const code = mapped.some((value) => !after.values.includes(value))
    ? "UnsupportedEnumValueRemoval"
    : schemaValueEqual(mapped, kept)
      ? undefined
      : "UnsupportedEnumValueOrder";
  if (code !== undefined) {
    const old = resolvedIdentity(before.identity);
    return {
      adds: [],
      diagnostics: [
        {
          code,
          message: `PostgreSQL cannot remove or reorder the values of ${label(old)}. Declare the wanted values under a new type name: the migration creates it, converts the columns through text (rows holding a removed value make it fail), and drops ${label(old)}. A later migration can rename the new type back.`,
          table: old,
        },
      ],
      renames: [],
    };
  }
  const adds: MigrationOperation[] = [];
  after.values.forEach((value, index) => {
    if (present.has(value)) {
      return;
    }
    const next = after.values.slice(index + 1).find((other) => present.has(other));
    adds.push({
      _tag: "AddValue",
      definition: {
        _tag: "AlterTypeAddValue",
        label: value,
        ...identity,
        ...(next === undefined ? {} : { position: { kind: "BEFORE", label: next } }),
      },
    });
    present.add(value);
  });
  return {
    adds,
    diagnostics: [],
    renames: before.values.flatMap((value): MigrationOperation[] => {
      const target = targets.get(value);
      return target === undefined || target === value
        ? []
        : [{ _tag: "RenameValue", label: value, target, type: identity }];
    }),
  };
};

/**
 * The enum operations of a migration: `ensure` (phase 2d: type renames, value renames, creates,
 * then added values, each by key) and `drop` (phase 9c). External enums never produce procedures.
 * A `rebuilt` enum is renamed out of the way and created with its after labels instead, and
 * `dropRebuilt` removes the old type (ADR 0047 Decision 4).
 */
const enumOperations = (
  procedures: readonly MigrationProcedure[],
  rebuilt: ReadonlyMap<string, RebuiltEnum>,
): {
  readonly diagnostics: readonly MigrationDiagnostic[];
  readonly drop: readonly MigrationOperation[];
  readonly dropRebuilt: readonly MigrationOperation[];
  readonly ensure: readonly MigrationOperation[];
  /** The temporary renames, before `ensure`; `temporaryNames` checks their names. */
  readonly renameRebuilt: readonly MigrationOperation[];
} => {
  const created: DatabaseEnum[] = [];
  const dropped: DatabaseEnum[] = [];
  const altered = new Map<DatabaseEnum, EnumAlteration>();
  for (const procedure of procedures) {
    if (procedure._tag === "CreateEnum") {
      created.push(procedure.enum);
    } else if (procedure._tag === "DropEnum") {
      dropped.push(procedure.enum);
    } else if (procedure._tag === "AlterEnum" || procedure._tag === "RenameEnum") {
      altered.set(procedure.after, procedure);
    }
  }
  const ordered = orderEnums([...altered.keys()]).map((item) => altered.get(item)!);
  const isRebuilt = ({ before }: EnumAlteration) => rebuilt.has(resolvedTableKey(before.identity));
  const alterations = ordered.filter((item) => !isRebuilt(item));
  const rebuilds = ordered.filter(isRebuilt);
  const changes = alterations.map(labelChanges);
  /** `ALTER TYPE … OWNER TO` for the owner an enum records, or none. */
  const owner = (item: DatabaseEnum, role: unknown): readonly MigrationOperation[] =>
    typeof role === "string"
      ? [
          {
            _tag: "OwnType",
            definition: { _tag: "AlterTypeOwner", role, ...resolvedIdentity(item.identity) },
          },
        ]
      : [];
  const create = (item: DatabaseEnum): readonly MigrationOperation[] => [
    {
      _tag: "CreateType",
      definition: {
        _tag: "CreateEnumType",
        labels: item.values,
        ...resolvedIdentity(item.identity),
      },
    },
    ...owner(item, item.options?.[ownerKey]),
  ];
  /** A changed owner; an owner removed from the model is the running role again. */
  const reowned = ({ after, before }: EnumAlteration) =>
    schemaValueEqual(before.options?.[ownerKey] ?? null, after.options?.[ownerKey] ?? null)
      ? []
      : owner(after, after.options?.[ownerKey] ?? "CURRENT_USER");
  return {
    diagnostics: changes.flatMap((change) => change.diagnostics),
    drop: orderEnums(dropped).map((item) => ({
      _tag: "DropType",
      type: resolvedIdentity(item.identity),
    })),
    dropRebuilt: rebuilds.map(({ before }) => {
      const type = resolvedIdentity(before.identity);
      return { _tag: "DropType", type: { ...type, name: temporaryName(type.name) } };
    }),
    ensure: [
      ...alterations.flatMap(({ after, before }): MigrationOperation[] =>
        tableKey(before.identity) === tableKey(after.identity)
          ? []
          : [{ _tag: "RenameType", target: after.name, type: resolvedIdentity(before.identity) }],
      ),
      ...changes.flatMap((change) => change.renames),
      ...orderEnums([...created, ...rebuilds.map((item) => item.after)]).flatMap(create),
      ...alterations.flatMap(reowned),
      ...changes.flatMap((change) => change.adds),
    ],
    renameRebuilt: rebuilds.map(({ before }) => ({
      _tag: "RenameType",
      target: temporaryName(before.identity.name),
      type: resolvedIdentity(before.identity),
    })),
  };
};
/**
 * The composite and shell type operations of a migration (ADR 0057 Decisions 5 and 6.2): `create`
 * (phase 2d, after the enums, a composite type after the ones its attributes use) and `drop`
 * (phase 9c, before the enums, the reverse order). Their statements are `fromDatabaseSchema`'s.
 */
const typeOperations = (
  procedures: readonly MigrationProcedure[],
  declared: ReadonlySet<string>,
): Effect.Effect<
  {
    readonly create: readonly MigrationOperation[];
    /** The creations by type, with the types each reads: where domains are placed among them. */
    readonly createGroups: readonly CreationGroup<MigrationOperation>[];
    readonly drop: readonly MigrationOperation[];
    /** The drops by type in creation order, with the types each reads. */
    readonly dropGroups: readonly CreationGroup<MigrationOperation>[];
  },
  EncodeError
> =>
  Effect.gen(function* () {
    const created: DatabaseType[] = [];
    const dropped: DatabaseType[] = [];
    for (const procedure of procedures) {
      if (procedure._tag === "CreateType") {
        created.push(procedure.type);
      } else if (procedure._tag === "DropType") {
        dropped.push(procedure.type);
      }
    }
    const statements = (types: readonly DatabaseType[]) =>
      createTypeStatements({ tables: [], types }, declared);
    /** The owner a created type records, written after its completion. */
    const owners = new Map(
      created.flatMap((type) => {
        const role = ownerOf(type);
        return role === undefined ? [] : [[tableKey(type.identity), role] as const];
      }),
    );
    const createdStatements = yield* statements(created);
    const operationsOf = (definition: (typeof createdStatements)[number]): MigrationOperation[] => {
      const role = owners.get(tableKey({ name: definition.name, schema: definition.schema! }));
      return [
        { _tag: "CreateType", definition },
        ...(role === undefined ||
        (definition._tag === "CreateShellType" &&
          created.some(
            (type) =>
              type.kind === "base" &&
              type.name === definition.name &&
              type.identity.schema === definition.schema,
          ))
          ? []
          : [
              {
                _tag: "OwnType" as const,
                definition: {
                  _tag: "AlterTypeOwner" as const,
                  name: definition.name,
                  role,
                  schema: definition.schema!,
                },
              },
            ]),
      ];
    };
    const createGroups = new Map<string, CreationGroup<MigrationOperation>>();
    for (const definition of createdStatements) {
      const key = `${definition.schema}.${definition.name}`;
      const found = createGroups.get(key);
      createGroups.set(key, {
        items: [...(found?.items ?? []), ...operationsOf(definition)],
        key,
        refs: new Set([...(found?.refs ?? []), ...referencedTypes(definition)]),
      });
    }
    // A base type is written as its shell and its completion: one drop for the two.
    const droppedGroups = new Map(
      (yield* statements(dropped)).map(
        (statement) =>
          [
            `${statement.schema}.${statement.name}`,
            {
              refs: referencedTypes(statement),
              type: { name: statement.name, schema: statement.schema! },
            },
          ] as const,
      ),
    );
    const dropGroups = [...droppedGroups].map(([key, { refs, type }]) => ({
      items: [{ _tag: "DropType", type } as MigrationOperation],
      key,
      refs,
    }));
    return {
      create: createdStatements.flatMap(operationsOf),
      createGroups: [...createGroups.values()],
      drop: dropGroups.toReversed().flatMap((group) => group.items),
      dropGroups,
    };
  });

// ---------------------------------------------------------------------------
// Triggers (ADR 0027 Decision 4).

/**
 * The `UnsupportedTrigger` diagnostic of a JSON-restored trigger outside ADR 0027 Decision 2: an
 * unknown key, a value of the wrong shape or a missing `scope`.
 */
const triggerDiagnostics = (trigger: DatabaseTrigger): readonly MigrationDiagnostic[] => {
  const result = Effect.runSync(
    Effect.result(triggerStatements({ tables: [], triggers: [trigger] })),
  );
  return Result.isSuccess(result)
    ? []
    : [
        {
          code: "UnsupportedTrigger",
          message: `Trigger ${label(trigger.identity)} cannot be migrated: ${result.failure.message}; correct the model or remove the trigger`,
          table: resolvedIdentity(trigger.identity),
        },
      ];
};

/** The key of the relation a constraint trigger names in `FROM`, as the model it is read from has it. */
const constraintFrom = (trigger: DatabaseTrigger): string | undefined => {
  const definition = isProperties(trigger.definition) ? trigger.definition : {};
  const constraint = definition["constraint"];
  const from = isProperties(constraint) ? constraint["from"] : undefined;
  return isProperties(from)
    ? resolvedTableKey({ name: from["name"] as string, schema: from["schema"] as string })
    : undefined;
};

/** The `UPDATE OF` columns and the `OLD.` and `NEW.` columns of the condition of a trigger. */
const triggerColumns = (trigger: DatabaseTrigger): readonly string[] => {
  const definition = isProperties(trigger.definition) ? trigger.definition : {};
  const columns = [...stringList(definition["columns"])];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (isProperties(node)) {
      if (
        node["_tag"] === "ColumnReference" &&
        (node["table"] === "old" || node["table"] === "new") &&
        typeof node["column"] === "string"
      ) {
        columns.push(node["column"]);
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(definition["when"]);
  return columns;
};

/** Whether a kept column stays of an enum that the migration rebuilds, so it is added again. */
const rebuiltColumn = (
  before: DatabaseColumn,
  after: DatabaseColumn,
  rebuilt: ReadonlyMap<string, RebuiltEnum>,
): boolean => {
  const beforeType = before.dataType as unknown as DataType;
  const afterType = after.dataType as unknown as DataType;
  const key = enumKeyOf(beforeType);
  const type = key === undefined ? undefined : rebuilt.get(key);
  return (
    type !== undefined &&
    enumKeyOf(afterType) === resolvedTableKey(type.after.identity) &&
    beforeType.dimensions === afterType.dimensions
  );
};

/**
 * Whether a reordering only moves columns that expand adds again for a type change answered
 * `migrate` or an enum rebuild (ADR 0004 amendment): the other kept columns stay in order. The tail
 * re-creation then gives each one its declared position.
 */
const movesOnlyMigrated = (
  {
    after,
    before,
    changes,
  }: {
    readonly after: DatabaseTable;
    readonly before: DatabaseTable;
    readonly changes: readonly TableAlteration[];
  },
  typeChanges: readonly TypeChangeAnswer[],
  rebuilt: ReadonlyMap<string, RebuiltEnum>,
): boolean => {
  const key = resolvedTableKey(before.identity);
  const migrated = new Set(
    typeChanges.flatMap((answer) =>
      answer.migrate && resolvedTableKey(answer.table) === key ? [answer.column] : [],
    ),
  );
  const renames = new Map<string, string>();
  const gone = new Set<string>();
  const added = new Set<string>();
  for (const change of changes) {
    if (change._tag === "ColumnRenamed") {
      renames.set(change.before.name, change.after.name);
    } else if (change._tag === "ColumnRemoved") {
      gone.add(change.column.name);
    } else if (change._tag === "ColumnAdded") {
      added.add(change.column.name);
    }
  }
  for (const column of before.columns) {
    const name = renames.get(column.name) ?? column.name;
    const next = after.columns.find((item) => item.name === name);
    if (!gone.has(column.name) && next !== undefined && rebuiltColumn(column, next, rebuilt)) {
      migrated.add(column.name);
    }
  }
  if (!migrated.size) {
    return false;
  }
  for (const name of migrated) {
    added.add(renames.get(name) ?? name);
  }
  return schemaValueEqual(
    before.columns
      .filter((column) => !gone.has(column.name) && !migrated.has(column.name))
      .map((column) => renames.get(column.name) ?? column.name),
    after.columns.filter((column) => !added.has(column.name)).map((column) => column.name),
  );
};

const propertyKeys = knownKeys.join(", ");

/**
 * The diagnostics of the options of a table that PostgreSQL tables do not have: a key that is not
 * a table property, or a value of another shape (ADR 0056 Decision 6.4).
 */
const optionDiagnostics = (
  identity: TableIdentity,
  options: DatabaseTable["options"] | undefined,
): readonly MigrationDiagnostic[] =>
  unsupportedOptionKeys(options).map((key) => ({
    code: "UnsupportedTableOption",
    message: `Table ${label(identity)} has option ${key}, which a PostgreSQL table does not have; remove the option or use a table property (${propertyKeys})`,
    table: resolvedIdentity(identity),
  }));

/**
 * The diagnostic of a change of the partition strategy or key of a table, or of a table that becomes
 * partitioned or stops being: PostgreSQL cannot make it in place (ADR 0056 Decision 6.4).
 */
const partitionDiagnostics = (
  identity: TableIdentity,
  before: DatabaseTable["options"] | undefined,
  after: DatabaseTable["options"] | undefined,
): readonly MigrationDiagnostic[] => {
  const was = before?.[partitionByOption];
  const will = after?.[partitionByOption];
  if (was === undefined && will === undefined) {
    return [];
  }
  const strategyOf = (value: unknown) => (isRecord(value) ? value["strategy"] : undefined);
  const change =
    was === undefined
      ? "becomes partitioned"
      : will === undefined
        ? "stops being partitioned"
        : strategyOf(was) !== strategyOf(will)
          ? `changes its partition strategy from ${String(strategyOf(was))} to ${String(strategyOf(will))}`
          : schemaValueEqual(was, will)
            ? undefined
            : "changes its partition key";
  return change === undefined
    ? []
    : [
        {
          code: "UnsupportedTableOption",
          message: `Table ${label(identity)} ${change} (property ${partitionByOption}), which PostgreSQL cannot do in place; re-create the table and migrate its data`,
          table: resolvedIdentity(identity),
        },
      ];
};

/** The diagnostics of procedures this slice cannot lower. */
const procedureDiagnostics = (
  procedure: MigrationProcedure,
  typeChanges: readonly TypeChangeAnswer[],
  rebuilt: ReadonlyMap<string, RebuiltEnum>,
  /** A down laid out in phases restores the column order itself. */
  restoresOrder: boolean,
): readonly MigrationDiagnostic[] => {
  switch (procedure._tag) {
    case "CreateNamespace":
    case "DropNamespace": {
      const namespace = procedure.namespace;
      const table = { name: namespace.name };
      if (unsupportedNamespace(namespace)) {
        return [
          {
            code: "UnsupportedNamespace",
            message: `Namespace ${namespace.name} has a catalog or an option other than ${predefinedOption} and ${ownerOption}; remove it (PostgreSQL has one catalog per connection)`,
            table,
          },
        ];
      }
      return procedure._tag === "DropNamespace" && isPredefined(namespace)
        ? [
            {
              code: "PredefinedNamespace",
              message: `Namespace ${namespace.name} holds the migration history table and cannot be dropped; keep ${namespace.name} in the schema`,
              table,
            },
          ]
        : [];
    }
    case "AlterNamespace": {
      // The owner is the one option `ALTER SCHEMA` changes.
      const { [ownerOption]: _before, ...was } = procedure.before.options;
      const { [ownerOption]: _after, ...now } = procedure.after.options;
      return schemaValueEqual(was, now) && !unsupportedNamespace(procedure.after)
        ? []
        : [
            {
              code: "UnsupportedNamespaceChange",
              message: `Namespace ${procedure.before.name} changes options other than its owner, which PostgreSQL cannot alter; drop and recreate the namespace`,
              table: { name: procedure.before.name },
            },
          ];
    }
    case "MoveExtension":
      return extensionMoveDiagnostics(procedure);
    case "CreateFunction":
    case "DropFunction":
      return functionDiagnostics(procedure.function);
    case "ReplaceFunction":
      return [...functionDiagnostics(procedure.before), ...functionDiagnostics(procedure.after)];
    case "CreateTrigger":
    case "DropTrigger":
      return triggerDiagnostics(procedure.trigger);
    case "ReplaceTrigger":
      return [...triggerDiagnostics(procedure.before), ...triggerDiagnostics(procedure.after)];
    case "CreateTable":
      return optionDiagnostics(procedure.table.identity, procedure.table.options);
    case "RenameTable":
    case "AlterTable": {
      const table = resolvedIdentity(procedure.after.identity);
      return procedure.changes.flatMap((change): readonly MigrationDiagnostic[] => {
        switch (change._tag) {
          case "TableOptionsChanged":
            return [
              ...optionDiagnostics(table, { ...change.before, ...change.after }),
              ...partitionDiagnostics(procedure.after.identity, change.before, change.after),
            ];
          case "ColumnOrderChanged":
            if (restoresOrder || movesOnlyMigrated(procedure, typeChanges, rebuilt)) {
              return [];
            }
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

const findKind = (column: DatabaseColumn, kind: string): Constraint | undefined =>
  (column.constraints ?? []).find((item) => item.kind === kind);

/** The collation of a column, `undefined` for the type's default. */
const collationOf = (
  column: DatabaseColumn,
): { collation: string; collationSchema?: string } | undefined => {
  const properties = findKind(column, collateKind)?.properties;
  const collation = properties?.["collation"];
  const schema = properties?.["collationSchema"];
  if (typeof collation !== "string") {
    return undefined;
  }
  const collationSchema = typeof schema === "string" ? schema : undefined;
  if (collation === "default" && collationSchema === undefined) {
    return undefined;
  }
  return { collation, ...(collationSchema === undefined ? {} : { collationSchema }) };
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

type TableAction = Extract<MigrationOperation, { _tag: "AlterTable" }>["action"];

const validityProperties = ["notEnforced", "notValid"];
const deferralProperties = ["deferrable", "initially"];

const withoutProperties = (item: Constraint, keys: readonly string[]): Constraint => ({
  ...item,
  properties: Object.fromEntries(
    Object.entries(item.properties).filter(([key]) => !keys.includes(key)),
  ) as Constraint["properties"],
});

/**
 * ADR 0056 Decision 2.4: how a kept CHECK or foreign key reaches its after validity, enforcement
 * and deferrability without a rebuild, or `undefined` when only a drop and an add reach it.
 * PostgreSQL 18 validates a constraint in place and alters a foreign key's deferrability and
 * enforcement; it cannot make a valid constraint not valid, nor alter a CHECK's enforcement.
 * `enforcing` is a foreign key that becomes enforced: its triggers are created.
 */
const propertyChange = (
  before: Constraint,
  after: Constraint,
): { readonly actions: readonly TableAction[]; readonly enforcing: boolean } | undefined => {
  if (before.kind !== after.kind || (after.kind !== "ForeignKey" && after.kind !== "Check")) {
    return undefined;
  }
  const foreign = after.kind === "ForeignKey";
  const keys = foreign ? [...validityProperties, ...deferralProperties] : validityProperties;
  if (!sameDefinition(withoutProperties(before, keys), withoutProperties(after, keys))) {
    return undefined;
  }
  const flag = (item: Constraint, key: string) => item.properties[key] === true;
  const [notValid, notEnforced] = [flag(before, "notValid"), flag(before, "notEnforced")];
  const [wantsNotValid, wantsNotEnforced] = [flag(after, "notValid"), flag(after, "notEnforced")];
  let attributes: {
    deferrable?: boolean;
    enforced?: boolean;
    initially?: "DEFERRED" | "IMMEDIATE";
  } = {};
  if (
    foreign &&
    deferralProperties.some((key) => before.properties[key] !== after.properties[key])
  ) {
    attributes =
      after.properties["deferrable"] === true
        ? {
            deferrable: true,
            initially: after.properties["initially"] === "DEFERRED" ? "DEFERRED" : "IMMEDIATE",
          }
        : { deferrable: false };
  }
  let enforcing = false;
  let validate = false;
  if (notValid !== wantsNotValid || notEnforced !== wantsNotEnforced) {
    if (foreign && notEnforced && !wantsNotEnforced && !wantsNotValid) {
      attributes = { ...attributes, enforced: true };
      enforcing = true;
    } else if (foreign && !notEnforced && wantsNotEnforced && wantsNotValid) {
      attributes = { ...attributes, enforced: false };
    } else if (!notEnforced && !wantsNotEnforced && notValid && !wantsNotValid) {
      validate = true;
    } else {
      return undefined;
    }
  }
  const name = String(after.properties["name"]);
  return {
    actions: [
      ...(Object.keys(attributes).length
        ? [{ _tag: "AlterConstraint" as const, name, ...attributes }]
        : []),
      ...(validate ? [{ _tag: "ValidateConstraint" as const, name }] : []),
    ],
    enforcing,
  };
};

/** The columns of the table a physical constraint uses. */
const constraintColumns = (item: Constraint): readonly string[] =>
  item.kind === "Check"
    ? expressionColumns(item.properties["expression"])
    : [
        ...stringList(item.properties["columns"]),
        ...stringList(item.properties["include"]),
        ...excludeColumns(item),
      ];

const typeLabel = (type: DataType): string => dataTypeLabel(type);

/** How a kept column changes its type, and whether PostgreSQL can convert it. */
const conversionOf = (
  before: DatabaseColumn,
  after: DatabaseColumn,
  declared: DeclaredCastList,
) => {
  const beforeType = before.dataType as unknown as DataType;
  const afterType = after.dataType as unknown as DataType;
  const typeChanged = !schemaValueEqual(before.dataType, after.dataType);
  const involvesEnum = isEnumDataType(beforeType) || isEnumDataType(afterType);
  const viaCast = declaredAssignment(beforeType, afterType, declared);
  const conversion = typeChanged && involvesEnum ? enumRetype(beforeType, afterType) : undefined;
  // PostgreSQL refuses `USING` on a generated column, and without it the generation keeps
  // casts to the old type.
  const generatedEnum = conversion !== undefined && findKind(before, "Generated") !== undefined;
  return {
    afterType,
    beforeType,
    conversion,
    generatedEnum,
    involvesEnum,
    typeChanged,
    unsupported:
      typeChanged &&
      (involvesEnum
        ? (conversion === undefined && !viaCast) || generatedEnum
        : !migrationCastable(beforeType, afterType, declared) ||
          // No guard checks a cast that may fail or alter the values of these types.
          ((outsideClosedList(beforeType) || outsideClosedList(afterType)) &&
            !keepsEveryValue(beforeType, afterType) &&
            !viaCast)),
  };
};

/** `NULL::type`, the expression of a generation that is not computed yet. */
const typedNull = (column: DatabaseColumn): Effect.Effect<Expression, EncodeError> => {
  const type = fromDataType(column.dataType);
  return Result.isFailure(type)
    ? Effect.fail(new EncodeError({ message: `Column ${column.name}: ${type.failure.message}` }))
    : Effect.succeed({
        _tag: "CastExpression",
        expression: { _tag: "NullLiteral" },
        syntax: "::",
        type: type.success,
      });
};

/** `SET NOT NULL`, then the rename of the constraint when its name is not the derived one. */
const setNotNull = (
  table: TableIdentity,
  column: string,
  name: string | undefined,
): readonly MigrationOperation[] => {
  const derived = notNullName(table.name, column);
  return [
    { _tag: "AlterTable", action: { _tag: "SetNotNull", column }, table },
    ...(name === undefined || name === derived
      ? []
      : [
          {
            _tag: "AlterTable" as const,
            action: { _tag: "RenameConstraint" as const, name: derived, target: name },
            table,
          },
        ]),
  ];
};

/**
 * The `SET GENERATED` and `SET` sequence options that turn one identity into another, comparing
 * the resolved sequences so that options spelled as their defaults change nothing. A minimum or
 * maximum the after model omits is reset with `NO MINVALUE`/`NO MAXVALUE`.
 */
const identityChange = (
  before: Constraint,
  after: Constraint,
  beforeType: SchemaValue,
  afterType: SchemaValue,
): {
  readonly generation?: Generation;
  readonly options: readonly SequenceOption[];
} => {
  const generation = after.properties["generation"] as Generation;
  const old = identitySequence(before.properties, beforeType);
  const next = identitySequence(after.properties, afterType);
  const options: SequenceOption[] = [];
  if (old !== undefined && next !== undefined) {
    if (old.increment !== next.increment) {
      options.push({ _tag: "Increment", value: String(next.increment) });
    }
    if (old.minValue !== next.minValue) {
      options.push(
        after.properties["minValue"] === undefined
          ? { _tag: "NoMinValue" }
          : { _tag: "MinValue", value: String(next.minValue) },
      );
    }
    if (old.maxValue !== next.maxValue) {
      options.push(
        after.properties["maxValue"] === undefined
          ? { _tag: "NoMaxValue" }
          : { _tag: "MaxValue", value: String(next.maxValue) },
      );
    }
    if (old.start !== next.start) {
      options.push({ _tag: "Start", value: String(next.start) });
    }
    if (old.cache !== next.cache) {
      options.push({ _tag: "Cache", value: String(next.cache) });
    }
    if (old.cycle !== next.cycle) {
      options.push({ _tag: "Cycle", cycle: next.cycle });
    }
  }
  return {
    ...(before.properties["generation"] === generation ? {} : { generation }),
    options,
  };
};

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
  givenMigration: DatabaseMigration,
  givenBefore: DatabaseSchema,
  givenAfter: DatabaseSchema,
): Effect.Effect<MigrationPlan, EncodeError | MigrationPlanError | SchemaDiffError> =>
  Effect.gen(function* () {
    const virtualTables = virtualTableObjects(givenBefore, givenAfter);
    if (virtualTables.length) {
      return yield* Effect.fail(
        new EncodeError({ message: virtualTablesUnsupported(virtualTables) }),
      );
    }
    // ADR 0061 Decision 13.3: membership is written by `ALTER EXTENSION`, apart from the objects.
    const members = yield* planMembers(givenMigration, givenBefore, givenAfter);
    const declaredMigration = members.migration;
    const declaredBefore = members.before;
    const afterModel = members.after;
    // ADR 0061 Decision 6.2: a schema renamed in place is lowered as if it had been renamed first.
    const renamedSchema = schemaRename(declaredMigration, declaredBefore, afterModel);
    const logical = renamedSchema?.migration ?? declaredMigration;
    const originalModel = renamedSchema?.before ?? declaredBefore;
    const fail = (diagnostics: readonly MigrationDiagnostic[]) =>
      Effect.fail(new MigrationPlanError({ diagnostics }));
    // ADR 0056 Decision 6: a table is lowered by what it declares, without what its parents give.
    const inheritance = planInheritance(logical.procedures, originalModel, afterModel);
    // A typed table takes the attribute changes of its type, which `ALTER TYPE … CASCADE` carries.
    const typed = withoutTypedColumns(
      inheritance?.procedures ?? logical.procedures,
      inheritance?.before ?? originalModel,
      inheritance?.after ?? afterModel,
    );
    // ADR 0073 Decision 2.5: a table that changes server, or between a table and a foreign table, is
    // dropped and created.
    const migration = { ...logical, procedures: withRecreatedForeignTables(typed.procedures) };
    const original = typed.before;
    const after = typed.after;
    // How the indexes of partitioned tables are written (ADR 0056 Decision 6.6).
    const writings = afterModel.tables.some(isPartitioned)
      ? yield* indexWritings(afterModel.tables)
      : new Map<string, IndexWriting>();
    const writingOf = (table: DatabaseTable, index: DatabaseIndex): IndexWriting =>
      writings.get(writingKey(table, index)) ?? { mode: "plain" };
    /** The new indexes (`schema.name`), and the new indexes that are attached to another one. */
    const newIndexNames = new Set<string>();
    const attachedCreates: AttachedCreate[] = [];
    // ADR 0047 Decision 2: a removal or a type change answered `migrate` splits the plan around a
    // fill, and so does a down that re-creates what up removed (Decision 6). Carried statements need
    // the fill too (ADR 0050 Decision 1).
    const migrated = migration.migrations ?? [];
    const recreated = migration.down?.recreated ?? [];
    const phased =
      migration.carry === true ||
      migrated.length > 0 ||
      recreated.length > 0 ||
      (migration.typeChanges ?? []).some((item) => item.migrate);
    const restoresOrder = phased && migration.down !== undefined;
    // ADR 0047 Decision 4: a removed label answered `migrate` rebuilds its type, and so does the
    // down that brings it back (Decision 6 (f)). A down names the type as the parent does.
    const rebuilt = rebuiltEnums(migration.procedures, [
      ...migrated,
      ...migration.procedures.flatMap((procedure) =>
        (procedure._tag === "AlterEnum" || procedure._tag === "RenameEnum") &&
        recreated.some(
          (subject) =>
            "enum" in subject &&
            resolvedTableKey(subject.enum) === resolvedTableKey(procedure.after.identity),
        )
          ? [{ enum: procedure.before.identity, value: "" }]
          : [],
      ),
    ]);
    const unsupported: MigrationDiagnostic[] = [
      ...migration.procedures.flatMap((procedure) =>
        procedureDiagnostics(procedure, migration.typeChanges ?? [], rebuilt, restoresOrder),
      ),
      ...reservedNames(after),
      ...sequenceOwnerDiagnostics(after),
      ...sequenceOwnerDiagnostics(
        original,
        new Set((after.sequences ?? []).map((item) => resolvedTableKey(item.identity))),
      ),
    ];
    if (inheritance !== undefined) {
      unsupported.push(...inheritance.diagnostics);
    }
    if (unsupported.length) {
      return yield* fail(unsupported);
    }
    // Lowering refuses exactly what materialization refuses.
    yield* fromDatabaseSchema(withoutUnreproducibleStates(originalModel));
    const afterStatements = yield* fromDatabaseSchema(withoutUnreproducibleStates(afterModel));
    // ADR 0028 Decision 4: PostgreSQL carries enum renames into every dependent, so the rest of
    // the plan reads the before model as renamed. Phase 2d runs before anything that names them.
    const carried = enumRenames(migration.procedures);
    const carries = carried.enums.size > 0 || carried.moves.size > 0 || carried.values.size > 0;
    const before = applyRenames(original, { ...carried, tables: new Map() });
    const procedures = carries
      ? carriedProcedures(migration.procedures, before, after)
      : migration.procedures;
    const enums = enumOperations(procedures, rebuilt);
    /** The rebuilt types under their after names, which the carried before model uses. */
    const rebuiltAfter = new Map(
      [...rebuilt.values()].map((item) => [resolvedTableKey(item.after.identity), item]),
    );
    const rebuiltKeys = new Set(rebuiltAfter.keys());
    const rebuiltName = [...rebuilt.values()].map((item) => label(item.before.identity)).join(", ");
    if (enums.diagnostics.length) {
      return yield* fail(enums.diagnostics);
    }

    const declared = new Set((after.namespaces ?? []).map((namespace) => namespace.name));
    const allNamespaces = new Set([
      ...declared,
      ...(original.namespaces ?? []).map((namespace) => namespace.name),
    ]);
    const types = yield* typeOperations(procedures, allNamespaces);
    const typeAlter = yield* typeAlterations(procedures, before, migration.typeChanges);
    if (typeAlter.diagnostics.length) {
      return yield* fail(typeAlter.diagnostics);
    }
    const collations = yield* collationOperations(procedures, original, allNamespaces);
    if (collations.diagnostics.length) {
      return yield* fail(collations.diagnostics);
    }
    const domains = yield* domainOperations(procedures, original, before, after, allNamespaces);
    if (domains.diagnostics.length) {
      return yield* fail(domains.diagnostics);
    }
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
        dropped.push(resolvedIdentity(procedure.table.identity));
      }
    }
    const droppedKeys = new Set(dropped.map(resolvedTableKey));
    // Renames, and the before model as it is once they are applied (phase 8).
    const tableRenames = new Map<string, TableIdentity>();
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
        tableRenames.set(key, procedure.after.identity);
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

    // Sequences (ADR 0022 Decision 5).
    const createdSequences: DatabaseSequence[] = [];
    const droppedSequences: DatabaseSequence[] = [];
    const alteredSequences: {
      readonly after: DatabaseSequence;
      readonly before: DatabaseSequence;
    }[] = [];
    const renamedSequences: typeof alteredSequences = [];
    const sequenceRenames = new Map<string, string>();
    for (const procedure of procedures) {
      switch (procedure._tag) {
        case "CreateSequence":
          createdSequences.push(procedure.sequence);
          break;
        case "DropSequence":
          droppedSequences.push(procedure.sequence);
          break;
        case "AlterSequence":
          alteredSequences.push(procedure);
          break;
        case "RenameSequence":
          renamedSequences.push(procedure);
          sequenceRenames.set(resolvedTableKey(procedure.before.identity), procedure.after.name);
          break;
      }
    }
    const droppedSequenceKeys = new Set(
      droppedSequences.map((sequence) => resolvedTableKey(sequence.identity)),
    );
    const createdSequenceKeys = new Set(
      createdSequences.map((sequence) => resolvedTableKey(sequence.identity)),
    );
    /** Before table key → names of the columns phase 9 drops. */
    const removedColumns = new Map<string, Set<string>>();
    for (const procedure of procedures) {
      if (procedure._tag === "AlterTable" || procedure._tag === "RenameTable") {
        for (const change of procedure.changes) {
          if (change._tag === "ColumnRemoved") {
            const key = resolvedTableKey(procedure.before.identity);
            removedColumns.set(key, (removedColumns.get(key) ?? new Set()).add(change.column.name));
          }
        }
      }
    }

    const renamedBefore = applyRenames(before, {
      columns: columnRenames,
      sequences: sequenceRenames,
      tables: tableRenames,
    });
    /** Before owners after the table and column renames, by sequence key. */
    const renamedOwners = new Map(
      (renamedBefore.sequences ?? []).map((sequence, index) => [
        resolvedTableKey((before.sequences ?? [])[index]!.identity),
        ownerKeyOf(sequence),
      ]),
    );
    const beforeIndex = new Map(
      before.tables.map((table, index) => [resolvedTableKey(table.identity), index]),
    );
    const survivingTables: SurvivingTable[] = after.tables.flatMap((table) => {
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
    // A child's own additions precede its parent's, so that PostgreSQL merges them (Decision 6.5).
    const surviving =
      inheritance?.childFirst === true
        ? childrenFirst(survivingTables, afterModel)
        : survivingTables;

    // Foreign keys to a dropped or renamed table fail first: they cannot be resolved.
    const retained: MigrationDiagnostic[] = [];
    for (const table of after.tables) {
      for (const { column, target } of foreignKeyReferences(table)) {
        const key = resolvedTableKey(target);
        if (droppedKeys.has(key) || (renamedAway.has(key) && !afterTables.has(key))) {
          retained.push({
            code: "RetainedForeignKey",
            ...(column === undefined ? {} : { column }),
            message: `A foreign key of ${label(table.identity)} still references ${label(target)}, which is scheduled for removal or renamed; update REFERENCES in the desired schema, then refresh decisions with --merge-decisions`,
            table: resolvedIdentity(table.identity),
          });
        }
      }
    }
    if (retained.length) {
      return yield* fail(retained);
    }

    // Functions (ADR 0023 Decision 6). Keys are the same on both sides of a `ReplaceFunction`.
    const beforeFunctions = before.functions ?? [];
    const afterFunctions = new Map((after.functions ?? []).map((fn) => [functionKey(fn), fn]));
    const addedFunctions: DatabaseFunction[] = [];
    const removedFunctions = new Map<string, DatabaseFunction>();
    const replacedFunctions = new Map<
      string,
      { readonly after: DatabaseFunction; readonly before: DatabaseFunction }
    >();
    for (const procedure of procedures) {
      if (procedure._tag === "CreateFunction") {
        addedFunctions.push(procedure.function);
      } else if (procedure._tag === "DropFunction") {
        removedFunctions.set(functionKey(procedure.function), procedure.function);
      } else if (procedure._tag === "ReplaceFunction") {
        replacedFunctions.set(functionKey(procedure.before), procedure);
      }
    }
    /** Functions dropped and created again: their changes cannot be made in place. */
    const recreatedFunctions = new Set(
      [...replacedFunctions]
        .filter(
          ([, { after: next, before: old }]) =>
            !replaceableInPlace(old, next) ||
            (isAggregate(old) && isAggregate(next) && aggregateRefusals(old, next).length > 0),
        )
        .map(([key]) => key),
    );
    // ADR 0073 Decision 2.5: the operators dropped or recreated are "gone" like functions, with the
    // stored expressions that use them as dependents, keyed by operator key.
    const operators = operatorOperations({
      after: after.operators ?? [],
      before: before.operators ?? [],
    });
    const beforeOperators = before.operators ?? [];
    // ADR 0073 Decisions 2.5 and 7: a text search object is dropped and created like an operator, and
    // the configurations and dictionaries that go are "gone" for the expressions that name them.
    const textSearch = textSearchOperations({
      after: after.textSearch ?? [],
      before: before.textSearch ?? [],
    });
    const beforeTextSearchScope = textSearchScopeOf(before);
    // ADR 0073 Decision 2.5: a cast is dropped and created, never altered.
    const casts = castOperations({ after: after.casts ?? [], before: before.casts ?? [] });
    const dependents = new Map<string, readonly FunctionDependent[]>([
      ...functionDependents(before),
      ...operatorDependents(before),
      ...textSearchDependents(before),
    ]);
    const argumentDefaultCallers = (key: string): readonly string[] =>
      (dependents.get(key) ?? []).flatMap((dependent) =>
        (dependent.kind === "function argument default" ||
          dependent.kind === "function body" ||
          dependent.kind === "function support" ||
          dependent.kind === "aggregate support") &&
        dependent.function !== undefined
          ? [dependent.function]
          : [],
      );
    // Phase 7c drops, with every function whose argument default calls one of them: a kept caller
    // is recreated too, and a removed caller is dropped with them.
    const earlyFunctionDrops = new Set(recreatedFunctions);
    {
      const pending = [...earlyFunctionDrops];
      while (pending.length) {
        for (const caller of argumentDefaultCallers(pending.pop()!)) {
          if (!earlyFunctionDrops.has(caller)) {
            earlyFunctionDrops.add(caller);
            if (afterFunctions.has(caller)) {
              recreatedFunctions.add(caller);
            }
            pending.push(caller);
          }
        }
      }
    }
    const lateFunctionDrops = [...removedFunctions.keys()].filter(
      (key) => !earlyFunctionDrops.has(key),
    );
    // Operators go before every function (phase 6a), once their dependents are released.
    operators.gone.forEach((key) => earlyFunctionDrops.add(key));
    textSearch.named.forEach((key) => earlyFunctionDrops.add(key));
    /**
     * Functions changed in place; `true` when the change can change results. Those in
     * `alteredFunctions` are written with `ALTER` (their actions, and whether the owner changes),
     * the others with `CREATE OR REPLACE`.
     */
    const replacedInPlace = new Map<string, boolean>();
    const alteredFunctions = new Map<string, readonly AlterFunctionOption[]>();
    for (const [key, { after: next, before: old }] of replacedFunctions) {
      if (!recreatedFunctions.has(key)) {
        replacedInPlace.set(key, changesResults(old, next));
        const actions = yield* alterActions(old, next, declared);
        if (actions !== undefined) {
          alteredFunctions.set(key, actions);
        }
      }
    }
    // A kept function whose argument default calls a function phase 9b drops is written again,
    // so that PostgreSQL resolves its default to an overload that remains.
    for (const key of lateFunctionDrops) {
      for (const caller of argumentDefaultCallers(key)) {
        if (
          afterFunctions.has(caller) &&
          !recreatedFunctions.has(caller) &&
          !replacedInPlace.has(caller)
        ) {
          replacedInPlace.set(caller, false);
        }
        // Written again, it is created and replaced, not altered.
        alteredFunctions.delete(caller);
      }
    }
    /** Functions whose dependents phases 3, 4 and 6 drop: recreated and removed. */
    const goneFunctions = new Set([...earlyFunctionDrops, ...lateFunctionDrops]);
    /** Functions whose indexes and CHECK constraints are rebuilt. */
    const rebuildingFunctions = new Set([
      ...goneFunctions,
      ...[...replacedInPlace].filter(([, rebuild]) => rebuild).map(([key]) => key),
    ]);
    /** The keys of `keys` that `node` may call. */
    const callsTo = (node: unknown, keys: ReadonlySet<string>): readonly string[] =>
      keys.size === 0
        ? []
        : [
            ...calledFunctionKeys(node, beforeFunctions),
            ...calledOperatorKeys(node, beforeOperators),
            ...(textSearch.named.size === 0
              ? []
              : namedTextSearchKeys(node, beforeTextSearchScope, beforeFunctions)),
          ].filter((key) => keys.has(key));
    /** Function key → the dependents rebuilt for it, named for `FunctionDependentsRebuilt`. */
    const rebuiltDependents = new Map<string, string[]>();
    /** Function keys whose rebuilt dependents include a recomputed generated column. */
    const recomputing = new Set<string>();
    const noteRebuilt = (keys: readonly string[], text: string, recomputed = false) => {
      for (const key of keys) {
        rebuiltDependents.set(key, [...(rebuiltDependents.get(key) ?? []), text]);
        if (recomputed) {
          recomputing.add(key);
        }
      }
    };
    // ADR 0057 Decision 7.6: the parts of domains that call functions this migration writes or drops.
    const placedDomains = placeDomains(domains, {
      after: [...afterFunctions.values()],
      before: beforeFunctions,
      gone: goneFunctions,
      rebuilding: rebuildingFunctions,
      written: new Set([
        ...addedFunctions.map(functionKey),
        ...recreatedFunctions,
        ...[...replacedInPlace].filter(([, rebuild]) => rebuild).map(([key]) => key),
      ]),
    });
    for (const { keys, text } of placedDomains.rebuilt) {
      noteRebuilt(keys, text);
    }
    // Decision 7.4: a domain follows the types it reads and precedes the types that read it.
    const typesAndDomains = placedDomains.create.length
      ? dependencyOrder([...types.createGroups, ...placedDomains.create])
      : types.create;
    /** Phase 6a: generation releases (`DROP NOT NULL`, `SET EXPRESSION AS (NULL::type)`). */
    const generationReleases: MigrationOperation[] = [];
    /** Phase 6a: removed columns whose default or generation calls a function phase 7c drops. */
    const earlyColumnDrops: MigrationOperation[] = [];

    // Surviving tables: diagnostics and the operations of phases 4 to 6, 8, 9, 11 and 12.
    const diagnostics: MigrationDiagnostic[] = [];
    const warnings: MigrationWarning[] = [...(inheritance?.warnings ?? [])];
    const indexDrops: MigrationOperation[] = [];
    const foreignKeyDrops: MigrationOperation[] = [];
    const constraintDrops: MigrationOperation[] = [];
    const tableRenameOps: MigrationOperation[] = [];
    const columnRenameOps: MigrationOperation[] = [];
    const constraintRenames: {
      readonly key: string;
      readonly operation: MigrationOperation;
    }[] = [];
    const columnWork: MigrationOperation[] = [];
    /** With phases: the relaxed additions of expand, and the generations contract moves first. */
    const expandColumns: MigrationOperation[] = [];
    const earlyGenerations: MigrationOperation[] = [];
    /** After keys of the tables a new view cannot read before the fill. */
    const contracted = new Set<string>();
    /** Phase 6a: `DROP DEFAULT` of defaults reading a removed sequence, and `DROP IDENTITY`. */
    const defaultReleases: MigrationOperation[] = [];
    const identityDrops: MigrationOperation[] = [];
    /** `[before table key, before column name]` of the defaults phase 6a drops. */
    const released = new Set<string>();
    const foreignKeyAdds: MigrationOperation[] = [];
    /** Table properties (ADR 0056 Decision 2.4): before an index drop, in any order, after indexes. */
    const releasedProperties: MigrationOperation[] = [];
    const storageProperties: MigrationOperation[] = [];
    const indexedProperties: MigrationOperation[] = [];
    /** `ALTER INDEX` statements (ADR 0056 Decision 2.4), once every index and extension exists. */
    const indexAlters: MigrationOperation[] = [];
    const persistenceChanges: {
      readonly persistence: "LOGGED" | "UNLOGGED";
      readonly table: TableIdentity;
    }[] = [];
    const indexCreates: MigrationOperation[] = [];
    /** The drops and creations of the indexes of surviving tables, for `indexSteps`. */
    const droppedIndexInfo = new Map<MigrationOperation, IndexDrop>();
    const createdIndexInfo = new Map<MigrationOperation, IndexCreate>();
    /** Whether a kept index only gains or loses the `CONCURRENTLY` opt-in (ADR 0030 Decision 1). */
    let optInChanged = false;
    /** The foreign keys of existing tables that phase 11 adds, again or not. */
    const addedForeignKeys: AddedForeignKey[] = [];
    /** Before keys of tables whose readers join the phase-3 view closure. */
    const viewSeeds = new Set<string>();
    /** After keys of tables whose derived names are checked for collisions. */
    const touched = new Set<string>(created);
    /** After key → after names of the columns `ALTER COLUMN TYPE` rewrites. */
    const retyped = new Map<string, Set<string>>();
    /**
     * The columns retyped with `migrate`: expand adds each one again and contract drops the old
     * one (ADR 0047 Decision 3). By after key and name, and by before key and name.
     */
    const readded = new Map<string, Set<string>>();
    const replaced = new Map<string, Set<string>>();
    const retypedColumns: RetypedColumn[] = [];
    /** The tail re-creation: its columns, the identity names it moves aside, its end. */
    const tailColumns: RetypedColumn[] = [];
    const identityNames: {
      readonly kind: "constraint" | "sequence";
      readonly name: string;
      readonly table: TableIdentity;
    }[] = [];
    const sequenceAside: MigrationOperation[] = [];
    /** Phase 8: the identity sequences whose name changes (ADR 0056 Decision 2.9). */
    const identityRenameOps: MigrationOperation[] = [];
    const tailRestrictions: MigrationOperation[] = [];
    const tailDrops: MigrationOperation[] = [];
    /** `resolvedTableKey`s of the identity sequences that the tail creates. */
    const tailSequences = new Set<string>();
    /** Before table key → name each column has after expand, where it is not its before name. */
    const expandedNames = new Map(columnRenames);
    const createdColumns = new Set<string>();
    /**
     * Phase 12c: constraints of existing tables that phase 11 adds, again or not, and those kept
     * with another comment; indexes of existing tables that phase 12 creates.
     */
    const createdConstraints = new Set<string>();
    /** Slot of a kept constraint → the before constraint it continues (for trigger states). */
    const keptConstraints = new Map<string, Constraint>();
    const createdIndexes = new Set<string>();
    const changedConstraints = new Set<string>();
    /** Non-foreign-key constraints added to existing tables (phase 11, first). */
    const constraintAdds: MigrationOperation[] = [];
    /** Primary and unique keys dropped from surviving tables, by after table and column set. */
    const droppedUniqueKeys = new Set<string>();
    const keyOf = (table: string, columns: readonly string[]) =>
      JSON.stringify([table, columns.toSorted(compareCodePoints)]);
    const keptForeignKeys: {
      /** Property changes in place, which a rebuild of the key replaces. */
      readonly alters: readonly MigrationOperation[];
      /** The name after derived-name renames, which keys its `RenameConstraint`. */
      readonly current: string;
      readonly item: Constraint;
      readonly name: string;
      readonly old: TableIdentity;
      readonly table: TableIdentity;
    }[] = [];
    const typeChanges = new Map(
      migration.typeChanges?.map((answer) => [
        JSON.stringify([resolvedTableKey(answer.table), answer.column]),
        answer,
      ]),
    );
    // Access methods (ADR 0073 Decisions 2.5 and 6.8). A recreated table method moves the relations
    // that use it to heap and back; a relation that takes the method in this migration waits for it.
    const methods = accessMethodOperations({
      after: after.accessMethods ?? [],
      procedures,
    });
    const recreatedMethods: ReadonlySet<string> = new Set(methods.recreates.keys());
    // Operator families and classes (ADR 0073 Decisions 2.5 and 6.8): the indexes and exclusion
    // constraints that use a class dropped here are dropped before it and written again after.
    const families = operatorFamilyOperations({
      accessMethods: before.accessMethods ?? [],
      after: after.operatorFamilies ?? [],
      afterAccessMethods: after.accessMethods ?? [],
      before: before.operatorFamilies ?? [],
      recreatedMethods,
    });
    const classKeyOf = (item: ClassRef) =>
      operatorClassKey(item.method, { identity: { name: item.name, schema: item.schema } });
    const classHits = families.gone.length ? modelClassUses(before, families.gone) : undefined;
    const classIndexes = new Map(
      (classHits?.indexes ?? []).map((item) => [
        resolvedTableKey({ name: item.name, schema: item.schema! }),
        item.class,
      ]),
    );
    const classConstraints = new Map(
      (classHits?.constraints ?? []).map((item) => [
        JSON.stringify([item.key, item.name]),
        item.class,
      ]),
    );
    // The indexes and exclusion constraints of dropped tables that use a class dropped here go first:
    // PostgreSQL drops the tables once the class and the operators are gone.
    const classTableDrops: MigrationOperation[] = before.tables.flatMap((table) => {
      if (!droppedKeys.has(resolvedTableKey(table.identity))) {
        return [];
      }
      return [
        ...(table.indexes ?? []).flatMap((index): MigrationOperation[] =>
          classIndexes.has(resolvedTableKey({ name: index.name, schema: table.identity.schema! }))
            ? [{ _tag: "DropIndex", index: { name: index.name, schema: table.identity.schema! } }]
            : [],
        ),
        ...(table.constraints ?? []).flatMap((item): MigrationOperation[] =>
          item.kind === "Exclude" &&
          classConstraints.has(
            JSON.stringify([resolvedTableKey(table.identity), String(item.properties["name"])]),
          )
            ? [
                {
                  _tag: "AlterTable",
                  action: { _tag: "DropConstraint", name: String(item.properties["name"]) },
                  table: resolvedIdentity(table.identity),
                },
              ]
            : [],
        ),
      ];
    });
    /** `SET ACCESS METHOD heap` of the relations that use a recreated method before and after. */
    const methodReleases: MigrationOperation[] = [];
    /** `SET ACCESS METHOD m` of the relations that use a recreated method after. */
    const methodRestores: MigrationOperation[] = [];
    for (const { after: afterTable, before: beforeTable, changes, renamed } of surviving) {
      const oldId = resolvedIdentity(beforeTable.identity);
      const newId = resolvedIdentity(afterTable.identity);
      const oldKey = resolvedTableKey(oldId);
      const newKey = resolvedTableKey(newId);
      const on = (
        table: TableIdentity,
        action: Extract<MigrationOperation, { _tag: "AlterTable" }>["action"],
      ): MigrationOperation => ({ _tag: "AlterTable", action, table });
      /** `ADD [CONSTRAINT n] NOT NULL column`, which carries NOT VALID and NO INHERIT. */
      const addNotNull = (
        table: TableIdentity,
        column: string,
        constraintName: string,
        flags: { readonly noInherit: boolean; readonly notValid: boolean },
      ): MigrationOperation =>
        on(table, {
          _tag: "AddConstraint",
          constraint: {
            _tag: "NotNull",
            column,
            ...(constraintName === notNullName(table.name, column) ? {} : { name: constraintName }),
            ...(flags.noInherit ? { noInherit: true as const } : {}),
            ...(flags.notValid ? { notValid: true as const } : {}),
          },
        });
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
      const renamedByName = new Map(
        renamed.columns.map((column, index) => [
          column.name,
          { before: beforeTable.columns[index]!, renamed: column },
        ]),
      );
      const keptPairs = afterTable.columns.flatMap((column) => {
        const found = addedNames.has(column.name) ? undefined : renamedByName.get(column.name);
        return found === undefined ? [] : [{ ...found, after: column }];
      });
      // A column retyped with `migrate`, or of a rebuilt enum, is not altered: it counts as removed
      // and added again.
      const split = keptPairs.filter((pair) => {
        const answer = typeChanges.get(JSON.stringify([oldKey, pair.before.key]));
        const { typeChanged, unsupported } = conversionOf(pair.renamed, pair.after, after.casts);
        return typeChanged
          ? answer?.migrate === true && !unsupported
          : rebuiltColumn(pair.renamed, pair.after, rebuiltAfter);
      });
      const splitNames = new Set(split.map((pair) => pair.after.name));
      /** The same names without those of the columns that the tail adds again. */
      const changedNames: ReadonlySet<string> = new Set(splitNames);
      // ADR 0047 Decisions 3 and 6: in a down, and in an up that adds a column again, the kept
      // columns from the first one out of place are added again too, as copies or, for generated
      // columns, with their expression.
      const tail =
        restoresOrder || split.length
          ? tailNames(
              afterTable,
              renamed.columns
                .map((column) => column.name)
                .filter(
                  (name) =>
                    !splitNames.has(name) && !removed.some((column) => column.name === name),
                ),
            )
          : new Set<string>();
      const moved = keptPairs.filter(
        (pair) =>
          tail.has(pair.after.name) &&
          !splitNames.has(pair.after.name) &&
          findKind(pair.renamed, "Generated")?.properties["storage"] ===
            findKind(pair.after, "Generated")?.properties["storage"],
      );
      // An up converts and ends generations after the fill, on the column itself: the copy that
      // expand makes cannot carry either, and finalize refuses a conversion made by or on a copy.
      for (const pair of restoresOrder ? [] : keptPairs) {
        const name = pair.after.name;
        if (
          !tail.has(name) ||
          splitNames.has(name) ||
          findKind(pair.after, "Generated") !== undefined
        ) {
          continue;
        }
        const change =
          findKind(pair.renamed, "Generated")?.properties["storage"] === "STORED"
            ? "stops being generated"
            : conversionOf(pair.renamed, pair.after, after.casts).typeChanged
              ? "changes type"
              : undefined;
        if (change !== undefined) {
          report(
            "UnsatisfiableOrder",
            `Column ${name} of ${label(newId)} ${change} after the fill, but it follows a column that migrate adds again, so expand copies it; make the two changes in separate migrations`,
            name,
          );
        }
      }
      const movedNames = new Set(moved.map((pair) => pair.after.name));
      for (const name of movedNames) {
        splitNames.add(name);
      }
      const readdedPairs = [...split, ...moved];
      /** The old columns of a tail table that hold data, by before name: contract drops them last. */
      const tailData = new Map(
        tail.size
          ? readdedPairs
              .filter((pair) => findKind(pair.renamed, "Generated") === undefined)
              .map((pair) => [pair.before.name, pair])
          : [],
      );
      /** After names of the columns added again for an enum rebuild. */
      const rebuiltNames = new Set(
        split.flatMap((pair) =>
          rebuiltColumn(pair.renamed, pair.after, rebuiltAfter) ? [pair.after.name] : [],
        ),
      );
      const pairs = keptPairs.filter((pair) => !splitNames.has(pair.after.name));
      /** Before name → the name of each old column added again, until contract. */
      const splitOld = new Map([
        ...split.map(({ before: { name } }): [string, string] => [
          name,
          afterTable.columns.some((column) => column.name === name) ? temporaryName(name) : name,
        ]),
        // A tail column is renamed back first, then moved aside.
        ...moved.map((pair): [string, string] => [
          pair.before.name,
          temporaryName(pair.after.name),
        ]),
      ]);
      /** Names, after the renames, of the columns whose old data contract drops. */
      const removedNames = new Set([...removed.map((column) => column.name), ...splitNames]);
      /** The same columns by their before names. */
      const removedBefore = new Set([...removed.map((column) => column.name), ...splitOld.keys()]);
      const added = afterTable.columns.filter(
        (column) => addedNames.has(column.name) || splitNames.has(column.name),
      );
      if (readdedPairs.length) {
        readded.set(newKey, splitNames);
        replaced.set(oldKey, new Set(splitOld.keys()));
        removedColumns.set(
          oldKey,
          new Set([...(removedColumns.get(oldKey) ?? []), ...splitOld.keys()]),
        );
        expandedNames.set(oldKey, new Map([...(columnRenames.get(oldKey) ?? []), ...splitOld]));
      }
      for (const pair of moved) {
        createdColumns.add(columnSlot(newId, pair.after.name));
        tailColumns.push({
          after: afterTable,
          before: beforeTable,
          column: pair.after.name,
          old: splitOld.get(pair.before.name)!,
        });
      }
      for (const pair of split) {
        const name = pair.after.name;
        createdColumns.add(columnSlot(newId, name));
        retypedColumns.push({
          after: afterTable,
          before: beforeTable,
          column: pair.before.name,
          old: splitOld.get(pair.before.name)!,
        });
        const identity = findKind(pair.after, "Identity");
        const refused =
          identity !== undefined &&
          notNullOf(pair.renamed, new Set(primaryKeyColumns(renamed) ?? []))
            ? "becomes or stays an identity column while the old column is NOT NULL"
            : identity?.properties["generation"] === "ALWAYS"
              ? "becomes GENERATED ALWAYS AS IDENTITY, which a fill cannot write"
              : (before.sequences ?? []).some(
                    (sequence) =>
                      sequence.owner !== undefined &&
                      resolvedTableKey(sequence.owner.table) === oldKey &&
                      sequence.owner.column === pair.before.name &&
                      !droppedSequenceKeys.has(resolvedTableKey(sequence.identity)),
                  )
                ? "owns a sequence that the migration keeps"
                : undefined;
        if (refused !== undefined) {
          report(
            "UnsatisfiableOrder",
            `Column ${name} of ${label(newId)} ${refused}, so migrate cannot add it again with its new type; change its type without migrate, or in separate migrations`,
            name,
          );
        }
      }

      // Phase 6a: defaults that read a removed sequence, including those of dropped columns.
      for (const column of beforeTable.columns) {
        const read = nextValueOf(column);
        if (read !== undefined && droppedSequenceKeys.has(resolvedTableKey(read))) {
          defaultReleases.push(on(oldId, { _tag: "DropDefault", column: column.name }));
          released.add(JSON.stringify([oldKey, column.name]));
        }
      }

      // Phase 6a: defaults and stored generations that call a function phase 7c drops (ADR 0023
      // Decision 6). A removed column is dropped here instead of in phase 9. A generation is
      // released with `SET EXPRESSION AS (NULL::type)`, after `DROP NOT NULL` when the column has
      // an explicit NOT NULL, or ended here when the after model ends it.
      /** Before names of removed columns dropped in phase 6a. */
      const earlyDropped = new Set<string>();
      /** Before names of released generations and NOT NULL constraints, restored in phase 9. */
      const releasedGenerations = new Set<string>();
      const releasedNotNulls = new Set<string>();
      /** Before names of stored generations whose `DROP EXPRESSION` moves to phase 6a. */
      const earlyExpressionDrops = new Set<string>();
      /** Before names of defaults phase 9 sets again so that they call a kept overload. */
      const resetDefaults = new Set<string>();
      /** Before names of defaults released in phase 6a because they call a function. */
      const releasedFunctionDefaults = new Set<string>();
      const ownKeys = new Set(primaryKeyColumns(beforeTable) ?? []);
      for (const column of beforeTable.columns) {
        const defaultExpression = findKind(column, "Default")?.properties["expression"];
        const generated = findKind(column, "Generated");
        const defaultCalls = callsTo(defaultExpression, earlyFunctionDrops);
        const generationCalls = callsTo(generated?.properties["expression"], earlyFunctionDrops);
        if (!removedBefore.has(column.name) && callsTo(defaultExpression, goneFunctions).length) {
          resetDefaults.add(column.name);
        }
        // An old column of a tail stays until contract ends: its default must not block a drop.
        if (tailData.has(column.name)) {
          if (
            callsTo(defaultExpression, goneFunctions).length &&
            !released.has(JSON.stringify([oldKey, column.name]))
          ) {
            defaultReleases.push(on(oldId, { _tag: "DropDefault", column: column.name }));
          }
          continue;
        }
        if (!defaultCalls.length && !generationCalls.length) {
          continue;
        }
        if (removedBefore.has(column.name)) {
          earlyColumnDrops.push(on(oldId, { _tag: "DropColumn", column: column.name }));
          earlyDropped.add(column.name);
          continue;
        }
        if (defaultCalls.length) {
          if (!released.has(JSON.stringify([oldKey, column.name]))) {
            defaultReleases.push(on(oldId, { _tag: "DropDefault", column: column.name }));
          }
          releasedFunctionDefaults.add(column.name);
        }
        if (generationCalls.length) {
          const pair = pairs.find((item) => item.before.name === column.name);
          if (pair === undefined || findKind(pair.after, "Generated") === undefined) {
            generationReleases.push(on(oldId, { _tag: "DropExpression", column: column.name }));
            earlyExpressionDrops.add(column.name);
            continue;
          }
          if (findKind(column, "NotNull") !== undefined && !ownKeys.has(column.name)) {
            generationReleases.push(on(oldId, { _tag: "DropNotNull", column: column.name }));
            releasedNotNulls.add(column.name);
          }
          generationReleases.push(
            on(oldId, {
              _tag: "SetExpression",
              column: column.name,
              expression: yield* typedNull(column),
            }),
          );
          releasedGenerations.add(column.name);
        }
      }

      // Phase 8: the table, then its columns.
      // A cross-schema rename moves first (its owned sequences follow), then renames in the new one.
      const moves = oldId.schema !== newId.schema;
      if (moves) {
        tableRenameOps.push({
          _tag: "SetTableSchema",
          schema: newId.schema,
          table: oldId,
        });
      }
      if (oldId.name !== newId.name) {
        tableRenameOps.push({
          _tag: "RenameTable",
          table: moves ? { ...oldId, schema: newId.schema } : oldId,
          target: newId.name,
        });
      }
      if (moves || oldId.name !== newId.name) {
        touched.add(newKey);
        viewSeeds.add(oldKey);
      }
      for (const change of changes) {
        if (change._tag === "ColumnRenamed") {
          // A column added again keeps its old column beside it instead of being renamed.
          if (!splitNames.has(change.after.name) || movedNames.has(change.after.name)) {
            columnRenameOps.push(
              on(newId, {
                _tag: "RenameColumn",
                column: change.before.name,
                target: change.after.name,
              }),
            );
          }
          touched.add(newKey);
          viewSeeds.add(oldKey);
        }
      }
      if (added.length) {
        touched.add(newKey);
      }
      if (removedNames.size) {
        viewSeeds.add(oldKey);
      }

      // Column positions: PostgreSQL appends columns and never reorders them.
      const lastExisting = afterTable.columns.findLastIndex(
        (column) => !addedNames.has(column.name) && !changedNames.has(column.name),
      );
      for (const [position, column] of afterTable.columns.entries()) {
        if (restoresOrder || position >= lastExisting) {
          break;
        }
        if (addedNames.has(column.name)) {
          report(
            "UnsupportedColumnPosition",
            `PostgreSQL appends columns; declare ${column.name} after the last existing column of ${label(newId)}`,
            column.name,
          );
        }
      }
      const keptOrder = renamed.columns
        .filter(
          (column) =>
            !changedNames.has(column.name) && !removed.some((item) => item.name === column.name),
        )
        .map((column) => column.name);
      const afterOrder = afterTable.columns
        .filter((column) => !addedNames.has(column.name) && !changedNames.has(column.name))
        .map((column) => column.name);
      if (
        !restoresOrder &&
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
      /**
       * The `DROP NOT NULL` of a removed identity (whose `DROP IDENTITY` is in phase 6a) and
       * `DROP EXPRESSION`, before defaults.
       */
      const removals: MigrationOperation[] = [];
      /** `ADD`/`SET` identity and `SET EXPRESSION`, after NOT NULL and defaults. */
      const additions: MigrationOperation[] = [];
      /** Storage, compression, statistics and options, after the columns and their types exist. */
      const columnProperties: MigrationOperation[] = [];
      /** Renames of NOT NULL constraints, after the other constraints as `tableConstraintNames`. */
      const notNullRenames: typeof constraintRenames = [];
      /** Warnings of column alterations, after those of removed and added columns. */
      const alterationWarnings: MigrationWarning[] = [];
      /** After names of the columns retyped to or from an enum. */
      const enumRetyped = new Set<string>();
      /** Before names of the defaults phase 6a drops for such a retype. */
      const releasedTypeDefaults = new Set<string>();
      /** A sequence default switched to an identity (P4b), or an identity added to values. */
      const identityAdded = (column: DatabaseColumn, restarts: boolean): MigrationWarning => {
        const identity = findKind(column, "Identity")!;
        return restarts
          ? {
              code: "SequenceRestarted",
              column: column.name,
              message: `Column ${label(newId)}.${column.name} switches from a sequence default to an identity: numbering restarts at START (${identitySequence(identity.properties, column.dataType)?.start}); declare START WITH above the current maximum in the identity options to continue it.`,
              table: newId,
            }
          : {
              code: "RowsMayFail",
              column: column.name,
              message: `Adding an identity to ${label(newId)}.${column.name} does not move its sequence past existing values; inserts may fail on a unique key until the sequence is restarted.`,
              table: newId,
            };
      };
      /** An identity switched to a created sequence's default (P4e): numbering starts over. */
      const identityReplaced = (column: DatabaseColumn): readonly MigrationWarning[] => {
        const read = nextValueOf(column);
        const created =
          read === undefined || !createdSequenceKeys.has(resolvedTableKey(read))
            ? undefined
            : createdSequences.find(
                (sequence) => resolvedTableKey(sequence.identity) === resolvedTableKey(read),
              );
        return created === undefined
          ? []
          : [
              {
                code: "SequenceRestarted",
                column: column.name,
                message: `Column ${label(newId)}.${column.name} switches from an identity to sequence ${label(created.identity)}: numbering restarts at START (${resolvedSequence(created.definition)?.start}); declare START WITH above the current maximum in CREATE SEQUENCE to continue it.`,
                table: newId,
              },
            ];
      };
      for (const pair of pairs) {
        const name = pair.after.name;
        for (const kind of ["Default", "Generated"]) {
          const expression = findKind(pair.renamed, kind)?.properties["expression"];
          const what = kind === "Default" ? "default" : "generation expression";
          // One that the migration changes is written again before the old type is dropped.
          if (
            usesEnum(expression, rebuiltKeys) &&
            schemaValueEqual(
              expression ?? null,
              findKind(pair.after, kind)?.properties["expression"] ?? null,
            )
          ) {
            report(
              "UnsatisfiableOrder",
              `Cannot rebuild ${rebuiltName}: the ${what} of column ${label(newId)}.${name} uses it; change it in a separate migration`,
              name,
            );
          } else if (
            kind === "Generated" &&
            expressionColumns(expression).some((column) => rebuiltNames.has(column))
          ) {
            report(
              "UnsatisfiableOrder",
              `Cannot rebuild ${rebuiltName}: generated column ${label(newId)}.${name} reads a column of it; change it in a separate migration`,
              name,
            );
          }
        }
        const answer = typeChanges.get(JSON.stringify([oldKey, pair.before.key]));
        const wasNotNull =
          notNullOf(pair.renamed, beforeKeys) && !releasedNotNulls.has(pair.before.name);
        const isNotNull = notNullOf(pair.after, afterKeys);
        const {
          afterType,
          beforeType,
          conversion,
          generatedEnum,
          involvesEnum,
          typeChanged,
          unsupported: unsupportedType,
        } = conversionOf(pair.renamed, pair.after, after.casts);
        const guardedConversion = typeChanged
          ? typeConversion({
              after: { column: pair.after, schema: after, table: afterTable },
              before: { column: pair.renamed, schema: before, table: renamed },
            })
          : undefined;
        const classification = guardedConversion?.classification;
        const hasFallback = answer?.failure !== undefined && "fallback" in answer.failure;
        const dropNotNullForFallback =
          guardedConversion !== undefined &&
          !guardedConversion.assignment &&
          wasNotNull &&
          !isNotNull &&
          hasFallback &&
          answer.failure.fallback.literal === null;
        let retypedColumn = false;
        const collation = collationOf(pair.after);
        const oldCollation = collationOf(pair.renamed);
        const collationChanged =
          oldCollation?.collation !== collation?.collation ||
          oldCollation?.collationSchema !== collation?.collationSchema;
        if (unsupportedType) {
          const dimensions = [beforeType.dimensions ?? 0, afterType.dimensions ?? 0];
          report(
            "UnsupportedTypeChange",
            dimensions[0] !== dimensions[1]
              ? `Column ${name} of ${label(newId)} changes its array dimension count from ${dimensions[0]} to ${dimensions[1]}; add a new column, copy the data outside uncutsql, then remove the old column`
              : generatedEnum
                ? `Column ${name} of ${label(newId)} is generated, so its type cannot change from ${typeLabel(beforeType)} to ${typeLabel(afterType)}; add a new generated column at the end of the table, then remove the old column`
                : involvesEnum
                  ? `Column ${name} of ${label(newId)}: changing ${typeLabel(beforeType)} to ${typeLabel(afterType)} is not supported, because an enum converts only to or from another enum, text, character varying or character; add a new column, copy the data outside uncutsql, then remove the old column`
                  : involvesExtensionType(beforeType, afterType)
                    ? `Column ${name} of ${label(newId)}: changing ${typeLabel(beforeType)} to ${typeLabel(afterType)} is not supported, because the casts of extension types are not known yet; add a new column, copy the data outside uncutsql, then remove the old column`
                    : castable(beforeType, afterType, after.casts)
                      ? `Column ${name} of ${label(newId)}: changing ${typeLabel(beforeType)} to ${typeLabel(afterType)} is not supported, because PostgreSQL may fail on or alter a value in this conversion and no guard checks it for these types; add a new column, copy the data outside uncutsql, then remove the old column`
                      : `Column ${name} of ${label(newId)}: no assignment cast from ${typeLabel(beforeType)} to ${typeLabel(afterType)}; add a new column, copy the data outside uncutsql, then remove the old column`,
            name,
          );
        } else if (
          // A migrated column has no loss or failure answer: the author carries the data (ADR 0047).
          // A foreign table holds none (ADR 0073 Decision 9.5), and `USING` is refused on it.
          !answer?.migrate &&
          !isForeignTable(afterTable) &&
          (((classification === "may_fail" || classification === "both") &&
            answer?.failure === undefined) ||
            ((classification === "may_lose" || classification === "both") &&
              answer?.loss === undefined))
        ) {
          report(
            "UnresolvedTypeChange",
            `Cannot change column ${JSON.stringify(name)} from ${typeLabel(beforeType)} to ${typeLabel(afterType)} without a type-change decision; resolve migration decisions with dialect.typeChange (ADR 0042).`,
            name,
          );
        } else if (typeChanged || collationChanged) {
          retypedColumn = true;
          const readers = generatedReaders(renamed, name);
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
              new EncodeError({
                message: `Column ${name}: ${type.failure.message}`,
              }),
            );
          }
          const target =
            collation?.collation ?? (collationChanged && !typeChanged ? "default" : undefined);
          const identity = afterTable.identity;
          const typeChange =
            guardedConversion === undefined || isForeignTable(afterTable)
              ? undefined
              : typeChangeAction(
                  guardedConversion,
                  [identity.catalog, identity.schema, identity.name, name]
                    .filter((part) => part !== undefined)
                    .join("."),
                  answer,
                );
          let using: Expression | undefined;
          if (conversion === "using") {
            // `c::text::e`, or `c::text[]::e[]`: no cast leads to an enum from another type.
            const dimensions = beforeType.dimensions;
            const through = fromDataType({
              name: "text",
              ...(dimensions === undefined ? {} : { dimensions }),
            });
            if (Result.isFailure(through)) {
              return yield* Effect.fail(
                new EncodeError({ message: `Column ${name}: ${through.failure.message}` }),
              );
            }
            using = {
              _tag: "CastExpression",
              expression: {
                _tag: "CastExpression",
                expression: { _tag: "ColumnReference", column: name },
                syntax: "::",
                type: through.success,
              },
              syntax: "::",
              type: type.success,
            };
          }
          // A nullable target can receive a NULL fallback only after the old constraint is gone.
          if (dropNotNullForFallback) {
            types.push(on(newId, { _tag: "DropNotNull", column: name }));
          }
          types.push(
            on(newId, {
              _tag: "AlterColumnType",
              column: name,
              ...(target === undefined ? {} : { collation: target }),
              ...(target === undefined || collation?.collationSchema === undefined
                ? {}
                : { collationSchema: collation.collationSchema }),
              type: type.success,
              ...(typeChange === undefined ? {} : { typeChange }),
              ...(using === undefined ? {} : { using }),
            }),
          );
          retyped.set(newKey, (retyped.get(newKey) ?? new Set()).add(name));
          viewSeeds.add(oldKey);
          if (conversion !== undefined) {
            enumRetyped.add(name);
            // PostgreSQL cannot convert the default itself, or keeps its cast to the old type.
            if (
              findKind(pair.before, "Default") !== undefined &&
              !released.has(JSON.stringify([oldKey, pair.before.name])) &&
              !releasedFunctionDefaults.has(pair.before.name)
            ) {
              defaultReleases.push(on(oldId, { _tag: "DropDefault", column: pair.before.name }));
              releasedTypeDefaults.add(pair.before.name);
            }
          }
          if (conversion === "using") {
            alterationWarnings.push({
              code: "TypeConversion",
              column: name,
              message: `Changing ${label(newId)}.${name} from ${typeLabel(beforeType)} to ${typeLabel(afterType)} converts its values through text${hasFallback ? " and" : `: the migration fails if a row holds a value that is not a label of ${afterType.schema}.${afterType.name}, and`} the table and its indexes are rewritten under an ACCESS EXCLUSIVE lock.`,
              table: newId,
            });
          }
        }
        columnProperties.push(
          ...columnPropertyChanges(pair.renamed, pair.after, retypedColumn).map((action) =>
            on(newId, action),
          ),
          ...columnOptionChanges(pair.renamed, pair.after).map((action) => on(newId, action)),
        );
        // Identity: added after SET NOT NULL, removed before DROP NOT NULL, or changed in place.
        const beforeIdentity = findKind(pair.renamed, "Identity");
        const afterIdentity = findKind(pair.after, "Identity");
        const identityRemoved = beforeIdentity !== undefined && afterIdentity === undefined;
        const releasedDefault = released.has(JSON.stringify([oldKey, pair.before.name]));
        if (beforeIdentity === undefined && afterIdentity !== undefined) {
          const { name: _name, ...properties } = afterIdentity.properties;
          const syntax = (yield* columnConstraintSyntax({
            kind: "Identity",
            properties,
          })) as IdentityColumnConstraint;
          additions.push(
            on(newId, {
              _tag: "AddIdentity",
              column: name,
              generation: syntax.generation,
              options: syntax.options ?? [],
            }),
          );
          alterationWarnings.push(identityAdded(pair.after, releasedDefault));
        } else if (identityRemoved) {
          identityDrops.push(on(oldId, { _tag: "DropIdentity", column: pair.before.name }));
          alterationWarnings.push(...identityReplaced(pair.after));
        } else if (
          beforeIdentity !== undefined &&
          afterIdentity !== undefined &&
          !schemaValueEqual(unnamed(beforeIdentity), unnamed(afterIdentity))
        ) {
          // The sequence's name changes after the table and column renames.
          const was = identitySequenceNameOf(renamed, name);
          const now = identitySequenceNameOf(afterTable, name);
          if (was !== now && !tail.has(name)) {
            identityRenameOps.push({
              _tag: "AlterSequence",
              action: { _tag: "Rename", target: now },
              sequence: { name: was, schema: newId.schema },
            });
          }
          const change = identityChange(
            beforeIdentity,
            afterIdentity,
            pair.renamed.dataType,
            pair.after.dataType,
          );
          if (change.generation !== undefined || change.options.length) {
            additions.push(on(newId, { _tag: "SetIdentity", column: name, ...change }));
          }
        }
        // Generation: only the expression of a column, or the end of a stored generation, changes.
        const beforeGenerated = findKind(pair.renamed, "Generated");
        const afterGenerated = findKind(pair.after, "Generated");
        if (!schemaValueEqual(unnamed(beforeGenerated), unnamed(afterGenerated))) {
          if (
            beforeGenerated !== undefined &&
            afterGenerated !== undefined &&
            beforeGenerated.properties["storage"] === afterGenerated.properties["storage"]
          ) {
            // ADR 0047 Decision 2: before the drop of a column that the old generation reads.
            const readsRemoved =
              phased &&
              expressionColumns(beforeGenerated.properties["expression"]).some((column) =>
                removedNames.has(column),
              );
            (readsRemoved ? earlyGenerations : additions).push(
              on(newId, {
                _tag: "SetExpression",
                column: name,
                expression: afterGenerated.properties["expression"] as unknown as Expression,
              }),
            );
          } else if (
            beforeGenerated !== undefined &&
            afterGenerated === undefined &&
            beforeGenerated.properties["storage"] === "STORED"
          ) {
            if (!earlyExpressionDrops.has(pair.before.name)) {
              removals.push(on(newId, { _tag: "DropExpression", column: name }));
            }
          } else {
            report(
              "UnsupportedGeneratedChange",
              `Column ${name} of ${label(newId)} ${afterGenerated === undefined ? "stops being a virtual generated column" : beforeGenerated === undefined ? "becomes generated" : "switches between STORED and VIRTUAL"}: PostgreSQL cannot convert an existing column; add a new generated column at the end of the table`,
              name,
            );
          }
        } else if (afterGenerated !== undefined) {
          // ADR 0023 Decision 6: restore a released generation, or recompute the stored values of
          // a generation whose function changes results.
          const recomputed = callsTo(
            beforeGenerated?.properties["expression"],
            rebuildingFunctions,
          );
          // A generation reading a column added again follows the old one until it is rebound.
          const rebinds =
            (restoresOrder || tail.size > 0) &&
            expressionColumns(afterGenerated.properties["expression"]).some((column) =>
              splitNames.has(column),
            );
          if (releasedGenerations.has(pair.before.name) || recomputed.length || rebinds) {
            (rebinds ? earlyGenerations : additions).push(
              on(newId, {
                _tag: "SetExpression",
                column: name,
                expression: afterGenerated.properties["expression"] as unknown as Expression,
              }),
            );
            noteRebuilt(recomputed, `generated column ${label(newId)}.${name}`, true);
          }
        }
        const targetNotNull = resolvedNotNull(afterNames, name);
        if (!wasNotNull && isNotNull) {
          // After a released generation is restored, which the NOT NULL check needs.
          const target = releasedGenerations.has(pair.before.name) ? additions : nulls;
          const wantedNotNull = findKind(pair.after, "NotNull");
          const wantedNotValid = wantedNotNull?.properties["notValid"] === true;
          const wantedNoInherit = wantedNotNull?.properties["noInherit"] === true;
          if (wantedNotValid || wantedNoInherit) {
            target.push(
              addNotNull(newId, name, targetNotNull ?? notNullName(newId.name, name), {
                noInherit: wantedNoInherit,
                notValid: wantedNotValid,
              }),
            );
          } else {
            target.push(...setNotNull(newId, name, targetNotNull));
          }
          if (!wantedNotValid && !releasedNotNulls.has(pair.before.name)) {
            alterationWarnings.push({
              code: "RowsMayFail",
              column: name,
              message: `Setting NOT NULL on ${label(newId)}.${name} fails if a row holds NULL.`,
              table: newId,
            });
          }
        } else if (wasNotNull && !isNotNull) {
          if (!dropNotNullForFallback) {
            (identityRemoved ? removals : nulls).push(
              on(newId, { _tag: "DropNotNull", column: name }),
            );
          }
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
          // ADR 0056 Decision 2.4: validity and inheritability of a kept NOT NULL constraint.
          const written = findKind(pair.renamed, "NotNull");
          const wanted = findKind(pair.after, "NotNull");
          if (written !== undefined && wanted !== undefined) {
            const flag = (item: Constraint, key: string) => item.properties[key] === true;
            const constraintName = targetNotNull ?? current ?? notNullName(newId.name, name);
            if (!flag(written, "notValid") && flag(wanted, "notValid")) {
              // A valid constraint cannot become not valid: it is dropped and added again.
              nulls.push(
                on(newId, { _tag: "DropNotNull", column: name }),
                addNotNull(newId, name, constraintName, {
                  noInherit: flag(wanted, "noInherit"),
                  notValid: true,
                }),
              );
            } else {
              if (flag(written, "notValid") && !flag(wanted, "notValid")) {
                nulls.push(on(newId, { _tag: "ValidateConstraint", name: constraintName }));
                alterationWarnings.push({
                  code: "RowsMayFail",
                  column: name,
                  message: `Validating NOT NULL on ${label(newId)}.${name} fails if a row holds NULL.`,
                  table: newId,
                });
              }
              if (flag(written, "noInherit") !== flag(wanted, "noInherit")) {
                nulls.push(
                  on(newId, {
                    _tag: "SetConstraintInheritance",
                    inherit: !flag(wanted, "noInherit"),
                    name: constraintName,
                  }),
                );
              }
            }
          }
        }
        const beforeDefault = findKind(pair.renamed, "Default");
        const afterDefault = findKind(pair.after, "Default");
        // A released default, or one that calls a dropped function, is set again (ADR 0023
        // Decision 6): `SET DEFAULT` resolves its calls to the functions that exist then.
        const releasedAny =
          releasedDefault ||
          releasedFunctionDefaults.has(pair.before.name) ||
          releasedTypeDefaults.has(pair.before.name);
        if (
          (!schemaValueEqual(unnamed(beforeDefault), unnamed(afterDefault)) ||
            releasedAny ||
            resetDefaults.has(pair.before.name)) &&
          !(afterDefault === undefined && releasedAny)
        ) {
          defaults.push(
            afterDefault === undefined
              ? on(newId, { _tag: "DropDefault", column: name })
              : on(newId, {
                  _tag: "SetDefault",
                  column: name,
                  expression: defaultSyntax(afterDefault.properties["expression"]),
                }),
          );
        }
      }

      // The physical constraint set, modulo renames: constraints that use a removed column are
      // dropped first, and those of added columns come with them. Of the others, an equal
      // definition with the same name is kept, one with another name is renamed, and the rest are
      // dropped (phases 5 and 6) or added (phase 11).
      const beforeSet = yield* physicalConstraints(renamed, renamedBefore);
      const afterSet = yield* physicalConstraints(afterTable, after);
      // With phases a column is added relaxed, so its constraints are added like the others.
      const inline =
        added.length && !phased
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
      // ADR 0023 Decision 6: a CHECK that calls a recreated, removed or rebuilt function is dropped
      // and added again, which revalidates the existing rows.
      const rebuiltChecks = beforeSet.filter(
        (item) =>
          !uses(item) &&
          item.kind === "Check" &&
          callsTo(item.properties["expression"], rebuildingFunctions).length > 0,
      );
      // ADR 0028 Decision 4: PostgreSQL parses CHECK constraints, index predicates and index
      // expressions again against the new type, which fails across an enum retype.
      const readsRetyped = (expression: unknown): boolean =>
        expressionColumns(expression).some((column) => enumRetyped.has(column));
      const retypedChecks = beforeSet.filter(
        (item) =>
          !uses(item) &&
          !rebuiltChecks.includes(item) &&
          item.kind === "Check" &&
          readsRetyped(item.properties["expression"]),
      );
      // ADR 0073 Decision 4.3: an exclusion constraint that uses a class dropped here is dropped
      // and added again.
      const rebuiltExcludes = beforeSet.filter(
        (item) =>
          !uses(item) &&
          item.kind === "Exclude" &&
          classConstraints.has(JSON.stringify([oldKey, String(item.properties["name"])])),
      );
      const kept = beforeSet.filter(
        (item) =>
          !uses(item) &&
          !rebuiltChecks.includes(item) &&
          !retypedChecks.includes(item) &&
          !rebuiltExcludes.includes(item),
      );
      const desired = afterSet.filter((item) => !inline.some((entry) => same(entry, item)));
      const nameOf = (item: Constraint): string => String(item.properties["name"]);
      /** Desired constraint → the kept constraint it continues. */
      const matched = new Map<Constraint, Constraint>();
      const unmatched = new Set(kept);
      /** Desired constraint → how its kept constraint reaches its properties in place. */
      const inPlace = new Map<Constraint, NonNullable<ReturnType<typeof propertyChange>>>();
      // An equal definition first under the same name, then under another; then, under the same
      // name, one that differs by validity, enforcement or deferrability only.
      for (const pass of ["named", "any", "properties"] as const) {
        for (const item of desired) {
          if (matched.has(item)) {
            continue;
          }
          for (const candidate of unmatched) {
            if (pass !== "any" && nameOf(candidate) !== nameOf(item)) {
              continue;
            }
            const change = pass === "properties" ? propertyChange(candidate, item) : undefined;
            if (
              pass === "properties"
                ? change !== undefined
                : sameDefinition(
                    withoutKeyIndexProperties(candidate),
                    withoutKeyIndexProperties(item),
                  )
            ) {
              matched.set(item, candidate);
              unmatched.delete(candidate);
              if (change !== undefined) {
                inPlace.set(item, change);
              }
              break;
            }
          }
        }
      }
      // A CHECK that stays keeps its dependency on the old type.
      for (const item of matched.values()) {
        if (item.kind === "Check" && usesEnum(item.properties["expression"], rebuiltKeys)) {
          report(
            "UnsatisfiableOrder",
            `Cannot rebuild ${rebuiltName}: CHECK constraint ${String(item.properties["name"])} of ${label(newId)} uses it; change it in a separate migration`,
          );
        }
      }
      const droppedConstraints = [
        ...beforeSet.filter(uses),
        ...rebuiltChecks,
        ...rebuiltExcludes,
        ...retypedChecks,
        ...unmatched,
      ];
      const addedConstraints = desired.filter((item) => !matched.has(item));
      if (
        removedNames.size ||
        retyped.has(newKey) ||
        addedConstraints.some((item) => item.kind === "PrimaryKey")
      ) {
        contracted.add(newKey);
      }
      for (const item of [...inline, ...addedConstraints]) {
        createdConstraints.add(constraintSlot(newId, nameOf(item)));
      }
      for (const [item, entry] of matched) {
        keptConstraints.set(constraintSlot(newId, nameOf(item)), entry);
        if (item.comment !== entry.comment) {
          changedConstraints.add(constraintSlot(newId, nameOf(item)));
        }
        // A key whose index properties differ keeps its index: `ALTER INDEX` changes them.
        if (isKeyConstraint(item)) {
          // A retype rebuilds the index, which loses its extension dependency: write it again.
          const rebuilt = [...(retyped.get(newKey) ?? [])].some((column) =>
            keyUsesColumn(entry, column),
          );
          for (const statement of indexAlterations(
            newId.schema!,
            nameOf(item),
            rebuilt ? { ...keyPropertiesOf(entry), dependsOn: [] } : keyPropertiesOf(entry),
            keyPropertiesOf(item),
          )) {
            indexAlters.push({ _tag: "AlterIndex", statement });
          }
        }
      }
      /** Kept name (after derived-name renames) → desired name. */
      const renameTo = new Map([...matched].map(([item, entry]) => [nameOf(entry), nameOf(item)]));
      for (const item of droppedConstraints) {
        if (item.kind === "PrimaryKey" || item.kind === "Unique") {
          droppedUniqueKeys.add(keyOf(newKey, stringList(item.properties["columns"])));
        }
      }
      if (addedConstraints.length || [...renameTo].some(([from, to]) => from !== to)) {
        touched.add(newKey);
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
      for (const item of rebuiltChecks) {
        noteRebuilt(
          callsTo(item.properties["expression"], rebuildingFunctions),
          `CHECK constraint ${originalName(item)} of ${label(oldId)}`,
        );
      }
      for (const item of rebuiltExcludes) {
        noteRebuilt(
          [
            classKeyOf(
              classConstraints.get(JSON.stringify([oldKey, String(item.properties["name"])]))!,
            ),
          ],
          `exclusion constraint ${originalName(item)} of ${label(oldId)}`,
        );
      }
      const droppedNames = new Set(
        droppedConstraints.map((item) => String(item.properties["name"])),
      );
      for (const [index, item] of renamedNames.entries()) {
        const current = beforeNames[index]!.name;
        const target = renameTo.get(item.name) ?? item.name;
        if (item.kind !== "NotNull" && current !== target && !droppedNames.has(item.name)) {
          constraintRenames.push({
            key: JSON.stringify([newKey, item.name]),
            operation: on(newId, {
              _tag: "RenameConstraint",
              name: current,
              target,
            }),
          });
        }
      }
      constraintRenames.push(...notNullRenames);
      // The dependencies of a new key's index are written once it exists.
      for (const item of [...inline, ...addedConstraints].filter(isKeyConstraint)) {
        for (const statement of indexAlterations(
          newId.schema!,
          nameOf(item),
          undefined,
          keyPropertiesOf(item),
        )) {
          indexAlters.push({ _tag: "AlterIndex", statement });
        }
      }
      for (const item of addedConstraints.filter((entry) => entry.kind !== "ForeignKey")) {
        constraintAdds.push(
          on(newId, {
            _tag: "AddConstraint",
            constraint: yield* tableConstraintSyntax(item),
          }),
        );
      }
      for (const item of [...inline, ...addedConstraints].filter(
        (entry) => entry.kind === "ForeignKey",
      )) {
        addedForeignKeys.push({ constraint: item, table: newId });
        foreignKeyAdds.push(
          on(newId, {
            _tag: "AddConstraint",
            constraint: yield* tableConstraintSyntax(item),
          }),
        );
      }
      for (const [item, entry] of matched) {
        const change = inPlace.get(item);
        const alters = (change?.actions ?? []).map((action) => on(newId, action));
        for (const action of change?.actions ?? []) {
          if (action._tag === "ValidateConstraint" || change?.enforcing === true) {
            alterationWarnings.push({
              code: "RowsMayFail",
              message: `Validating constraint ${nameOf(item)} of ${label(newId)} fails if a row violates it.`,
              table: newId,
            });
            break;
          }
        }
        // ALTER CONSTRAINT … ENFORCED creates the triggers of the foreign key (Decision 8.4).
        if (change?.enforcing === true) {
          createdConstraints.add(constraintSlot(newId, nameOf(item)));
        }
        if (item.kind === "ForeignKey") {
          keptForeignKeys.push({
            alters,
            current: nameOf(entry),
            item,
            name: originalName(entry),
            old: oldId,
            table: newId,
          });
        } else {
          constraintAdds.push(...alters);
        }
      }

      // Phases 4 and 12: removed and changed indexes, unless equal modulo renames, and indexes
      // on a removed column.
      const droppedIndexes = new Set<string>();
      /** Whether the predicate or an expression of the index reads a column retyped for an enum. */
      const readsRetypedColumn = (index: DatabaseIndex): boolean =>
        readsRetyped(index.where) ||
        (index.terms as unknown as readonly { readonly expression: Expression }[]).some(
          (term) => termColumn(term.expression) === undefined && readsRetyped(term.expression),
        );
      /** Why a column or function change of the migration needs the index gone before `COMMIT`. */
      const neededGone = (index: DatabaseIndex): string | undefined => {
        const included = index.options?.[includeOption];
        const used = [
          ...expressionColumns([index.terms, index.where]),
          ...(Array.isArray(included) ? included.map(String) : []),
        ];
        const removedColumn = used.find((column) => removedNames.has(column));
        if (removedColumn !== undefined) {
          return `the migration drops column ${removedColumn}, which it uses`;
        }
        if (readsRetypedColumn(index)) {
          return "it reads a column that the migration retypes to or from an enum";
        }
        const retypedColumn = used.find((column) => retyped.get(newKey)?.has(column));
        if (retypedColumn !== undefined) {
          return `the migration retypes column ${retypedColumn}, which it uses`;
        }
        const [called] = callsTo([index.terms, index.where], goneFunctions);
        const fn = beforeFunctions.find((item) => functionKey(item) === called);
        return fn === undefined
          ? undefined
          : `the migration drops or recreates function ${functionText(fn)}, which it calls`;
      };
      const dropIndex = (name: string) => {
        if (droppedIndexes.has(name)) {
          return;
        }
        droppedIndexes.add(name);
        const operation = { _tag: "DropIndex" as const, index: { name, schema: oldId.schema } };
        indexDrops.push(operation);
        const index = (renamed.indexes ?? []).find((item) => item.name === name)!;
        const reason = optedIn(index) ? neededGone(index) : undefined;
        droppedIndexInfo.set(operation, {
          index,
          operation,
          ...(reason === undefined ? {} : { reason }),
          table: newId,
        });
      };
      const createIndex = (index: DatabaseIndex) =>
        Effect.gen(function* () {
          createdIndexes.add(indexSlot(newId, index.name));
          newIndexNames.add(`${newId.schema}.${index.name}`);
          const definition = yield* indexSyntax(
            withoutAlterOptions(index),
            newId.schema!,
            newId.name,
          );
          const operation = {
            _tag: "CreateIndex" as const,
            definition:
              writingOf(afterTable, index).mode === "only"
                ? { ...definition, only: true as const }
                : definition,
          };
          indexCreates.push(operation);
          createdIndexInfo.set(operation, { index, operation, table: newId });
          if (attachedToOf(index) !== undefined) {
            attachedCreates.push({ index, operation, schema: newId.schema!, table: afterTable });
          }
          // Its statistics targets and dependencies follow, once it exists.
          for (const statement of indexAlterations(
            newId.schema!,
            index.name,
            undefined,
            plainIndexProperties(index),
          )) {
            indexAlters.push({ _tag: "AlterIndex", statement });
          }
        });
      /** A kept index that becomes attached is attached (PostgreSQL has no statement to detach one). */
      const attachmentChange = (old: DatabaseIndex, next: DatabaseIndex) => {
        const [was, will] = [attachedToOf(old), attachedToOf(next)];
        if (was?.name === will?.name && was?.schema === will?.schema) {
          return;
        }
        if (was !== undefined || will === undefined) {
          report(
            "UnsupportedTableOption",
            `Index ${newId.schema}.${next.name} ${will === undefined ? "stops being" : "changes what it is"} attached to ${was?.schema}.${was?.name}, which PostgreSQL cannot do in place (property ${attachedToOption}); drop and create the index`,
          );
          return;
        }
        indexAlters.push(attachOperation(will, newId.schema!, next.name));
      };
      /** Indexes that only `ALTER INDEX` changes, unless a later rebuild drops them. */
      const alteredIndexes: { readonly after: DatabaseIndex; readonly before: DatabaseIndex }[] =
        [];
      for (const change of changes) {
        if (change._tag === "IndexChanged") {
          const current = (renamed.indexes ?? []).find(
            (index) => index.name === change.before.name,
          );
          if (current !== undefined && sameIndexDefinition(current, change.after)) {
            // A change of the opt-in alone has no statement, but the plan records it.
            optInChanged ||= optedIn(change.before) !== optedIn(change.after);
            attachmentChange(change.before, change.after);
            continue;
          }
          if (
            current !== undefined &&
            sameIndexDefinition(
              withoutIndexProperties(current),
              withoutIndexProperties(change.after),
            )
          ) {
            // Only parameters, tablespace, statistics or dependencies differ: no rebuild.
            optInChanged ||= optedIn(change.before) !== optedIn(change.after);
            attachmentChange(change.before, change.after);
            alteredIndexes.push({ after: change.after, before: current });
            continue;
          }
        }
        if (change._tag === "IndexRemoved" || change._tag === "IndexChanged") {
          dropIndex(change._tag === "IndexRemoved" ? change.index.name : change.before.name);
        }
        if (change._tag === "IndexAdded" || change._tag === "IndexChanged") {
          yield* createIndex(change._tag === "IndexAdded" ? change.index : change.after);
        }
      }
      for (const index of renamed.indexes ?? []) {
        const included = index.options?.[includeOption];
        if (
          expressionColumns([index.terms, index.where]).some((column) =>
            removedNames.has(column),
          ) ||
          (Array.isArray(included) &&
            included.some((column) => typeof column === "string" && removedNames.has(column)))
        ) {
          dropIndex(index.name);
          // An index on a column added again is still desired.
          const target = (afterTable.indexes ?? []).find((item) => item.name === index.name);
          if (target !== undefined && !createdIndexes.has(indexSlot(newId, index.name))) {
            yield* createIndex(target);
          }
        }
      }
      // An index that calls a recreated, removed or rebuilt function (ADR 0023 Decision 6), or
      // whose predicate or expression reads a column retyped to or from an enum (ADR 0028
      // Decision 4), is dropped and created again from the after model. PostgreSQL rebuilds a
      // plain column term itself.
      for (const index of renamed.indexes ?? []) {
        const calls = callsTo([index.terms, index.where], rebuildingFunctions);
        const reads = readsRetypedColumn(index);
        const usedClass = classIndexes.get(
          resolvedTableKey({ name: index.name, schema: oldId.schema }),
        );
        if (
          (!calls.length && !reads && usedClass === undefined) ||
          droppedIndexes.has(index.name)
        ) {
          continue;
        }
        dropIndex(index.name);
        const changed = changes.find(
          (change) => change._tag === "IndexChanged" && change.before.name === index.name,
        );
        const target =
          changed?._tag === "IndexChanged"
            ? changed.after
            : (afterTable.indexes ?? []).find((item) => item.name === index.name);
        if (target !== undefined) {
          yield* createIndex(target);
        }
        noteRebuilt(calls, `index ${oldId.schema}.${index.name}`);
        if (usedClass !== undefined) {
          noteRebuilt([classKeyOf(usedClass)], `index ${oldId.schema}.${index.name}`);
        }
      }

      // A retype rebuilds the indexes that use the column, without statistics targets or extension
      // dependencies: they are written again, whether or not the index changed.
      const retypedHere = [...(retyped.get(newKey) ?? [])];
      const rebuiltByRetype = (index: DatabaseIndex): boolean =>
        retypedHere.some((column) => indexUsesColumn(index, column));
      const alteredNames = new Set(alteredIndexes.map((item) => item.before.name));
      const restored = [
        ...alteredIndexes,
        ...(renamed.indexes ?? []).flatMap((index) => {
          const target = (afterTable.indexes ?? []).find((item) => item.name === index.name);
          return alteredNames.has(index.name) || !rebuiltByRetype(index) || target === undefined
            ? []
            : [{ after: target, before: index }];
        }),
      ];
      for (const { after: next, before: old } of restored) {
        if (droppedIndexes.has(old.name)) {
          continue;
        }
        for (const statement of indexAlterations(
          newId.schema!,
          next.name,
          plainIndexProperties(rebuiltByRetype(old) ? withoutAlterOptions(old) : old),
          plainIndexProperties(next),
        )) {
          indexAlters.push({ _tag: "AlterIndex", statement });
        }
      }

      for (const index of renamed.indexes ?? []) {
        if (!droppedIndexes.has(index.name) && usesEnum([index.terms, index.where], rebuiltKeys)) {
          report(
            "UnsatisfiableOrder",
            `Cannot rebuild ${rebuiltName}: index ${newId.schema}.${index.name} uses it; change it in a separate migration`,
          );
        }
      }

      // Table properties: a change of an index property runs before the index it names is dropped
      // and after the one it names is created. An index dropped and created again under the same
      // name is written again even when the options are unchanged.
      const isKey = (item: Constraint) => hasOwnIndex(item.kind);
      const goneKeys = new Set(droppedConstraints.filter(isKey).map(originalName));
      const addedKeys = new Set([...inline, ...addedConstraints].filter(isKey).map(nameOf));
      const found = propertyChanges(beforeTable.options, afterTable.options, {
        gone: (name) => droppedIndexes.has(name) || goneKeys.has(name),
        recreated: (name) => createdIndexes.has(indexSlot(newId, name)) || addedKeys.has(name),
      });
      // A typed table changes its type with `OF` and stops being typed with `NOT OF`, which runs
      // before the column work that a typed table refuses.
      const [was, will] = [ofTypeOf(beforeTable), ofTypeOf(afterTable)];
      if (!schemaValueEqual(was ?? null, will ?? null)) {
        if (was !== undefined) {
          releasedProperties.push(on(oldId, { _tag: "NotOf" }));
        }
        if (will !== undefined) {
          storageProperties.push(on(newId, { _tag: "Of", type: will }));
        }
      }
      const methodBefore = accessMethodOf(beforeTable.options);
      if (
        recreatedMethods.has(methodBefore) &&
        methodBefore === accessMethodOf(afterTable.options)
      ) {
        methodReleases.push(on(newId, { _tag: "SetAccessMethod", method: "heap" }));
        methodRestores.push(on(newId, { _tag: "SetAccessMethod", method: methodBefore }));
      }
      releasedProperties.push(...found.released.map((action) => on(oldId, action)));
      storageProperties.push(...found.storage.map((action) => on(newId, action)));
      // The `OPTIONS` of a foreign table (ADR 0073 Decision 9.2); its server never changes here.
      storageProperties.push(
        ...tableOptionChanges(beforeTable.options, afterTable.options).map((action) =>
          on(newId, action),
        ),
      );
      indexedProperties.push(...found.indexed.map((action) => on(newId, action)));
      if (found.persistence !== undefined) {
        persistenceChanges.push({ persistence: found.persistence, table: newId });
      }

      // Phase 9: drop columns (generated ones first), add columns, then alter columns. Columns
      // dropped in phase 6a are left out.
      const droppedColumns = [
        ...removed.map((column) => ({ column, name: column.name })),
        ...readdedPairs.map(({ before }) => ({ column: before, name: splitOld.get(before.name)! })),
      ];
      /** The old columns whose values or computation the tail keeps. */
      const copied = new Set(moved.map((pair) => splitOld.get(pair.before.name)!));
      for (const { column, name } of [
        ...droppedColumns.filter((item) => findKind(item.column, "Generated") !== undefined),
        ...droppedColumns.filter((item) => findKind(item.column, "Generated") === undefined),
      ]) {
        if (!earlyDropped.has(column.name)) {
          (tailData.has(column.name) ? tailDrops : columnWork).push(
            on(newId, { _tag: "DropColumn", column: name }),
          );
        }
        if (copied.has(name) || isForeignTable(afterTable)) {
          continue;
        }
        warnings.push({
          code: "ColumnDataLoss",
          column: name,
          message: `Dropping column ${label(newId)}.${name} removes its data.`,
          table: newId,
        });
      }
      if (added.length) {
        const named = namedTable(afterTable);
        for (const [position, column] of added.entries()) {
          const full = named.columns.find((item) => item.name === column.name)!;
          const generation = findKind(column, "Generated")?.properties["expression"];
          // Decision 6: a kept column of a tail is copied, then gets back what it had.
          const copy =
            generation === undefined
              ? moved.find((pair) => pair.after.name === column.name)
              : undefined;
          // A generation reading a column added after it gets its expression once all exist.
          const deferred =
            tail.size > 0 &&
            expressionColumns(generation).some(
              (read) => added.findIndex((item) => item.name === read) > position,
            );
          let written = phased ? relaxedColumn(full) : full;
          if (copy !== undefined) {
            written = copyColumn(full, splitOld.get(copy.before.name)!);
          } else if (deferred) {
            const expression = (yield* typedNull(column)) as unknown as SchemaValue;
            written = {
              ...written,
              constraints: written.constraints.map((item) =>
                item.kind === "Generated"
                  ? { ...item, properties: { ...item.properties, expression } }
                  : item,
              ),
            };
            earlyGenerations.push(
              on(newId, {
                _tag: "SetExpression",
                column: column.name,
                expression: generation as unknown as Expression,
              }),
            );
          }
          // NOT VALID cannot be written inside a column definition: ADD CONSTRAINT follows.
          const addedNotNull = findKind(column, "NotNull");
          const addedNotValid = addedNotNull?.properties["notValid"] === true;
          const addedNoInherit = addedNotNull?.properties["noInherit"] === true;
          if (addedNotValid && !phased) {
            written = {
              ...written,
              constraints: written.constraints.filter((item) => item.kind !== "NotNull"),
            };
          }
          const definition = yield* columnSyntax(written);
          const addition = on(newId, { _tag: "AddColumn", column: definition });
          if (addedNotValid && !phased) {
            additions.push(
              addNotNull(
                newId,
                column.name,
                resolvedNotNull(afterNames, column.name) ?? notNullName(newId.name, column.name),
                {
                  noInherit: addedNoInherit,
                  notValid: true,
                },
              ),
            );
          }
          columnProperties.push(
            ...columnPropertyChanges(undefined, column, false).map((action) => on(newId, action)),
          );
          if (phased) {
            expandColumns.push(addition);
            if (copy !== undefined) {
              expandColumns.push(on(newId, { _tag: "DropExpression", column: column.name }));
              const fallback = findKind(column, "Default");
              if (fallback !== undefined) {
                defaults.push(
                  on(newId, {
                    _tag: "SetDefault",
                    column: column.name,
                    expression: defaultSyntax(fallback.properties["expression"]),
                  }),
                );
              }
            }
            // A down and a tail column are checked as column changes, not as additions.
            const unchecked = (restoresOrder && tail.size > 0) || movedNames.has(column.name);
            for (const read of unchecked ? [] : expressionColumns(generation)) {
              if (retyped.get(newKey)?.has(read)) {
                report(
                  "UnsatisfiableOrder",
                  `Adding generated column ${column.name} to ${label(newId)} runs before the fill, but changing the type of ${read}, which it reads, runs after it and PostgreSQL then refuses it; make the two changes in separate migrations`,
                  column.name,
                );
              } else if (
                // A tail defers such a generation instead.
                !tail.size &&
                splitNames.has(read) &&
                added.findIndex((item) => item.name === read) > added.indexOf(column)
              ) {
                report(
                  "UnsatisfiableOrder",
                  `Generated column ${column.name} of ${label(newId)} is added before ${read}, which it reads and which migrate adds again; declare ${column.name} after ${read}`,
                  column.name,
                );
              }
            }
            const identity = findKind(column, "Identity");
            if (notNullOf(column, afterKeys) && (identity === undefined || copy !== undefined)) {
              (tail.size ? tailRestrictions : nulls).push(
                ...(addedNotValid || addedNoInherit
                  ? [
                      addNotNull(
                        newId,
                        column.name,
                        resolvedNotNull(afterNames, column.name) ??
                          notNullName(newId.name, column.name),
                        { noInherit: addedNoInherit, notValid: addedNotValid },
                      ),
                    ]
                  : setNotNull(newId, column.name, resolvedNotNull(afterNames, column.name))),
              );
              if (
                !addedNotValid &&
                (copy === undefined || (!restoresOrder && !notNullOf(copy.renamed, beforeKeys)))
              ) {
                warnings.push({
                  code: "RowsMayFail",
                  column: column.name,
                  message: `Setting NOT NULL on ${label(newId)}.${column.name} fails if a row holds NULL.`,
                  table: newId,
                });
              }
            }
            if (identity !== undefined && copy !== undefined) {
              const { name: _name, ...properties } = identity.properties;
              const syntax = (yield* columnConstraintSyntax({
                kind: "Identity",
                properties,
              })) as IdentityColumnConstraint;
              tailRestrictions.push(
                on(newId, {
                  _tag: "AddIdentity",
                  column: column.name,
                  generation: syntax.generation,
                  options: syntax.options ?? [],
                }),
              );
              tailSequences.add(
                resolvedTableKey({
                  name: identitySequenceNameOf(afterTable, column.name),
                  schema: newId.schema,
                }),
              );
              // Decision 6 (j): the old sequence leaves its name, and gives its position.
              if (findKind(copy.before, "Identity") !== undefined) {
                const sequence = {
                  name: identitySequenceNameOf(afterTable, column.name),
                  schema: newId.schema,
                };
                const old = {
                  name: identitySequenceNameOf(renamed, column.name),
                  schema: newId.schema,
                };
                const aside = { ...old, name: temporaryName(old.name) };
                identityNames.push({ kind: "sequence", name: old.name, table: newId });
                sequenceAside.push({
                  _tag: "AlterSequence",
                  action: { _tag: "Rename", target: aside.name },
                  sequence: old,
                });
                tailRestrictions.push({
                  _tag: "CopySequencePosition",
                  source: aside,
                  target: sequence,
                });
              } else {
                const restarts =
                  !restoresOrder && released.has(JSON.stringify([oldKey, copy.before.name]));
                warnings.push(identityAdded(column, restarts));
              }
            }
          } else {
            columnWork.push(addition);
          }
          if (
            !phased &&
            !addedNotValid &&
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
      if (!restoresOrder) {
        for (const pair of moved) {
          if (
            findKind(pair.renamed, "Identity") !== undefined &&
            findKind(pair.after, "Identity") === undefined
          ) {
            warnings.push(...identityReplaced(pair.after));
          }
        }
      }
      if (tail.size) {
        // The copy takes the default NOT NULL name only once the old constraint left it. An
        // identity cannot drop its NOT NULL, so that constraint is renamed.
        for (const [name, pair] of tailData) {
          if (!notNullOf(pair.after, afterKeys) || !notNullOf(pair.renamed, beforeKeys)) {
            continue;
          }
          const constraint = resolvedNotNull(beforeNames, name);
          if (findKind(pair.renamed, "Identity") === undefined) {
            nulls.push(on(newId, { _tag: "DropNotNull", column: splitOld.get(name)! }));
          } else if (constraint !== undefined) {
            identityNames.push({ kind: "constraint", name: constraint, table: newId });
            nulls.push(
              on(newId, {
                _tag: "RenameConstraint",
                name: constraint,
                target: temporaryName(constraint),
              }),
            );
          }
        }
        // A sequence owned by an old column would leave with it.
        for (const sequence of after.sequences ?? []) {
          const owner = sequence.owner;
          if (
            owner !== undefined &&
            resolvedTableKey(owner.table) === newKey &&
            movedNames.has(owner.column) &&
            (renamedBefore.sequences ?? []).some(
              (item) =>
                resolvedTableKey(item.identity) === resolvedTableKey(sequence.identity) &&
                ownerKeyOf(item) === ownerKeyOf(sequence),
            )
          ) {
            const identity = resolvedIdentity(sequence.identity);
            tailRestrictions.push(
              { _tag: "AlterSequence", action: { _tag: "OwnedBy" }, sequence: identity },
              {
                _tag: "AlterSequence",
                action: { _tag: "OwnedBy", owner: { column: owner.column, table: newId } },
                sequence: identity,
              },
            );
          }
        }
        warnings.push(...columnNumberWarnings(newId, beforeTable.columns.length + added.length));
      }
      // A default cannot be set on an identity or generated column, nor an identity added to a
      // column with a default, so removals precede defaults and additions follow them.
      columnWork.push(
        ...types,
        ...nulls,
        ...removals,
        ...defaults,
        ...additions,
        ...columnProperties,
      );
      warnings.push(...alterationWarnings);
    }

    // Phases 5 and 11: foreign keys that use a retyped column on either side, or reference a
    // dropped or changed key, are dropped and added again, and are not renamed in between.
    const redropped = new Set<string>();
    const changesType = (table: string, column: string) =>
      retyped.get(table)?.has(column) === true || readded.get(table)?.has(column) === true;
    for (const { current, item, name, old, table } of keptForeignKeys) {
      const targetKey = resolvedTableKey({
        name: String(item.properties["table"]),
        schema: String(item.properties["schema"]),
      });
      const referenced = stringList(item.properties["referencedColumns"]);
      if (
        constraintColumns(item).some((column) => changesType(resolvedTableKey(table), column)) ||
        referenced.some((column) => changesType(targetKey, column)) ||
        droppedUniqueKeys.has(keyOf(targetKey, referenced))
      ) {
        foreignKeyDrops.push({
          _tag: "AlterTable",
          action: { _tag: "DropConstraint", name },
          table: old,
        });
        foreignKeyAdds.push({
          _tag: "AlterTable",
          action: {
            _tag: "AddConstraint",
            constraint: yield* tableConstraintSyntax(item),
          },
          table,
        });
        redropped.add(JSON.stringify([resolvedTableKey(table), current]));
        createdConstraints.add(constraintSlot(table, String(item.properties["name"])));
        addedForeignKeys.push({ constraint: item, table });
      }
    }
    // Phase 9d: a persistence change needs the tables a foreign key links in an order: PostgreSQL
    // refuses a logged table that references an unlogged one. Referencing tables become unlogged
    // first, referenced tables become logged first; foreign keys in a cycle are dropped and added
    // again.
    const persistenceOps: MigrationOperation[] = [];
    for (const persistence of ["UNLOGGED", "LOGGED"] as const) {
      const tables = persistenceChanges.filter((item) => item.persistence === persistence);
      const keys = new Set(tables.map((item) => resolvedTableKey(item.table)));
      const unlogging = persistence === "UNLOGGED";
      const links = keptForeignKeys.flatMap((entry) => {
        const from = resolvedTableKey(entry.table);
        const to = resolvedTableKey({
          name: String(entry.item.properties["table"]),
          schema: String(entry.item.properties["schema"]),
        });
        const linked =
          from !== to &&
          keys.has(from) &&
          keys.has(to) &&
          !redropped.has(JSON.stringify([from, entry.current]));
        // An edge goes from the table that changes first to the one that follows.
        return linked ? [{ entry, first: unlogging ? from : to, next: unlogging ? to : from }] : [];
      });
      const pending = new Set(keys);
      const ordered: string[] = [];
      for (;;) {
        const next = [...pending].find(
          (key) => !links.some((link) => link.next === key && pending.has(link.first)),
        );
        if (next === undefined) {
          break;
        }
        pending.delete(next);
        ordered.push(next);
      }
      // What is left links tables in a cycle: its foreign keys are dropped and added again.
      for (const { entry } of links.filter(
        ({ first, next }) => pending.has(first) && pending.has(next),
      )) {
        foreignKeyDrops.push({
          _tag: "AlterTable",
          action: { _tag: "DropConstraint", name: entry.name },
          table: entry.old,
        });
        foreignKeyAdds.push({
          _tag: "AlterTable",
          action: { _tag: "AddConstraint", constraint: yield* tableConstraintSyntax(entry.item) },
          table: entry.table,
        });
        redropped.add(JSON.stringify([resolvedTableKey(entry.table), entry.current]));
        createdConstraints.add(constraintSlot(entry.table, String(entry.item.properties["name"])));
        addedForeignKeys.push({ constraint: entry.item, table: entry.table });
      }
      for (const key of [...ordered, ...pending]) {
        const { table } = tables.find((item) => resolvedTableKey(item.table) === key)!;
        persistenceOps.push({
          _tag: "AlterTable",
          action: { _tag: "SetPersistence", persistence },
          table,
        });
      }
    }
    // Phase 9e: the persistence the statements before it leave a kept sequence or identity, from
    // the table statements above (`SET LOGGED | UNLOGGED` gives every owned sequence the table's
    // persistence) and from its own creation, against the one the after model wants.
    const sequencePersistenceOps: MigrationOperation[] = [];
    const tableChange = (table: TableIdentity) =>
      persistenceChanges.find((item) => resolvedTableKey(item.table) === resolvedTableKey(table));
    const setPersistence = (sequence: TableIdentity, left: boolean, wanted: boolean) => {
      if (left !== wanted) {
        sequencePersistenceOps.push({
          _tag: "AlterSequence",
          action: { _tag: "SetPersistence", unlogged: wanted },
          sequence,
        });
      }
    };
    for (const next of after.sequences ?? []) {
      const old = (renamedBefore.sequences ?? []).find(
        (item) => resolvedTableKey(item.identity) === resolvedTableKey(next.identity),
      );
      if (old === undefined || createdSequenceKeys.has(resolvedTableKey(next.identity))) {
        continue;
      }
      // An owner that the migration releases and sets again later does not own the sequence here.
      const owner =
        old.owner !== undefined && next.owner !== undefined && ownerKeyOf(old) === ownerKeyOf(next)
          ? tableChange(resolvedIdentity(next.owner.table))
          : undefined;
      setPersistence(
        resolvedIdentity(next.identity),
        owner === undefined ? sequenceUnlogged(old) : owner.persistence === "UNLOGGED",
        sequenceUnlogged(next),
      );
      // A changed owner; one removed from the model is the running role again. An owned sequence
      // already has it when `ALTER TABLE … OWNER TO` gives its table the same new owner.
      const followsTable =
        old.owner !== undefined &&
        next.owner !== undefined &&
        ownerKeyOf(old) === ownerKeyOf(next) &&
        sequenceRole(old) !== undefined &&
        tableRole(after, next.owner.table) === sequenceRole(next) &&
        tableRole(renamedBefore, old.owner.table) !== sequenceRole(next);
      if (sequenceRole(old) !== sequenceRole(next) && !followsTable) {
        sequencePersistenceOps.push({
          _tag: "AlterSequence",
          action: { _tag: "OwnerTo", role: sequenceRole(next) ?? "CURRENT_USER" },
          sequence: resolvedIdentity(next.identity),
        });
      }
    }
    for (const { after: afterTable, renamed } of surviving) {
      const newId = resolvedIdentity(afterTable.identity);
      const unloggedTable = (table: DatabaseTable) => table.options?.[unloggedOption] === true;
      const changed = tableChange(newId);
      for (const column of afterTable.columns) {
        const identity = findKind(column, "Identity");
        // A moved or added-again column gets its identity after phase 9e, with the table's state.
        if (identity === undefined || createdColumns.has(columnSlot(newId, column.name))) {
          continue;
        }
        const own = identity.properties[sequencePersistenceProperty];
        const wanted = (own ?? (unloggedTable(afterTable) ? "unlogged" : "logged")) === "unlogged";
        const kept = renamed.columns.find((item) => item.name === column.name);
        const was = kept === undefined ? undefined : findKind(kept, "Identity");
        // A new identity takes its option or the table's persistence before the table changes.
        const start = (was === undefined ? own : was.properties[sequencePersistenceProperty]) as
          | string
          | undefined;
        setPersistence(
          { name: identitySequenceNameOf(afterTable, column.name), schema: newId.schema },
          changed === undefined
            ? (start ?? (unloggedTable(renamed) ? "unlogged" : "logged")) === "unlogged"
            : changed.persistence === "UNLOGGED",
          wanted,
        );
      }
    }
    // A foreign key that is not dropped and added again changes its properties in place.
    for (const { alters, current, table } of keptForeignKeys) {
      if (!redropped.has(JSON.stringify([resolvedTableKey(table), current]))) {
        constraintAdds.push(...alters);
      }
    }
    // A dropped table's foreign key to a replaced column would block the drop of the old key.
    for (const table of replaced.size ? before.tables : []) {
      if (!droppedKeys.has(resolvedTableKey(table.identity))) {
        continue;
      }
      for (const item of yield* physicalConstraints(table, before)) {
        const target = replaced.get(
          resolvedTableKey({
            name: String(item.properties["table"]),
            schema: String(item.properties["schema"]),
          }),
        );
        if (
          item.kind === "ForeignKey" &&
          stringList(item.properties["referencedColumns"]).some((column) => target?.has(column))
        ) {
          foreignKeyDrops.push({
            _tag: "AlterTable",
            action: { _tag: "DropConstraint", name: String(item.properties["name"]) },
            table: resolvedIdentity(table.identity),
          });
        }
      }
    }
    const constraintRenameOps = constraintRenames
      .filter((item) => !redropped.has(item.key))
      .map((item) => item.operation);

    // Graph diagnostics on the after model. A view may read an external table, which exists before
    // and after the migration (ADR 0024 Decision 3): it is no dependency of the view.
    const externalTables = new Set(
      (after.externals?.tables ?? []).map((table) => resolvedTableKey(table.identity)),
    );
    const afterSequenceKeys = new Set(
      (after.sequences ?? []).map((item) => resolvedTableKey(item.identity)),
    );
    for (const view of afterViews.values()) {
      for (const reference of viewReferences(view)) {
        const key = resolvedTableKey(reference);
        if (!afterTables.has(key) && !afterViews.has(key) && !externalTables.has(key)) {
          diagnostics.push({
            code: "ViewReferencesMissingRelation",
            message: afterSequenceKeys.has(key)
              ? `View ${label(view.identity)} reads sequence ${label(reference)}, which migrations do not support yet; remove it from the view query`
              : `View ${label(view.identity)} reads ${label(reference)}, which the desired schema does not declare; update the view query`,
            table: resolvedIdentity(view.identity),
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
            table: resolvedIdentity(view.identity),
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
    for (const collision of implicitSequenceCollisions(after)) {
      diagnostics.push({
        code: "ImplicitSequenceNameCollision",
        column: collision.column!,
        message: `The identity column ${collision.column} of ${label(collision.table)} has the derived sequence name ${collision.name}, which another relation of schema ${schemaOf(collision.table)} uses; rename the relation`,
        table: collision.table,
      });
    }
    if (diagnostics.length) {
      return yield* fail(diagnostics);
    }

    // Phase 3: affected views, dependents first.
    const affected = new Set<string>();
    const inPlaceViews = new Map<string, ViewInPlace>();
    for (const procedure of procedures) {
      if (procedure._tag === "DropView") {
        affected.add(resolvedTableKey(procedure.view.identity));
      } else if (procedure._tag === "ReplaceView") {
        // ADR 0061 Decision 3: what PostgreSQL changes in place keeps the view and its readers.
        const change = yield* viewInPlace(
          procedure.before,
          procedure.after,
          { after, before: original },
          declared,
        );
        if (change === undefined) {
          affected.add(resolvedTableKey(procedure.before.identity));
        } else {
          inPlaceViews.set(resolvedTableKey(procedure.after.identity), change);
        }
      }
    }
    // ADR 0023 Decision 6: views that call a recreated or removed function.
    for (const key of goneFunctions) {
      for (const dependent of dependents.get(key) ?? []) {
        if (dependent.kind === "view" || dependent.kind === "materialized view") {
          affected.add(resolvedTableKey(dependent.identity));
        }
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
    // A view that something else drops is created again with its whole definition.
    for (const key of inPlaceViews.keys()) {
      if (affected.has(key)) {
        inPlaceViews.delete(key);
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
      } else if (
        procedure._tag === "ReplaceView" &&
        !inPlaceViews.has(resolvedTableKey(procedure.after.identity))
      ) {
        viewCreates.add(resolvedTableKey(procedure.after.identity));
      }
    }

    // Materialized views (ADR 0061 Decisions 5.1 and 5.2): the indexes and properties of a view that
    // is created, recreated or changed in place. Their index drops and creations join those of the
    // tables, so `indexSteps` places them; the rest follows the `CREATE` of the view.
    const viewWork = new Map<
      string,
      {
        readonly alters: MigrationOperation[];
        readonly creates: MigrationOperation[];
        readonly properties: MigrationOperation[];
      }
    >();
    const viewIndexCreates = new Set<MigrationOperation>();
    const viewIndexComments: MigrationOperation[] = [];
    /** The indexes that a `CLUSTER ON` of a materialized view names. */
    const viewClusters: { readonly index: string; readonly view: TableIdentity }[] = [];
    const alterOf = (statement: MaterializedStatement): MigrationOperation => ({
      _tag: "AlterMaterializedView",
      statement,
    });
    for (const [key, view] of afterViews) {
      const previous =
        inPlaceViews.get(key)?.materialized === true ? beforeViews.get(key) : undefined;
      if (!isMaterialized(view) || (previous === undefined && !viewCreates.has(key))) {
        continue;
      }
      const identity = resolvedIdentity(view.identity);
      const schema = identity.schema!;
      const work = {
        alters: [] as MigrationOperation[],
        creates: [] as MigrationOperation[],
        properties: [] as MigrationOperation[],
      };
      viewWork.set(key, work);
      const dropped = new Set<string>();
      const built = new Set<string>();
      const commentOn = (index: DatabaseIndex) =>
        viewIndexComments.push({
          _tag: "CommentOn",
          target: { kind: "INDEX", name: index.name, schema },
          ...(index.comment === undefined ? {} : { text: index.comment }),
        });
      const alterIndex = (name: string, before: DatabaseIndex | undefined, after: DatabaseIndex) =>
        work.alters.push(
          ...indexAlterations(
            schema,
            name,
            before === undefined ? undefined : plainIndexProperties(before),
            plainIndexProperties(after),
          ).map((statement): MigrationOperation => ({ _tag: "AlterIndex", statement })),
        );
      const dropOf = (index: DatabaseIndex) => {
        dropped.add(index.name);
        const operation = { _tag: "DropIndex" as const, index: { name: index.name, schema } };
        indexDrops.push(operation);
        droppedIndexInfo.set(operation, { index, operation, table: identity });
      };
      const createOf = (index: DatabaseIndex) =>
        Effect.gen(function* () {
          built.add(index.name);
          const operation = {
            _tag: "CreateIndex" as const,
            definition: yield* indexSyntax(withoutAlterOptions(index), schema, view.name),
          };
          indexCreates.push(operation);
          createdIndexInfo.set(operation, { index, operation, table: identity });
          viewIndexCreates.add(operation);
          work.creates.push(operation);
          alterIndex(index.name, undefined, index);
          if (index.comment !== undefined) {
            commentOn(index);
          }
        });
      const oldIndexes = previous === undefined ? [] : viewIndexes(previous);
      const newIndexes = viewIndexes(view);
      for (const index of oldIndexes) {
        if (!newIndexes.some((item) => item.name === index.name)) {
          dropOf(index);
        }
      }
      for (const index of newIndexes) {
        const old = oldIndexes.find((item) => item.name === index.name);
        if (old === undefined) {
          yield* createOf(index);
        } else if (sameIndexDefinition(old, index)) {
          if (old.comment !== index.comment) {
            commentOn(index);
          }
        } else if (
          sameIndexDefinition(withoutIndexProperties(old), withoutIndexProperties(index))
        ) {
          alterIndex(index.name, old, index);
          if (old.comment !== index.comment) {
            commentOn(index);
          }
        } else {
          dropOf(old);
          yield* createOf(index);
        }
      }
      if (previous === undefined) {
        for (const statement of yield* materializedPropertyStatements(view)) {
          if (
            statement._tag === "AlterMaterializedView" ||
            statement._tag === "AlterMaterializedViewDependsOn"
          ) {
            work.properties.push(alterOf(statement));
            for (const action of statement._tag === "AlterMaterializedView"
              ? statement.actions
              : []) {
              if (action._tag === "ClusterOn") {
                viewClusters.push({ index: action.index, view: identity });
              }
            }
          }
        }
      } else {
        const changes = materializedChanges(previous, view, {
          gone: (name) => dropped.has(name),
          recreated: (name) => built.has(name),
        });
        releasedProperties.push(...changes.released.map(alterOf));
        storageProperties.push(...changes.storage.map(alterOf));
        work.properties.push(...changes.indexed.map(alterOf));
        for (const statement of changes.indexed) {
          for (const action of statement._tag === "AlterMaterializedView"
            ? statement.actions
            : []) {
            if (action._tag === "ClusterOn") {
              viewClusters.push({ index: action.index, view: identity });
            }
          }
        }
      }
    }

    // A materialized view that stays and uses a recreated method before and after.
    for (const [key, view] of afterViews) {
      const old = beforeViews.get(key);
      const method = view.options?.[accessMethodOption];
      if (
        old !== undefined &&
        isMaterialized(view) &&
        typeof method === "string" &&
        recreatedMethods.has(method) &&
        old.options?.[accessMethodOption] === method &&
        !viewDrops.includes(key) &&
        !viewCreates.has(key)
      ) {
        const identity = resolvedIdentity(view.identity);
        const statement = (name: string): MaterializedStatement => ({
          _tag: "AlterMaterializedView",
          actions: [{ _tag: "SetAccessMethod", method: name }],
          name: identity.name,
          ...(identity.schema === undefined ? {} : { schema: identity.schema }),
        });
        methodReleases.push(alterOf(statement("heap")));
        methodRestores.push(alterOf(statement(method)));
      }
    }

    // Triggers (ADR 0027 Decision 4): what phase 2c drops, in model order, and what phase 12a
    // creates. A kept trigger that something later in the plan blocks or would drop is in both.
    const triggerDrops: MigrationOperation[] = [];
    /** `triggerKey`s of the after model that phase 12a creates. */
    const triggerCreates = new Set<string>();
    {
      const afterTriggers = new Map(
        (after.triggers ?? []).map((trigger) => [triggerKey(trigger), trigger]),
      );
      const renamedTriggers = new Map(
        (before.triggers ?? []).map((trigger, index) => [
          triggerKey(trigger),
          renamedBefore.triggers![index]!,
        ]),
      );
      const removed = new Set<string>();
      const changed = new Set<string>();
      for (const procedure of procedures) {
        if (procedure._tag === "CreateTrigger") {
          triggerCreates.add(triggerKey(procedure.trigger));
        } else if (procedure._tag === "DropTrigger") {
          removed.add(triggerKey(procedure.trigger));
        } else if (procedure._tag === "ReplaceTrigger") {
          // PostgreSQL carries a trigger through table and column renames (P3).
          const renamed = renamedTriggers.get(triggerKey(procedure.before))!;
          if (
            tableKey(renamed.target) !== tableKey(procedure.after.target) ||
            // A state alone never recreates the trigger: `ENABLE | DISABLE TRIGGER` sets it.
            !schemaValueEqual(
              withTriggerState(renamed, undefined).definition,
              withTriggerState(procedure.after, undefined).definition,
            )
          ) {
            changed.add(triggerKey(procedure.before));
            triggerCreates.add(triggerKey(procedure.after));
          }
        }
      }
      const droppedViews = new Set(viewDrops);
      const blocked = new Set(
        [...goneFunctions].flatMap((key) =>
          (dependents.get(key) ?? []).flatMap((dependent) =>
            dependent.kind === "trigger"
              ? [JSON.stringify([resolvedTableKey(dependent.identity), dependent.trigger])]
              : [],
          ),
        ),
      );
      for (const trigger of orderTriggers(before)) {
        const key = triggerKey(trigger);
        const target = resolvedTableKey(trigger.target);
        const renamed = renamedTriggers.get(key)!;
        const newTarget = resolvedTableKey(renamed.target);
        const dropped =
          removed.has(key) ||
          changed.has(key) ||
          // Retyped columns are keyed by their after names, removed columns by their before ones.
          triggerColumns(renamed).some((column) => retyped.get(newTarget)?.has(column)) ||
          triggerColumns(trigger).some((column) => removedColumns.get(target)?.has(column)) ||
          blocked.has(JSON.stringify([target, trigger.name])) ||
          droppedViews.has(target) ||
          droppedKeys.has(target) ||
          // A constraint trigger goes with the relation of its `FROM`.
          [droppedViews, droppedKeys].some((gone) => {
            const from = constraintFrom(trigger);
            return from !== undefined && gone.has(from);
          });
        if (!dropped) {
          continue;
        }
        triggerDrops.push({
          _tag: "DropTrigger",
          name: trigger.name,
          table: resolvedIdentity(trigger.target),
        });
        const kept = triggerKey(renamed);
        if (!removed.has(key) && !changed.has(key) && afterTriggers.has(kept)) {
          triggerCreates.add(kept);
        }
      }
    }

    // Rules (ADR 0061 Decision 2.5): dropped with the triggers, written after them.
    const rules = ruleOperations({
      after,
      before,
      blocked: new Set(
        [...goneFunctions].flatMap((key) =>
          (dependents.get(key) ?? []).flatMap((dependent) =>
            dependent.kind === "rule" && dependent.rule !== undefined
              ? [ruleKey({ name: dependent.rule, target: dependent.identity })]
              : [],
          ),
        ),
      ),
      changed: new Set([...droppedKeys, ...viewDrops, ...viewSeeds]),
      gone: new Set([...droppedKeys, ...viewDrops]),
      procedures,
      renamedBefore,
      statements: afterStatements,
    });

    // Policies (ADR 0061 Decision 2.5): dropped with the rules, written after them.
    const policies = policyOperations({
      after,
      before,
      blocked: new Set(
        [...goneFunctions].flatMap((key) =>
          (dependents.get(key) ?? []).flatMap((dependent) =>
            dependent.kind === "policy" && dependent.policy !== undefined
              ? [policyKey({ name: dependent.policy, target: dependent.identity })]
              : [],
          ),
        ),
      ),
      changed: new Set([...droppedKeys, ...viewDrops, ...viewSeeds]),
      gone: new Set(droppedKeys),
      procedures,
      removedColumns,
      renamedBefore,
      retypedColumns: retyped,
      statements: afterStatements,
    });

    // Statistics (ADR 0061 Decision 14.2): dropped with the policies, written after them.
    const statistics = yield* statisticsOperations({
      after,
      before,
      blocked: new Set(
        [...goneFunctions].flatMap((key) =>
          (dependents.get(key) ?? []).flatMap((dependent) =>
            dependent.kind === "statistics" && dependent.statistics !== undefined
              ? [statisticsKey({ identity: dependent.identity })]
              : [],
          ),
        ),
      ),
      gone: new Set([...droppedKeys, ...viewDrops]),
      procedures,
      removedColumns,
      renamedBefore,
      retypedColumns: retyped,
    });

    // Publications (ADR 0073 Decision 2.5): dropped with the policies, written after the tables.
    const publications = publicationOperations({
      after: after.publications ?? [],
      afterMembers: after.publicationMembers ?? [],
      // The declared tables: `after` is lowered without the inheritance that `ONLY` depends on.
      afterTables: afterModel.tables,
      before: before.publications ?? [],
      beforeMembers: before.publicationMembers ?? [],
      beforeTables: originalModel.tables,
      columnRenames,
      columnsRemoved: removedColumns,
      droppedTables: droppedKeys,
      rewrittenColumns: new Map(
        [...retyped, ...readded].map(([key, names]) => [
          key,
          new Set([...names, ...(retyped.get(key) ?? []), ...(readded.get(key) ?? [])]),
        ]),
      ),
      tableRenames,
    });

    // Subscriptions (ADR 0073 Decision 12.4): the last objects of the structure.
    const subscriptions = subscriptionOperations({
      after: after.subscriptions ?? [],
      before: before.subscriptions ?? [],
    });
    warnings.push(...subscriptions.warnings);

    // Event triggers (ADR 0061 Decision 10.3): dropped first, written after the triggers.
    const eventTriggers = eventTriggerOperations({
      blocked: new Set(
        [...goneFunctions].flatMap((key) =>
          (dependents.get(key) ?? []).flatMap((dependent) =>
            dependent.kind === "event trigger" && dependent.eventTrigger !== undefined
              ? [dependent.eventTrigger]
              : [],
          ),
        ),
      ),
      procedures,
      statements: afterStatements,
    });

    {
      // ADR 0073 Decision 2.5: what this migration cannot place around an operator it changes.
      const refused: MigrationDiagnostic[] = [];
      const operatorId = (item: DatabaseOperator) => resolvedIdentity(item.identity);
      for (const item of operators.standaloneShells) {
        refused.push({
          code: "UnsupportedFunction",
          message: `Operator ${operatorName(item)} is a shell no operator written in this migration creates: PostgreSQL has no statement that creates a shell alone, only the COMMUTATOR or NEGATOR clause of a full operator`,
          table: operatorId(item),
        });
      }
      for (const item of operators.kept) {
        const named = operatorFunctions(item)
          .flatMap(({ ref, types }) =>
            beforeFunctions.filter((fn) => isOperatorFunction(fn, ref, types)),
          )
          .find((fn) => earlyFunctionDrops.has(functionKey(fn)));
        if (named !== undefined) {
          refused.push({
            code: "UnsupportedFunction",
            message: `Operator ${operatorName(item)} runs function ${functionText(named)}, which this migration recreates before it can change the operator; change them in separate migrations`,
            table: operatorId(item),
          });
        }
      }
      const beforeByKey = new Map(beforeOperators.map((item) => [operatorKey(item), item]));
      for (const key of operators.gone) {
        for (const dependent of dependents.get(key) ?? []) {
          if (
            dependent.kind === "domain constraint" ||
            dependent.kind === "domain default" ||
            dependent.kind === "function argument default" ||
            dependent.kind === "function body" ||
            dependent.kind === "partition key"
          ) {
            refused.push({
              code: "UnsupportedFunction",
              message: `Operator ${operatorName(beforeByKey.get(key)!)} is used by a ${dependent.kind} of ${label(dependent.identity)}, which this migration cannot rebuild around the operator; change them in separate migrations`,
              table: resolvedIdentity(dependent.identity),
            });
          }
        }
      }
      // ADR 0073 Decisions 2.5 and 7: what this migration cannot place around a text search object.
      const beforeTextSearch = new Map(
        (before.textSearch ?? []).map((item) => [textSearchKey(item), item]),
      );
      for (const key of goneFunctions) {
        for (const dependent of dependents.get(key) ?? []) {
          const held =
            dependent.textSearch === undefined
              ? undefined
              : beforeTextSearch.get(dependent.textSearch);
          if (held !== undefined && !textSearch.gone.has(textSearchKey(held))) {
            refused.push({
              code: "UnsupportedFunction",
              message: `Text search ${held.kind} ${label(held.identity)} runs a function this migration recreates before it can change the ${held.kind}; change them in separate migrations`,
              table: resolvedIdentity(held.identity),
            });
          }
        }
      }
      for (const key of textSearch.named) {
        for (const dependent of dependents.get(key) ?? []) {
          if (
            dependent.kind === "domain constraint" ||
            dependent.kind === "domain default" ||
            dependent.kind === "function argument default" ||
            dependent.kind === "function body" ||
            dependent.kind === "partition key"
          ) {
            const held = beforeTextSearch.get(key)!;
            refused.push({
              code: "UnsupportedFunction",
              message: `Text search ${held.kind} ${label(held.identity)} is used by a ${dependent.kind} of ${label(dependent.identity)}, which this migration cannot rebuild around the ${held.kind}; change them in separate migrations`,
              table: resolvedIdentity(dependent.identity),
            });
          }
        }
      }
      // ADR 0073 Decisions 2.5 and 4.3: what this migration cannot place around a family or class.
      const operatorGone = (member: Parameters<typeof isMemberOperator>[1]) =>
        beforeOperators.some(
          (item) => operators.gone.has(operatorKey(item)) && isMemberOperator(item, member),
        );
      const functionGone = (member: {
        readonly function: Parameters<typeof isMemberFunction>[1];
      }) =>
        beforeFunctions.some(
          (fn) => goneFunctions.has(functionKey(fn)) && isMemberFunction(fn, member.function),
        );
      for (const item of families.kept) {
        const named =
          item.operators.find(operatorGone)?.operator ??
          item.functions.find(functionGone)?.function;
        if (named !== undefined) {
          refused.push({
            code: "UnsupportedFunction",
            message: `${item.label} has a member that runs ${named.schema}.${named.name}, which this migration recreates before it can change the member; change them in separate migrations`,
            table: { name: item.label },
          });
        }
      }
      for (const message of families.undroppable) {
        refused.push({ code: "UnsupportedFunction", message, table: { name: "operator family" } });
      }
      const readsRelations = lateFunctionKeys([...afterFunctions.values()]);
      const lateOperators = new Set(
        (after.operators ?? [])
          .filter((item) =>
            operatorFunctions(item).some(({ ref, types }) =>
              [...afterFunctions.values()].some(
                (fn) => readsRelations.has(functionKey(fn)) && isOperatorFunction(fn, ref, types),
              ),
            ),
          )
          .map(operatorKey),
      );
      for (const item of families.created) {
        const late =
          item.functions.some((member) =>
            [...afterFunctions.values()].some(
              (fn) => readsRelations.has(functionKey(fn)) && isMemberFunction(fn, member.function),
            ),
          ) ||
          item.operators.some((member) =>
            (after.operators ?? []).some(
              (candidate) =>
                lateOperators.has(operatorKey(candidate)) && isMemberOperator(candidate, member),
            ),
          );
        if (late) {
          refused.push({
            code: "UnsupportedFunction",
            message: `${item.label} names a function that reads relations, which is created after the indexes that may use the class; change them in separate migrations`,
            table: { name: item.label },
          });
        }
      }
      for (const found of classHits?.tables ?? []) {
        refused.push({
          code: "UnsupportedFunction",
          message: `Operator class ${found.class.schema}.${found.class.name} USING ${found.class.method} is used by the partition key of ${label(found)}, which this migration cannot rebuild around the class; change them in separate migrations`,
          table: resolvedIdentity(found),
        });
      }
      for (const found of classHits?.types ?? []) {
        refused.push({
          code: "UnsupportedFunction",
          message: `Operator class ${found.class.schema}.${found.class.name} USING ${found.class.method} is used by the range type ${label(found)}, which this migration cannot rebuild around the class; change them in separate migrations`,
          table: resolvedIdentity(found),
        });
      }
      for (const found of classHits?.indexes ?? []) {
        const owner = (before.views ?? []).find(
          (view) =>
            view.identity.schema === found.schema &&
            !viewDrops.includes(resolvedTableKey(view.identity)) &&
            viewIndexes(view).some((index) => index.name === found.name),
        );
        if (owner !== undefined) {
          refused.push({
            code: "UnsupportedFunction",
            message: `Operator class ${found.class.schema}.${found.class.name} USING ${found.class.method} is used by index ${found.schema}.${found.name} of materialized view ${label(owner.identity)}, which this migration cannot rebuild around the class; change them in separate migrations`,
            table: resolvedIdentity(owner.identity),
          });
        }
      }
      if (families.createdClasses.length) {
        for (const found of modelClassUses(after, families.createdClasses).types) {
          refused.push({
            code: "UnsupportedFunction",
            message: `Range type ${label(found)} uses operator class ${found.class.schema}.${found.class.name} USING ${found.class.method}, which this migration creates after the type; change them in separate migrations`,
            table: resolvedIdentity(found),
          });
        }
      }
      if (refused.length) {
        return yield* fail(refused);
      }
    }
    {
      // A kept cast runs a function this migration recreates before the cast can change.
      const refused: MigrationDiagnostic[] = [];
      for (const item of casts.kept) {
        const reference = castFunction(item);
        const named =
          reference === undefined
            ? undefined
            : beforeFunctions.find(
                (fn) => isCastFunction(fn, reference) && earlyFunctionDrops.has(functionKey(fn)),
              );
        if (named !== undefined) {
          refused.push({
            code: "UnsupportedFunction",
            message: `Cast ${castName(item)} runs function ${functionText(named)}, which this migration recreates before it can change the cast; change them in separate migrations`,
            table: resolvedIdentity(named.identity),
          });
        }
      }
      if (refused.length) {
        return yield* fail(refused);
      }
    }
    // Languages (ADR 0073 Decision 2.5): written with the functions, dropped with them.
    const languages = languageOperations({ procedures, statements: afterStatements });
    {
      const refused: MigrationDiagnostic[] = [];
      // A language names functions of at most one argument (handler, inline handler, validator).
      const goneNames = new Map(
        beforeFunctions
          .filter((fn) => earlyFunctionDrops.has(functionKey(fn)) && fn.signature.length <= 1)
          .map((fn) => [JSON.stringify([fn.identity.schema ?? null, fn.name]), fn] as const),
      );
      for (const item of before.languages ?? []) {
        const kept = (after.languages ?? []).some((next) => next.name === item.name);
        const named = (languageFunctionNames(before.languages ?? []).get(item.name) ?? [])
          .map((name) => goneNames.get(name))
          .find((fn) => fn !== undefined);
        if (kept && named !== undefined) {
          refused.push({
            code: "UnsupportedFunction",
            message: `Language ${item.name} names function ${functionText(named)}, which this migration recreates before it can change the language; change them in separate migrations`,
            table: resolvedIdentity(named.identity),
          });
        }
      }
      if (refused.length) {
        return yield* fail(refused);
      }
    }
    {
      // The drop of a method runs after phase 7c, which drops the recreated handler functions.
      const handlers = new Set(
        (before.accessMethods ?? []).flatMap((item) => {
          const handler = item.definition["postgresql:handler"] as
            | { readonly name: string; readonly schema: string }
            | undefined;
          return handler === undefined ? [] : [JSON.stringify([handler.schema, handler.name])];
        }),
      );
      const refused = beforeFunctions
        .filter(
          (fn) =>
            earlyFunctionDrops.has(functionKey(fn)) &&
            fn.signature.length <= 1 &&
            handlers.has(JSON.stringify([fn.identity.schema ?? null, fn.name])),
        )
        .map((fn): MigrationDiagnostic => ({
          code: "UnsupportedFunction",
          message: `Function ${functionText(fn)} is the handler of an access method, and this migration recreates it before it can change the method; change them in separate migrations`,
          table: resolvedIdentity(fn.identity),
        }));
      if (refused.length) {
        return yield* fail(refused);
      }
    }
    // Foreign data (ADR 0073 Decision 2.5): wrappers after the functions they name, servers after
    // their wrapper, mappings after their server; dropped in reverse.
    const foreignData = foreignDataOperations({
      after: after.foreignData ?? [],
      before: before.foreignData ?? [],
    });
    {
      const refused: MigrationDiagnostic[] = [];
      const readsRelations = lateFunctionKeys(beforeFunctions);
      const kept = new Set(
        (after.foreignData ?? []).flatMap((item) =>
          item.kind === "foreignDataWrapper" ? [item.name] : [],
        ),
      );
      for (const item of before.foreignData ?? []) {
        if (item.kind !== "foreignDataWrapper" || !kept.has(item.name)) {
          continue;
        }
        for (const role of ["handler", "validator"] as const) {
          const reference = wrapperReference(item, role);
          const named =
            reference === undefined
              ? undefined
              : beforeFunctions.find(
                  (fn) =>
                    fn.name === reference.name &&
                    (fn.identity.schema ?? defaultNamespace) === reference.schema &&
                    fn.signature.length === (role === "handler" ? 0 : 2) &&
                    (earlyFunctionDrops.has(functionKey(fn)) ||
                      (goneFunctions.has(functionKey(fn)) && readsRelations.has(functionKey(fn)))),
                );
          if (named !== undefined) {
            refused.push({
              code: "UnsupportedFunction",
              message: `Foreign data wrapper ${item.name} names function ${functionText(named)}, which this migration recreates before it can change the wrapper; change them in separate migrations`,
              table: resolvedIdentity(named.identity),
            });
          }
        }
      }
      if (refused.length) {
        return yield* fail(refused);
      }
    }
    // Conversions (ADR 0073 Decision 2.5): created after their function, dropped before it.
    const conversions = conversionOperations({
      after: after.conversions ?? [],
      droppedFunctions: new Set(
        beforeFunctions
          .filter(
            (fn) =>
              fn.signature.length === 6 &&
              (earlyFunctionDrops.has(functionKey(fn)) ||
                lateFunctionDrops.includes(functionKey(fn))),
          )
          .map((fn) => JSON.stringify([fn.identity.schema ?? null, fn.name])),
      ),
      procedures,
    });
    // Transforms (ADR 0073 Decisions 2.5 and 6.9): written with the functions, dropped with them.
    const transforms = transformOperations({ after, procedures });
    {
      // A transform that stays names functions this migration cannot recreate before it can change it.
      const refused = (before.transforms ?? []).flatMap((item): MigrationDiagnostic[] => {
        if (transforms.drops.has(transformId(item.type, item.language))) {
          return [];
        }
        const named = functionsOf(item, beforeFunctions).find((fn) =>
          earlyFunctionDrops.has(functionKey(fn)),
        );
        return named === undefined
          ? []
          : [
              {
                code: "UnsupportedFunction",
                message: `Function ${functionText(named)} is run by ${transformText(item)}, and this migration recreates it before it can change the transform; change them in separate migrations`,
                table: resolvedIdentity(named.identity),
              },
            ];
      });
      if (refused.length) {
        return yield* fail(refused);
      }
    }
    // The foreign keys of the created tables, added in phase 11 once all referenced keys exist.
    const createdTables = parentsFirst(
      after.tables.filter((table) => created.has(resolvedTableKey(table.identity))),
    );
    const createdForeignKeys: AddedForeignKey[] = [];
    for (const table of createdTables) {
      for (const constraint of yield* physicalConstraints(table, after)) {
        if (constraint.kind === "ForeignKey") {
          createdForeignKeys.push({ constraint, table: resolvedIdentity(table.identity) });
        }
      }
    }
    // ADR 0056 Decision 6.6: an index that PostgreSQL builds or drops with its parent is not written.
    for (const { index, operation, schema, table } of attachedCreates) {
      const parent = attachedToOf(index)!;
      const derived =
        newIndexNames.has(`${parent.schema}.${parent.name}`) &&
        writingOf(table, index).mode === "derived";
      if (derived) {
        indexCreates.splice(indexCreates.indexOf(operation), 1);
        createdIndexInfo.delete(operation);
      } else {
        indexAlters.push(attachOperation(parent, schema, index.name));
      }
    }
    const droppedNames = new Set(
      indexDrops.map((operation) =>
        operation._tag === "DropIndex" ? `${operation.index.schema}.${operation.index.name}` : "",
      ),
    );
    const keptDrops = indexDrops.filter((operation) => {
      const info = droppedIndexInfo.get(operation);
      const parent = info === undefined ? undefined : attachedToOf(info.index);
      if (info === undefined || parent === undefined) {
        return true;
      }
      if (droppedNames.has(`${parent.schema}.${parent.name}`)) {
        droppedIndexInfo.delete(operation);
        return false;
      }
      diagnostics.push({
        code: "UnsupportedTableOption",
        message: `Index ${info.table.schema}.${info.index.name} is attached to ${parent.schema}.${parent.name}, which stays: PostgreSQL cannot drop an index that is attached to another one; drop the parent index`,
        table: info.table,
      });
      return true;
    });
    indexDrops.splice(0, indexDrops.length, ...keptDrops);
    // ADR 0030 Decision 3: which index steps of phases 4 and 12 run after COMMIT.
    const steps = yield* indexSteps({
      after,
      creates: indexCreates.map((operation) => createdIndexInfo.get(operation)!),
      droppedCollations: new Map(
        collations.drop.flatMap((operation) =>
          operation._tag === "DropCollation"
            ? [[tableKey(operation.collation), operation.collation] as const]
            : [],
        ),
      ),
      droppedExtensions: new Set(
        procedures.flatMap((procedure) =>
          procedure._tag === "DropExtension" ? [procedure.extension.name] : [],
        ),
      ),
      drops: indexDrops.map((operation) => droppedIndexInfo.get(operation)!),
      foreignKeys: [...createdForeignKeys, ...addedForeignKeys],
    });
    warnings.push(...steps.warnings);

    // The statements of phases 8, 8b and 10, built ahead: they take names.
    // An owned sequence of a table that changes schema moves with the table's SET SCHEMA: it is
    // renamed under its new schema, and nothing is written when only the schema differs.
    const sequenceRenameOps: readonly MigrationOperation[] = renamedSequences.flatMap(
      ({ after: next, before: old }): readonly MigrationOperation[] => {
        const from = resolvedIdentity(old.identity);
        const to = resolvedIdentity(next.identity);
        if (from.schema === to.schema) {
          return [
            {
              _tag: "AlterSequence",
              action: { _tag: "Rename", target: next.name },
              sequence: from,
            },
          ];
        }
        return from.name === next.name
          ? []
          : [
              {
                _tag: "AlterSequence",
                action: { _tag: "Rename", target: next.name },
                sequence: { ...from, schema: to.schema },
              },
            ];
      },
    );
    const createSequenceOps: MigrationOperation[] = [];
    /** `SET UNLOGGED` of a created sequence, right after its `CREATE SEQUENCE` (Decision 2.9). */
    const createdPersistenceOps: MigrationOperation[] = [];
    for (const sequence of createdSequences) {
      createSequenceOps.push({
        _tag: "CreateSequence",
        definition: yield* sequenceSyntax(sequence, declared, true),
      });
      if (sequenceUnlogged(sequence)) {
        createdPersistenceOps.push({
          _tag: "AlterSequence",
          action: { _tag: "SetPersistence", unlogged: true },
          sequence: resolvedIdentity(sequence.identity),
        });
      }
      const role = sequenceRole(sequence);
      if (role !== undefined) {
        createdPersistenceOps.push({
          _tag: "AlterSequence",
          action: { _tag: "OwnerTo", role },
          sequence: resolvedIdentity(sequence.identity),
        });
      }
    }
    const createTableOps: MigrationOperation[] = [];
    const afterByKey = new Map(after.tables.map((table) => [tableKey(table.identity), table]));
    for (const table of createdTables) {
      const named = withWrittenTablespace(namedTable(table), afterByKey);
      // A foreign table has no rows to fill: it is written whole, after its server.
      createTableOps.push(
        isForeignTable(table)
          ? { _tag: "CreateForeignTable", definition: yield* foreignTableSyntax(named, declared) }
          : {
              _tag: "CreateTable",
              definition: yield* tableSyntax(
                phased
                  ? { ...named, columns: named.columns.map(relaxedColumn), constraints: [] }
                  : named,
                declared,
              ),
            },
      );
      // A constraint that is not valid follows its table: `CREATE TABLE` would make it valid.
      for (const constraint of phased ? [] : yield* tableAdditionConstraints(named)) {
        createTableOps.push({
          _tag: "AlterTable",
          action: { _tag: "AddConstraint", constraint },
          table: resolvedIdentity(table.identity),
        });
      }
    }

    // ADR 0047 Decisions 2 and 3: temporary names, what a relaxed new table gets after the fill,
    // the views that can exist during it, and the orders that cannot be satisfied.
    const temporary = phased
      ? temporaryNames({
          after,
          before,
          droppedEnums: enums.drop.flatMap((item) => (item._tag === "DropType" ? [item.type] : [])),
          droppedSequences: droppedSequences.map((sequence) => sequence.identity),
          droppedTables: dropped,
          droppedViews: viewDrops.map((key) => beforeViews.get(key)!.identity),
          identityNames,
          migrated,
          rebuiltTypes: [...rebuilt.values()].map((item) => item.before.identity),
          retyped: retypedColumns,
          tail: tailColumns,
          taken: takenNames([
            ...typeAlter.rename,
            ...enums.ensure,
            ...tableRenameOps,
            ...sequenceRenameOps,
            ...identityRenameOps,
            ...createSequenceOps,
            ...createTableOps,
          ]),
        })
      : undefined;
    const restrictions: MigrationOperation[] = [];
    const expandViews = new Set<string>();
    if (temporary !== undefined) {
      diagnostics.push(...temporary.diagnostics);
      for (const table of createdTables.filter((item) => !isForeignTable(item))) {
        const identity = resolvedIdentity(table.identity);
        for (const column of namedTable(table).columns) {
          const notNull = findKind(column, "NotNull");
          if (notNull !== undefined && findKind(column, "Identity") === undefined) {
            restrictions.push(
              ...setNotNull(identity, column.name, String(notNull.properties["name"])),
            );
          }
        }
        for (const constraint of yield* physicalConstraints(table, after)) {
          if (constraint.kind !== "ForeignKey") {
            restrictions.push({
              _tag: "AlterTable",
              action: {
                _tag: "AddConstraint",
                constraint: yield* tableConstraintSyntax(constraint),
              },
              table: identity,
            });
          }
        }
        if (primaryKeyColumns(table) !== undefined) {
          contracted.add(resolvedTableKey(identity));
        }
      }
      // A recreated function is dropped, then created, after the fill.
      const callsRecreated = (node: unknown, change: string, table: TableIdentity) => {
        for (const key of callsTo(node, recreatedFunctions)) {
          diagnostics.push({
            code: "UnsatisfiableOrder",
            message: `${change} runs before the fill, but dropping and creating function ${functionText(afterFunctions.get(key)!)}, which it calls, runs after it; make the two changes in separate migrations`,
            table,
          });
        }
      };
      const addedColumns = surviving.flatMap(({ after: table, changes }) => {
        const names = new Set([
          ...changes.flatMap((change) =>
            change._tag === "ColumnAdded" ? [change.column.name] : [],
          ),
          ...(readded.get(resolvedTableKey(table.identity)) ?? []),
        ]);
        return table.columns.flatMap((column) =>
          names.has(column.name) ? [{ column, table }] : [],
        );
      });
      for (const { column, table } of [
        ...addedColumns,
        ...createdTables.flatMap((table) => table.columns.map((column) => ({ column, table }))),
      ]) {
        callsRecreated(
          [
            findKind(column, "Default")?.properties["expression"],
            findKind(column, "Generated")?.properties["expression"],
          ],
          `Adding column ${column.name} to ${label(table.identity)}`,
          resolvedIdentity(table.identity),
        );
      }
      for (const [key, fn] of afterFunctions) {
        if (!recreatedFunctions.has(key)) {
          if (
            replacedInPlace.has(key) ||
            addedFunctions.some((item) => functionKey(item) === key)
          ) {
            callsRecreated(
              argumentsOf(fn),
              `Writing function ${functionText(fn)}`,
              resolvedIdentity(fn.identity),
            );
          }
        }
      }
      // What still depends on a rebuilt type once its columns are gone.
      if (rebuiltKeys.size) {
        const refuse = (dependent: string, table: TableIdentity) =>
          diagnostics.push({
            code: "UnsatisfiableOrder",
            message: `Cannot rebuild ${rebuiltName}: ${dependent} uses it; change it in a separate migration`,
            table,
          });
        diagnostics.push(
          ...removedLabelDiagnostics(before, rebuilt, (table, column) => {
            const key = resolvedTableKey(table);
            // A column added again counts as removed too, but the desired schema keeps it.
            return (
              !droppedKeys.has(key) &&
              (column === undefined ||
                !removedColumns.get(key)?.has(column) ||
                replaced.get(key)?.has(column) === true)
            );
          }),
        );
        const typeNames = [...rebuilt.values()].flatMap((item) => [
          item.before.name,
          item.after.name,
        ]);
        for (const fn of beforeFunctions) {
          if (usesEnum([fn.signature, fn.definition], rebuiltKeys) || bodyNames(fn, typeNames)) {
            refuse(`function ${functionText(fn)}`, resolvedIdentity(fn.identity));
          }
        }
        for (const table of before.externals?.tables ?? []) {
          if (usesEnum(table.columns, rebuiltKeys)) {
            refuse(`external table ${label(table.identity)}`, resolvedIdentity(table.identity));
          }
        }
        for (const [key, view] of beforeViews) {
          if (!viewDrops.includes(key) && usesEnum(view.query, rebuiltKeys)) {
            refuse(`view ${label(view.identity)}`, resolvedIdentity(view.identity));
          }
        }
        for (const rule of before.rules ?? []) {
          if (!rules.released.has(ruleKey(rule)) && usesEnum(rule.definition, rebuiltKeys)) {
            refuse(`rule ${rule.name} on ${label(rule.target)}`, resolvedIdentity(rule.target));
          }
        }
        for (const policy of before.policies ?? []) {
          if (
            !policies.released.has(policyKey(policy)) &&
            usesEnum(policy.definition, rebuiltKeys)
          ) {
            refuse(
              `policy ${policy.name} on ${label(policy.target)}`,
              resolvedIdentity(policy.target),
            );
          }
        }
        for (const item of before.statistics ?? []) {
          if (
            !statistics.released.has(statisticsKey(item)) &&
            usesEnum(item.definition, rebuiltKeys)
          ) {
            refuse(
              `statistics ${item.name} on ${label(item.target)}`,
              resolvedIdentity(item.target),
            );
          }
        }
        for (const trigger of before.triggers ?? []) {
          const dropped = triggerDrops.some(
            (item) =>
              item._tag === "DropTrigger" &&
              item.name === trigger.name &&
              resolvedTableKey(item.table) === resolvedTableKey(trigger.target),
          );
          if (!dropped && usesEnum(trigger.definition, rebuiltKeys)) {
            refuse(
              `trigger ${trigger.name} on ${label(trigger.target)}`,
              resolvedIdentity(trigger.target),
            );
          }
        }
      }
      // A new view exists during the fill unless contract changes something it needs.
      const later = new Set(contracted);
      for (const key of afterOrder) {
        if (!viewCreates.has(key)) {
          continue;
        }
        const view = afterViews.get(key)!;
        if (
          isMaterialized(view) ||
          viewDrops.includes(key) ||
          temporary.held.has(key) ||
          callsTo(view.query, recreatedFunctions).length > 0 ||
          viewReferences(view).some((reference) => later.has(resolvedTableKey(reference)))
        ) {
          later.add(key);
        } else {
          expandViews.add(key);
        }
      }
      if (diagnostics.length) {
        return yield* fail(diagnostics);
      }
    }

    /** The statements after the fill, or the whole transaction without phases. */
    const operations: MigrationOperation[] = [];
    /** Expand; the same list as `operations` without phases. */
    const early: MigrationOperation[] = phased ? [] : operations;
    // Event triggers that go or change are dropped before any other statement (Decision 10.3).
    early.push(...eventTriggers.drops);
    // A schema rename comes next: the guards and every statement name the new schema.
    if (renamedSchema !== undefined) {
      early.push({ _tag: "RenameSchema", name: renamedSchema.from, target: renamedSchema.to });
    }
    /** Names what a phase-6 statement works on after the renames that expand ran. */
    const renamedNow =
      temporary === undefined
        ? (operation: MigrationOperation) => operation
        : afterRenames({
            columns: expandedNames,
            sequences: sequenceRenames,
            tables: new Map([...tableRenames, ...temporary.tables]),
          });
    const drop = (items: readonly MigrationOperation[]) => {
      operations.push(...items.map(renamedNow));
    };

    // Phase 1: drop guards on the before state, every lock before the first check (Decision 4).
    const beforeKeys = new Set(before.tables.map((table) => resolvedTableKey(table.identity)));
    // A foreign table holds no local data (ADR 0073 Decision 9.5): nothing to guard, and PostgreSQL
    // cannot lock it.
    const foreignBefore = new Set(
      before.tables.filter(isForeignTable).map((table) => resolvedTableKey(table.identity)),
    );
    const guards = (migration.dropGuards ?? [])
      .filter((guard) => {
        const key = resolvedTableKey(guard.table);
        const renamed = procedureByAfter.get(key);
        return !foreignBefore.has(
          renamed === undefined ? key : resolvedTableKey(renamed.before.identity),
        );
      })
      .map((guard) => {
        const key = resolvedTableKey(guard.table);
        // A column guard of a renamed table may name it after the rename.
        const procedure =
          guard.column === undefined || beforeKeys.has(key) ? undefined : procedureByAfter.get(key);
        return {
          ...(guard.column === undefined ? {} : { column: guard.column }),
          table: resolvedIdentity(
            procedure === undefined ? guard.table : procedure.before.identity,
          ),
        };
      });
    const locked = new Set<string>();
    for (const guard of guards) {
      const key = resolvedTableKey(guard.table);
      if (!locked.has(key)) {
        locked.add(key);
        early.push({ _tag: "LockTable", table: guard.table });
      }
    }
    for (const guard of guards) {
      early.push({ _tag: "CheckEmpty", ...guard });
    }
    // Default privileges change before every creation they affect (ADR 0074 Decision 6.4).
    const defaults = defaultPrivilegeOperations(originalModel, afterModel, procedures);
    if (defaults instanceof EncodeError) {
      return yield* Effect.fail(defaults);
    }
    early.push(...defaults.global);
    // Phase 2: create namespaces, then give them their owner (Decision 2.3).
    for (const procedure of procedures) {
      if (procedure._tag === "CreateNamespace" && !isPredefined(procedure.namespace)) {
        early.push({
          _tag: "CreateSchema",
          name: procedure.namespace.name,
        });
        const role = namespaceOwner(procedure.namespace);
        if (role !== undefined) {
          early.push({ _tag: "OwnSchema", name: procedure.namespace.name, role });
        }
      } else if (procedure._tag === "AlterNamespace") {
        const role = namespaceOwner(procedure.after);
        // An owner removed from the model is the running role again.
        if (role !== namespaceOwner(procedure.before)) {
          early.push({
            _tag: "OwnSchema",
            name: procedure.after.name,
            role: role ?? "CURRENT_USER",
          });
        }
      }
    }
    // The entries of a schema, once the schemas exist.
    early.push(...defaults.local);
    // Phase 2a: create collations, before anything that may name them.
    early.push(...collations.create);
    // Phase 2b: create and update extensions, before anything that may use their objects.
    const extensions = extensionOperations(procedures);
    early.push(...extensions.ensure);
    // Phase 2c: drop triggers, before they block a column or function change, or a dropped view or
    // table takes them silently.
    drop(triggerDrops);
    drop(rules.drops);
    drop(policies.drops);
    drop(statistics.drops);
    drop(publications.detaches);
    drop(publications.drops);
    // Removed tables answered `migrate` leave their name before anything takes it.
    early.push(...(temporary?.renames ?? []));
    // Phase 2d: rename, create and extend enum types, before anything that may use them.
    // Types that are kept follow: renamed first, altered once the types they use exist.
    early.push(
      ...enums.renameRebuilt,
      ...typeAlter.rename,
      ...domains.rename,
      ...enums.ensure,
      ...typesAndDomains,
      ...typeAlter.alter,
      ...placedDomains.alter,
    );
    // Phase 3: drop affected views.
    for (const key of viewDrops) {
      const view = beforeViews.get(key)!;
      operations.push({
        _tag: "DropView",
        ...(isMaterialized(view) ? { materialized: true as const } : {}),
        view: resolvedIdentity(view.identity),
      });
    }
    // Decision 6.7: the old parents go before any change would recurse to them or drop them.
    drop(inheritance?.detach ?? []);
    // Phases 4 to 6: drop indexes, then foreign keys, then other constraints of surviving tables.
    drop([
      ...releasedProperties,
      ...steps.drops,
      ...foreignKeyDrops,
      ...constraintDrops,
      ...classTableDrops,
    ]);
    // Phase 6a: release what phases 7 to 9 would otherwise drop with an owner or hold: defaults
    // reading a removed sequence, owners of surviving sequences that are dropped or change, and
    // identities removed from surviving columns (ADR 0022 Decision 5); then the generations that
    // call a function phase 7c drops, and the removed columns that call one (ADR 0023 Decision 6).
    drop([...defaultReleases, ...generationReleases, ...placedDomains.released]);
    for (const { after: next, before: old } of alteredSequences) {
      if (
        old.owner !== undefined &&
        renamedOwners.get(resolvedTableKey(old.identity)) !== ownerKeyOf(next)
      ) {
        drop([
          {
            _tag: "AlterSequence",
            action: { _tag: "OwnedBy" },
            sequence: resolvedIdentity(old.identity),
          },
        ]);
      }
    }
    drop([...identityDrops, ...earlyColumnDrops]);
    // A conversion goes before its function and its schema.
    operations.push(...conversions.drops);
    // A foreign table goes before its server (ADR 0073 Decision 9.5: it holds no local data).
    const beforeTable = (identity: TableIdentity) =>
      before.tables.find(
        (table) => resolvedTableKey(table.identity) === resolvedTableKey(identity),
      );
    const droppedForeign = dropped.filter((identity) => isForeignTable(beforeTable(identity)));
    // A local child of a dropped foreign table is detached from it first: PostgreSQL refuses to drop
    // the parent while the child inherits from it (2BP01).
    const droppedForeignKeys = new Set(droppedForeign.map(resolvedTableKey));
    const detachedChildren = dropped.flatMap((child) => {
      const table = beforeTable(child);
      return droppedForeignKeys.has(resolvedTableKey(child)) || table === undefined
        ? []
        : parentsOf(table)
            .filter((parent) => droppedForeignKeys.has(resolvedTableKey(parent)))
            .map((parent) => ({ child, parent }));
    });
    drop(
      detachedChildren.map(({ child, parent }) => ({
        _tag: "AlterTable",
        action: { _tag: "NoInherit", parent: resolvedIdentity(parent) },
        table: resolvedIdentity(child),
      })),
    );
    if (droppedForeign.length) {
      drop([{ _tag: "DropTables", foreign: true, tables: droppedForeign }]);
    }
    // A user mapping goes before its server, a server before its wrapper, a wrapper before its functions.
    operations.push(...foreignData.drops);
    // A family or class goes after its dependents and before its operators and functions.
    operations.push(...families.drops);
    // An operator goes after its dependents and before its functions and types.
    operations.push(...operators.drops);
    // A cast goes before its function and types, once its dependents are released.
    operations.push(...casts.drops);
    // The functions whose body reads a relation are dropped before phase 7 drops the tables, and
    // created after phase 12 creates them (`lateFunctionKeys`).
    const lateFunctions = lateFunctionKeys(beforeFunctions);
    const droppedFunctions = new Set<string>();
    // A dropped language goes after the routines written in it and before the functions it names.
    const pendingLanguageDrops = new Map(languages.drops);
    const beforeLanguageFunctions = languageFunctionNames(before.languages ?? []);
    const dropLanguages = (listed: readonly DatabaseFunction[]) => {
      for (const [name, operation] of pendingLanguageDrops) {
        const names = beforeLanguageFunctions.get(name) ?? [];
        if (
          listed.some((fn) => names.includes(JSON.stringify([fn.identity.schema ?? null, fn.name])))
        ) {
          operations.push(operation);
          pendingLanguageDrops.delete(name);
        }
      }
    };
    // A dropped transform goes after the routines that name it and before the functions it runs; one
    // whose functions all stay is dropped at the end of phase 9b (ADR 0073 Decisions 2.5 and 6.9).
    const pendingTransformDrops = new Map(transforms.drops);
    const beforeCycle = cycleFunctions(beforeFunctions, before.transforms ?? []);
    const dropFunctions = (keys: ReadonlySet<string>) =>
      Effect.gen(function* () {
        const listed = beforeFunctions.filter(
          (fn) => keys.has(functionKey(fn)) && !droppedFunctions.has(functionKey(fn)),
        );
        if (listed.length) {
          const goneBefore = new Set(droppedFunctions);
          listed.forEach((fn) => droppedFunctions.add(functionKey(fn)));
          // The transforms that run a function dropped now: their users are dropped first, and a
          // function on a cycle through them is replaced without its clause (Decision 6.9).
          const relevant = [...pendingTransformDrops].filter(
            ([, { transform }]) => functionsOf(transform, listed).length > 0,
          );
          const staging = new Map<string, DatabaseFunction>();
          const usersNow = new Set<string>();
          const blocked: MigrationDiagnostic[] = [];
          for (const [, { transform }] of relevant) {
            for (const user of transformUsers(beforeFunctions, transform)) {
              const key = functionKey(user);
              if (goneBefore.has(key)) {
                continue;
              }
              if (beforeCycle.has(key)) {
                staging.set(key, user);
              } else if (droppedFunctions.has(key)) {
                usersNow.add(key);
              } else {
                blocked.push({
                  code: "UnsupportedFunction",
                  message: `Function ${functionText(user)} names ${transformText(transform)}, which this migration drops before it can change the function; change them in separate migrations`,
                  table: resolvedIdentity(user.identity),
                });
              }
            }
          }
          if (blocked.length) {
            return yield* fail(blocked);
          }
          for (const user of staging.values()) {
            operations.push({
              _tag: "CreateFunction",
              definition: {
                ...(yield* routineSyntax(withoutClause(user), declared)),
                orReplace: true,
              },
            });
          }
          const ordered = (orderFunctions(listed, beforeLanguageFunctions) ?? listed).toReversed();
          const inDropped = (fn: DatabaseFunction) =>
            typeof fn.definition["language"] === "string" &&
            pendingLanguageDrops.has(fn.definition["language"]);
          const isUser = (fn: DatabaseFunction) => usersNow.has(functionKey(fn));
          const routines = ordered.filter(
            (fn) => !isAggregate(fn) && (inDropped(fn) || isUser(fn)),
          );
          const rest = ordered.filter((fn) => !isAggregate(fn) && !inDropped(fn) && !isUser(fn));
          // An aggregate is dropped before the functions it names, with `DROP AGGREGATE`.
          const groups = [ordered.filter(isAggregate), routines];
          for (const group of groups) {
            if (group.length) {
              operations.push({
                _tag: "DropFunctions",
                functions: yield* Effect.forEach(group, functionSignature),
              });
            }
          }
          for (const [id, { operation }] of relevant) {
            operations.push(operation);
            pendingTransformDrops.delete(id);
          }
          dropLanguages(listed);
          if (rest.length) {
            operations.push({
              _tag: "DropFunctions",
              functions: yield* Effect.forEach(rest, functionSignature),
            });
          }
        }
      });
    yield* dropFunctions(
      new Set(
        [...earlyFunctionDrops, ...lateFunctionDrops].filter((key) => lateFunctions.has(key)),
      ),
    );
    // Phase 7: drop tables in one statement; self-references and cycles need no special case.
    const droppedPlain = dropped.filter((identity) => !droppedForeign.includes(identity));
    if (droppedPlain.length) {
      drop([{ _tag: "DropTables", tables: droppedPlain }]);
      for (const table of droppedPlain) {
        warnings.push({
          code: "TableDataLoss",
          message: `Dropping table ${label(table)} removes all its data.`,
          table,
        });
      }
    }
    // A text search object goes after the tables phase 7 drops, whose expressions may name it, and
    // before its functions (phase 7c).
    operations.push(...textSearch.drops);
    // Phase 7b: drop the removed sequences that no dropped table or column takes with it (P8).
    const explicitDrops = droppedSequences.filter((sequence) => {
      const owner = sequence.owner;
      if (owner === undefined) {
        return true;
      }
      const key = resolvedTableKey(owner.table);
      return !droppedKeys.has(key) && removedColumns.get(key)?.has(owner.column) !== true;
    });
    if (explicitDrops.length) {
      operations.push({
        _tag: "DropSequences",
        sequences: explicitDrops.map((sequence) => resolvedIdentity(sequence.identity)),
      });
    }
    for (const sequence of droppedSequences) {
      const identity = resolvedIdentity(sequence.identity);
      warnings.push({
        code: "SequenceDataLoss",
        message: `Sequence ${label(identity)} is dropped: its current value is lost.`,
        table: identity,
      });
      // A sequence cannot move to another schema with its value (P8): it is dropped and created.
      const moved = createdSequences.find(
        (item) => item.name === sequence.name && schemaOf(item.identity) !== identity.schema,
      );
      if (moved !== undefined) {
        warnings.push({
          code: "SequenceRestarted",
          message: `Sequence ${label(identity)} moves to ${label(moved.identity)}: it is dropped and created, so numbering restarts at START (${resolvedSequence(moved.definition)?.start}); declare START WITH above the current value to continue it.`,
          table: resolvedIdentity(moved.identity),
        });
      }
    }
    // Phase 7c: drop the recreated functions and the removed functions whose argument defaults call
    // them, dependents through argument defaults first (ADR 0023 Decision 6). After phase 7, whose
    // tables may hold a dependent.
    yield* dropFunctions(earlyFunctionDrops);
    for (const fn of beforeFunctions) {
      if (recreatedFunctions.has(functionKey(fn))) {
        warnings.push({
          code: "FunctionRecreated",
          message: `Function ${functionText(fn)} is dropped and created: its owner and privileges are written again as the schema files declare them`,
          table: resolvedIdentity(fn.identity),
        });
      }
    }
    // Phase 8: renames of tables, then columns, then sequences, then derived constraint names.
    // Temporary column renames leave their names before a column rename or addition takes them.
    early.push(
      ...tableRenameOps,
      ...(temporary?.columnRenames ?? []),
      ...columnRenameOps,
      ...sequenceRenameOps,
      ...identityRenameOps,
      ...sequenceAside,
      ...(temporary?.tailRenames ?? []),
    );
    operations.push(...constraintRenameOps);
    // Phase 8b: create sequences without their owner, then change parameters, before phase 9's
    // defaults and identities and phase 10's tables read them. Never RESTART: the current value
    // is data state.
    early.push(...createSequenceOps, ...createdPersistenceOps);
    for (const { after: next, before: old } of [...alteredSequences, ...renamedSequences]) {
      if (schemaValueEqual(old.definition, next.definition)) {
        continue;
      }
      const identity = resolvedIdentity(next.identity);
      const change = sequenceChange(old.definition, next.definition);
      if (change.type === undefined && !change.options.length) {
        continue;
      }
      operations.push({
        _tag: "AlterSequence",
        action: {
          _tag: "SetOptions",
          options: change.options,
          ...(change.type === undefined ? {} : { type: change.type }),
        },
        sequence: identity,
      });
      if (change.start) {
        warnings.push({
          code: "SequenceStartChanged",
          message: `Sequence ${label(identity)} changes START to ${resolvedSequence(next.definition)?.start}: this is the value a RESTART would use, not the next value, which stays as it is.`,
          table: identity,
        });
      }
    }
    // Phase 8c: create the added and recreated functions, and replace in place the others, after
    // the functions their argument defaults call, before phase 9's defaults and generated columns
    // and phase 10's tables call them (ADR 0023 Decision 6). `CREATE OR REPLACE` resets every
    // attribute it does not state, so the definition is always complete.
    const writtenFunctions = new Set<string>();
    const pendingLanguages = new Map(languages.writes);
    const afterLanguageFunctions = languageFunctionNames(after.languages ?? []);
    // Created after the views, in the order of `orderFunctions`.
    const lateCreates: MigrationOperation[] = [];
    const lateAfter = lateFunctionKeys([...afterFunctions.values()]);
    // Decision 7.6: the domain parts follow the last function they call, in the list it is written to.
    const listOf = new Map<string, MigrationOperation[]>();
    const waiting = placedDomains.deferred.map((part) => ({ ...part, left: new Set(part.calls) }));
    {
      const written = [
        ...addedFunctions,
        ...[...afterFunctions].flatMap(([key, fn]) =>
          recreatedFunctions.has(key) || replacedInPlace.has(key) ? [fn] : [],
        ),
      ];
      const orderedWritten = orderFunctions(written, afterLanguageFunctions) ?? written;
      // A function on a cycle through transforms is written without its clause until the transforms
      // its clause names exist, unless those exist already (ADR 0073 Decision 6.9).
      const beforeKeys = new Set(beforeFunctions.map(functionKey));
      const beforeTransformIds = new Set(
        (before.transforms ?? []).map((item) => transformId(item.type, item.language)),
      );
      const onCycle = cycleFunctions([...afterFunctions.values()], after.transforms ?? []);
      const staged = new Set(
        orderedWritten
          .filter((fn) => {
            const key = functionKey(fn);
            return (
              onCycle.has(key) &&
              alteredFunctions.get(key) === undefined &&
              (!beforeKeys.has(key) ||
                recreatedFunctions.has(key) ||
                clauseTransforms(fn).some((id) => !beforeTransformIds.has(id)))
            );
          })
          .map(functionKey),
      );
      const transformLanguages = new Set(
        [...transforms.writes.values()].map(({ transform }) => transform.language),
      );
      const standalone = new Map(
        [...afterLanguageFunctions].filter(
          ([name]) => pendingLanguages.has(name) && transformLanguages.has(name),
        ),
      );
      const transformLists = new Map<string, MigrationOperation[]>();
      const listFor = (keys: readonly (readonly MigrationOperation[] | undefined)[]) =>
        [lateCreates, operations, early].find((item) => keys.includes(item)) ?? early;
      for (const step of orderWithTransforms({
        existing: transforms.replaced,
        functions: orderedWritten,
        languages: standalone,
        staged,
        transforms: [...transforms.writes.values()].map(({ transform }) => transform),
      })) {
        if (step._ === "language") {
          const names = standalone.get(step.name) ?? [];
          listFor(
            orderedWritten
              .filter((fn) => names.includes(JSON.stringify([fn.identity.schema ?? null, fn.name])))
              .map((fn) => listOf.get(functionKey(fn))),
          ).push(...pendingLanguages.get(step.name)!);
          pendingLanguages.delete(step.name);
          continue;
        }
        if (step._ === "transform") {
          const id = transformId(step.transform.type, step.transform.language);
          const list = listFor(
            functionsOf(step.transform, orderedWritten).map((fn) => listOf.get(functionKey(fn))),
          );
          list.push(transforms.writes.get(id)!.operation);
          transformLists.set(id, list);
          continue;
        }
        if (step._ === "complete") {
          const list = listFor([
            listOf.get(functionKey(step.fn)),
            ...clauseTransforms(step.fn).map((id) => transformLists.get(id)),
          ]);
          list.push({
            _tag: "CreateFunction",
            definition: { ...(yield* routineSyntax(step.fn, declared)), orReplace: true },
          });
          continue;
        }
        const { fn } = step;
        const key = functionKey(fn);
        writtenFunctions.add(key);
        const list = lateAfter.has(key)
          ? lateCreates
          : recreatedFunctions.has(key)
            ? operations
            : early;
        // A language precedes the first routine written in it, and follows the functions it names.
        const language = fn.definition["language"];
        if (
          typeof language === "string" &&
          pendingLanguages.has(language) &&
          !standalone.has(language)
        ) {
          list.push(...pendingLanguages.get(language)!);
          pendingLanguages.delete(language);
        }
        const actions = alteredFunctions.get(key);
        if (actions === undefined) {
          list.push({
            _tag: "CreateFunction",
            definition: {
              ...(yield* routineSyntax(step.staged ? withoutClause(fn) : fn, declared)),
              orReplace: replacedInPlace.has(key),
            },
          });
        } else if (actions.length) {
          list.push({
            _tag: "AlterFunction",
            options: actions,
            signature: yield* functionSignature(fn),
          });
        }
        // The owner follows the creation. A replacement or an alteration keeps the owner it finds.
        const kept = recreatedFunctions.has(key)
          ? undefined
          : beforeFunctions.find((item) => functionKey(item) === key);
        const owner = routineOwner(fn);
        if (kept === undefined ? owner !== undefined : routineOwner(kept) !== owner) {
          list.push({
            _tag: "AlterFunctionOwner",
            role: owner ?? "CURRENT_USER",
            signature: yield* functionSignature(fn),
          });
        }
        listOf.set(key, list);
        for (const part of waiting) {
          if (part.left.delete(key) && part.left.size === 0) {
            // The latest list wins: the late functions come last, then the contract ones.
            const lists = [...part.calls].map((call) => listOf.get(call)!);
            const last = [lateCreates, operations, early].find((item) => lists.includes(item))!;
            last.push(...part.operations);
          }
        }
        const rebuilt = rebuiltDependents.get(key);
        if (rebuilt !== undefined && (recreatedFunctions.has(key) || replacedInPlace.get(key))) {
          warnings.push({
            code: "FunctionDependentsRebuilt",
            message: `Function ${functionText(fn)} ${recreatedFunctions.has(key) ? "is dropped and created" : "changes in place"}, so its dependents are rebuilt: ${rebuilt.join(", ")}${recomputing.has(key) ? "; recomputing a stored generated column rewrites its table" : ""}`,
            table: resolvedIdentity(fn.identity),
          });
        }
      }
    }
    // A language no written routine uses follows the last function it names that is written.
    for (const [name, written] of pendingLanguages) {
      const names = afterLanguageFunctions.get(name) ?? [];
      const lists = [...afterFunctions.values()]
        .filter(
          (fn) =>
            writtenFunctions.has(functionKey(fn)) &&
            names.includes(JSON.stringify([fn.identity.schema ?? null, fn.name])),
        )
        .map((fn) => listOf.get(functionKey(fn))!);
      const target = [lateCreates, operations, early].find((item) => lists.includes(item)) ?? early;
      target.push(...written);
    }
    pendingLanguages.clear();
    // An added access method follows its handler function and precedes the work that uses it.
    early.push(...methods.creates);
    // A conversion is created after the conversion drops and any recreated function, so a
    // conversion the planner recreates under the same name is not created before its drop.
    operations.push(...conversions.creates);
    // A text search object follows the functions it names, and precedes what names it.
    operations.push(...textSearch.creates);
    // A wrapper follows its functions, a server its wrapper, a mapping its server; one whose
    // function reads a relation is written with the late creates.
    {
      const lateNames = new Set(
        [...afterFunctions]
          .filter(([key]) => lateAfter.has(key))
          .map(([, fn]) => JSON.stringify([fn.identity.schema ?? defaultNamespace, fn.name])),
      );
      const lateWrappers = new Set(
        (after.foreignData ?? []).flatMap((item) =>
          item.kind === "foreignDataWrapper" &&
          (["handler", "validator"] as const).some((role) => {
            const reference = wrapperReference(item, role);
            return (
              reference !== undefined &&
              lateNames.has(JSON.stringify([reference.schema, reference.name]))
            );
          })
            ? [item.name]
            : [],
        ),
      );
      for (const { operation, wrapper } of foreignData.creates) {
        (wrapper !== undefined && lateWrappers.has(wrapper) ? lateCreates : operations).push(
          operation,
        );
      }
    }
    // An operator follows the functions and types it names (a function that reads relations
    // is created last, so its operator is).
    {
      const runsLate = [...afterFunctions.values()].some(
        (fn) =>
          lateAfter.has(functionKey(fn)) &&
          [...operators.created].some((key) => {
            const item = (after.operators ?? []).find((next) => operatorKey(next) === key);
            return (
              item !== undefined &&
              operatorFunctions(item).some(({ ref, types }) => isOperatorFunction(fn, ref, types))
            );
          }),
      );
      (runsLate ? lateCreates : operations).push(...operators.creates);
      operations.push(...families.creates);
      const castRunsLate = casts.created.some((item) => {
        const reference = castFunction(item);
        return (
          reference !== undefined &&
          [...afterFunctions.values()].some(
            (fn) => lateAfter.has(functionKey(fn)) && isCastFunction(fn, reference),
          )
        );
      });
      (castRunsLate ? lateCreates : operations).push(...casts.creates);
      for (const key of textSearch.named) {
        const item = (after.textSearch ?? []).find((next) => textSearchKey(next) === key);
        const rebuilt = rebuiltDependents.get(key);
        if (item !== undefined && rebuilt !== undefined) {
          warnings.push({
            code: "FunctionDependentsRebuilt",
            message: `Text search ${item.kind} ${label(item.identity)} is dropped and created, so its dependents are rebuilt: ${rebuilt.join(", ")}${recomputing.has(key) ? "; recomputing a stored generated column rewrites its table" : ""}`,
            table: resolvedIdentity(item.identity),
          });
        }
      }
      for (const key of operators.gone) {
        const item = (after.operators ?? []).find((next) => operatorKey(next) === key);
        const rebuilt = rebuiltDependents.get(key);
        if (item !== undefined && rebuilt !== undefined) {
          warnings.push({
            code: "FunctionDependentsRebuilt",
            message: `Operator ${operatorName(item)} is dropped and created, so its dependents are rebuilt: ${rebuilt.join(", ")}${recomputing.has(key) ? "; recomputing a stored generated column rewrites its table" : ""}`,
            table: resolvedIdentity(item.identity),
          });
        }
      }
    }
    for (const item of families.createdClasses) {
      const rebuilt = rebuiltDependents.get(classKeyOf(item));
      if (rebuilt !== undefined) {
        warnings.push({
          code: "FunctionDependentsRebuilt",
          message: `Operator class ${item.schema}.${item.name} USING ${item.method} is dropped and created, so its dependents are rebuilt: ${rebuilt.join(", ")}`,
          table: { name: item.name, schema: item.schema },
        });
      }
    }
    // Phase 9: column work on surviving tables, per table in model order.
    early.push(...expandColumns);
    operations.push(...earlyGenerations, ...columnWork);
    // Phase 9d: table properties, persistence first (ordered by the foreign keys above).
    const methodSettings = splitMethodSettings(storageProperties, recreatedMethods);
    operations.push(...persistenceOps, ...sequencePersistenceOps, ...methodSettings.kept);
    // Decision 6.8: a recreated table method is dropped once its relations are on heap, created
    // again, and taken back; a removed method is dropped once its relations changed or went.
    operations.push(
      ...methodReleases,
      ...[...methods.recreates.values()].flatMap((item) => [item.drop, item.create]),
      ...methodSettings.moved,
      ...methodRestores,
      ...methods.drops,
      ...families.afterMethods,
    );
    // Phase 9b: drop the removed functions, dependents first: phases 3 to 9 removed every
    // dependent the after model no longer has.
    yield* dropFunctions(new Set(lateFunctionDrops));
    // A dropped transform whose functions all stay is dropped once its routines are gone.
    operations.push(...[...pendingTransformDrops.values()].map(({ operation }) => operation));
    pendingTransformDrops.clear();
    // A dropped language whose functions all stay is dropped once its routines are gone.
    operations.push(...pendingLanguageDrops.values());
    pendingLanguageDrops.clear();
    // Phase 9c: drop the removed and rebuilt enum types, once phases 3 to 9b removed their
    // dependents. The old columns of a tail are among them, so these drops follow theirs.
    // Decision 7.4: domains are dropped after the tables, in the order the types they read allow.
    const droppedTypes = domains.drop.length
      ? dependencyOrder([...types.dropGroups, ...domains.drop]).toReversed()
      : types.drop;
    const typeDrops = [...droppedTypes, ...enums.drop, ...enums.dropRebuilt];
    if (!tailDrops.length) {
      operations.push(...typeDrops);
    }
    // Phase 10: create tables in model order, without foreign keys.
    early.push(...createTableOps);
    operations.push(...restrictions);
    // Phase 11: the other constraints of existing tables, then every foreign key of the created
    // tables, once all referenced keys exist.
    // Opted-in unique indexes that a foreign key needs are created before it (ADR 0030).
    operations.push(...constraintAdds, ...steps.early);
    // Decision 6.7: the new parents, once the child holds what they require and they exist.
    operations.push(...(inheritance?.attach ?? []));
    /** Where every created table exists and no foreign key of phase 11 does. */
    const beforeForeignKeys = operations.length;
    for (const { constraint, table } of createdForeignKeys) {
      operations.push({
        _tag: "AlterTable",
        action: {
          _tag: "AddConstraint",
          constraint: yield* tableConstraintSyntax(constraint),
        },
        table,
      });
    }
    // Phase 11, continued: foreign keys of added columns, added or changed ones, and those
    // dropped for a retype or a key change.
    operations.push(...foreignKeyAdds);
    // Phase 11b: owners of created sequences and changed owners, once every table exists.
    for (const sequence of createdSequences) {
      if (sequence.owner !== undefined) {
        operations.push({
          _tag: "AlterSequence",
          action: {
            _tag: "OwnedBy",
            owner: {
              column: sequence.owner.column,
              table: resolvedIdentity(sequence.owner.table),
            },
          },
          sequence: resolvedIdentity(sequence.identity),
        });
      }
    }
    for (const { after: next, before: old } of alteredSequences) {
      if (
        next.owner !== undefined &&
        renamedOwners.get(resolvedTableKey(old.identity)) !== ownerKeyOf(next)
      ) {
        operations.push({
          _tag: "AlterSequence",
          action: {
            _tag: "OwnedBy",
            owner: {
              column: next.owner.column,
              table: resolvedIdentity(next.owner.table),
            },
          },
          sequence: resolvedIdentity(next.identity),
        });
      }
    }
    // Phase 12: indexes, then views with their dependencies first.
    for (const table of createdTables) {
      const identity = resolvedIdentity(table.identity);
      for (const index of table.indexes ?? []) {
        // A new table is empty and invisible until COMMIT: its indexes are built here.
        const writing = writingOf(table, index);
        const attached = attachedToOf(index);
        if (attached !== undefined) {
          const parentIsNew = newIndexNames.has(`${attached.schema}.${attached.name}`);
          if (
            parentIsNew
              ? writing.mode === "derived"
              : hasDerivedName(afterModel.tables, table, index)
          ) {
            // PostgreSQL builds it: with the parent index, or with `PARTITION OF`.
            continue;
          }
          if (!parentIsNew) {
            diagnostics.push({
              code: "UnsupportedTableOption",
              message: `Index ${identity.schema}.${index.name} is attached to ${attached.schema}.${attached.name}, but PostgreSQL names the index it builds on a new partition differently; name it as PostgreSQL does or write the migration by hand`,
              table: identity,
            });
            continue;
          }
        }
        const definition = yield* indexSyntax(
          withoutAlterOptions(index),
          identity.schema!,
          identity.name,
        );
        newIndexNames.add(`${identity.schema}.${index.name}`);
        operations.push(
          inTransaction({
            _tag: "CreateIndex",
            definition:
              writing.mode === "only" ? { ...definition, only: true as const } : definition,
          }),
        );
        if (attached !== undefined) {
          indexAlters.push(attachOperation(attached, identity.schema!, index.name));
        }
      }
      // The statistics targets and dependencies of its indexes and keys, once they exist.
      for (const statement of yield* indexPropertyStatements(table)) {
        indexAlters.push({
          _tag: "AlterIndex",
          statement: { ...statement, schema: identity.schema! },
        });
      }
      // The owner, clustering and replica identity of a new table, once its indexes exist.
      const properties = propertyActionsOf(table.options);
      if ("actions" in properties) {
        operations.push(
          ...properties.actions.map((action): MigrationOperation => ({
            _tag: "AlterTable",
            action,
            table: identity,
          })),
        );
      }
      // The statistics targets and attribute options of its columns.
      for (const column of table.columns ?? []) {
        operations.push(
          ...columnPropertyChanges(undefined, column, false).map((action): MigrationOperation => ({
            _tag: "AlterTable",
            action,
            table: identity,
          })),
        );
      }
    }
    // The indexes of a materialized view follow its `CREATE`.
    operations.push(...steps.creates.filter((operation) => !viewIndexCreates.has(operation)));
    // A property that names an index builds on it: one built after COMMIT does not exist yet.
    const afterCommit = new Set(
      steps.laterCreates.map(({ definition }) =>
        indexSlot(
          { name: definition.table, schema: definition.schema ?? defaultNamespace },
          definition.name,
        ),
      ),
    );
    for (const { index, view } of viewClusters) {
      if (afterCommit.has(indexSlot(view, index))) {
        diagnostics.push({
          code: "UnsatisfiableOrder",
          message: `A property of ${label(view)} names index ${index}, which is built after COMMIT with CONCURRENTLY; make the two changes in separate migrations`,
          table: view,
        });
      }
    }
    for (const operation of indexedProperties) {
      if (operation._tag !== "AlterTable") {
        continue;
      }
      const index = namedIndex(operation.action);
      if (index !== undefined && afterCommit.has(indexSlot(operation.table, index))) {
        diagnostics.push({
          code: "UnsatisfiableOrder",
          message: `A property of ${label(operation.table)} names index ${index}, which is built after COMMIT with CONCURRENTLY; make the two changes in separate migrations`,
          table: operation.table,
        });
      }
    }
    if (diagnostics.length) {
      return yield* fail(diagnostics);
    }
    operations.push(...indexedProperties);
    // `ALTER INDEX` names an index that exists: one built after COMMIT does not yet.
    const builtLater = new Set(
      steps.laterCreates.map(
        ({ definition }) => `${definition.schema ?? defaultNamespace}.${definition.name}`,
      ),
    );
    for (const operation of [
      ...indexAlters,
      ...[...viewWork.values()].flatMap((item) => item.alters),
    ]) {
      if (operation._tag !== "AlterIndex") {
        continue;
      }
      const { name, schema } = operation.statement;
      if (builtLater.has(`${schema ?? defaultNamespace}.${name}`)) {
        diagnostics.push({
          code: "UnsatisfiableOrder",
          message: `A property of index ${schema}.${name} is changed, but the index is built after COMMIT with CONCURRENTLY; make the two changes in separate migrations`,
          table: { name, schema: schema ?? defaultNamespace },
        });
      }
    }
    if (diagnostics.length) {
      return yield* fail(diagnostics);
    }
    operations.push(...indexAlters);
    for (const key of afterOrder) {
      const inPlace = inPlaceViews.get(key);
      if (inPlace !== undefined) {
        if (inPlace.replace !== undefined) {
          operations.push({ _tag: "CreateView", definition: inPlace.replace });
        }
        for (const statement of inPlace.alters) {
          operations.push({ _tag: "AlterView", statement });
        }
        const work = viewWork.get(key);
        if (work !== undefined) {
          const built = new Set(work.creates);
          operations.push(
            ...steps.creates.filter((operation) => built.has(operation)),
            ...work.alters,
            ...work.properties,
          );
        }
      }
      if (viewCreates.has(key)) {
        const view = afterViews.get(key)!;
        const target = expandViews.has(key) ? early : operations;
        target.push({
          _tag: "CreateView",
          definition: yield* viewSyntax(view, declared),
        });
        // Owner and column defaults follow the view (ADR 0061 Decision 3.5).
        for (const statement of viewDefaultStatements(view)) {
          target.push({ _tag: "AlterView", statement });
        }
        // Its indexes, then the properties that name them (ADR 0061 Decisions 5.1 and 5.2).
        const work = viewWork.get(key);
        if (work !== undefined) {
          const built = new Set(work.creates);
          target.push(
            ...steps.creates.filter((operation) => built.has(operation)),
            ...work.alters,
            ...work.properties,
          );
        }
        // ADR 0020 Decision 6: created WITH DATA, so the query runs inside the transaction.
        if (isMaterialized(view)) {
          const previous = viewDrops.includes(key) ? beforeViews.get(key) : undefined;
          const recreated = previous !== undefined && isMaterialized(previous);
          warnings.push({
            code: "MaterializedViewComputed",
            message: recreated
              ? `Materialized view ${label(view.identity)} is recreated: its contents are recomputed by the new query inside the migration transaction`
              : `Materialized view ${label(view.identity)} is created: its contents are computed by its query inside the migration transaction`,
            table: resolvedIdentity(view.identity),
          });
        }
      }
    }
    operations.push(...lateCreates);
    // Phase 12a: create triggers, once their relations, columns and functions are final. The
    // statements of `fromDatabaseSchema` are canonical and ordered by target, then name.
    // A trigger's dependency on an extension is written after the trigger it names.
    const createdTrigger = (statement: { name: string; schema?: string; table: string }) =>
      triggerCreates.has(
        triggerKey({
          definition: null,
          identity: { name: statement.name, schema: statement.schema! },
          name: statement.name,
          scope: "target",
          target: { name: statement.table, schema: statement.schema! },
        }),
      );
    for (const statement of afterStatements) {
      if (statement._tag === "CreateTrigger" && createdTrigger(statement)) {
        operations.push({ _tag: "CreateTrigger", definition: statement });
      }
    }
    for (const statement of afterStatements) {
      if (statement._tag === "AlterTriggerDependsOn" && createdTrigger(statement)) {
        operations.push({ _tag: "AlterTrigger", statement });
      }
    }
    // Phase 12a, continued: rules, once every relation, column and function they name is final.
    operations.push(...rules.writes);
    // Phase 12a, continued: policies, once the row-security property and what they read are final.
    operations.push(...policies.writes);
    // Phase 12a, continued: statistics, once their table, columns and functions are final.
    operations.push(...statistics.writes);
    // Phase 12a, continued: publications, once their tables and columns are final.
    operations.push(...publications.writes);
    // Phase 12a, continued: event triggers last of the structure, with their state and owner.
    operations.push(...eventTriggers.writes);
    // Phase 12a, continued: subscriptions last of the structure, a removed one dropped first.
    operations.push(...subscriptions.drops, ...subscriptions.writes);
    // Phase 12b: drop extensions, once nothing the after model lacks can still use them.
    if (!tailDrops.length) {
      operations.push(...extensions.drop);
    }
    // Phase 12c: comments, once every object is in its after state.
    const commentPhase: CommentPhase = {
      after,
      before,
      changedConstraints,
      createdColumns,
      createdConstraints,
      createdIndexes,
      procedures,
      recreatedFunctions,
      written: [
        ...collations.create,
        ...domains.create.flatMap((group) => group.items),
        ...domains.kept.flatMap((item) =>
          item.statements.map((statement): MigrationOperation => ({
            _tag: "AlterDomain",
            statement,
          })),
        ),
        ...rules.writes,
        ...policies.writes,
        ...statistics.writes,
        ...publications.writes,
        ...subscriptions.writes,
        ...eventTriggers.writes,
        ...[...languages.writes.values()].flat(),
        ...[...transforms.writes.values()].map(({ operation }) => operation),
        ...methods.creates,
        ...conversions.creates,
        ...textSearch.creates,
        ...foreignData.creates.map(({ operation }) => operation),
        ...operators.creates,
        ...families.creates,
        ...families.afterMethods,
        ...casts.creates,
        ...[...methods.recreates.values()].map((item) => item.create),
      ],
      writtenTriggers: triggerCreates,
      writtenViews: viewCreates,
    };
    const comments = splitIndexComments(
      [...commentOperations(commentPhase), ...viewIndexComments],
      steps.laterCreates,
    );
    operations.push(...comments.transaction);
    // Phase 12d: security labels, after the comments (Decision 2.5).
    operations.push(...securityLabelOperations(commentPhase));
    // Phase 12e: access lists, once every object has its owner (ADR 0074 Decision 5.6); those on an
    // identity sequence that the tail creates follow its statements.
    const privileges = privilegeOperations({
      ...commentPhase,
      // With the inherited columns, which have their own lists.
      after: afterModel,
      enumRenames: carried,
      logical: logical.procedures,
      original: originalModel,
      rebuiltEnums: rebuiltKeys,
      tailSequences,
    });
    if (privileges instanceof EncodeError) {
      return yield* Effect.fail(privileges);
    }
    operations.push(...privileges.written);
    // ADR 0047 Decision 6: the end of a tail re-creation, NOT NULL last, then the old columns. The
    // access lists of its identity sequences come once it has added them.
    operations.push(...tailRestrictions, ...privileges.tail, ...tailDrops);
    // Trigger states (ADR 0056 Decision 8.4): after the last statement that creates a trigger.
    {
      const rewritten = new Map<string, Set<string>>();
      for (const columns of [retyped, readded]) {
        for (const [key, names] of columns) {
          rewritten.set(key, new Set([...(rewritten.get(key) ?? []), ...names]));
        }
      }
      const states = yield* triggerStateOperations({
        after,
        created,
        createdConstraints,
        keptConstraints,
        physical: (table) => physicalConstraints(table, after),
        resolvedKey: resolvedTableKey,
        rewritten,
        triggerBefore: new Map(
          (before.triggers ?? []).map((trigger, index) => [
            triggerKey(renamedBefore.triggers![index]!),
            triggerStateOf(trigger),
          ]),
        ),
        triggerCreates,
      });
      if (states.diagnostics.length) {
        return yield* fail(states.diagnostics);
      }
      operations.push(...states.operations);
    }
    if (tailDrops.length) {
      operations.push(...typeDrops, ...extensions.drop);
    }
    // Phase 12b: drop collations, once nothing uses them.
    operations.push(...collations.drop);
    // Phase 13: drop namespaces after every object they contained.
    for (const procedure of procedures) {
      if (procedure._tag === "DropNamespace") {
        operations.push({ _tag: "DropSchema", name: procedure.namespace.name });
      }
    }
    const written = phased ? [...early, ...operations] : operations;
    const rowsMark = (phased ? early.length : 0) + beforeForeignKeys;
    const finished = members.finish(written, [early.length, rowsMark]);
    // ADR 0073 Decision 9.2: the changes of a foreign table are `ALTER FOREIGN TABLE`. A table that
    // the migration drops, or that is not foreign after it, keeps `ALTER TABLE`.
    const foreignKeys = new Set(
      [
        ...after.tables.filter(isForeignTable),
        ...before.tables.filter(
          (table) => isForeignTable(table) && !droppedKeys.has(resolvedTableKey(table.identity)),
        ),
        ...renamedBefore.tables.filter(isForeignTable),
      ].map((table) => resolvedTableKey(table.identity)),
    );
    const transaction = finished.operations.map((operation): MigrationOperation =>
      operation._tag === "AlterTable" && foreignKeys.has(resolvedTableKey(operation.table))
        ? { ...operation, foreign: true }
        : operation,
    );
    const unusable = yield* newValueDiagnostics(after, transaction, writtenFunctions);
    if (unusable.length) {
      return yield* fail(unusable);
    }
    // Casts in expressions hold enum model values; the encoders write type names.
    const later: readonly MigrationStep[] = [...steps.laterDrops, ...comments.steps];
    return {
      operations: enumTypeSyntax(transaction),
      ...(createTableOps.length ? { rowsAt: finished.marks[1]! } : {}),
      ...(temporary === undefined
        ? {}
        : {
            phases: {
              contract: finished.marks[0]!,
              ...(recreated.length ? { recreated: fillSubjects(recreated, new Map(), true) } : {}),
              subjects: fillSubjects(
                [
                  ...migrated,
                  ...retypedColumns.map((item) => ({
                    column: item.old,
                    table: item.before.identity,
                  })),
                ],
                new Map([...tableRenames, ...temporary.tables]),
              ),
            },
          }),
      ...(later.length ? { steps: enumTypeSyntax(later) } : {}),
      ...(optInChanged ? { optInChanged: true as const } : {}),
      warnings,
    };
  });
