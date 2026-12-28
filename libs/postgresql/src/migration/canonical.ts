import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  functionKey,
  publicationMemberKey,
  schemaValueEqual,
  triggerKey,
  virtualTableObjects,
} from "@uncutsql/core";
import type {
  Constraint,
  DatabaseCollation,
  DatabaseColumn,
  DatabaseDomain,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseNamespace,
  DatabasePrivileges,
  DatabasePublication,
  DatabasePublicationMember,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseStatistics,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord, stringList } from "@uncutsql/core/utils";

import { sameAccess, sortAccessItems } from "../model/access-lists.ts";
import { accessMethodStatements } from "../model/access-method-statements.ts";
import { routineSyntax } from "../model/aggregates.ts";
import { collationStatements, orderCollations } from "../model/collations.ts";
import { collateKind, columnPropertyEntries, fdwOptionsKind } from "../model/constraints.ts";
import { conversionStatements, orderConversions } from "../model/conversions.ts";
import { castStatements, orderCasts } from "../model/declared-casts.ts";
import { orderDefaultPrivileges } from "../model/default-privilege-entries.ts";
import { defaultKey, domainChecks, domainStatements, orderDomains } from "../model/domains.ts";
import { renameEnums } from "../model/enum-renames.ts";
import type { EnumRenameMaps } from "../model/enum-renames.ts";
import { createEnumStatements, orderEnums } from "../model/enums.ts";
import { eventTriggerStatements } from "../model/event-triggers.ts";
import { extensionStatements, orderExtensions } from "../model/extensions/declarations.ts";
import { externalStatements } from "../model/externals.ts";
import { foreignDataStatements, orderForeignData } from "../model/foreign-data.ts";
import { defaultNamespace, ownerOption } from "../model/identity.ts";
import {
  attachedToOption,
  concurrentlyOption,
  dependsOnOption,
  includeOption,
} from "../model/indexes.ts";
import { languageStatements } from "../model/languages.ts";
import { namespaceStatement } from "../model/namespaces.ts";
import { namespaceAccess } from "../model/object-access.ts";
import { canonicalMembers } from "../model/operator-family-members.ts";
import {
  operatorFamilyStatements,
  orderOperatorFamilies,
} from "../model/operator-family-writing.ts";
import { operatorStatements, orderOperators } from "../model/operators.ts";
import { byPolicy, policyStatements } from "../model/policies.ts";
import { orderPrivileges } from "../model/privilege-writing.ts";
import { byPublication, publicationStatements } from "../model/publications.ts";
import { transformText } from "../model/routine-transforms.ts";
import { byRule, ruleStatements } from "../model/rules.ts";
import {
  alterSequenceSyntax,
  integerOf as bigint,
  canonicalSequenceValues,
  integerLimits,
  sequenceSyntax,
} from "../model/sequences.ts";
import { byStatistics, statisticsStatements } from "../model/statistics.ts";
import { bySubscription, subscriptionStatements } from "../model/subscriptions.ts";
import { canonicalTableOptions, partitionByOption } from "../model/table-options.ts";
import { tableStatements } from "../model/tables.ts";
import { orderTextSearch, textSearchStatements } from "../model/text-search.ts";
import { transformStatements } from "../model/transform-statements.ts";
import {
  actionTriggersKey,
  checkTriggersKey,
  internalStateKeys,
  recheckTriggerKey,
} from "../model/trigger-states.ts";
import { triggerStatements } from "../model/triggers.ts";
import { createTypeStatements, orderTypes } from "../model/types.ts";
import { viewIndexes } from "../model/view-indexes.ts";
import {
  columnDefaultsKey,
  columnPropertiesOption,
  isMaterialized,
  materializedOption,
  viewIndexesOption,
  viewSyntax,
} from "../model/views.ts";
import { virtualTablesUnsupported } from "../model/virtual-tables.ts";
import {
  checkName,
  excludeElements,
  excludeName,
  foreignKeyName,
  identitySequenceName,
  identitySequenceNameOf,
  primaryKeyColumns,
  primaryKeyName,
  resolvedTableKey,
  retarget,
  sequenceNameProperty,
  uniqueName,
} from "./names.ts";
import { MigrationPlanError } from "./plan.ts";
import type { MigrationDiagnostic } from "./plan.ts";

type Properties = { [key: string]: SchemaValue };

const pick = (properties: Readonly<Properties>, keys: readonly string[]): Properties =>
  Object.fromEntries(
    keys.flatMap((key) => (properties[key] === undefined ? [] : [[key, properties[key]]])),
  );

const deferrabilityKeys = ["deferrable", "initially"];
/** The index clauses of a key: `INCLUDE` columns (renamed with the table), parameters and tablespace. */
const keyIndexKeys = ["dependsOn", "include", "parameters", "tablespace"];
/** Validity, enforcement and inheritability (ADR 0056 Decision 2.4). */
const validityKeys = ["noInherit", "notEnforced", "notValid"];
/** What a constraint has from its parents (ADR 0056 Decision 4.6). */
const inheritanceKeys = ["inherited", "local"];
const actionKeys = ["match", "onDelete", "onDeleteColumns", "onUpdate", "period"];

const byIdentity = (left: TableIdentity, right: TableIdentity): number =>
  compareCodePoints(left.schema ?? defaultNamespace, right.schema ?? defaultNamespace) ||
  compareCodePoints(left.name, right.name);

const constraintName = (item: Constraint): string => String(item.properties["name"]);

// ---------------------------------------------------------------------------
// Physical constraint set (ADR 0004 Decision 1, "Definitions are compared modulo renames").

/**
 * The physical constraints of a table: the `Check`, `Unique`, `PrimaryKey` and `ForeignKey`
 * entries of its column and table constraints, as table constraints with resolved names, sorted
 * by name. A column `REFERENCES` becomes a one-column `ForeignKey`, and omitted referenced columns
 * resolve to the primary key of the target, a table or external table of `model`. Placement, declaration order, `Null` markers
 * and default spellings are dropped. NOT NULL stays a column property.
 */
export const physicalConstraints = (
  table: DatabaseTable,
  model: DatabaseSchema,
): Effect.Effect<readonly Constraint[], MigrationPlanError> => {
  const diagnostics: MigrationDiagnostic[] = [];
  const constraints = physicalSet(table, tablesByKey(model), diagnostics);
  return diagnostics.length
    ? Effect.fail(new MigrationPlanError({ diagnostics }))
    : Effect.succeed(constraints);
};

/** The tables a foreign key can reference: external tables (ADR 0024) and the model's own. */
const tablesByKey = (model: DatabaseSchema): ReadonlyMap<string, DatabaseTable> =>
  new Map(
    [...(model.externals?.tables ?? []), ...model.tables].map((table) => [
      resolvedTableKey(table.identity),
      table,
    ]),
  );

const physicalSet = (
  table: DatabaseTable,
  tables: ReadonlyMap<string, DatabaseTable>,
  diagnostics: MigrationDiagnostic[],
): readonly Constraint[] => {
  const name = table.name;
  const identity = { name, schema: table.identity.schema ?? defaultNamespace };
  const own = (item: Constraint, derive: () => string): Properties => ({
    name: typeof item.properties["name"] === "string" ? item.properties["name"] : derive(),
  });
  const foreignKey = (
    item: Constraint,
    columns: readonly string[],
    referenced: readonly string[] | undefined,
    column?: string,
  ): Constraint => {
    const properties = item.properties;
    const target = { name: String(properties["table"]), schema: String(properties["schema"]) };
    let referencedColumns = referenced;
    if (referencedColumns === undefined) {
      const owner = tables.get(resolvedTableKey(target));
      referencedColumns = owner === undefined ? undefined : primaryKeyColumns(owner);
      if (referencedColumns === undefined) {
        diagnostics.push({
          code: "UnresolvedReference",
          ...(column === undefined ? {} : { column }),
          message: `A foreign key of ${identity.schema}.${name} references ${target.schema}.${target.name}, which ${owner === undefined ? "the model does not declare" : "has no primary key"}; list the referenced columns or declare the primary key`,
          table: identity,
        });
        referencedColumns = [];
      }
    }
    return {
      kind: "ForeignKey",
      properties: {
        ...own(item, () => foreignKeyName(name, columns)),
        columns: [...columns],
        referencedColumns: [...referencedColumns],
        schema: target.schema,
        table: target.name,
        ...pick(properties, [
          ...actionKeys,
          ...deferrabilityKeys,
          ...validityKeys,
          checkTriggersKey,
          actionTriggersKey,
        ]),
      },
    };
  };
  /** A `Check`, `PrimaryKey` or `Unique` constraint over `columns`, named when it has no name. */
  const keyConstraint = (item: Constraint, columns: readonly string[]): Constraint | undefined => {
    const properties = item.properties;
    switch (item.kind) {
      case "Check":
        return {
          kind: "Check",
          properties: {
            ...own(item, () => checkName(name, properties["expression"])),
            expression: properties["expression"]!,
            ...pick(properties, validityKeys),
            ...pick(properties, inheritanceKeys),
          },
        };
      case "PrimaryKey":
        return {
          kind: "PrimaryKey",
          properties: {
            ...own(item, () => primaryKeyName(name)),
            columns: [...columns],
            ...pick(properties, [
              "withoutOverlaps",
              ...keyIndexKeys,
              ...deferrabilityKeys,
              recheckTriggerKey,
            ]),
          },
        };
      case "Unique":
        return {
          kind: "Unique",
          properties: {
            ...own(item, () =>
              uniqueName(name, [...columns, ...stringList(properties["include"])]),
            ),
            columns: [...columns],
            ...pick(properties, [
              "nulls",
              "withoutOverlaps",
              ...keyIndexKeys,
              ...deferrabilityKeys,
              recheckTriggerKey,
            ]),
          },
        };
      case "Exclude":
        return {
          kind: "Exclude",
          properties: {
            ...own(item, () =>
              excludeName(name, excludeElements(item), stringList(properties["include"]), (taken) =>
                set.some((other) => other.properties["name"] === taken),
              ),
            ),
            elements: properties["elements"]!,
            ...pick(properties, [
              "method",
              "where",
              ...keyIndexKeys,
              ...deferrabilityKeys,
              recheckTriggerKey,
            ]),
          },
        };
      default:
        return undefined;
    }
  };
  const set: Constraint[] = [];
  /** Adds the physical form of `item`, with its comment; other constraints are not physical. */
  const add = (item: Constraint, physical: Constraint | undefined) => {
    if (physical !== undefined) {
      set.push({ ...physical, ...commentOf(item) });
    }
  };
  for (const column of table.columns ?? []) {
    for (const item of column.constraints ?? []) {
      const referenced = item.properties["column"];
      add(
        item,
        item.kind === "References"
          ? foreignKey(
              item,
              [column.name],
              typeof referenced === "string" ? [referenced] : undefined,
              column.name,
            )
          : keyConstraint(item, [column.name]),
      );
    }
  }
  for (const item of table.constraints ?? []) {
    const columns = stringList(item.properties["columns"]);
    const referenced = item.properties["referencedColumns"];
    add(
      item,
      item.kind === "ForeignKey"
        ? foreignKey(item, columns, referenced === undefined ? undefined : stringList(referenced))
        : keyConstraint(item, columns),
    );
  }
  return set.toSorted((left, right) =>
    compareCodePoints(constraintName(left), constraintName(right)),
  );
};

// ---------------------------------------------------------------------------
// Comparison modulo renames.

/** The renames of a migration, keyed by the before objects. */
export interface Renames extends EnumRenameMaps {
  /** `tableKey` of the before identity (with its schema) → before column name → after name. */
  readonly columns?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** `tableKey` of the before sequence identity (with its schema) → after name, in the same schema. */
  readonly sequences?: ReadonlyMap<string, string>;
  /** `tableKey` of the sequence → the schema it moves to with its owner table (set by `applyRenames`). */
  readonly sequenceSchemas?: ReadonlyMap<string, string>;
  /** `tableKey` of the before identity (with its schema) → the identity after the rename. */
  readonly tables?: ReadonlyMap<string, TableIdentity>;
}

/** A `nextval` default's sequence reference, renamed with the migration's sequence renames. */
const renameNextValue = (
  record: { readonly [key: string]: SchemaValue },
  renames: Renames,
): SchemaValue => {
  const sequence = record["sequence"];
  if (
    !isRecord(sequence) ||
    typeof sequence["name"] !== "string" ||
    typeof sequence["schema"] !== "string"
  ) {
    return record;
  }
  const key = resolvedTableKey({ name: sequence["name"], schema: sequence["schema"] });
  const target = renames.sequences?.get(key);
  const schema = renames.sequenceSchemas?.get(key);
  return target === undefined && schema === undefined
    ? record
    : {
        ...record,
        sequence: {
          ...(sequence as Properties),
          ...(target === undefined ? {} : { name: target }),
          ...(schema === undefined ? {} : { schema }),
        },
      };
};

const noColumns: ReadonlyMap<string, string> = new Map();

/**
 * An expression of table `table` with its column references renamed: unqualified references and
 * references qualified by the table's name (and schema, if any) take the new column name, and
 * the qualifier takes the new table name.
 */
export const renameExpression = (
  expression: SchemaValue,
  table: TableIdentity,
  renames: Renames,
): SchemaValue => {
  const key = resolvedTableKey(table);
  const columns = renames.columns?.get(key) ?? noColumns;
  const target = renames.tables?.get(key);
  const schema = table.schema ?? defaultNamespace;
  const visit = (node: SchemaValue): SchemaValue => {
    if (Array.isArray(node)) {
      return node.map(visit);
    }
    if (!isRecord(node)) {
      return node;
    }
    const record = node as { readonly [key: string]: SchemaValue };
    if (record["_tag"] === "NextValue") {
      return renameNextValue(record, renames);
    }
    if (record["_tag"] === "ColumnReference" && typeof record["column"] === "string") {
      const qualifier = record["table"];
      const own =
        qualifier === undefined ||
        (qualifier === table.name &&
          (record["schema"] === undefined || record["schema"] === schema));
      if (!own) {
        return record;
      }
      return {
        ...record,
        column: columns.get(record["column"]) ?? record["column"],
        ...(qualifier === undefined || target === undefined
          ? {}
          : {
              table: target.name,
              ...(record["schema"] === undefined ? {} : { schema: retarget(table, target).schema }),
            }),
      };
    }
    return Object.fromEntries(Object.entries(record).map(([name, item]) => [name, visit(item)]));
  };
  return visit(expression);
};

const renameColumns = (
  columns: SchemaValue | undefined,
  renamed: ReadonlyMap<string, string>,
): SchemaValue[] => stringList(columns).map((column) => renamed.get(column) ?? column);

/** A constraint of table `table` with its columns, expressions and referenced table renamed. */
const renameConstraint = (item: Constraint, table: TableIdentity, renames: Renames): Constraint => {
  const columns = renames.columns?.get(resolvedTableKey(table)) ?? noColumns;
  const properties: Properties = { ...item.properties };
  for (const key of ["elements", "expression", "where"]) {
    if (properties[key] !== undefined) {
      properties[key] = renameExpression(properties[key], table, renames);
    }
  }
  for (const listed of ["columns", "include", "onDeleteColumns"]) {
    if (properties[listed] !== undefined) {
      properties[listed] = renameColumns(properties[listed], columns);
    }
  }
  if (typeof properties["withoutOverlaps"] === "string") {
    properties["withoutOverlaps"] =
      columns.get(properties["withoutOverlaps"]) ?? properties["withoutOverlaps"];
  }
  if (typeof properties["table"] === "string" && typeof properties["schema"] === "string") {
    const target = resolvedTableKey({ name: properties["table"], schema: properties["schema"] });
    const targetColumns = renames.columns?.get(target) ?? noColumns;
    const moved = renames.tables?.get(target);
    if (moved !== undefined) {
      properties["table"] = moved.name;
      properties["schema"] = moved.schema ?? defaultNamespace;
    }
    if (typeof properties["column"] === "string") {
      properties["column"] = targetColumns.get(properties["column"]) ?? properties["column"];
    }
    if (properties["referencedColumns"] !== undefined) {
      properties["referencedColumns"] = renameColumns(
        properties["referencedColumns"],
        targetColumns,
      );
    }
  }
  return { ...item, properties };
};

const renameIndex = (index: DatabaseIndex, table: TableIdentity, renames: Renames) => ({
  ...index,
  // ADR 0020 Decision 4: the INCLUDE columns are renamed with the table's columns.
  ...(index.options?.[includeOption] === undefined
    ? {}
    : {
        options: {
          ...index.options,
          [includeOption]: renameColumns(
            index.options[includeOption],
            renames.columns?.get(resolvedTableKey(table)) ?? noColumns,
          ),
        },
      }),
  terms: index.terms.map((term) =>
    isRecord(term) && term["expression"] !== undefined
      ? {
          ...(term as { readonly [key: string]: SchemaValue }),
          expression: renameExpression(
            (term as { readonly [key: string]: SchemaValue })["expression"]!,
            table,
            renames,
          ),
        }
      : term,
  ),
  where: index.where === null ? null : renameExpression(index.where, table, renames),
});

/**
 * A trigger with its target, its `UPDATE OF` columns and the `OLD.` and `NEW.` columns of its
 * condition renamed with its target table. The trigger keeps its name.
 */
const renameTrigger = (trigger: DatabaseTrigger, renames: Renames): DatabaseTrigger => {
  const key = resolvedTableKey(trigger.target);
  const columns = renames.columns?.get(key) ?? noColumns;
  const moved = renames.tables?.get(key);
  const visit = (node: SchemaValue): SchemaValue => {
    if (Array.isArray(node)) {
      return node.map(visit);
    }
    if (!isRecord(node)) {
      return node;
    }
    const record = node as { readonly [key: string]: SchemaValue };
    if (
      record["_tag"] === "ColumnReference" &&
      (record["table"] === "old" || record["table"] === "new") &&
      typeof record["column"] === "string"
    ) {
      return { ...record, column: columns.get(record["column"]) ?? record["column"] };
    }
    return Object.fromEntries(Object.entries(record).map(([field, item]) => [field, visit(item)]));
  };
  const definition = trigger.definition as Properties;
  // The relation of `FROM` follows the renames of its table.
  const constraint = definition["constraint"];
  const from = isRecord(constraint) ? constraint["from"] : undefined;
  const fromMoved = isRecord(from)
    ? renames.tables?.get(resolvedTableKey(from as unknown as TableIdentity))
    : undefined;
  return {
    ...trigger,
    definition: {
      ...definition,
      ...(fromMoved === undefined
        ? {}
        : {
            constraint: {
              ...(constraint as { readonly [key: string]: SchemaValue }),
              from: retarget(from as unknown as TableIdentity, fromMoved) as unknown as SchemaValue,
            },
          }),
      ...(definition["columns"] === undefined
        ? {}
        : { columns: renameColumns(definition["columns"], columns) }),
      ...(definition["when"] === undefined ? {} : { when: visit(definition["when"]) }),
    },
    target: moved === undefined ? trigger.target : retarget(trigger.target, moved),
  };
};

/** A rule or policy with its target, and the schema of its identity, renamed with its relation. */
const renameOnTable = <
  T extends { readonly identity: TableIdentity; readonly target: TableIdentity },
>(
  item: T,
  renames: Renames,
): T => {
  const moved = renames.tables?.get(resolvedTableKey(item.target));
  return moved === undefined
    ? item
    : {
        ...item,
        identity: { ...item.identity, schema: moved.schema ?? defaultNamespace },
        target: retarget(item.target, moved),
      };
};

/**
 * Statistics follow their table's renames as PostgreSQL makes them follow (ADR 0061 Decision
 * 14.2): the target and the column names of the terms. Their own name and schema stay, also when
 * the table moves schema.
 */
const renameStatistics = (item: DatabaseStatistics, renames: Renames): DatabaseStatistics => {
  const key = resolvedTableKey(item.target);
  const moved = renames.tables?.get(key);
  const columns = renames.columns?.get(key) ?? noColumns;
  if (moved === undefined && columns.size === 0) {
    return item;
  }
  const definition = item.definition as { readonly [key: string]: SchemaValue };
  return {
    ...item,
    definition: {
      ...definition,
      ...(definition["columns"] === undefined
        ? {}
        : { columns: renameColumns(definition["columns"], columns) }),
      ...(definition["expressions"] === undefined
        ? {}
        : { expressions: renameExpression(definition["expressions"], item.target, renames) }),
    },
    target: moved === undefined ? item.target : retarget(item.target, moved),
  };
};

/**
 * A model with the renames of a migration applied to its tables: table names, column names,
 * constraint and index columns, referenced tables and columns, and the column references of
 * CHECK, default, generation and index expressions and of index predicates. Explicit constraint
 * names are kept, so the physical set of the result holds the derived names after the renames.
 * Sequences take their new names, `nextval` defaults follow them, and sequence owners follow the
 * table and column renames, as are trigger targets, `UPDATE OF` columns and `OLD.`/`NEW.` column
 * references. Rule and policy targets follow table renames and schema moves. Table and column
 * renames leave view queries unchanged. Enum type and value renames apply everywhere, view queries
 * and function signatures included.
 */
export const applyRenames = (database: DatabaseSchema, renames: Renames): DatabaseSchema => {
  const model = renameEnums(database, renames);
  return renameRelations(model, { ...renames, sequenceSchemas: movedSequences(model, renames) });
};

/** The schema each sequence owned by a table that moves schema follows it to (AlterSequenceNamespaces). */
const movedSequences = (model: DatabaseSchema, renames: Renames): ReadonlyMap<string, string> =>
  new Map(
    (model.sequences ?? []).flatMap((sequence) => {
      const moved =
        sequence.owner === undefined
          ? undefined
          : renames.tables?.get(resolvedTableKey(sequence.owner.table));
      const schema = moved === undefined ? undefined : (moved.schema ?? defaultNamespace);
      return schema === undefined || schema === (sequence.identity.schema ?? defaultNamespace)
        ? []
        : [[resolvedTableKey(sequence.identity), schema] as const];
    }),
  );

const renameRelations = (model: DatabaseSchema, renames: Renames): DatabaseSchema => ({
  ...model,
  ...(model.triggers === undefined
    ? {}
    : { triggers: model.triggers.map((trigger) => renameTrigger(trigger, renames)) }),
  ...(model.rules === undefined
    ? {}
    : { rules: model.rules.map((rule) => renameOnTable(rule, renames)) }),
  ...(model.policies === undefined
    ? {}
    : { policies: model.policies.map((policy) => renameOnTable(policy, renames)) }),
  ...(model.statistics === undefined
    ? {}
    : { statistics: model.statistics.map((item) => renameStatistics(item, renames)) }),
  ...(model.sequences === undefined
    ? {}
    : {
        sequences: model.sequences.map((sequence): DatabaseSequence => {
          const sequenceKey = resolvedTableKey(sequence.identity);
          const name = renames.sequences?.get(sequenceKey);
          const schema = renames.sequenceSchemas?.get(sequenceKey);
          const owner = sequence.owner;
          const ownerKey = owner === undefined ? undefined : resolvedTableKey(owner.table);
          return {
            ...sequence,
            ...(name === undefined && schema === undefined
              ? {}
              : {
                  identity: {
                    ...sequence.identity,
                    ...(name === undefined ? {} : { name }),
                    ...(schema === undefined ? {} : { schema }),
                  },
                  ...(name === undefined ? {} : { name }),
                }),
            ...(owner === undefined || ownerKey === undefined
              ? {}
              : {
                  owner: {
                    column: renames.columns?.get(ownerKey)?.get(owner.column) ?? owner.column,
                    table: (() => {
                      const moved = renames.tables?.get(ownerKey);
                      return moved === undefined ? owner.table : retarget(owner.table, moved);
                    })(),
                  },
                }),
          };
        }),
      }),
  tables: model.tables.map((table): DatabaseTable => {
    const key = resolvedTableKey(table.identity);
    const columns = renames.columns?.get(key) ?? noColumns;
    const moved = renames.tables?.get(key);
    const identity = moved === undefined ? table.identity : retarget(table.identity, moved);
    const name = identity.name;
    return {
      ...table,
      columns: table.columns.map((column): DatabaseColumn => {
        const columnName = columns.get(column.name) ?? column.name;
        // PostgreSQL keeps the name of an identity's sequence under a new table or column name.
        const kept = column.constraints.some((item) => item.kind === "Identity")
          ? identitySequenceNameOf(table, column.name)
          : undefined;
        return {
          ...column,
          constraints: column.constraints.map((item) => {
            const renamedItem = renameConstraint(item, table.identity, renames);
            if (kept === undefined || item.kind !== "Identity") {
              return renamedItem;
            }
            const { [sequenceNameProperty]: _record, ...rest } = renamedItem.properties;
            return {
              ...renamedItem,
              properties:
                kept === identitySequenceName(name, columnName)
                  ? rest
                  : { ...rest, [sequenceNameProperty]: kept },
            };
          }),
          key: columns.get(column.key) ?? column.key,
          name: columnName,
        };
      }),
      constraints: table.constraints.map((item) => renameConstraint(item, table.identity, renames)),
      identity,
      ...(table.indexes === undefined
        ? {}
        : { indexes: table.indexes.map((index) => renameIndex(index, table.identity, renames)) }),
      name,
    };
  }),
});

const withoutName = (item: Constraint): SchemaValue => {
  const { name: _name, ...properties } = item.properties;
  return { kind: item.kind, properties };
};

/** A constraint without its name and its trigger states, which `ENABLE | DISABLE TRIGGER` set. */
const withoutStates = (item: Constraint): SchemaValue => {
  const { properties } = withoutName(item) as { properties: Record<string, SchemaValue> };
  return {
    kind: item.kind,
    properties: Object.fromEntries(
      Object.entries(properties).filter(([key]) => !internalStateKeys.includes(key)),
    ),
  };
};

/**
 * Whether two physical constraints have the same definition, whatever their names and trigger
 * states: a state alone never rebuilds a constraint (ADR 0056 Decision 8.4).
 */
export const sameDefinition = (left: Constraint, right: Constraint): boolean =>
  schemaValueEqual(withoutStates(left), withoutStates(right));

/** The options of an index that are live state: all but the `CONCURRENTLY` opt-in (ADR 0030). */
const liveOptions = (index: DatabaseIndex): NonNullable<DatabaseIndex["options"]> => {
  const { [concurrentlyOption]: _optIn, ...options } = index.options ?? {};
  return options;
};

/**
 * Whether two indexes have the same definition, whatever their names. Options take part, an
 * absent map being `{}` (ADR 0020 Decision 5), so a change of access method is not a rename. The
 * `CONCURRENTLY` opt-in does not take part.
 */
export const sameIndexDefinition = (left: DatabaseIndex, right: DatabaseIndex): boolean =>
  schemaValueEqual(
    { options: definitionOptions(left), terms: left.terms, unique: left.unique, where: left.where },
    {
      options: definitionOptions(right),
      terms: right.terms,
      unique: right.unique,
      where: right.where,
    },
  );

/** The live options without the attachment to a parent index, which is not part of the definition. */
const definitionOptions = (index: DatabaseIndex): NonNullable<DatabaseIndex["options"]> => {
  const { [attachedToOption]: _attached, ...options } = liveOptions(index);
  return options;
};

// ---------------------------------------------------------------------------
// Canonical model (ADR 0004 Decision 5, "Live introspection", item 1).

/**
 * The identity properties without its name and without the sequence values that equal the
 * defaults for the column type: increment 1, cache 1, minimum 1 and maximum the type's largest
 * value when ascending, minimum the type's smallest value and maximum -1 when descending, and
 * start at the minimum (ascending) or maximum (descending).
 */
const canonicalIdentity = (properties: Readonly<Properties>, dataType: SchemaValue): Properties =>
  canonicalSequenceValues(
    pick(properties, [
      "generation",
      "start",
      "increment",
      "minValue",
      "maxValue",
      "cache",
      "cycle",
      "sequenceName",
      "sequencePersistence",
    ]),
    isRecord(dataType) ? String(dataType["name"]) : "",
  );

/** The resolved sequence of an identity column: every option, with the type's defaults applied. */
export interface IdentitySequence {
  readonly cache: bigint;
  readonly cycle: boolean;
  readonly increment: bigint;
  readonly maxValue: bigint;
  readonly minValue: bigint;
  readonly start: bigint;
}

/**
 * The sequence an identity's properties give for the column type, as PostgreSQL resolves omitted
 * options, or `undefined` when the type is not an integer type or a value is not an integer.
 */
export const identitySequence = (
  properties: Readonly<Properties>,
  dataType: SchemaValue,
): IdentitySequence | undefined => {
  const limits = isRecord(dataType) ? integerLimits[String(dataType["name"])] : undefined;
  const increment = properties["increment"] === undefined ? 1n : bigint(properties["increment"]);
  const cache = properties["cache"] === undefined ? 1n : bigint(properties["cache"]);
  if (limits === undefined || increment === undefined || increment === 0n || cache === undefined) {
    return undefined;
  }
  const ascending = increment > 0n;
  const read = (key: string, fallback: bigint) =>
    properties[key] === undefined ? fallback : bigint(properties[key]);
  const minValue = read("minValue", ascending ? 1n : limits[0]);
  const maxValue = read("maxValue", ascending ? limits[1] : -1n);
  if (minValue === undefined || maxValue === undefined) {
    return undefined;
  }
  const start = read("start", ascending ? minValue : maxValue);
  return start === undefined
    ? undefined
    : { cache, cycle: properties["cycle"] === true, increment, maxValue, minValue, start };
};

const commentOf = ({ comment }: { readonly comment?: string }) =>
  comment === undefined ? {} : { comment };

/** The `OPTIONS` of a foreign table column by name: PostgreSQL keeps written order, which is not state. */
const sortedFdwOptions = (item: Constraint): Constraint => {
  const options = item.properties["options"];
  return item.kind === fdwOptionsKind && Array.isArray(options)
    ? {
        ...item,
        properties: {
          ...item.properties,
          options: (options as readonly { readonly name: string }[]).toSorted((left, right) =>
            compareCodePoints(left.name, right.name),
          ),
        },
      }
    : item;
};

const canonicalColumn = (column: DatabaseColumn, keyColumns: ReadonlySet<string>) => {
  const constraints = column.constraints ?? [];
  const find = (kind: string) => constraints.find((item) => item.kind === kind);
  const collation = find(collateKind)?.properties["collation"];
  const identity = find("Identity");
  const generated = find("Generated");
  const notNull =
    find("NotNull") !== undefined || identity !== undefined || keyColumns.has(column.name);
  const canonical: Constraint[] = [
    ...(collation === undefined || collation === "default"
      ? []
      : [{ kind: collateKind, properties: { collation } }]),
    ...columnPropertyEntries(constraints).map(sortedFdwOptions),
    ...(notNull
      ? [
          {
            kind: "NotNull",
            properties: pick(find("NotNull")?.properties ?? {}, [
              "inherited",
              "local",
              "noInherit",
              "notValid",
            ]),
          },
        ]
      : []),
    ...(find("Default") === undefined ? [] : [{ kind: "Default", properties: {} }]),
    ...(identity === undefined
      ? []
      : [
          {
            kind: "Identity",
            properties: canonicalIdentity(identity.properties, column.dataType),
          },
        ]),
    ...(generated === undefined
      ? []
      : [{ kind: "Generated", properties: pick(generated.properties, ["storage"]) }]),
  ];
  return {
    ...commentOf(column),
    constraints: canonical,
    dataType: column.dataType,
    key: column.name,
    name: column.name,
  };
};

/**
 * PostgreSQL strips a top-level unqualified `COLLATE` from an index expression and keeps it as
 * the term's collation, unless the term has its own: `(a COLLATE "C")` indexes column `a`.
 */
const canonicalTerm = (term: SchemaValue): SchemaValue => {
  let record = isRecord(term) ? (term as { readonly [key: string]: SchemaValue }) : {};
  let expression = record["expression"];
  while (
    isRecord(expression) &&
    expression["_tag"] === "CollateExpression" &&
    expression["schema"] === undefined &&
    typeof expression["collation"] === "string"
  ) {
    record = { collation: expression["collation"], ...record };
    expression = (expression as { readonly [key: string]: SchemaValue })["expression"];
  }
  const column =
    isRecord(expression) &&
    expression["_tag"] === "ColumnReference" &&
    typeof expression["column"] === "string"
      ? expression["column"]
      : undefined;
  return {
    ...(column === undefined ? { expression: null } : { column }),
    ...pick(record, ["order", "nulls", "collation", "opclass", "opclassSchema"]),
  };
};

const canonicalIndex = (index: DatabaseIndex): DatabaseIndex => ({
  ...commentOf(index),
  key: index.name,
  name: index.name,
  // The access method and INCLUDE columns; an empty map stays absent, as introspection omits
  // btree and an index without INCLUDE.
  ...(Object.keys(liveOptions(index)).length === 0 ? {} : { options: liveOptions(index) }),
  terms: index.terms.map(canonicalTerm),
  unique: index.unique,
  where: index.where === null ? null : true,
});

/**
 * The table options with each term of the partition key reduced as an index term is: the catalog
 * deparses an expression in its own spelling (ADR 0056 Decision 5.11).
 */
const canonicalOptions = (
  options: DatabaseTable["options"],
): NonNullable<DatabaseTable["options"]> => {
  const kept = canonicalTableOptions(options);
  const key = kept[partitionByOption];
  return isRecord(key) && Array.isArray(key["key"])
    ? { ...kept, [partitionByOption]: { ...key, key: key["key"].map(canonicalTerm) } }
    : kept;
};

const canonicalTable = (
  table: DatabaseTable,
  tables: ReadonlyMap<string, DatabaseTable>,
  diagnostics: MigrationDiagnostic[],
): DatabaseTable => {
  const identity = { name: table.name, schema: table.identity.schema ?? defaultNamespace };
  const keyColumns = new Set(primaryKeyColumns(table) ?? []);
  const indexes = (table.indexes ?? [])
    .map(canonicalIndex)
    .toSorted((left, right) => compareCodePoints(left.name, right.name));
  return {
    ...commentOf(table),
    columns: (table.columns ?? []).map((column) => canonicalColumn(column, keyColumns)),
    constraints: physicalSet(table, tables, diagnostics).map((item) =>
      item.kind === "Check"
        ? {
            ...commentOf(item),
            kind: "Check",
            properties: {
              name: item.properties["name"]!,
              ...pick(item.properties, validityKeys),
              ...pick(item.properties, inheritanceKeys),
            },
          }
        : item,
    ),
    identity,
    ...(indexes.length ? { indexes } : {}),
    name: table.name,
    options: canonicalOptions(table.options),
  };
};

/**
 * The kind stays, so drift sees a change between plain and materialized (ADR 0020 Decision 6). The
 * view options stay as they are; a column default is reduced to its presence, as a table's is.
 */
const canonicalViewOptions = (view: DatabaseView): Pick<DatabaseView, "options"> => {
  const { [columnDefaultsKey]: defaults, ...options } = isRecord(view.options) ? view.options : {};
  const present = Object.fromEntries(
    Object.keys(isRecord(defaults) ? defaults : {}).map((column) => [
      column,
      { kind: "Default", properties: {} },
    ]),
  );
  const kept = {
    ...options,
    ...(Object.keys(present).length ? { [columnDefaultsKey]: present } : {}),
  };
  return Object.keys(kept).length ? { options: kept } : {};
};

/**
 * The properties of a materialized view (Decision 5.1): the table properties, the owner
 * included, and the column properties stay.
 */
const canonicalViewProperties = (view: DatabaseView): Readonly<Record<string, SchemaValue>> => {
  const options = isRecord(view.options) ? view.options : {};
  return {
    ...canonicalTableOptions(options),
    ...(options[columnPropertiesOption] === undefined
      ? {}
      : { [columnPropertiesOption]: options[columnPropertiesOption] }),
    ...(options[dependsOnOption] === undefined
      ? {}
      : { [dependsOnOption]: options[dependsOnOption] }),
  };
};

/** The indexes of a materialized view, as the indexes of a table are canonical (Decision 5.2). */
const canonicalViewIndexes = (view: DatabaseView): Readonly<Record<string, SchemaValue>> => {
  const indexes = viewIndexes(view)
    .map(canonicalIndex)
    .toSorted((left, right) => compareCodePoints(left.name, right.name));
  return indexes.length === 0 ? {} : { [viewIndexesOption]: indexes as unknown as SchemaValue };
};

const canonicalView = (view: DatabaseView): DatabaseView => ({
  ...commentOf(view),
  ...(view.columnComments === undefined || Object.keys(view.columnComments).length === 0
    ? {}
    : { columnComments: view.columnComments }),
  identity: { name: view.name, schema: view.identity.schema ?? defaultNamespace },
  name: view.name,
  ...(isMaterialized(view)
    ? {
        options: {
          [materializedOption]: true,
          ...canonicalViewProperties(view),
          ...canonicalViewIndexes(view),
        },
      }
    : canonicalViewOptions(view)),
  query: null,
});

/**
 * A function with each argument default reduced to its presence (`default: true`): the catalog
 * deparses defaults in its own spelling (ADR 0023 Decision 6). The body is kept exactly.
 */
const canonicalFunction = (routine: DatabaseFunction): DatabaseFunction => {
  const { returnBodyType: _bodyType, ...withBodies } = routine.definition;
  // A SQL-standard body is reduced to its presence, as a view query is: the catalog deparses it
  // in its own spelling (ADR 0061 Decision 7.6).
  const rest: DatabaseFunction["definition"] = {
    ...withBodies,
    ...(withBodies["returnBody"] === undefined ? {} : { returnBody: null }),
    ...(withBodies["atomicBody"] === undefined ? {} : { atomicBody: null }),
  };
  const fn = { ...routine, definition: rest };
  const args = fn.definition["arguments"];
  return Array.isArray(args)
    ? {
        ...fn,
        definition: {
          ...fn.definition,
          arguments: args.map((argument) =>
            isRecord(argument) && argument["default"] !== undefined
              ? { ...argument, default: true }
              : argument,
          ),
        },
      }
    : fn;
};

/**
 * A trigger with its `WHEN` condition reduced to its presence (`when: true`): the catalog deparses
 * it in its own spelling (ADR 0027 Decision 5).
 */
const canonicalTrigger = (trigger: DatabaseTrigger): DatabaseTrigger => {
  const definition = trigger.definition as Properties;
  const target = { name: trigger.target.name, schema: trigger.target.schema! };
  return {
    ...commentOf(trigger),
    definition: {
      ...definition,
      ...(definition["when"] === undefined ? {} : { when: true }),
    },
    identity: { name: trigger.name, schema: target.schema },
    name: trigger.name,
    scope: "target",
    target,
  };
};

/**
 * The definition of a sequence that a column owns without its owner role: PostgreSQL gives it its
 * table's owner, which the table records (ADR 0074 planner decision J3).
 */
const ownedSequenceDefinition = (
  definition: DatabaseSequence["definition"],
): DatabaseSequence["definition"] => {
  const { [ownerOption]: _owner, ...rest } = definition;
  return rest;
};

/** A schema, without the owner that a fresh `public` has, which reads as none. */
const canonicalNamespace = (namespace: DatabaseNamespace): DatabaseNamespace => {
  if (
    namespace.name !== defaultNamespace ||
    namespace.options[ownerOption] !== "pg_database_owner"
  ) {
    return namespace;
  }
  const { [ownerOption]: _owner, ...options } = namespace.options;
  return { ...namespace, options };
};

/**
 * A domain with its `DEFAULT` reduced to its presence and each `CHECK` to its name and validity,
 * sorted by name (PostgreSQL checks them in that order), as the catalog deparses the expressions in
 * its own spelling. A collation schema that an unqualified name finds anyway (`pg_catalog`,
 * `public`) is not written (ADR 0057 Decision 5.10).
 */
const canonicalDomain = (domain: DatabaseDomain): DatabaseDomain => {
  const { "postgresql:collationSchema": collationSchema, ...definition } = domain.definition;
  const checks = domainChecks(domain)
    .map(({ name, notValid }) => ({ name, ...(notValid === true ? { notValid } : {}) }))
    .toSorted((left, right) => compareCodePoints(left.name, right.name));
  return {
    ...commentOf(domain),
    definition: {
      ...definition,
      ...(collationSchema === undefined ||
      collationSchema === defaultNamespace ||
      collationSchema === "pg_catalog"
        ? {}
        : { "postgresql:collationSchema": collationSchema }),
      ...(definition[defaultKey] === undefined ? {} : { [defaultKey]: true }),
      ...(checks.length ? { "postgresql:checks": checks } : {}),
    },
    identity: { name: domain.name, schema: domain.identity.schema! },
    name: domain.name,
  };
};

/**
 * A publication with each row filter reduced to its presence and each column list sorted: the
 * catalog deparses the filters in its own spelling, as it does a check constraint, and keeps a
 * column list as a set (ADR 0073 Decision 2.1).
 */
const canonicalPublication = (item: DatabasePublication): DatabasePublication => {
  const { definition } = item;
  const tables = definition["postgresql:tables"];
  return {
    ...item,
    definition: {
      ...definition,
      ...(Array.isArray(tables)
        ? {
            "postgresql:tables": tables.map((member) => {
              const { columns, where, ...rest } = member as Record<string, SchemaValue>;
              return {
                ...rest,
                ...(Array.isArray(columns)
                  ? { columns: (columns as readonly string[]).toSorted(compareCodePoints) }
                  : {}),
                ...(where === undefined ? {} : { where: true }),
              };
            }),
          }
        : {}),
    },
  };
};

/** A member of an external publication, normalized as a managed member is. */
const canonicalMember = (item: DatabasePublicationMember): DatabasePublicationMember => {
  const { "postgresql:columns": columns, "postgresql:where": where } = item.definition;
  return {
    ...item,
    definition: {
      ...(Array.isArray(columns)
        ? { "postgresql:columns": (columns as readonly string[]).toSorted(compareCodePoints) }
        : {}),
      ...(where === undefined ? {} : { "postgresql:where": true }),
    },
  };
};

/**
 * Statistics with each expression reduced to its presence (`null`): the catalog deparses them in
 * its own spelling, as it does a check constraint (ADR 0061 Decision 14.2).
 */
const canonicalStatistics = (item: DatabaseStatistics): DatabaseStatistics => {
  const { expressions, ...definition } = item.definition;
  return {
    ...item,
    definition: {
      ...definition,
      ...(Array.isArray(expressions) ? { expressions: expressions.map(() => null) } : {}),
    },
  };
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * The access lists in the order of the model. An item of `public` whose grantee is the migration
 * role is not state (ADR 0074 Decision 11.3, planner decision J5): it is left out, and the entry
 * too when the rest is the default.
 */
const canonicalPrivileges = (model: DatabaseSchema): readonly DatabasePrivileges[] => {
  const publicSchema = model.namespaces?.find((item) => item.name === defaultNamespace);
  return orderPrivileges(
    (model.privileges ?? []).flatMap(({ items, target }) => {
      if (target.kind !== "namespace" || target.identity.name !== defaultNamespace) {
        return [{ items: sortAccessItems(items), target }];
      }
      const rest = sortAccessItems(items.filter(({ grantee }) => grantee !== "CURRENT_USER"));
      return sameAccess(rest, namespaceAccess(defaultNamespace, publicSchema).fallback)
        ? []
        : [{ items: rest, target }];
    }),
  );
};

/**
 * The canonical form of a PostgreSQL model, which keeps only the facts the catalog states
 * unambiguously, for comparison with a live database (ADR 0004 Decision 5):
 *
 * - every object with the owner role it records (ADR 0074 Decision 11.3), a sequence that a column
 *   owns excepted, and `public` without `pg_database_owner`;
 * - namespaces as declared, sorted by name;
 * - enums sorted by key, with their labels exactly, in order (ADR 0028);
 * - sequences sorted by identity, with their definition and column owner (ADR 0022 Decision 5);
 * - collations sorted by identity, reduced to identity, name, comment and owner role, and domains
 *   sorted by identity, with `default` reduced to `true` and each check to its name and validity
 *   (ADR 0057 Decision 5.10); both lists are omitted when empty;
 * - tables sorted by identity, with columns in order and their data types;
 * - per column, in this order: `Collate` (unless `default`), `NotNull` (explicit or implied by a
 *   primary key or identity), `Default` (presence only), `Identity` (generation and options,
 *   without the type's defaults) and `Generated` (storage only);
 * - the physical constraint set as table constraints sorted by resolved name, with `Check`
 *   reduced to its name and validity keys;
 * - indexes sorted by name, each term reduced to its column or `{ expression: null }` with its
 *   order, nulls, collation and non-default operator class, `where` reduced to `true` or `null`,
 *   and non-empty options (the
 *   `postgresql:method` of a non-btree index and the `postgresql:include` columns) kept, without
 *   the `postgresql:concurrently` opt-in (ADR 0030 Decision 1);
 * - views reduced to their identity and name, with `query: null`, and the
 *   `postgresql:materialized` option of a materialized view kept; a plain view keeps its check
 *   option, `security_barrier` and `security_invoker`, and its column defaults reduced to presence;
 * - functions sorted by key, with each argument default reduced to `default: true`, a string body
 *   kept exactly (ADR 0023 Decision 6) and a SQL-standard body reduced to `returnBody: null` or
 *   `atomicBody: null` (without `returnBodyType`);
 * - triggers sorted by key, with `when` reduced to `true` (ADR 0027 Decision 5);
 * - event triggers sorted by name (ADR 0061 Decision 10.3);
 * - rules sorted by target and name, as given (ADR 0061 Decision 11);
 * - policies sorted by table and name, as given (ADR 0061 Decision 12);
 * - managed extensions in the order of `fromDatabaseSchema`, as given;
 * - comments as they are, on whatever of the above carries them (ADR 0029);
 * - security labels as they are, sorted by target and provider (ADR 0073 Decision 13);
 * - no externals, extensions included: external tables resolve implicit referenced columns, then
 *   all are dropped (ADR 0024 Decision 3, ADR 0026 Decision 2).
 *
 * The model is checked with the conversions of `fromDatabaseSchema` first, so values the subset
 * cannot write fail with `EncodeError`; an unresolvable foreign key fails with
 * `MigrationPlanError`. Canonical models are for comparison only.
 */
export const canonicalDatabaseSchema = (
  model: DatabaseSchema,
): Effect.Effect<DatabaseSchema, EncodeError | MigrationPlanError> =>
  Effect.gen(function* () {
    if (!Array.isArray(model.namespaces)) {
      return yield* refuse("A PostgreSQL database model declares its namespaces");
    }
    const virtualTables = virtualTableObjects(model);
    if (virtualTables.length) {
      return yield* refuse(virtualTablesUnsupported(virtualTables));
    }
    if (!Array.isArray(model.tables)) {
      return yield* refuse("Database model contains malformed tables");
    }
    if (model.views !== undefined && !Array.isArray(model.views)) {
      return yield* refuse("Database model contains malformed views");
    }
    if (model.sequences !== undefined && !Array.isArray(model.sequences)) {
      return yield* refuse("Database model contains malformed sequences");
    }
    const declared = new Set(model.namespaces.map((namespace) => namespace.name));
    if (!declared.has(defaultNamespace)) {
      return yield* refuse(
        `A PostgreSQL database model declares the predefined ${defaultNamespace} namespace`,
      );
    }
    yield* Effect.forEach(model.namespaces, namespaceStatement);
    // Checks the shape of every enum before it is read.
    yield* createEnumStatements(model, declared);
    yield* createTypeStatements(model, declared);
    yield* collationStatements(model, declared);
    yield* domainStatements(model, declared);
    const collations = orderCollations(model.collations ?? []).map((item): DatabaseCollation => ({
      ...commentOf(item),
      definition: pick(item.definition, ["owner"]),
      identity: { name: item.name, schema: item.identity.schema! },
      name: item.name,
    }));
    const domains = orderDomains(model.domains ?? []).map(canonicalDomain);
    const types = orderTypes(model.types ?? []).map((item) => ({
      definition: item.definition,
      identity: { name: item.name, schema: item.identity.schema! },
      kind: item.kind,
      name: item.name,
      ...commentOf(item),
    }));
    const enums = orderEnums(model.enums ?? []).map((item) => ({
      identity: { name: item.name, schema: item.identity.schema! },
      name: item.name,
      ...(item.options?.[ownerOption] === undefined
        ? {}
        : { options: { [ownerOption]: item.options[ownerOption] } }),
      values: [...item.values],
      ...commentOf(item),
    }));
    yield* extensionStatements(model);
    yield* externalStatements(model);
    yield* Effect.forEach(model.tables, (table) => tableStatements(table, declared));
    yield* Effect.forEach(model.views ?? [], (view) => viewSyntax(view, declared));
    const tables = tablesByKey(model);
    const diagnostics: MigrationDiagnostic[] = [];
    const canonicalTables = model.tables
      .map((table) => canonicalTable(table, tables, diagnostics))
      .toSorted((left, right) => byIdentity(left.identity, right.identity));
    if (diagnostics.length) {
      return yield* Effect.fail(new MigrationPlanError({ diagnostics }));
    }
    const views = (model.views ?? [])
      .map(canonicalView)
      .toSorted((left, right) => byIdentity(left.identity, right.identity));
    const namespaces = model.namespaces
      .map(canonicalNamespace)
      .toSorted((left, right) => compareCodePoints(left.name, right.name));
    const sequences = (yield* Effect.forEach(model.sequences ?? [], (sequence) =>
      Effect.gen(function* () {
        yield* sequenceSyntax(sequence, declared, true);
        const owner = yield* alterSequenceSyntax(sequence);
        return {
          ...commentOf(sequence),
          definition:
            owner === undefined
              ? sequence.definition
              : ownedSequenceDefinition(sequence.definition),
          identity: { name: sequence.name, schema: sequence.identity.schema! },
          name: sequence.name,
          ...(owner === undefined
            ? {}
            : {
                owner: {
                  column: owner.owner.column,
                  table: { name: owner.owner.table, schema: owner.owner.schema! },
                },
              }),
        } satisfies DatabaseSequence;
      }),
    )).toSorted((left, right) => byIdentity(left.identity, right.identity));
    if (model.functions !== undefined && !Array.isArray(model.functions)) {
      return yield* refuse("Database model contains malformed functions");
    }
    yield* Effect.forEach(model.functions ?? [], (fn) => routineSyntax(fn, declared));
    const functions = (model.functions ?? [])
      .map(canonicalFunction)
      .toSorted((left, right) => compareCodePoints(functionKey(left), functionKey(right)));
    // Checks the shape of every trigger before it is read.
    yield* triggerStatements(model);
    const triggers = (model.triggers ?? [])
      .map(canonicalTrigger)
      .toSorted((left, right) => compareCodePoints(triggerKey(left), triggerKey(right)));
    if (model.eventTriggers !== undefined && !Array.isArray(model.eventTriggers)) {
      return yield* refuse("Database model contains malformed event triggers");
    }
    // Checks the shape of every event trigger before it is read.
    const written = eventTriggerStatements(model.eventTriggers ?? []);
    if ("error" in written) {
      return yield* refuse(written.error);
    }
    const eventTriggers = [...(model.eventTriggers ?? [])].toSorted((left, right) =>
      compareCodePoints(left.name, right.name),
    );
    if (model.publications !== undefined && !Array.isArray(model.publications)) {
      return yield* refuse("Database model contains malformed publications");
    }
    // Checks the shape of every publication before it is read.
    const publicationWritten = publicationStatements(model.publications ?? []);
    if ("error" in publicationWritten) {
      return yield* refuse(publicationWritten.error);
    }
    const publications = (model.publications ?? [])
      .map(canonicalPublication)
      .toSorted(byPublication);
    const publicationMembers = (model.publicationMembers ?? [])
      .map(canonicalMember)
      .toSorted((left, right) =>
        compareCodePoints(publicationMemberKey(left), publicationMemberKey(right)),
      );
    if (model.subscriptions !== undefined && !Array.isArray(model.subscriptions)) {
      return yield* refuse("Database model contains malformed subscriptions");
    }
    const subscriptionWritten = subscriptionStatements(model.subscriptions ?? []);
    if ("error" in subscriptionWritten) {
      return yield* refuse(subscriptionWritten.error);
    }
    const subscriptions = [...(model.subscriptions ?? [])].toSorted(bySubscription);
    // Checks the shape of every language before it is read.
    const languageWritten = languageStatements(model.languages ?? []);
    if ("error" in languageWritten) {
      return yield* refuse(languageWritten.error);
    }
    const languages = [...(model.languages ?? [])].toSorted((left, right) =>
      compareCodePoints(left.name, right.name),
    );
    // Checks the shape of every access method before it is read.
    const accessMethodWritten = accessMethodStatements(model.accessMethods ?? []);
    if ("error" in accessMethodWritten) {
      return yield* refuse(accessMethodWritten.error);
    }
    const accessMethods = [...(model.accessMethods ?? [])].toSorted((left, right) =>
      compareCodePoints(left.name, right.name),
    );
    // Checks the shape of every conversion before it is read.
    const conversionWritten = conversionStatements(model.conversions ?? []);
    if ("error" in conversionWritten) {
      return yield* refuse(conversionWritten.error);
    }
    const conversions = orderConversions(model.conversions ?? []);
    // Checks the shape of every text search object before it is read.
    const textSearchWritten = textSearchStatements(model.textSearch ?? []);
    if ("error" in textSearchWritten) {
      return yield* refuse(textSearchWritten.error);
    }
    const textSearch = orderTextSearch(model.textSearch ?? []);
    // Checks the shape of every wrapper and server before it is read.
    const foreignDataWritten = foreignDataStatements(model.foreignData ?? [], new Set());
    if ("error" in foreignDataWritten) {
      return yield* refuse(foreignDataWritten.error);
    }
    const foreignData = orderForeignData(model.foreignData ?? []);
    // Checks the shape of every operator before it is read.
    const operatorWritten = operatorStatements(model.operators ?? []);
    if ("error" in operatorWritten) {
      return yield* refuse(operatorWritten.error);
    }
    const operators = orderOperators(model.operators ?? []);
    // Checks the shape of every family and class before it is read.
    const methodsByName = new Map((model.accessMethods ?? []).map((item) => [item.name, item]));
    const familyWritten = operatorFamilyStatements(model.operatorFamilies ?? [], methodsByName);
    if ("error" in familyWritten) {
      return yield* refuse(familyWritten.error);
    }
    // The members a class does not own are the family's, as the engine's catalog has them.
    const operatorFamilies = canonicalMembers(
      orderOperatorFamilies(model.operatorFamilies ?? []),
      methodsByName,
    );
    // Checks the shape of every cast before it is read.
    const castWritten = castStatements(model.casts ?? []);
    if ("error" in castWritten) {
      return yield* refuse(castWritten.error);
    }
    const casts = orderCasts(model.casts ?? []);
    // Checks the shape of every transform before it is read.
    const transformWritten = transformStatements(model.transforms ?? []);
    if ("error" in transformWritten) {
      return yield* refuse(transformWritten.error);
    }
    const transforms = [...(model.transforms ?? [])].toSorted((left, right) =>
      compareCodePoints(transformText(left), transformText(right)),
    );
    // Checks the shape of every rule before it is read.
    yield* ruleStatements(model);
    const rules = [...(model.rules ?? [])].toSorted(byRule);
    // Checks the shape of every policy before it is read.
    yield* policyStatements(model);
    const policies = [...(model.policies ?? [])].toSorted(byPolicy);
    // Checks the shape of every statistics object before it is read.
    yield* statisticsStatements(model);
    const statistics = (model.statistics ?? []).map(canonicalStatistics).toSorted(byStatistics);
    const extensions = orderExtensions(model.extensions ?? []);
    const privileges = canonicalPrivileges(model);
    const defaultPrivileges = orderDefaultPrivileges(model.defaultPrivileges ?? []).map(
      (entry) => ({ ...entry, items: sortAccessItems(entry.items) }),
    );
    return {
      namespaces,
      ...(extensions.length ? { extensions } : {}),
      ...(enums.length ? { enums } : {}),
      ...(types.length ? { types } : {}),
      ...(collations.length ? { collations } : {}),
      ...(domains.length ? { domains } : {}),
      ...(functions.length ? { functions } : {}),
      ...(sequences.length ? { sequences } : {}),
      tables: canonicalTables,
      ...(views.length ? { views } : {}),
      ...(triggers.length ? { triggers } : {}),
      ...(eventTriggers.length ? { eventTriggers } : {}),
      ...(publications.length ? { publications } : {}),
      ...(publicationMembers.length ? { publicationMembers } : {}),
      ...(subscriptions.length ? { subscriptions } : {}),
      ...(languages.length ? { languages } : {}),
      ...(accessMethods.length ? { accessMethods } : {}),
      ...(conversions.length ? { conversions } : {}),
      ...(textSearch.length ? { textSearch } : {}),
      ...(foreignData.length ? { foreignData } : {}),
      ...(operators.length ? { operators } : {}),
      ...(operatorFamilies.length ? { operatorFamilies } : {}),
      ...(casts.length ? { casts } : {}),
      ...(transforms.length ? { transforms } : {}),
      ...(rules.length ? { rules } : {}),
      ...(policies.length ? { policies } : {}),
      ...(statistics.length ? { statistics } : {}),
      ...(model.securityLabels?.length ? { securityLabels: model.securityLabels } : {}),
      ...(privileges.length ? { privileges } : {}),
      ...(defaultPrivileges.length ? { defaultPrivileges } : {}),
    };
  });
