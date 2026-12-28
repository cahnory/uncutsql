// `DROP` and `ALTER TABLE` over the structure that the statements before them give (ADR 0036
// Decision 3). Each change checks every precondition first, then applies whole.
import {
  functionKey,
  functionLabel,
  policyKey,
  ruleKey,
  schemaValueEqual,
  statisticsKey,
  tableKey,
  textSearchKey,
} from "@uncutsql/core";
import type {
  Constraint,
  DatabaseAccessMethod,
  DatabaseCast,
  DatabaseColumn,
  DatabaseConversion,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseEventTrigger,
  DatabaseForeignData,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseOperator,
  DatabaseOperatorFamily,
  DatabasePolicy,
  DatabasePublication,
  DatabaseRule,
  DatabaseSequence,
  DatabaseStatistics,
  DatabaseTable,
  DatabaseTextSearchObject,
  DatabaseTransform,
  DatabaseTrigger,
  DatabaseType,
  DatabaseView,
  MissingObject,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type {
  AlterIdentityChange,
  AlterTableSetTriggerState,
  AlterTableStatementAction,
} from "../codecs/alter-table.ts";
import type { IndexTerm } from "../codecs/create-index.ts";
import type { SequenceOption, StorageParameter } from "../codecs/create-table/types.ts";
import type { ConflictTarget } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { identitySequence } from "../migration/canonical.ts";
import { retypableWithoutUsing } from "../migration/casts.ts";
import {
  excludeColumns,
  expressionColumns,
  identitySequenceName,
  identitySequenceNameOf,
  identitySequenceOf,
  identitySequences,
  namedConstraints,
  notNullName,
  primaryKeyColumns,
  sequenceNameProperty,
  sequencePersistenceProperty,
  tableConstraintNames,
} from "../migration/names.ts";
import type { NamedConstraint } from "../migration/names.ts";
import { collateEntries } from "./collations.ts";
import {
  compressionEntry,
  optionsEntry,
  statisticsEntry,
  storageEntry,
} from "./column-properties.ts";
import { queryColumns, rewriteRelation } from "./column-uses.ts";
import type { RelationChange } from "./column-uses.ts";
import {
  collateKind,
  compressionKind,
  deferrabilityProperties,
  foreignKeyReferences,
  hasOwnIndex,
  isLeadingKind,
  optionsKind,
  statisticsKind,
  storageKind,
  withLeadingEntry,
} from "./constraints.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import type { DefaultPrivilegesState } from "./default-privilege-entries.ts";
import {
  serverId,
  serverMappings,
  userMappingId,
  wrapperId,
  wrapperServers,
} from "./foreign-data.ts";
import { isForeignTable, serverOf, tableWord } from "./foreign-tables.ts";
import {
  calledFunctionKeys,
  calledOperatorKeys,
  functionDependents,
  functionResultColumns,
  operatorDependents,
  textSearchDependents,
} from "./function-calls.ts";
import type { FunctionDependent } from "./function-calls.ts";
import { sqlBody, withSqlBody } from "./functions.ts";
import { maxNameBytes, nameTooLong, relationIdentity } from "./identity.ts";
import {
  inReplicaIdentity,
  withRenamedIndexProperties,
  withSettledIndexProperties,
} from "./index-properties.ts";
import { dependsOnOption, includeOption, nullsNotDistinctOption, termColumn } from "./indexes.ts";
import { childKeys, descendantKeys, treeDescendantKeys, withRenamedParent } from "./inheritance.ts";
import { isIdentitySequenceKind } from "./label-slots.ts";
import { readAttachedSlot } from "./label-slots.ts";
import { settledView, viewAsTable, withRenamedColumnProperties } from "./materialized-views.ts";
import { removeClassWithUses } from "./operator-class-uses.ts";
import { isDefaultOperatorClass } from "./operator-classes.ts";
import type { ClassScope } from "./operator-classes.ts";
import { dropLooseMembers, isMemberFunction, isMemberOperator } from "./operator-family-members.ts";
import { operatorDescription, operatorOperands, removeOperator } from "./operators.ts";
import {
  cloneFamily,
  foreignKeySides,
  foreignKeysOf,
  isForeignKeyClone,
} from "./partition-foreign-keys.ts";
import {
  attachedChildren,
  attachedClosure,
  attachedToOf,
  keyConstraintsOf,
  keyDefinition,
  keyParents,
  referenceTo,
  withAttachedTo,
} from "./partition-indexes.ts";
import { isTriggerClone, triggerClonesOf } from "./partition-trigger-clones.ts";
import { descendantTargets } from "./partition-trigger-states.ts";
import type { ForeignKeyRef } from "./partition-trigger-states.ts";
import { isPartitioned } from "./partitioning.ts";
import {
  partitionChildren,
  partitionKeys,
  partitionLinkOf,
  withRenamedPartitionParent,
} from "./partitions.ts";
import {
  dropPoliciesOn,
  isPolicy,
  policyRelations,
  retargetPolicies,
  rewritePolicy,
} from "./policies.ts";
import {
  carryPublications,
  dropMemberFrom,
  dropPublicationMembers,
  publicationsUsingColumn,
} from "./publications.ts";
import { transformUsers } from "./routine-transforms.ts";
import { dropRulesOn, retargetRules, rewriteRule, ruleRelations } from "./rules.ts";
import type { ColumnsOf, Entry } from "./scopes.ts";
import { canonicalSequenceValues, sequenceProperties } from "./sequences.ts";
import { dropStatisticsOn, retargetStatistics, rewriteStatistics } from "./statistics.ts";
import {
  parametersOption,
  partitionByOption,
  tablespaceOption,
  unloggedOption,
} from "./table-options.ts";
import { isTemporalKey, periodActionProblem, periodReferenceProblem } from "./temporal-keys.ts";
import type { TemporarySequence } from "./temporary-tables.ts";
import { namedTextSearchKeys, textSearchScopeOf } from "./text-search-uses.ts";
import { textSearchUsers } from "./text-search.ts";
import {
  actionTriggersKey,
  checkTriggersKey,
  hasRecheckTrigger,
  internalStateKeys,
  isInternalTriggerName,
  mapTableConstraints,
  recheckTriggerKey,
  stateOfMode,
  withConstraintState,
  withTriggerState,
} from "./trigger-states.ts";
import type { ReplicationRole, TriggerMode } from "./trigger-states.ts";
import type { ValueSettings } from "./value-settings.ts";
import { columnDefaultsKey, isMaterialized, queryRelations } from "./views.ts";

/** The structure the statements read so far give, which a change rewrites in place. */
export interface Structure {
  /** The declared access methods, by name, for what the members of a class belong to. */
  readonly accessMethods?: Map<string, DatabaseAccessMethod>;
  /** The casts, by `castKey` (ADR 0073 Decision 5.1). */
  readonly casts?: Map<string, DatabaseCast>;
  /** By slot, as `resolveComment` writes them. */
  readonly comments: Map<string, string>;
  /** The conversions, by `tableKey` of their identity (ADR 0073 Decision 5.4). */
  readonly conversions?: Map<string, DatabaseConversion>;
  /** The external functions declared so far. */
  readonly declaredExternalFunctions: readonly DatabaseFunction[];
  /** The default privileges, which follow their schema and are attached to no object. */
  readonly defaultPrivileges?: DefaultPrivilegesState;
  /** The domains, where the statement reads them (`TypeStructure`). */
  readonly domains?: ReadonlyMap<string, DatabaseDomain>;
  readonly enums: ReadonlyMap<string, DatabaseEnum>;
  /** The event triggers, by name (ADR 0061 Decision 10.3). */
  readonly eventTriggers?: Map<string, DatabaseEventTrigger>;
  /** The arguments of the `EXECUTE` that runs the statement being read (ADR 0075 Decision 6.2). */
  readonly executeArguments?: readonly Expression[] | undefined;
  /** The managed members of the external publications, by name (ADR 0073 Decision 17.3). */
  readonly externalPublicationMembers?: Map<string, DatabasePublication>;
  /** Every external table of the document (ADR 0024 Decision 3). */
  readonly externalTables: readonly DatabaseTable[];
  /** The foreign data wrappers and servers, by `foreignDataKey` (ADR 0073 Decision 8). */
  readonly foreignData?: Map<string, DatabaseForeignData>;
  readonly functions: Map<string, DatabaseFunction>;
  readonly indexes: Map<string, { readonly index: DatabaseIndex; readonly table: string }>;
  /**
   * The tablespace `default_tablespace` gives, at the statement being read, an index PostgreSQL
   * copies without one; absent for the database's.
   */
  readonly indexTablespace?: string | undefined;
  /** The operator families with their classes, by `operatorFamilyKey` (ADR 0073 Decision 4). */
  readonly operatorFamilies?: Map<string, DatabaseOperatorFamily>;
  /** The operators, by `operatorKey` (ADR 0073 Decision 3). */
  readonly operators?: Map<string, DatabaseOperator>;
  /** The policies, by `policyKey` (ADR 0061 Decision 12). */
  readonly policies?: Map<string, DatabasePolicy>;
  /** The publications, by name (ADR 0073 Decision 11). */
  readonly publications?: Map<string, DatabasePublication>;
  readonly relations: Map<string, DatabaseTable>;
  /** `session_replication_role` at the statement being read; absent for `origin`. */
  readonly replicationRole?: ReplicationRole | undefined;
  /** The rules, by `ruleKey` (ADR 0061 Decision 11). */
  readonly rules?: Map<string, DatabaseRule>;
  readonly sequences: Map<string, DatabaseSequence>;
  /** The extended statistics, by `statisticsKey` (ADR 0061 Decision 14.2). */
  readonly statistics?: Map<string, DatabaseStatistics>;
  readonly tableIndexes: Map<string, DatabaseIndex[]>;
  /** The temporary sequences that exist at the statement being read, by name. */
  readonly temporarySequences?: ReadonlyMap<string, TemporarySequence>;
  /** The text search parsers, templates and dictionaries, by `textSearchKey` (ADR 0073 Decision 7). */
  readonly textSearch?: Map<string, DatabaseTextSearchObject>;
  /** The transforms, by `transformId` (ADR 0073 Decision 6.4). */
  readonly transforms?: Map<string, DatabaseTransform>;
  /** By `JSON.stringify([target table key, name])`. */
  readonly triggers: Map<string, DatabaseTrigger>;
  /** The composite and shell types, where the statement reads them (`TypeStructure`). */
  readonly types?: ReadonlyMap<string, DatabaseType>;
  /**
   * The keys of the materialized views the replay knows unpopulated (ADR 0061 Decision 5.3). Not
   * model: a view not in it counts as populated.
   */
  readonly unpopulated?: Set<string>;
  /** The settings that change values where the statement being read is (ADR 0075 Decision 5.5). */
  readonly valueSettings?: ValueSettings | undefined;
  readonly views: Map<string, DatabaseView>;
}

/** Why a change does not apply. Nothing is changed when one is returned. */
export interface Refusal {
  readonly code: string;
  readonly column?: string;
  /** The missing object, as `missingColumn` and its twins name it. */
  readonly missing?: string;
  /** The missing object, when it is not the one the failure is reported on. */
  readonly object?: MissingObject;
  readonly reason: string;
}

export const missingColumn = (table: string, column: string): string =>
  JSON.stringify(["column", table, column]);

export const missingConstraint = (table: string, name: string): string =>
  JSON.stringify(["constraint", table, name]);

const refusal = (code: string, reason: string, more: Partial<Refusal> = {}): Refusal => ({
  code,
  reason,
  ...more,
});

const label = (identity: TableIdentity): string => `${identity.schema}.${identity.name}`;

const properties = (item: Constraint) => item.properties as Record<string, unknown>;

const strings = (value: unknown): readonly string[] =>
  value === undefined ? [] : ([value].flat() as unknown as readonly string[]);

const targetOf = (item: Constraint): string =>
  tableKey({
    name: properties(item)["table"] as string,
    schema: properties(item)["schema"] as string,
  });

const isForeignKey = (item: Constraint) => item.kind === "References" || item.kind === "ForeignKey";

/** The referenced columns as listed; none for the primary key of the target. */
const referencedColumns = (item: Constraint): readonly string[] =>
  strings(properties(item)[item.kind === "References" ? "column" : "referencedColumns"]);

/** The columns a key or foreign key constraint is on. */
const ownColumns = (item: NamedConstraint): readonly string[] =>
  item.column === undefined ? strings(item.constraint?.properties["columns"]) : [item.column];

/** The columns the index of a key holds: its key columns and its `INCLUDE` columns. */
const indexedColumns = (item: NamedConstraint): readonly string[] => [
  ...ownColumns(item),
  ...strings(item.constraint?.properties["include"]),
];

const sameSet = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((item) => right.includes(item));

/** The kind of the relation `key`, when it is one. */
export const relationKindOf = (state: Structure, key: string): string | undefined =>
  state.relations.has(key)
    ? "a table"
    : state.views.has(key)
      ? "a view"
      : state.indexes.has(key)
        ? "an index"
        : state.sequences.has(key)
          ? "a sequence"
          : undefined;

/** What has the relation name `identity`, indexes of constraints included. */
export const holderOfName = (state: Structure, identity: TableIdentity): string | undefined => {
  const key = tableKey(identity);
  const kind = relationKindOf(state, key);
  if (kind !== undefined) {
    return kind;
  }
  if (state.externalTables.some((table) => tableKey(table.identity) === key)) {
    return "an external table";
  }
  if (identitySequenceOf(state.relations.values(), key)?.explicit === true) {
    return "an identity sequence";
  }
  const backed = [...state.relations.values()].some(
    (table) =>
      table.identity.schema === identity.schema &&
      tableConstraintNames(table).some(
        (item) => item.name === identity.name && hasOwnIndex(item.kind),
      ),
  );
  return backed ? "the index of a constraint" : undefined;
};

export const columnsOf = (state: Structure): ColumnsOf => {
  const resultOf = functionResultColumns(() => [
    ...state.functions.values(),
    ...state.declaredExternalFunctions,
  ]);
  const seen = new Set<string>();
  const read = (inSchema: string, relation: string): readonly string[] | undefined => {
    const key = tableKey({ name: relation, schema: inSchema });
    const table =
      state.relations.get(key) ??
      state.externalTables.find((item) => tableKey(item.identity) === key);
    if (table !== undefined) {
      return table.columns.map((column) => column.name);
    }
    const view = state.views.get(key);
    if (view === undefined || seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    const names = queryColumns(view.query, columns);
    seen.delete(key);
    return names?.map((item, at) => view.columns?.[at] ?? item);
  };
  const columns: ColumnsOf = Object.assign(read, { resultOf });
  return columns;
};

export const tableEntry = (table: DatabaseTable): Entry => ({
  columns: table.columns.map((column) => column.name),
  name: table.name,
  relation: tableKey(table.identity),
  schema: table.identity.schema!,
});

const triggerEntries = (table: DatabaseTable): readonly Entry[] =>
  ["old", "new"].map((name) => ({
    columns: table.columns.map((column) => column.name),
    name,
    relation: tableKey(table.identity),
  }));

const triggerCondition = (trigger: DatabaseTrigger) =>
  trigger.definition as {
    readonly columns?: readonly string[];
    readonly constraint?: unknown;
    readonly when?: SchemaValue;
  };

const constraintTrigger = (
  state: Structure,
  table: string,
  name: string,
): DatabaseTrigger | undefined => {
  const trigger = state.triggers.get(JSON.stringify([table, name]));
  return trigger !== undefined && triggerCondition(trigger).constraint !== undefined
    ? trigger
    : undefined;
};

/** The relation a constraint trigger's `FROM` names, as a key. */
const fromKey = (trigger: DatabaseTrigger): string | undefined => {
  const constraint = triggerCondition(trigger).constraint;
  const from = isRecord(constraint) ? constraint["from"] : undefined;
  return isRecord(from)
    ? tableKey({ name: from["name"] as string, schema: from["schema"] as string })
    : undefined;
};

/**
 * A constraint trigger depends on the relation of its `FROM`: dropping it drops the trigger and
 * its comment, with or without `CASCADE` (PostgreSQL 18.7, checked natively).
 */
const removeFromTriggers = (state: Structure, gone: ReadonlySet<string>) => {
  for (const [id, trigger] of state.triggers) {
    const from = fromKey(trigger);
    if (from !== undefined && gone.has(from)) {
      state.triggers.delete(id);
      moveComments(state, (kind, owner, name) =>
        kind === "trigger" && owner === tableKey(trigger.target) && name === trigger.name
          ? undefined
          : slot(kind, owner, name),
      );
    }
  }
};

/** The `FROM` of the constraint triggers that name `key` follows a rename or a move of it. */
const retargetFrom = (state: Structure, key: string, to: TableIdentity) => {
  for (const [id, trigger] of state.triggers) {
    if (fromKey(trigger) === key) {
      const { constraint, ...rest } = trigger.definition as {
        readonly [name: string]: SchemaValue;
      };
      state.triggers.set(id, {
        ...trigger,
        definition: {
          ...rest,
          constraint: {
            ...(constraint as { readonly [name: string]: SchemaValue }),
            from: { name: to.name, schema: to.schema! },
          },
        },
      });
    }
  }
};

/** Every foreign key of the managed tables that references `key`. */
const referencing = (state: Structure, key: string) =>
  [...state.relations.values()].flatMap((table) =>
    namedConstraints(table).flatMap((item) =>
      item.constraint !== undefined &&
      isForeignKey(item.constraint) &&
      targetOf(item.constraint) === key
        ? [{ constraint: item.constraint, item, table }]
        : [],
    ),
  );

/** The views that read the relation `key`, other than the view `except`. */
const readersOf = (state: Structure, key: string, except?: string): DatabaseView[] =>
  [...state.views.values()].filter(
    (view) =>
      tableKey(view.identity) !== except &&
      queryRelations(view.query).some((relation) => tableKey(relation) === key),
  );

/**
 * The functions whose SQL-standard `RETURN` body reads the relation `key`, by key and as messages
 * name them: PostgreSQL records the dependency (ADR 0057 Settled question 1).
 */
export const bodyReadersOf = (state: Structure, key: string): ReadonlyMap<string, string> =>
  new Map(
    [...state.functions]
      .filter(([, fn]) =>
        queryRelations(sqlBody(fn)).some((relation) => tableKey(relation) === key),
      )
      .map(([name, fn]) => [name, label(fn.identity)]),
  );

/** A view that reads the relation `key`, other than the view `except`. */
const readerOf = (state: Structure, key: string, except?: string): DatabaseView | undefined =>
  readersOf(state, key, except)[0];

/**
 * The rules that read or write the relation `key` (ADR 0061 Decision 11.1), other than those on
 * `key` or on a relation of `except`, which go with their relation.
 */
const ruleReadersOf = (
  state: Structure,
  key: string,
  except: ReadonlySet<string> = new Set(),
): (DatabasePolicy | DatabaseRule)[] => [
  ...[...(state.rules?.values() ?? [])].filter(
    (rule) =>
      !except.has(tableKey(rule.target)) &&
      ruleRelations(rule).some((relation) => tableKey(relation) === key),
  ),
  // A policy reads the relations of its expressions, as a rule does (ADR 0061 Decision 12).
  ...[...(state.policies?.values() ?? [])].filter(
    (policy) =>
      !except.has(tableKey(policy.target)) &&
      policyRelations(policy).some((relation) => tableKey(relation) === key),
  ),
];

/** A rule as PostgreSQL's messages name it: `rule r on table t`. */
const ruleLabel = (state: Structure, rule: DatabasePolicy | DatabaseRule): string =>
  isPolicy(rule)
    ? `policy ${rule.name} on table ${label(rule.target)}`
    : `rule ${rule.name} on ${state.views.has(tableKey(rule.target)) ? "view" : "table"} ${label(rule.target)}`;

/** Removes `found` from the rules: what `CASCADE` drops of a rule that reads what goes. */
const removeRules = (state: Structure, found: readonly (DatabasePolicy | DatabaseRule)[]) => {
  found.forEach((item) =>
    isPolicy(item) ? state.policies?.delete(policyKey(item)) : state.rules?.delete(ruleKey(item)),
  );
};

/**
 * `change` applied to every rule, as it is to the view queries: the rewritten rules, or why a rule
 * cannot be rewritten. `commit` stores them under their keys, before `retargetRules` moves them.
 */
const carryRules = (
  state: Structure,
  change: RelationChange,
  read: ColumnsOf,
): { readonly commit: () => void; readonly refusal?: Refusal } => {
  const results = [...(state.rules ?? [])].map(
    ([id, rule]) => [id, rule, rewriteRule(rule, change, read)] as const,
  );
  const policies = [...(state.policies ?? [])].map(
    ([id, policy]) => [id, policy, rewritePolicy(policy, change, read)] as const,
  );
  const statistics = [...(state.statistics ?? [])].map(
    ([id, item]) => [id, item, rewriteStatistics(item, change, read)] as const,
  );
  const blocked =
    results.find(([, , result]) => result.unsupported !== undefined) ??
    policies.find(([, , result]) => result.unsupported !== undefined);
  const blockedStatistics = statistics.find(([, , result]) => result.unsupported !== undefined);
  return {
    commit: () => {
      for (const [id, item, result] of statistics) {
        if (result.statistics !== item) {
          state.statistics!.set(id, result.statistics);
        }
      }
      for (const [id, rule, result] of results) {
        if (result.rule !== rule) {
          state.rules!.set(id, result.rule);
        }
      }
      for (const [id, policy, result] of policies) {
        if (result.policy !== policy) {
          state.policies!.set(id, result.policy);
        }
      }
    },
    ...(blocked !== undefined
      ? {
          refusal: refusal(
            "IncompatibleChange",
            `${ruleLabel(state, blocked[1])} has ${blocked[2].unsupported}, which a rename cannot rewrite yet`,
          ),
        }
      : blockedStatistics === undefined
        ? {}
        : {
            refusal: refusal(
              "IncompatibleChange",
              `statistics ${label(blockedStatistics[1].identity)} has ${blockedStatistics[2].unsupported}, which a rename cannot rewrite yet`,
            ),
          }),
  };
};

/** The column defaults outside `dropped` that use the sequence `key`. */
const defaultsUsing = (
  state: Structure,
  key: string,
  dropped: (table: string, column: string) => boolean,
): { readonly column: string; readonly table: DatabaseTable }[] =>
  [...state.relations].flatMap(([table, model]) =>
    model.columns.flatMap((column) =>
      !dropped(table, column.name) &&
      column.constraints.some((item) => {
        const expression = properties(item)["expression"] as
          | { readonly _tag?: string; readonly sequence?: TableIdentity }
          | undefined;
        return expression?._tag === "NextValue" && tableKey(expression.sequence!) === key;
      })
        ? [{ column: column.name, table: model }]
        : [],
    ),
  );

/** A column default outside `dropped` or a view that uses the sequence `key`. */
const sequenceUser = (
  state: Structure,
  key: string,
  dropped: (table: string, column: string) => boolean,
): string | undefined => {
  const view = readerOf(state, key);
  if (view !== undefined) {
    return `view ${label(view.identity)}`;
  }
  const rule = ruleReadersOf(state, key)[0];
  if (rule !== undefined) {
    return ruleLabel(state, rule);
  }
  const use = defaultsUsing(state, key, dropped)[0];
  return use === undefined
    ? undefined
    : `the default of column ${use.column} of table ${label(use.table.identity)}`;
};

/**
 * Removes the views `keys` and, recursively, the views that read them, with their triggers and
 * comments (`CASCADE` drops a view with its readers, as `DROP VIEW` does).
 */
export const removeViews = (state: Structure, keys: readonly string[]) => {
  const gone = new Set<string>();
  const queue = [...keys];
  for (const key of queue) {
    if (!gone.has(key)) {
      gone.add(key);
      queue.push(...readersOf(state, key).map((view) => tableKey(view.identity)));
    }
  }
  // The rules that read a view that goes go with it, those on it with the view.
  for (const key of gone) {
    removeRules(state, ruleReadersOf(state, key));
  }
  // The indexes of a materialized view go with it, and their comments.
  const droppedIndexes = new Set<string>();
  for (const key of gone) {
    const view = state.views.get(key);
    if (view === undefined) {
      continue;
    }
    for (const index of state.tableIndexes.get(key) ?? []) {
      droppedIndexes.add(tableKey(relationIdentity(view.identity.schema, index.name)));
    }
    setIndexes(state, key, []);
  }
  gone.forEach((key) => {
    state.views.delete(key);
    state.unpopulated?.delete(key);
  });
  for (const [id, trigger] of state.triggers) {
    if (gone.has(tableKey(trigger.target))) {
      state.triggers.delete(id);
    }
  }
  removeFromTriggers(state, gone);
  dropRulesOn(state.rules, gone);
  dropPoliciesOn(state.policies, gone);
  dropStatisticsOn(state.statistics, gone);
  moveComments(state, (kind, owner, name) =>
    ((kind === "view" || kind === "viewColumn" || kind === "trigger") && gone.has(owner)) ||
    (kind === "index" && droppedIndexes.has(owner))
      ? undefined
      : slot(kind, owner, name),
  );
};

/** A foreign key with the table that declares it, as `referencing` lists them. */
export interface ForeignKeyOf {
  readonly constraint: Constraint;
  readonly item: NamedConstraint;
  readonly table: DatabaseTable;
}

/** Removes the foreign keys `found` from their tables, with their comments: the constraint only. */
const removeForeignKeys = (state: Structure, found: readonly ForeignKeyOf[]) => {
  const names = new Set(
    found.map(({ item, table }) => JSON.stringify([tableKey(table.identity), item.name])),
  );
  for (const { constraint, table } of found) {
    const key = tableKey(table.identity);
    const current = state.relations.get(key)!;
    state.relations.set(key, {
      ...current,
      columns: current.columns.map((column) => ({
        ...column,
        constraints: column.constraints.filter((item) => item !== constraint),
      })),
      constraints: current.constraints.filter((item) => item !== constraint),
    });
  }
  moveComments(state, (kind, owner, name) =>
    kind === "constraint" && names.has(JSON.stringify([owner, name]))
      ? undefined
      : slot(kind, owner, name),
  );
};

/** What goes with a sequence that its table or column drops: views reading it, defaults using it. */
export const releaseSequence = (state: Structure, key: string) => {
  removeViews(
    state,
    readersOf(state, key).map((view) => tableKey(view.identity)),
  );
  removeRules(state, ruleReadersOf(state, key));
  for (const { column, table } of defaultsUsing(state, key, () => false)) {
    const tableName = tableKey(table.identity);
    const current = state.relations.get(tableName)!;
    state.relations.set(tableName, {
      ...current,
      columns: current.columns.map((item) =>
        item.name === column
          ? {
              ...item,
              constraints: item.constraints.filter((one) => {
                const expression = properties(one)["expression"] as
                  | { readonly _tag?: string; readonly sequence?: TableIdentity }
                  | undefined;
                return !(
                  expression?._tag === "NextValue" && tableKey(expression.sequence!) === key
                );
              }),
            }
          : item,
      ),
    });
  }
};

/** Removes or moves the comment of every slot: `move` returns the new slot, or none to remove. */
export const moveComments = (
  state: Structure,
  move: (kind: string, owner: string, name: string | undefined) => readonly string[] | undefined,
  /** Where a schema rename moves the key of an object that an extension provides. */
  provided?: (key: string) => string,
) => {
  const entries = [...state.comments];
  state.comments.clear();
  for (const [slot, text] of entries) {
    // A security label or an access list follows its object.
    const attached = readAttachedSlot(slot);
    const parts = attached?.slot ?? (JSON.parse(slot) as readonly string[]);
    const [kind, owner, name] = parts as [string, string, string?];
    const next =
      kind === "provided"
        ? provided === undefined
          ? parts
          : [...parts.slice(0, 3), provided(parts[3]!), ...parts.slice(4)]
        : move(kind, owner, name);
    if (next !== undefined) {
      state.comments.set(
        attached === undefined ? JSON.stringify(next) : attached.on(JSON.stringify(next)),
        text,
      );
    }
  }
};

export const slot = (kind: string, owner: string, name: string | undefined): readonly string[] =>
  name === undefined ? [kind, owner] : [kind, owner, name];

/**
 * What holds the indexes of `key`: a table, or a materialized view (ADR 0061 Decision 5.2), whose
 * indexes live in the same maps and fold into its options when the schema is built.
 */
export const indexHolder = (state: Structure, key: string): { readonly identity: TableIdentity } =>
  state.relations.get(key) ?? state.views.get(key)!;

export const setIndexes = (state: Structure, table: string, next: readonly DatabaseIndex[]) => {
  const schema = indexHolder(state, table).identity.schema;
  for (const index of state.tableIndexes.get(table) ?? []) {
    state.indexes.delete(tableKey(relationIdentity(schema, index.name)));
  }
  for (const index of next) {
    state.indexes.set(tableKey(relationIdentity(schema, index.name)), { index, table });
  }
  if (next.length) {
    state.tableIndexes.set(table, [...next]);
  } else {
    state.tableIndexes.delete(table);
  }
};

/**
 * An index expression as `ON CONFLICT` compares it: every column is of the one table, and both
 * spellings of a cast are one.
 */
const compared = (node: unknown): unknown => {
  if (Array.isArray(node)) {
    return node.map(compared);
  }
  if (!isRecord(node)) {
    return node;
  }
  if (node["_tag"] === "ColumnReference") {
    return { _tag: "ColumnReference", column: node["column"] };
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, item]) => [
      key,
      key === "syntax" && node["_tag"] === "CastExpression" ? "CAST" : compared(item),
    ]),
  );
};

/** The classes of one operator family and input type as another of its names. */
const operatorClassAliases: Readonly<Record<string, string>> = {
  cidr_ops: "inet_ops",
  varchar_ops: "text_ops",
  varchar_pattern_ops: "text_pattern_ops",
};
const operatorClass = (name: string) => operatorClassAliases[name] ?? name;

interface KeyTerm {
  readonly collation?: string;
  readonly expression: Expression;
  readonly opclass?: string;
}

/**
 * Whether `element` of an `ON CONFLICT` target is the key `term`: the same column or expression,
 * and the term has the collation and operator class the element writes. The collation of an
 * expression term without `COLLATE` is not inferred, so any written one is accepted.
 */
const inferred = (
  table: DatabaseTable,
  element: IndexTerm,
  term: KeyTerm,
  declared: ClassScope,
): boolean => {
  const name = termColumn(term.expression);
  if (
    name !== termColumn(element.expression) ||
    (name === undefined &&
      !schemaValueEqual(
        compared(element.expression) as SchemaValue,
        compared(term.expression) as SchemaValue,
      ))
  ) {
    return false;
  }
  const column = table.columns.find((item) => item.name === name);
  const collation =
    term.collation ??
    (column === undefined
      ? undefined
      : ((column.constraints.find((item) => item.kind === collateKind)?.properties["collation"] as
          | string
          | undefined) ?? "default"));
  if (
    element.collation !== undefined &&
    collation !== undefined &&
    element.collation !== collation
  ) {
    return false;
  }
  if (element.opclass === undefined) {
    return true;
  }
  const written = operatorClass(element.opclass.name);
  return term.opclass === undefined
    ? isDefaultOperatorClass(
        "btree",
        written,
        column?.dataType as unknown as DataType | undefined,
        declared,
        element.opclass.schema,
      )
    : written === operatorClass(term.opclass);
};

/**
 * Why `ON CONFLICT` finds no arbiter on `table`, as PostgreSQL infers one from its declared keys and
 * unique indexes. A partial index matches any written predicate: whether it implies the index's own
 * is not decided.
 */
export const arbiterRefusal = (
  state: Structure,
  table: DatabaseTable,
  target: ConflictTarget,
): Refusal | undefined => {
  const key = tableKey(table.identity);
  const keys = namedConstraints(table).filter(
    (item) => item.kind === "PrimaryKey" || item.kind === "Unique",
  );
  if ("constraint" in target) {
    const name = target.constraint;
    if (keys.some((item) => item.name === name)) {
      return undefined;
    }
    return namedConstraints(table).some((item) => item.name === name) ||
      constraintTrigger(state, key, name) !== undefined
      ? refusal("IncompatibleChange", "constraint in ON CONFLICT clause has no associated index")
      : refusal(
          "UndeclaredConstraint",
          `constraint ${JSON.stringify(name)} for table ${JSON.stringify(table.identity.name)} does not exist`,
          { missing: missingConstraint(key, name) },
        );
  }
  const candidates: { readonly partial: boolean; readonly terms: readonly KeyTerm[] }[] = [
    ...keys.map((item) => ({
      partial: false,
      terms: ownColumns(item).map((column) => ({
        expression: { _tag: "ColumnReference" as const, column },
      })),
    })),
    ...(state.tableIndexes.get(key) ?? [])
      .filter((index) => index.unique)
      .map((index) => ({
        partial: index.where !== null,
        terms: index.terms as unknown as readonly KeyTerm[],
      })),
  ];
  const columnsIn = (terms: readonly { readonly expression: Expression }[]) => [
    ...new Set(terms.flatMap((term) => termColumn(term.expression) ?? [])),
  ];
  // `((t.a))` names the column `a`.
  const elements = target.terms.map((element) => ({
    ...element,
    expression: compared(element.expression) as Expression,
  }));
  const declared: ClassScope = { families: state.operatorFamilies };
  const found = candidates.some(
    ({ partial, terms }) =>
      (!partial || target.where !== undefined) &&
      sameSet(columnsIn(terms), columnsIn(elements)) &&
      elements.every((element) => terms.some((term) => inferred(table, element, term, declared))) &&
      terms.every(
        (term) =>
          termColumn(term.expression) !== undefined ||
          elements.some(({ expression }) => inferred(table, { expression }, term, declared)),
      ),
  );
  return found
    ? undefined
    : refusal(
        "IncompatibleChange",
        "there is no unique or exclusion constraint matching the ON CONFLICT specification",
      );
};

const viewWrites = {
  delete: { action: "delete from", enable: "deleting from", event: "DELETE" },
  insert: { action: "insert into", enable: "inserting into", event: "INSERT" },
  update: { action: "update", enable: "updating", event: "UPDATE" },
} as const;

/**
 * A write to a view that is not automatically updatable, in the words of PostgreSQL; `merge` for
 * an action of `MERGE`, which no rule enables.
 */
export const viewRefusal = (
  operation: keyof typeof viewWrites,
  view: string,
  detail: string,
  merge: boolean,
): Refusal => {
  const { action, enable, event } = viewWrites[operation];
  const hint = merge
    ? `the view using MERGE, provide an INSTEAD OF ${event} trigger.`
    : `the view, provide an INSTEAD OF ${event} trigger or an unconditional ON ${event} DO INSTEAD rule.`;
  return refusal(
    "IncompatibleChange",
    `cannot ${action} view ${JSON.stringify(view)}. ${detail} To enable ${enable} ${hint}`,
  );
};

/** A `MERGE` into an updatable view that has `INSTEAD OF` triggers for some of its actions. */
export const viewMergeRefusal = (view: string): Refusal =>
  refusal(
    "IncompatibleChange",
    `cannot merge into view ${JSON.stringify(view)}. MERGE is not supported for views with INSTEAD OF triggers for some actions but not all. To enable merging into the view, either provide a full set of INSTEAD OF triggers or drop the existing INSTEAD OF triggers.`,
  );

/** A write to a view column that is not a column of its base relation. */
export const viewColumnRefusal = (
  operation: keyof typeof viewWrites | "merge",
  view: string,
  column: string,
  detail: string,
): Refusal => {
  const action = { delete: "update", insert: "insert into", merge: "merge into", update: "update" };
  return refusal(
    "IncompatibleChange",
    `cannot ${action[operation]} column ${JSON.stringify(column)} of view ${JSON.stringify(view)}. ${detail}`,
    { column },
  );
};

/**
 * What a `TRUNCATE` of `listed` empties (ADR 0054 Decision 5.4, amended by ADR 0056 Decision 4.4):
 * each listed table once, with its inheritance descendants and partitions unless it is `only`, then with `CASCADE`
 * the tables that reference one of them, recursively. Without it, such a table refuses the
 * statement on the table it references, in the words of PostgreSQL.
 */
export const truncatedTables = (
  state: Structure,
  listed: readonly { readonly identity: TableIdentity; readonly only?: boolean }[],
  cascade: boolean,
):
  | { readonly tables: readonly TableIdentity[] }
  | { readonly identity: TableIdentity; readonly refusal: Refusal } => {
  const truncated = new Map<string, TableIdentity>();
  for (const { identity, only } of listed) {
    if (only === true && isPartitioned(state.relations.get(tableKey(identity)))) {
      return {
        identity,
        refusal: refusal(
          "IncompatibleChange",
          "cannot truncate only a partitioned table. Do not specify the ONLY keyword, or use TRUNCATE ONLY on the partitions directly.",
        ),
      };
    }
    truncated.set(tableKey(identity), identity);
    for (const key of only === true
      ? []
      : treeDescendantKeys(state.relations, tableKey(identity))) {
      truncated.set(key, state.relations.get(key)!.identity);
    }
  }
  const children = [...state.relations.values(), ...state.externalTables];
  // The map grows while it is read, which follows the references recursively.
  for (const [key, identity] of truncated) {
    for (const child of children) {
      const childKey = tableKey(child.identity);
      if (
        truncated.has(childKey) ||
        !foreignKeyReferences(child).some((item) => tableKey(item.target) === key)
      ) {
        continue;
      }
      if (!cascade) {
        const name = JSON.stringify(child.identity.name);
        return {
          identity,
          refusal: refusal(
            "DependentObject",
            `cannot truncate a table referenced in a foreign key constraint. Table ${name} references ${JSON.stringify(identity.name)}. Truncate table ${name} at the same time, or use TRUNCATE ... CASCADE.`,
          ),
        };
      }
      truncated.set(childKey, child.identity);
    }
  }
  return { tables: [...truncated.values()] };
};

/**
 * `DROP TABLE` of every key of `keys`, which are tables: all or none. Foreign keys among them do
 * not hold them back. With `cascade`, the views that read them (and their readers), the foreign
 * keys of other tables that reference them and the defaults that use their owned sequences go too
 * (ADR 0056 Decision 9.1); without it, each of these refuses.
 */
export const dropTables = (
  state: Structure,
  listed: readonly string[],
  cascade = false,
): Refusal | undefined => {
  // An inheritance child needs its parent to go with it (ADR 0056 Decision 4.5): without `CASCADE`
  // each child must be listed; with it every descendant goes, with its own dependents.
  // A partitioned table takes its partitions with it, without CASCADE (ADR 0056 Decision 9.2).
  const withPartitions = (keys: readonly string[]) => [
    ...new Set([...keys, ...keys.flatMap((key) => partitionKeys(state.relations, key))]),
  ];
  const named = new Set(withPartitions(listed));
  for (const key of listed) {
    const child = childKeys(state.relations, key).find((item) => !named.has(item));
    if (child !== undefined && !cascade) {
      return refusal(
        "DependentObject",
        `${tableWord(state.relations.get(child))} ${label(state.relations.get(child)!.identity)} depends on ${tableWord(state.relations.get(key))} ${label(state.relations.get(key)!.identity)}`,
      );
    }
  }
  const keys = withPartitions(
    cascade
      ? [...new Set([...listed, ...listed.flatMap((key) => descendantKeys(state.relations, key))])]
      : listed,
  );
  const dropped = new Set(keys);
  const owned: string[] = [];
  const readers: string[] = [];
  const ruleReaders: DatabaseRule[] = [];
  const bodyReaders = new Map<string, string>();
  const foreignKeys: ForeignKeyOf[] = [];
  for (const key of keys) {
    const table = state.relations.get(key)!;
    const depends = (what: string) =>
      refusal("DependentObject", `${what} depends on ${tableWord(table)} ${label(table.identity)}`);
    const views = readersOf(state, key);
    if (views.length && !cascade) {
      return depends(`view ${label(views[0]!.identity)}`);
    }
    readers.push(...views.map((view) => tableKey(view.identity)));
    // A rule on a table that goes too goes with it, whatever it reads.
    const ruled = ruleReadersOf(state, key, dropped);
    if (ruled.length && !cascade) {
      return depends(ruleLabel(state, ruled[0]!));
    }
    ruleReaders.push(...ruled);
    const bodies = bodyReadersOf(state, key);
    if (bodies.size && !cascade) {
      return depends(`function ${[...bodies.values()][0]}`);
    }
    bodies.forEach((written, name) => bodyReaders.set(name, written));
    const foreign = referencing(state, key).filter(
      (item) => !dropped.has(tableKey(item.table.identity)),
    );
    if (foreign.length && !cascade) {
      return depends(
        `constraint ${foreign[0]!.item.name} of table ${label(foreign[0]!.table.identity)}`,
      );
    }
    // A constraint per referenced partition takes the key it comes from and its clones with it.
    for (const item of foreign) {
      const own = foreignKeysOf(item.table).find((entry) => entry.constraint === item.constraint);
      if (own !== undefined && isForeignKeyClone(item.constraint)) {
        for (const member of cloneFamily(state, item.table, own)) {
          const entry = namedConstraints(member.table).find(
            (candidate) => candidate.constraint === member.entry.constraint,
          );
          if (
            entry !== undefined &&
            !foreign.some((have) => have.constraint === member.entry.constraint)
          ) {
            foreign.push({ constraint: member.entry.constraint, item: entry, table: member.table });
          }
        }
      }
    }
    foreignKeys.push(...foreign);
    for (const [sequenceKey, sequence] of state.sequences) {
      if (sequence.owner !== undefined && tableKey(sequence.owner.table) === key) {
        const user = cascade
          ? undefined
          : sequenceUser(state, sequenceKey, (item) => dropped.has(item));
        if (user !== undefined) {
          return refusal(
            "DependentObject",
            `${user} depends on sequence ${label(sequence.identity)}, which table ${label(table.identity)} owns`,
          );
        }
        owned.push(sequenceKey);
      }
    }
  }
  if (cascade) {
    removeViews(state, readers);
    removeRules(state, ruleReaders);
    if (bodyReaders.size) {
      const refused = dropFunctions(state, bodyReaders);
      if (refused !== undefined) {
        return refused;
      }
    }
    removeForeignKeys(state, foreignKeys);
    owned.forEach((key) => releaseSequence(state, key));
  }
  const gone = new Set(owned);
  for (const key of dropped) {
    for (const index of state.tableIndexes.get(key) ?? []) {
      gone.add(tableKey(relationIdentity(state.relations.get(key)!.identity.schema, index.name)));
    }
    setIndexes(state, key, []);
    state.relations.delete(key);
    for (const [identity, trigger] of state.triggers) {
      if (tableKey(trigger.target) === key) {
        state.triggers.delete(identity);
      }
    }
  }
  removeFromTriggers(state, dropped);
  dropRulesOn(state.rules, new Set(dropped));
  dropPoliciesOn(state.policies, new Set(dropped));
  dropStatisticsOn(state.statistics, new Set(dropped));
  dropPublicationMembers(state.publications, (identity) => dropped.has(tableKey(identity)));
  dropPublicationMembers(state.externalPublicationMembers, (identity) =>
    dropped.has(tableKey(identity)),
  );
  for (const key of owned) {
    state.sequences.delete(key);
  }
  moveComments(state, (kind, owner, name) =>
    ((kind === "table" || kind === "column" || kind === "constraint" || kind === "trigger") &&
      dropped.has(owner)) ||
    ((kind === "index" || kind === "sequence") && gone.has(owner))
      ? undefined
      : slot(kind, owner, name),
  );
  return undefined;
};

/**
 * Why `identity` is not the `wanted` object that a `DROP` names: another relation has the name, or
 * nothing does.
 */
const notDroppable = (
  state: Structure,
  identity: TableIdentity,
  wanted: string,
  code: string,
): Refusal => {
  const holder = holderOfName(state, identity);
  if (isForeignTable(state.relations.get(tableKey(identity)))) {
    // `DropErrorMsgWrongType`: the hint names the command that drops a foreign table.
    return refusal(
      "WrongObjectKind",
      `"${identity.name}" is not ${wanted === "index" ? "an" : "a"} ${wanted}. Use DROP FOREIGN TABLE to remove a foreign table.`,
    );
  }
  return holder === undefined
    ? refusal(code, `${wanted} ${label(identity)} is not declared by an earlier statement`, {
        missing: tableKey(identity),
      })
    : refusal(
        "WrongObjectKind",
        `${label(identity)} is ${holder}, not ${wanted === "index" ? "an" : "a"} ${wanted}`,
      );
};

/**
 * `DROP SEQUENCE`: all or none. `ifExists` skips a name nothing has, not a name another relation
 * has. A default or view that uses a dropped sequence refuses the drop, or with `cascade` goes with
 * it (`releaseSequence`).
 */
export const dropSequences = (
  state: Structure,
  identities: readonly TableIdentity[],
  ifExists = false,
  cascade = false,
): Refusal | undefined => {
  const found: string[] = [];
  for (const identity of identities) {
    const key = tableKey(identity);
    if (!state.sequences.has(key)) {
      if (
        ifExists &&
        holderOfName(state, identity) === undefined &&
        identitySequenceOf(state.relations.values(), key) === undefined
      ) {
        continue;
      }
      return notDroppable(state, identity, "sequence", "UndeclaredSequence");
    }
    const user = cascade ? undefined : sequenceUser(state, key, () => false);
    if (user !== undefined) {
      return refusal("DependentObject", `${user} depends on sequence ${label(identity)}`);
    }
    found.push(key);
  }
  const dropped = new Set(found);
  if (cascade) {
    dropped.forEach((key) => releaseSequence(state, key));
  }
  dropped.forEach((key) => state.sequences.delete(key));
  moveComments(state, (kind, owner, name) =>
    (kind === "sequence" || kind === "sequenceColumn") && dropped.has(owner)
      ? undefined
      : slot(kind, owner, name),
  );
  return undefined;
};

/** `ALTER SEQUENCE … RENAME TO`, which `nextval` defaults, views and comments follow. */
export const renameSequence = (
  state: Structure,
  key: string,
  name: string,
): Refusal | undefined => {
  const sequence = state.sequences.get(key)!;
  const identity = { ...sequence.identity, name };
  if (nameTooLong(name)) {
    return refusal(
      "NameTooLong",
      `name ${JSON.stringify(name)} is longer than ${maxNameBytes} bytes`,
    );
  }
  const holder = holderOfName(state, identity);
  if (holder !== undefined) {
    return refusal("RelationNameCollision", `the name is taken by ${holder}`);
  }
  return relocateSequence(state, key, identity, { relation: key, table: name });
};

/** The sequence `key` under `identity`, which `nextval` defaults, views and comments follow. */
export const relocateSequence = (
  state: Structure,
  key: string,
  identity: DatabaseSequence["identity"],
  change: RelationChange,
): Refusal | undefined => {
  const sequence = state.sequences.get(key)!;
  const read = columnsOf(state);
  const views = [...state.views].map(([viewKey, view]) => ({
    result: rewriteRelation(view.query, change, read),
    view,
    viewKey,
  }));
  const blocked = views.find(({ result }) => result.unsupported !== undefined);
  if (blocked !== undefined) {
    return refusal(
      "IncompatibleChange",
      `view ${label(blocked.view.identity)} has ${blocked.result.unsupported}, which a rename cannot rewrite yet`,
    );
  }
  const rules = carryRules(state, change, read);
  if (rules.refusal !== undefined) {
    return rules.refusal;
  }
  const next = tableKey(identity);
  const renamed = (item: Constraint): Constraint => {
    const expression = properties(item)["expression"] as
      | { readonly _tag?: string; readonly sequence?: TableIdentity }
      | undefined;
    return expression?._tag === "NextValue" && tableKey(expression.sequence!) === key
      ? ({
          ...item,
          properties: { ...item.properties, expression: { ...expression, sequence: identity } },
        } as unknown as Constraint)
      : item;
  };
  for (const [tableName, table] of state.relations) {
    state.relations.set(tableName, mapConstraints(table, renamed));
  }
  for (const { result, view, viewKey } of views) {
    if (result.node !== view.query) {
      state.views.set(viewKey, { ...view, query: result.node });
    }
  }
  rules.commit();
  state.sequences.delete(key);
  state.sequences.set(next, { ...sequence, identity, name: identity.name });
  moveComments(state, (kind, owner, item) =>
    slot(
      kind,
      (kind === "sequence" || kind === "sequenceColumn") && owner === key ? next : owner,
      item,
    ),
  );
  return undefined;
};

/** Writes or removes the sequence name that the identity of column `column` records. */
const recordSequenceName = (
  state: Structure,
  key: string,
  column: string,
  name: string | undefined,
) => {
  const table = state.relations.get(key)!;
  state.relations.set(key, {
    ...table,
    columns: table.columns.map((item) =>
      item.name === column
        ? {
            ...item,
            constraints: item.constraints.map((constraint) => {
              if (constraint.kind !== "Identity") {
                return constraint;
              }
              const { [sequenceNameProperty]: _record, ...rest } = constraint.properties;
              return {
                ...constraint,
                properties: name === undefined ? rest : { ...rest, [sequenceNameProperty]: name },
              };
            }),
          }
        : item,
    ),
  });
};

/**
 * `ALTER SEQUENCE … RENAME TO` of an identity column's sequence (ADR 0056 Decision 2.9). The name
 * is recorded on the identity, so it follows the column; it is not recorded when it is the derived
 * name.
 */
export const renameIdentitySequence = (
  state: Structure,
  { column, table }: { readonly column: string; readonly table: TableIdentity },
  name: string,
): Refusal | undefined => {
  const identity = { ...table, name };
  if (nameTooLong(name)) {
    return refusal(
      "NameTooLong",
      `name ${JSON.stringify(name)} is longer than ${maxNameBytes} bytes`,
    );
  }
  const holder =
    holderOfName(state, identity) ??
    (identitySequenceOf(state.relations.values(), tableKey(identity)) && "an identity sequence");
  if (holder !== undefined) {
    return refusal("RelationNameCollision", `the name is taken by ${holder}`);
  }
  recordSequenceName(
    state,
    tableKey(table),
    column,
    name === identitySequenceName(table.name, column) ? undefined : name,
  );
  return undefined;
};

/**
 * The identity `constraint` of column `column` of `table` as the model holds it: without a
 * sequence name that is derived, and without a sequence persistence that is the table's own
 * (`unlogged`: the table's persistence when the identity is created, ADR 0056 Decision 2.9).
 */
export const identityInTable = (
  constraint: Constraint,
  table: string,
  column: string,
  unlogged: boolean,
): Constraint => {
  if (constraint.kind !== "Identity") {
    return constraint;
  }
  const {
    [sequenceNameProperty]: name,
    [sequencePersistenceProperty]: persistence,
    ...rest
  } = constraint.properties;
  return {
    ...constraint,
    properties: {
      ...rest,
      ...(name === undefined || name === identitySequenceName(table, column)
        ? {}
        : { [sequenceNameProperty]: name }),
      ...(persistence === undefined || persistence === (unlogged ? "unlogged" : "logged")
        ? {}
        : { [sequencePersistenceProperty]: persistence }),
    },
  };
};

/**
 * The table after `ALTER TABLE … SET LOGGED | UNLOGGED` that changes its persistence to
 * `unlogged`: every sequence the table owns takes it, so the identities lose their own. The
 * identities of `created` columns (`ADD COLUMN` in the same statement, whose sequence PostgreSQL
 * links after the change) keep the persistence the table had, checked natively.
 */
export const identitiesAfterPersistence = (
  table: DatabaseTable,
  created: ReadonlySet<string>,
  unlogged: boolean,
): DatabaseTable => ({
  ...table,
  columns: table.columns.map((column) => ({
    ...column,
    constraints: column.constraints.map((item) => {
      if (item.kind !== "Identity") {
        return item;
      }
      const { [sequencePersistenceProperty]: own, ...rest } = item.properties;
      const kept = created.has(column.name)
        ? (own ?? (unlogged ? "logged" : "unlogged"))
        : undefined;
      return {
        ...item,
        properties:
          kept === undefined || kept === (unlogged ? "unlogged" : "logged")
            ? rest
            : { ...rest, [sequencePersistenceProperty]: kept },
      };
    }),
  })),
});

/** The `definition` of a standalone sequence with its persistence set (ADR 0056 Decision 2.9). */
const withSequencePersistence = (
  definition: DatabaseSequence["definition"],
  unlogged: boolean,
): DatabaseSequence["definition"] => {
  const { unlogged: _own, ...rest } = definition as { unlogged?: unknown };
  return (unlogged ? { ...rest, unlogged: true } : rest) as DatabaseSequence["definition"];
};

/**
 * `ALTER SEQUENCE … SET LOGGED | UNLOGGED` of the model's sequence `key`, or of an identity's
 * sequence (which holds its persistence on the identity, absent when it is the table's own).
 * `undefined` when `key` is neither.
 */
export const setSequencePersistence = (
  state: Structure,
  key: string,
  unlogged: boolean,
): true | undefined => {
  const sequence = state.sequences.get(key);
  if (sequence !== undefined) {
    state.sequences.set(key, {
      ...sequence,
      definition: withSequencePersistence(sequence.definition, unlogged),
    });
    return true;
  }
  const owner = identitySequenceOf(state.relations.values(), key);
  const tableKeyOf = owner === undefined ? undefined : tableKey(owner.table);
  const table = tableKeyOf === undefined ? undefined : state.relations.get(tableKeyOf);
  if (owner === undefined || tableKeyOf === undefined || table === undefined) {
    return undefined;
  }
  const own = (table.options?.[unloggedOption] === true) === unlogged;
  state.relations.set(tableKeyOf, {
    ...table,
    columns: table.columns.map((column) =>
      column.name !== owner.column
        ? column
        : {
            ...column,
            constraints: column.constraints.map((item) => {
              if (item.kind !== "Identity") {
                return item;
              }
              const { [sequencePersistenceProperty]: _kept, ...rest } = item.properties;
              return {
                ...item,
                properties: own
                  ? rest
                  : { ...rest, [sequencePersistenceProperty]: unlogged ? "unlogged" : "logged" },
              };
            }),
          },
    ),
  });
  return true;
};

/**
 * The standalone sequences that `table` owns after `ALTER TABLE … SET LOGGED | UNLOGGED` changed
 * its persistence to `unlogged`; those of the `skipped` columns keep theirs (ADR 0056 Decision 2.9).
 */
export const ownedSequencesAfterPersistence = (
  sequences: ReadonlyMap<string, DatabaseSequence>,
  table: string,
  unlogged: boolean,
  skipped: ReadonlySet<string>,
): ReadonlyMap<string, DatabaseSequence> =>
  new Map(
    [...sequences].map(([key, sequence]) => [
      key,
      sequence.owner !== undefined &&
      tableKey(sequence.owner.table) === table &&
      !skipped.has(sequence.owner.column)
        ? { ...sequence, definition: withSequencePersistence(sequence.definition, unlogged) }
        : sequence,
    ]),
  );

/**
 * `ALTER SEQUENCE … SET SCHEMA` of the model's sequence `key`. PostgreSQL's `AlterTableNamespace`
 * refuses a sequence a column owns (a serial column's, an `OWNED BY` one or an identity's); an
 * unowned one moves with the checks of `ALTER TABLE … SET SCHEMA`, and its `nextval` defaults,
 * views and comments follow.
 */
export const moveSequence = (
  state: Structure,
  key: string,
  schema: string,
): Refusal | undefined => {
  const sequence = state.sequences.get(key);
  if (
    identitySequenceOf(state.relations.values(), key) !== undefined ||
    sequence?.owner !== undefined
  ) {
    return refusal("SequenceOwnerSchema", "cannot move an owned sequence into another schema");
  }
  if (sequence === undefined || sequence.identity.schema === schema) {
    return undefined;
  }
  const identity = { ...sequence.identity, schema };
  if (
    holderOfName(state, identity) !== undefined ||
    identitySequences(state.relations.values()).some(
      (item) => item.name === sequence.name && item.table.schema === schema,
    )
  ) {
    return refusal(
      "RelationNameCollision",
      `relation "${sequence.name}" already exists in schema "${schema}"`,
    );
  }
  return relocateSequence(state, key, identity, { relation: key, schema });
};

/**
 * The refusal when the sequence name that identity column `columns` of `table` write is a
 * relation already: `state` holds the table as it is before the change (ADR 0056 Decision 2.9).
 */
export const identityNameProblem = (
  state: Structure,
  table: DatabaseTable,
  columns: readonly string[],
): Refusal | undefined => {
  const sequences = identitySequences([table]);
  for (const { column, name } of sequences) {
    if (!columns.includes(column)) {
      continue;
    }
    const written = table.columns
      .find((item) => item.name === column)
      ?.constraints.find((item) => item.kind === "Identity")?.properties[sequenceNameProperty];
    if (written === undefined) {
      continue;
    }
    const taken =
      name === table.name ||
      sequences.some((item) => item.explicit && item.column !== column && item.name === name) ||
      identitySequenceOf(state.relations.values(), tableKey({ ...table.identity, name })) !==
        undefined ||
      tableConstraintNames(table).some(
        (item) => !item.derived && item.name === name && hasOwnIndex(item.kind),
      ) ||
      holderOfName(state, { ...table.identity, name }) !== undefined ||
      state.enums.has(tableKey({ ...table.identity, name }));
    if (taken) {
      return refusal("RelationNameCollision", `relation "${name}" already exists`, { column });
    }
  }
  return undefined;
};

/** What depends on a function, as messages write it. */
const dependentLabel = (dependent: FunctionDependent): string => {
  const of = label(dependent.identity);
  switch (dependent.kind) {
    case "event trigger":
      return `event trigger ${dependent.eventTrigger}`;
    case "cast":
      return dependent.identity.name;
    case "foreign-data wrapper":
      return `foreign-data wrapper ${dependent.foreignData}`;
    case "conversion":
      return `conversion ${dependent.identity.schema === "public" ? "" : `${dependent.identity.schema}.`}${dependent.identity.name}`;
    case "text search parser":
    case "text search template":
      return `${dependent.kind} ${dependent.identity.schema === "public" ? "" : `${dependent.identity.schema}.`}${dependent.identity.name}`;
    case "operator":
      return `operator ${dependent.identity.name}`;
    case "operator class":
      return `operator class ${dependent.identity.schema === "public" ? "" : `${dependent.identity.schema}.`}${dependent.identity.name} for access method ${dependent.method}`;
    case "partition key":
      return `the partition key of table ${of}`;
    case "transform":
      return dependent.identity.name;
    case "policy":
      return `policy ${dependent.policy} on table ${of}`;
    case "rule":
      return `rule ${dependent.rule} on ${dependent.on} ${of}`;
    case "statistics":
      return `statistics object ${of}`;
    case "trigger":
      return `trigger ${dependent.trigger} on ${of}`;
    case "column default":
      return `the default of column ${dependent.column} of table ${of}`;
    case "generated column":
      return `generated column ${dependent.column} of table ${of}`;
    case "check constraint":
      return `${dependent.constraint === undefined ? "a check constraint" : `check constraint ${dependent.constraint}`} of table ${of}`;
    case "index":
      return `index ${dependent.index} of table ${of}`;
    case "domain constraint":
      return `check constraint ${dependent.constraint} of domain ${of}`;
    case "domain default":
      return `the default of domain ${of}`;
    case "function argument default":
      return `an argument default of function ${of}`;
    case "aggregate support":
      return `aggregate ${of}`;
    case "function body":
    case "function support":
      return `function ${of}`;
    default:
      return `${dependent.kind} ${of}`;
  }
};

/**
 * Removes the constraints of the table `key` of one `kind` whose expression calls a function of
 * `targets`, with the comments of the named ones.
 */
const removeCalling = (
  state: Structure,
  key: string,
  kind: "Check" | "Default",
  targets: ReadonlySet<string>,
  reaches: Reaches,
) => {
  const table = state.relations.get(key);
  if (table === undefined) {
    return;
  }
  const calls = (item: Constraint) =>
    item.kind === kind &&
    [...reaches(properties(item)["expression"])].some((one) => targets.has(one));
  const names = new Set(
    table.constraints
      .filter(calls)
      .flatMap((item) =>
        typeof properties(item)["name"] === "string" ? [properties(item)["name"]] : [],
      ),
  );
  state.relations.set(key, {
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.filter((item) => !calls(item)),
    })),
    constraints: table.constraints.filter((item) => !calls(item)),
  });
  moveComments(state, (item, owner, name) =>
    item === "constraint" && owner === key && names.has(name) ? undefined : slot(item, owner, name),
  );
};

/**
 * Drops the text search object `key` and what depends on it, as `CASCADE` does: a template takes its
 * dictionaries, a parser or a dictionary the configurations that name it.
 */
export const removeTextSearch = (state: Structure, key: string): Refusal | undefined => {
  const found = state.textSearch?.get(key);
  if (found === undefined) {
    return undefined;
  }
  state.textSearch!.delete(key);
  for (const item of textSearchUsers(state.textSearch!.values(), found)) {
    removeTextSearch(state, textSearchKey(item));
  }
  return undefined;
};

/**
 * Drops the foreign data wrapper `name` and what depends on it, as `CASCADE` does: its servers. The
 * user mappings of a server and the foreign tables on it (PGC-07) go through `removeServer`.
 */
export const removeWrapper = (state: Structure, name: string): Refusal | undefined => {
  const foreignData = state.foreignData;
  if (foreignData === undefined) {
    return undefined;
  }
  foreignData.delete(wrapperId(name));
  for (const server of wrapperServers(foreignData.values(), name)) {
    removeServer(state, server.name);
  }
  return undefined;
};

/** The foreign tables on the server `name`, by key. */
export const serverTableKeys = (state: Structure, name: string): readonly string[] =>
  [...state.relations].filter(([, table]) => serverOf(table) === name).map(([key]) => key);

/** Drops the server `name`, its user mappings and its foreign tables, with what depends on them. */
export const removeServer = (state: Structure, name: string): Refusal | undefined => {
  const foreignData = state.foreignData;
  if (foreignData === undefined) {
    return undefined;
  }
  const tables = serverTableKeys(state, name);
  const dropped = tables.length === 0 ? undefined : dropTables(state, tables, true);
  if (dropped !== undefined) {
    return dropped;
  }
  for (const mapping of serverMappings(foreignData.values(), name)) {
    foreignData.delete(userMappingId(mapping.role, name));
  }
  foreignData.delete(serverId(name));
  return undefined;
};

/** Whether the table `key` has a unique index or a key, which a foreign partition cannot have. */
const hasUniqueIndex = (state: Structure, key: string): boolean =>
  (state.tableIndexes.get(key) ?? []).some((item) => item.unique) ||
  namedConstraints(state.relations.get(key)!).some(
    (item) => item.constraint !== undefined && hasOwnIndex(item.kind),
  );

/** What PostgreSQL refuses of a parent with foreign keys when a foreign table is its partition. */
const foreignKeyPartitionRefusal = (parent: DatabaseTable): Refusal | undefined =>
  foreignKeyReferences(parent).length > 0
    ? refusal("WrongObjectKind", "foreign key constraints are not supported on foreign tables")
    : undefined;

/**
 * What PostgreSQL refuses when a foreign table becomes a partition of `parentKey` by
 * `CREATE FOREIGN TABLE … PARTITION OF` (`DefineRelation`, `CloneForeignKeyConstraints`, 18.7):
 * unique indexes and foreign keys of the parent.
 */
export const foreignPartitionRefusal = (
  state: Structure,
  parentKey: string,
): Refusal | undefined => {
  const parent = state.relations.get(parentKey)!;
  const name = JSON.stringify(parent.name);
  if (hasUniqueIndex(state, parentKey)) {
    return refusal(
      "WrongObjectKind",
      `cannot create foreign partition of partitioned table ${name}. Table ${name} contains indexes that are unique.`,
    );
  }
  return foreignKeyPartitionRefusal(parent);
};

/**
 * What PostgreSQL refuses when `ALTER TABLE … ATTACH PARTITION` takes a foreign table
 * (`AttachPartitionEnsureIndexes`, 18.7): unique indexes and keys of the parent, which the
 * foreign partition cannot have. Checked after the bound, before the triggers are cloned.
 */
export const foreignAttachIndexRefusal = (
  state: Structure,
  parentKey: string,
  partitionName: string,
): Refusal | undefined => {
  if (!hasUniqueIndex(state, parentKey)) {
    return undefined;
  }
  const parent = JSON.stringify(state.relations.get(parentKey)!.name);
  return refusal(
    "WrongObjectKind",
    `cannot attach foreign table ${JSON.stringify(partitionName)} as partition of partitioned table ${parent}. Partitioned table ${parent} contains unique indexes.`,
  );
};

/**
 * What PostgreSQL refuses when `ALTER TABLE … ATTACH PARTITION` takes a foreign table and the
 * parent has foreign keys (`CloneForeignKeyConstraints`, 18.7). Checked before the indexes of the
 * parent are inherited.
 */
export const foreignAttachKeyRefusal = (state: Structure, parentKey: string): Refusal | undefined =>
  foreignKeyPartitionRefusal(state.relations.get(parentKey)!);

/**
 * What PostgreSQL refuses of a unique index or key on the partitioned table `ownerKey` when a
 * partition below it is foreign (`DefineIndex`, 18.7).
 */
export const uniqueOnForeignPartitionRefusal = (
  state: Structure,
  ownerKey: string,
): Refusal | undefined => {
  for (const key of [ownerKey, ...partitionKeys(state.relations, ownerKey)]) {
    const holder = state.relations.get(key);
    if (
      holder !== undefined &&
      partitionKeys(state.relations, key).some((item) =>
        isForeignTable(state.relations.get(item)),
      ) &&
      partitionChildren(state.relations, key).some((item) =>
        isForeignTable(state.relations.get(item)),
      )
    ) {
      const name = JSON.stringify(holder.name);
      return refusal(
        "WrongObjectKind",
        `cannot create unique index on partitioned table ${name}. Table ${name} contains partitions that are foreign tables.`,
      );
    }
  }
  return undefined;
};

/** The keys of the dropped objects (functions or operators) that an expression reaches. */
type Reaches = (node: unknown) => ReadonlySet<string>;

/**
 * What `DROP FUNCTION | OPERATOR … CASCADE` drops of one dependent outside the dropped objects:
 * `targets` are the keys dropped and `reaches` finds them in an expression.
 */
const removeCaller = (
  state: Structure,
  caller: FunctionDependent,
  targets: ReadonlySet<string>,
  reaches: Reaches,
): Refusal | undefined => {
  const key = tableKey(caller.identity);
  switch (caller.kind) {
    case "view":
    case "materialized view":
      removeViews(state, [key]);
      return undefined;
    case "event trigger":
      state.eventTriggers?.delete(caller.eventTrigger!);
      return undefined;
    case "cast":
      state.casts?.delete(caller.cast!);
      return undefined;
    case "conversion":
      state.conversions?.delete(caller.conversion!);
      return undefined;
    case "foreign-data wrapper":
      return removeWrapper(state, caller.foreignData!);
    case "text search parser":
    case "text search template":
      return removeTextSearch(state, caller.textSearch!);
    case "operator":
      // The operator goes, and what uses it.
      return state.operators === undefined
        ? undefined
        : dropOperators(
            state,
            new Map([[caller.operator!, describedOperator(state.operators.get(caller.operator!))]]),
            true,
          );
    case "operator class": {
      // The class goes with its members; the members of the family alone stay.
      return removeClassWithUses(state, caller.family!, caller.identity);
    }
    case "transform": {
      // The routines that use the transform go with it.
      const found = state.transforms?.get(caller.transform!);
      state.transforms?.delete(caller.transform!);
      const users = found === undefined ? [] : transformUsers(state.functions.values(), found);
      return users.length === 0
        ? undefined
        : dropFunctions(
            state,
            new Map(users.map((fn) => [functionKey(fn), functionLabel(fn)])),
            true,
          );
    }
    case "policy":
      state.policies?.delete(policyKey({ name: caller.policy!, target: caller.identity }));
      return undefined;
    case "rule":
      state.rules?.delete(ruleKey({ name: caller.rule!, target: caller.identity }));
      return undefined;
    case "statistics":
      state.statistics?.delete(statisticsKey(caller));
      return undefined;
    case "trigger":
      state.triggers.delete(JSON.stringify([key, caller.trigger]));
      moveComments(state, (kind, owner, name) =>
        kind === "trigger" && owner === key && name === caller.trigger
          ? undefined
          : slot(kind, owner, name),
      );
      return undefined;
    case "column default":
      removeCalling(state, key, "Default", targets, reaches);
      return undefined;
    case "check constraint":
      removeCalling(state, key, "Check", targets, reaches);
      return undefined;
    case "generated column":
      return state.relations.has(key)
        ? dropColumn(state, key, caller.column!, true, true)
        : undefined;
    case "index":
      return dropIndexes(
        state,
        [relationIdentity(caller.identity.schema, caller.index!)],
        true,
        true,
      );
    default:
      return refusal("DependentObject", `${dependentLabel(caller)} depends on a dropped object`);
  }
};

/** The structure as the model the dependents are found in. */
const modelOf = (state: Structure & { readonly functions: Map<string, DatabaseFunction> }) => ({
  accessMethods: [...(state.accessMethods?.values() ?? [])],
  casts: [...(state.casts?.values() ?? [])],
  conversions: [...(state.conversions?.values() ?? [])],
  domains: [...(state.domains?.values() ?? [])],
  eventTriggers: [...(state.eventTriggers?.values() ?? [])],
  foreignData: [...(state.foreignData?.values() ?? [])],
  functions: [...state.functions.values()],
  namespaces: [],
  operatorFamilies: [...(state.operatorFamilies?.values() ?? [])],
  operators: [...(state.operators?.values() ?? [])],
  policies: [...(state.policies?.values() ?? [])],
  rules: [...(state.rules?.values() ?? [])],
  statistics: [...(state.statistics?.values() ?? [])],
  tables: [...state.relations].map(([key, table]) => ({
    ...table,
    indexes: state.tableIndexes.get(key) ?? [],
  })),
  textSearch: [...(state.textSearch?.values() ?? [])],
  transforms: [...(state.transforms?.values() ?? [])],
  triggers: [...state.triggers.values()],
  views: [...state.views.values()],
});

/** The operator as PostgreSQL's messages write it: `name(left,right)`. */
export const describedOperator = (operator: DatabaseOperator | undefined): string =>
  operator === undefined
    ? ""
    : operatorDescription(
        `${operator.identity.schema === "public" ? "" : `${operator.identity.schema}.`}${operator.identity.name}`,
        operatorOperands(operator),
      );

/**
 * `DROP OPERATOR` of the operators `wanted`, by key and description: all or none. Without
 * `cascade` any use refuses it (PostgreSQL's `cannot drop operator … because other objects depend
 * on it`). With it, the views, defaults, constraints, indexes and the like that use the operator go
 * too, and the routines whose body does. A domain's constraint or default, and the partition key
 * of a table, stay unmodelled and refuse.
 */
export const dropOperators = (
  state: Structure & { readonly functions: Map<string, DatabaseFunction> },
  wanted: ReadonlyMap<string, string>,
  cascade: boolean,
): Refusal | undefined => {
  const operators = state.operators;
  if (operators === undefined) {
    return undefined;
  }
  const dependents = operatorDependents(modelOf(state));
  const found = (key: string) => dependents.get(key) ?? [];
  for (const [key, written] of wanted) {
    const first = found(key).find(
      (item) =>
        !cascade ||
        item.kind === "domain constraint" ||
        item.kind === "domain default" ||
        item.kind === "partition key",
    );
    if (first !== undefined) {
      return refusal(
        "DependentObject",
        `cannot drop operator ${written} because other objects depend on it (${dependentLabel(first)} depends on operator ${written}${cascade ? ", and CASCADE does not drop it in this model" : ""})`,
      );
    }
  }
  const keys = new Set(wanted.keys());
  const reaches: Reaches = (node) =>
    new Set([...calledOperatorKeys(node, [...operators.values()])].filter((key) => keys.has(key)));
  const routines = new Map<string, string>();
  for (const key of keys) {
    for (const item of found(key)) {
      if (item.function === undefined) {
        const refused = removeCaller(state, item, keys, reaches);
        if (refused !== undefined) {
          return refused;
        }
      } else {
        routines.set(item.function, label(state.functions.get(item.function)!.identity));
      }
    }
  }
  // A member of a family alone goes with its operator, with or without `cascade`.
  const gone = [...keys].flatMap((key) => operators.get(key) ?? []);
  dropLooseMembers(state.operatorFamilies, state.accessMethods ?? new Map(), {
    operator: (member) => gone.some((item) => isMemberOperator(item, member)),
  });
  keys.forEach((key) => removeOperator(operators, key));
  return routines.size === 0 ? undefined : dropFunctions(state, routines, true);
};

/**
 * `DROP TEXT SEARCH CONFIGURATION | DICTIONARY` of the objects `wanted` (by `textSearchKey`, with
 * the description PostgreSQL's messages use): all or none. Without `cascade` a stored expression
 * that names one in a `regconfig` or `regdictionary` constant refuses it (`cannot drop … because
 * other objects depend on it`). With it, the views, defaults, constraints, indexes and the like go
 * too, and the routines whose body names it. A domain's constraint or default, and the partition
 * key of a table, stay unmodelled and refuse.
 */
export const dropTextSearchUses = (
  state: Structure & { readonly functions: Map<string, DatabaseFunction> },
  wanted: ReadonlyMap<string, string>,
  cascade: boolean,
): Refusal | undefined => {
  const model = modelOf(state);
  const dependents = textSearchDependents(model);
  for (const [key, written] of wanted) {
    const first = (dependents.get(key) ?? []).find(
      (item) =>
        !cascade ||
        item.kind === "domain constraint" ||
        item.kind === "domain default" ||
        item.kind === "partition key",
    );
    if (first !== undefined) {
      return refusal(
        "DependentObject",
        `cannot drop ${written} because other objects depend on it (${dependentLabel(first)} depends on ${written}${cascade ? ", and CASCADE does not drop it in this model" : ""})`,
      );
    }
  }
  const keys = new Set(wanted.keys());
  const scope = textSearchScopeOf(model);
  const functions = model.functions;
  const reaches: Reaches = (node) =>
    new Set([...namedTextSearchKeys(node, scope, functions)].filter((key) => keys.has(key)));
  const routines = new Map<string, string>();
  for (const key of keys) {
    for (const item of dependents.get(key) ?? []) {
      if (item.function === undefined) {
        const refused = removeCaller(state, item, keys, reaches);
        if (refused !== undefined) {
          return refused;
        }
      } else {
        routines.set(item.function, label(state.functions.get(item.function)!.identity));
      }
    }
  }
  return routines.size === 0 ? undefined : dropFunctions(state, routines, true);
};

/**
 * `DROP FUNCTION` of the functions `targets`, by key and label: all or none. Every dependent
 * refuses it but an argument default of a function dropped with it. With `cascade`, the callers
 * go too: views, triggers, defaults, generated columns, check constraints and indexes.
 */
export const dropFunctions = (
  state: Structure & { readonly functions: Map<string, DatabaseFunction> },
  wanted: ReadonlyMap<string, string>,
  cascade = false,
): Refusal | undefined => {
  for (const [key, written] of wanted) {
    if (!state.functions.has(key)) {
      return refusal(
        "UndeclaredFunction",
        `function ${written} is not declared by an earlier statement`,
        { missing: JSON.stringify(["function", key]) },
      );
    }
  }
  const dependents = functionDependents(modelOf(state));
  // With `cascade`, the functions that call a target go too, and those that call them.
  const targets = new Map(wanted);
  if (cascade) {
    for (const key of targets.keys()) {
      for (const item of dependents.get(key) ?? []) {
        if (item.function !== undefined && !targets.has(item.function)) {
          targets.set(item.function, label(state.functions.get(item.function)!.identity));
        }
      }
    }
  }
  for (const [key, written] of targets) {
    // With `cascade`, a domain's constraint or default is the one dependent that stays unmodelled.
    const dependent = dependents
      .get(key)
      ?.find(
        (item) =>
          (item.function === undefined &&
            (!cascade || item.kind === "domain constraint" || item.kind === "domain default")) ||
          (item.function !== undefined && !targets.has(item.function)),
      );
    if (dependent !== undefined) {
      return refusal(
        "DependentObject",
        `${dependentLabel(dependent)} depends on function ${written}${cascade ? ", and CASCADE does not drop it in this model" : ""}`,
      );
    }
  }
  if (cascade) {
    const keys = new Set(targets.keys());
    const reaches: Reaches = (node) => calledFunctionKeys(node, [...state.functions.values()]);
    for (const key of keys) {
      for (const item of dependents.get(key) ?? []) {
        const refused =
          item.function === undefined ? removeCaller(state, item, keys, reaches) : undefined;
        if (refused !== undefined) {
          return refused;
        }
      }
    }
  }
  // A member of a family alone goes with its function, with or without `cascade`.
  const gone = [...targets.keys()].flatMap((key) => state.functions.get(key) ?? []);
  dropLooseMembers(state.operatorFamilies, state.accessMethods ?? new Map(), {
    function: (member) => gone.some((fn) => isMemberFunction(fn, member.function)),
  });
  targets.forEach((_, key) => state.functions.delete(key));
  moveComments(state, (kind, owner, name) =>
    kind === "function" && targets.has(owner) ? undefined : slot(kind, owner, name),
  );
  return undefined;
};

/** The foreign keys that need a unique index over `columns` once the `dropped` indexes are gone. */
export const foreignKeysNeeding = (
  state: Structure,
  table: DatabaseTable,
  index: DatabaseIndex,
  dropped: ReadonlySet<DatabaseIndex>,
): readonly ForeignKeyOf[] => {
  const columns = indexKey(index);
  if (columns === undefined) {
    return [];
  }
  const served = keysOf(state, table, undefined, dropped).some((item) => sameSet(item, columns));
  return served
    ? []
    : referencing(state, tableKey(table.identity)).filter(({ constraint }) =>
        sameSet(referencedColumns(constraint), columns),
      );
};

/**
 * `DROP INDEX` of the indexes `CREATE INDEX` declares: all or none. With `ifExists`, a missing
 * name is skipped; another kind of relation still refuses. With `cascade`, the foreign keys that
 * need a dropped unique index go with it; the index of a constraint still refuses, as in
 * PostgreSQL.
 */
export const dropIndexes = (
  state: Structure,
  identities: readonly TableIdentity[],
  ifExists: boolean,
  cascade = false,
): Refusal | undefined => {
  const found = new Map<string, { identity: TableIdentity; index: DatabaseIndex; table: string }>();
  for (const identity of identities) {
    const key = tableKey(identity);
    const index = state.indexes.get(key);
    if (index !== undefined) {
      found.set(key, { identity, index: index.index, table: index.table });
      continue;
    }
    // PostgreSQL drops the index of a constraint with its constraint only.
    for (const table of state.relations.values()) {
      const owner =
        table.identity.schema === identity.schema
          ? tableConstraintNames(table).find(
              (item) => item.name === identity.name && hasOwnIndex(item.kind),
            )
          : undefined;
      if (owner !== undefined) {
        return refusal(
          "DependentObject",
          `constraint ${owner.name} of table ${label(table.identity)} depends on index ${label(identity)}`,
        );
      }
    }
    if (!ifExists || holderOfName(state, identity) !== undefined) {
      return notDroppable(state, identity, "index", "UndeclaredIndex");
    }
  }
  // An index attached to a parent index goes only with it; the parent takes the indexes attached
  // to it along, without CASCADE (ADR 0056 Decisions 5.8 and 9.2).
  const listed = [...found.values()];
  const closure = attachedClosure(
    state,
    listed.map(({ index, table }) => referenceTo(indexHolder(state, table), index)),
  );
  for (const { identity, index } of listed) {
    const parent = attachedToOf(index);
    if (
      parent !== undefined &&
      !closure.some((item) => item.name === parent.name && item.schema === parent.schema)
    ) {
      return refusal(
        "DependentObject",
        `cannot drop index ${identity.name} because index ${parent.name} requires it`,
      );
    }
  }
  for (const item of closure) {
    const identity = relationIdentity(item.schema, item.name);
    const attached = state.indexes.get(tableKey(identity));
    if (attached !== undefined && !found.has(tableKey(identity))) {
      found.set(tableKey(identity), { identity, index: attached.index, table: attached.table });
    }
  }
  const dropped = new Set([...found.values()].map((item) => item.index));
  const needing: ForeignKeyOf[] = [];
  for (const { identity, index, table } of found.values()) {
    // The indexes of a materialized view need no foreign key.
    const owner = state.relations.get(table);
    const foreign = owner === undefined ? [] : foreignKeysNeeding(state, owner, index, dropped);
    if (foreign.length && !cascade) {
      return refusal(
        "DependentObject",
        `constraint ${foreign[0]!.item.name} of table ${label(foreign[0]!.table.identity)} depends on index ${label(identity)}`,
      );
    }
    needing.push(...foreign);
  }
  removeForeignKeys(state, needing);
  for (const table of new Set([...found.values()].map((item) => item.table))) {
    setIndexes(
      state,
      table,
      state.tableIndexes.get(table)!.filter((item) => !dropped.has(item)),
    );
    const holder = state.relations.get(table);
    if (holder !== undefined) {
      state.relations.set(table, withSettledIndexProperties(state, holder));
    }
    const view = state.views.get(table);
    if (view !== undefined) {
      state.views.set(table, settledView(state, view));
    }
  }
  moveComments(state, (kind, owner, name) =>
    kind === "index" && found.has(owner) ? undefined : slot(kind, owner, name),
  );
  return undefined;
};

/**
 * `DROP [MATERIALIZED] VIEW` of a list: all or none. `ifExists` skips a name nothing has, not a
 * name another relation has. A view goes with its triggers and comments; a view or function that
 * reads one that is not in the list refuses the drop, or with `cascade` goes with it (`removeViews`).
 */
export const dropViews = (
  state: Structure,
  identities: readonly TableIdentity[],
  materialized: boolean,
  ifExists = false,
  cascade = false,
): Refusal | undefined => {
  const wanted = materialized ? "materialized view" : "view";
  const found: string[] = [];
  for (const identity of identities) {
    const key = tableKey(identity);
    const view = state.views.get(key);
    if (view === undefined) {
      if (ifExists && holderOfName(state, identity) === undefined) {
        continue;
      }
      return notDroppable(state, identity, wanted, "UndeclaredView");
    }
    if (isMaterialized(view) !== materialized) {
      return refusal(
        "WrongObjectKind",
        `${label(identity)} is a ${materialized ? "view" : "materialized view"}, not a ${wanted}`,
      );
    }
    found.push(key);
  }
  const listed = new Set(found);
  const bodyReaders = new Map<string, string>();
  for (const key of found) {
    const identity = state.views.get(key)!.identity;
    const reading = readersOf(state, key, key).find((item) => !listed.has(tableKey(item.identity)));
    if (reading !== undefined && !cascade) {
      return refusal(
        "DependentObject",
        `view ${label(reading.identity)} depends on view ${label(identity)}`,
      );
    }
    const ruled = ruleReadersOf(state, key, listed)[0];
    if (ruled !== undefined && !cascade) {
      return refusal(
        "DependentObject",
        `${ruleLabel(state, ruled)} depends on ${wanted} ${label(identity)}`,
      );
    }
    const bodies = bodyReadersOf(state, key);
    if (bodies.size && !cascade) {
      return refusal(
        "DependentObject",
        `function ${[...bodies.values()][0]} depends on view ${label(identity)}`,
      );
    }
    bodies.forEach((written, name) => bodyReaders.set(name, written));
  }
  removeViews(state, found);
  return bodyReaders.size ? dropFunctions(state, bodyReaders) : undefined;
};

/** A change of the view `key` that the views and function bodies reading it follow. */
type ViewChange = Pick<RelationChange, "column" | "schema" | "table">;

/**
 * The view `key` with `change` applied: its name or schema, or one output column. The views and
 * function bodies that read it keep reading it, and its triggers, comments and column defaults
 * follow it (PostgreSQL stores them by object, not by name).
 */
const carryView = (state: Structure, key: string, change: ViewChange): Refusal | undefined => {
  const view = state.views.get(key)!;
  const moved: RelationChange = { ...change, relation: key };
  const read = columnsOf(state);
  const output = read(view.identity.schema!, view.identity.name);
  const readers = [...state.views].map(([viewKey, item]) => ({
    item,
    result: rewriteRelation(item.query, moved, read),
    viewKey,
  }));
  const blocked = readers.find(({ result }) => result.unsupported !== undefined);
  if (blocked !== undefined) {
    return refusal(
      "IncompatibleChange",
      `view ${label(blocked.item.identity)} has ${blocked.result.unsupported}, which a rename cannot rewrite yet`,
    );
  }
  const functions = [...state.functions].map(([functionKey, fn]) => ({
    fn,
    functionKey,
    result: rewriteRelation(sqlBody(fn), moved, read),
  }));
  const unreadable = functions.find(({ result }) => result.unsupported !== undefined);
  if (unreadable !== undefined) {
    return refusal(
      "IncompatibleChange",
      `function ${label(unreadable.fn.identity)} has ${unreadable.result.unsupported}, which a rename cannot rewrite yet`,
    );
  }
  const rules = carryRules(state, moved, read);
  if (rules.refusal !== undefined) {
    return rules.refusal;
  }
  const identity = {
    ...view.identity,
    ...(change.table === undefined ? {} : { name: change.table }),
    ...(change.schema === undefined ? {} : { schema: change.schema }),
  };
  const next = tableKey(identity);
  const renamed = (name: string) => (name === change.column?.from ? change.column.to : name);
  const defaults = isRecord(view.options) ? view.options[columnDefaultsKey] : undefined;
  const defaulted =
    change.column === undefined || !isRecord(defaults)
      ? view.options
      : {
          ...view.options,
          [columnDefaultsKey]: Object.fromEntries(
            Object.entries(defaults).map(([name, value]) => [renamed(name), value]),
          ),
        };
  // The column properties of a materialized view are keyed by output column name too.
  const options =
    change.column === undefined || defaulted === undefined
      ? defaulted
      : withRenamedColumnProperties(
          { ...view, options: defaulted },
          change.column.from,
          change.column.to,
        ).options;
  // The indexes of a materialized view follow it: their terms read the renamed column.
  const holder = viewAsTable(view);
  const indexes = (state.tableIndexes.get(key) ?? []).map(
    (index) =>
      rewriteIndex(
        state,
        {
          ...holder,
          columns: (output ?? []).map((name) => ({
            key: name,
            name,
          })) as unknown as DatabaseTable["columns"],
        },
        index,
        moved,
      ).index,
  );
  const carried: DatabaseView = {
    ...view,
    ...(change.column === undefined || output === undefined
      ? {}
      : { columns: output.map(renamed) }),
    identity,
    name: identity.name,
    ...(options === undefined ? {} : { options }),
  };
  const views = [...state.views].map(([viewKey, item]) => {
    const result = readers.find((reader) => reader.viewKey === viewKey)!.result;
    return viewKey === key
      ? ([next, carried] as const)
      : ([viewKey, result.node === item.query ? item : { ...item, query: result.node }] as const);
  });
  const movedIndexes = new Map<string, string>();
  if (indexes.length > 0) {
    setIndexes(state, key, []);
  }
  state.views.clear();
  views.forEach(([viewKey, item]) => state.views.set(viewKey, item));
  if (state.unpopulated?.delete(key)) {
    state.unpopulated.add(next);
  }
  if (indexes.length > 0) {
    // Their names are in the schema of the view: they move with it.
    for (const index of indexes) {
      movedIndexes.set(
        tableKey(relationIdentity(view.identity.schema, index.name)),
        tableKey(relationIdentity(identity.schema, index.name)),
      );
    }
    setIndexes(state, next, indexes);
  }
  for (const { fn, functionKey, result } of functions) {
    if (result.node !== sqlBody(fn)) {
      state.functions.set(functionKey, withSqlBody(fn, result.node));
    }
  }
  const entries = ["old", "new"].map((name) => ({
    columns: output ?? [],
    name,
    relation: key,
  }));
  const triggers = [...state.triggers].map(([id, trigger]) => {
    if (tableKey(trigger.target) !== key) {
      return [id, trigger] as const;
    }
    const definition = triggerCondition(trigger);
    const when =
      definition.when === undefined
        ? undefined
        : rewriteRelation(definition.when, moved, read, entries).node;
    const columns = definition.columns?.map(renamed);
    return [
      JSON.stringify([next, trigger.name]),
      {
        ...trigger,
        definition: {
          ...(trigger.definition as { readonly [name: string]: SchemaValue }),
          ...(columns === undefined ? {} : { columns }),
          ...(when === undefined ? {} : { when }),
        },
        target: {
          ...trigger.target,
          ...(change.table === undefined ? {} : { name: change.table }),
          ...(change.schema === undefined ? {} : { schema: change.schema }),
        },
      },
    ] as const;
  });
  state.triggers.clear();
  triggers.forEach(([id, trigger]) => state.triggers.set(id, trigger));
  retargetFrom(state, key, identity);
  rules.commit();
  retargetRules(state.rules, key, identity);
  retargetPolicies(state.policies, key, identity);
  retargetStatistics(state.statistics, key, identity);
  moveComments(state, (kind, owner, name) => {
    if (kind === "index" && movedIndexes.has(owner)) {
      return slot(kind, movedIndexes.get(owner)!, name);
    }
    if (owner !== key) {
      return slot(kind, owner, name);
    }
    if (kind === "viewColumn") {
      return slot(kind, next, name === undefined ? name : renamed(name));
    }
    return kind === "view" || kind === "rowType" || kind === "trigger"
      ? slot(kind, next, name)
      : slot(kind, owner, name);
  });
  return undefined;
};

/** `ALTER VIEW … RENAME TO`: the readers, triggers and comments of the view follow it. */
export const renameView = (state: Structure, key: string, name: string): Refusal | undefined => {
  const view = state.views.get(key)!;
  const identity = { ...view.identity, name };
  if (nameTooLong(name)) {
    return refusal(
      "NameTooLong",
      `name ${JSON.stringify(name)} is longer than ${maxNameBytes} bytes`,
    );
  }
  if (holderOfName(state, identity) !== undefined) {
    return refusal("RelationNameCollision", `relation "${name}" already exists`);
  }
  if (state.enums.has(tableKey(identity))) {
    return refusal("DuplicateType", `type "${name}" already exists`);
  }
  return carryView(state, key, { table: name });
};

/** `ALTER VIEW … SET SCHEMA`; a move to the schema the view is in has no effect. */
export const moveView = (state: Structure, key: string, schema: string): Refusal | undefined => {
  const view = state.views.get(key)!;
  if (view.identity.schema === schema) {
    return undefined;
  }
  const identity = { ...view.identity, schema };
  if (holderOfName(state, identity) !== undefined) {
    return refusal(
      "RelationNameCollision",
      `relation "${view.name}" already exists in schema "${schema}"`,
    );
  }
  if (state.enums.has(tableKey(identity))) {
    return refusal("DuplicateType", `type "${view.name}" already exists in schema "${schema}"`);
  }
  const taken = (state.tableIndexes.get(key) ?? []).find(
    (index) => holderOfName(state, relationIdentity(schema, index.name)) !== undefined,
  );
  if (taken !== undefined) {
    return refusal(
      "RelationNameCollision",
      `relation "${taken.name}" already exists in schema "${schema}"`,
    );
  }
  return carryView(state, key, { schema });
};

/**
 * `ALTER VIEW … RENAME COLUMN`: the output column, the defaults and comments keyed by it, and the
 * uses of the column in the views, functions and triggers that read the view follow. A view whose
 * output columns the model cannot name (a query it does not read) refuses.
 */
export const renameViewColumn = (
  state: Structure,
  key: string,
  from: string,
  to: string,
): Refusal | undefined => {
  const view = state.views.get(key)!;
  const output = columnsOf(state)(view.identity.schema!, view.identity.name);
  if (output === undefined) {
    return refusal(
      "NotModelledYet",
      `the columns of view ${label(view.identity)} are not known yet, so a column cannot be renamed`,
    );
  }
  if (!output.includes(from)) {
    return refusal("UndeclaredColumn", `column "${from}" does not exist`, {
      column: from,
      missing: missingColumn(key, from),
    });
  }
  if (output.includes(to)) {
    return refusal("DuplicateColumn", `column "${to}" of relation "${view.name}" already exists`, {
      column: to,
    });
  }
  return carryView(state, key, { column: { from, to } });
};

/**
 * The relation a trigger statement names, or why it is not one. With `ifExists`, a relation that
 * is not declared is skipped, as `DROP TRIGGER IF EXISTS` skips it (PostgreSQL 18.7, checked
 * natively).
 */
const triggerRelation = (state: Structure, target: TableIdentity): Refusal | undefined => {
  const key = tableKey(target);
  if (
    state.relations.has(key) ||
    state.views.has(key) ||
    state.externalTables.some((table) => tableKey(table.identity) === key)
  ) {
    return undefined;
  }
  const holder = holderOfName(state, target);
  return holder === undefined
    ? refusal("UndeclaredTable", `table ${label(target)} is not declared by an earlier statement`, {
        missing: key,
      })
    : refusal("WrongObjectKind", `${label(target)} is ${holder}, not a table or a view`);
};

/** The trigger `name` of `target`, or why there is none. */
const findTrigger = (
  state: Structure,
  target: TableIdentity,
  name: string,
  message: string,
): DatabaseTrigger | Refusal => {
  const key = tableKey(target);
  return (
    state.triggers.get(JSON.stringify([key, name])) ??
    refusal("UndeclaredTrigger", message, { missing: JSON.stringify(["trigger", key, name]) })
  );
};

const isFound = (found: DatabaseTrigger | Refusal): found is DatabaseTrigger =>
  "definition" in found;

/**
 * `DROP TRIGGER [IF EXISTS] name ON relation [CASCADE | RESTRICT]`: one trigger, and both
 * behaviors are the same. `IF EXISTS` skips a missing trigger and a missing relation.
 */
export const dropTrigger = (
  state: Structure,
  target: TableIdentity,
  name: string,
  ifExists = false,
): Refusal | undefined => {
  const key = tableKey(target);
  const held = triggerRelation(state, target);
  if (held !== undefined) {
    return ifExists && held.code === "UndeclaredTable" ? undefined : held;
  }
  const dropped = findTrigger(state, target, name, `${label(target)} has no trigger ${name}`);
  if (!isFound(dropped)) {
    return ifExists ? undefined : dropped;
  }
  if (isTriggerClone(dropped)) {
    const parent = partitionLinkOf(state.relations.get(key))?.parent.name;
    return refusal(
      "DependentObject",
      `cannot drop trigger ${name} on table ${target.name} because trigger ${name} on table ${parent ?? target.name} requires it`,
    );
  }
  state.triggers.delete(JSON.stringify([key, name]));
  moveComments(state, (kind, owner, item) =>
    kind === "trigger" && owner === key && item === name ? undefined : slot(kind, owner, item),
  );
  return undefined;
};

/**
 * `ALTER TRIGGER … RENAME TO`: the comment follows, and so do the clones on the partitions. A
 * clone is renamed with its parent only (PostgreSQL 18.7, checked natively).
 */
export const renameTrigger = (
  state: Structure,
  target: TableIdentity,
  name: string,
  to: string,
): Refusal | undefined => {
  const held = triggerRelation(state, target);
  if (held !== undefined) {
    return held;
  }
  const key = tableKey(target);
  const found = findTrigger(
    state,
    target,
    name,
    `trigger "${name}" for table "${target.name}" does not exist`,
  );
  if (!isFound(found)) {
    return found;
  }
  if (isTriggerClone(found)) {
    return refusal(
      "IncompatibleChange",
      `cannot rename trigger "${name}" on table "${target.name}"`,
    );
  }
  // PostgreSQL 18.7 (checked natively): a rename to the trigger's own name changes nothing.
  if (to === name) {
    return undefined;
  }
  if (state.triggers.has(JSON.stringify([key, to]))) {
    return refusal(
      "DuplicateTrigger",
      `trigger "${to}" for relation "${target.name}" already exists`,
    );
  }
  if (nameTooLong(to)) {
    return refusal(
      "NameTooLong",
      `name ${JSON.stringify(to)} is longer than ${maxNameBytes} bytes`,
    );
  }
  const renamed = [found, ...triggerClonesOf(state, key, name)];
  for (const trigger of renamed) {
    const owner = tableKey(trigger.target);
    state.triggers.delete(JSON.stringify([owner, name]));
    state.triggers.set(JSON.stringify([owner, to]), {
      ...trigger,
      identity: { ...trigger.identity, name: to },
      name: to,
    });
  }
  const owners = new Set(renamed.map((trigger) => tableKey(trigger.target)));
  moveComments(state, (kind, owner, item) =>
    kind === "trigger" && owners.has(owner) && item === name
      ? slot(kind, owner, to)
      : slot(kind, owner, item),
  );
  return undefined;
};

/**
 * `ALTER TRIGGER … [NO] DEPENDS ON EXTENSION`: the extension must be declared; `postgresql:dependsOn`
 * holds the sorted names. One trigger, a clone included: PostgreSQL adds the dependency to that
 * trigger only (checked natively).
 */
export const dependTrigger = (
  state: Structure,
  target: TableIdentity,
  name: string,
  extension: string,
  depends: boolean,
  declared: (name: string) => boolean,
): Refusal | undefined => {
  const held = triggerRelation(state, target);
  if (held !== undefined) {
    return held;
  }
  const found = findTrigger(
    state,
    target,
    name,
    `trigger "${name}" for table "${target.name}" does not exist`,
  );
  if (!isFound(found)) {
    return found;
  }
  if (!declared(extension)) {
    return refusal("UndeclaredExtension", `extension "${extension}" does not exist`, {
      missing: JSON.stringify(["extension", extension]),
    });
  }
  const { [dependsOnOption]: current, ...rest } = found.definition as {
    readonly [name: string]: SchemaValue;
  };
  const others = (Array.isArray(current) ? (current as readonly string[]) : []).filter(
    (item) => item !== extension,
  );
  const names = (depends ? [...others, extension] : others).toSorted(compareCodePoints);
  state.triggers.set(JSON.stringify([tableKey(target), name]), {
    ...found,
    definition: names.length === 0 ? rest : { ...rest, [dependsOnOption]: names },
  });
  return undefined;
};

/** `DROP EXTENSION` drops the triggers that depend on it, with their clones and comments. */
export const dropDependentTriggers = (state: Structure, extension: string) => {
  const gone = [...state.triggers.values()].filter((trigger) => {
    const names = (trigger.definition as { readonly [name: string]: SchemaValue })[dependsOnOption];
    return !isTriggerClone(trigger) && Array.isArray(names) && names.includes(extension);
  });
  for (const trigger of gone) {
    const key = tableKey(trigger.target);
    for (const item of [trigger, ...triggerClonesOf(state, key, trigger.name)]) {
      const owner = tableKey(item.target);
      state.triggers.delete(JSON.stringify([owner, item.name]));
      moveComments(state, (kind, at, name) =>
        kind === "trigger" && at === owner && name === item.name ? undefined : slot(kind, at, name),
      );
    }
  }
};

/**
 * `ENABLE | DISABLE [REPLICA | ALWAYS] TRIGGER name | ALL | USER` on the table `target` (ADR 0056
 * Decision 8.4). A name resolves to a user trigger of the table. `ALL` also sets the check side of
 * the table's foreign keys, the action side of every foreign key that references it and the
 * recheck trigger of its deferrable keys; `USER` sets the user triggers only. Without `only`, the
 * clones on the partitions follow (`descendantTargets`).
 */
export const setTriggerState = (
  state: Structure,
  target: TableIdentity,
  selector: AlterTableSetTriggerState["trigger"],
  mode: TriggerMode,
  only = false,
): Refusal | undefined => {
  const key = tableKey(target);
  const next = stateOfMode(mode);
  let users: ForeignKeyRef[];
  let checks: ForeignKeyRef[] = [];
  let actions: ForeignKeyRef[] = [];
  if (typeof selector === "object") {
    if (!state.triggers.has(JSON.stringify([key, selector.name]))) {
      return isInternalTriggerName(selector.name)
        ? refusal(
            "UnreproducibleTriggerState",
            `trigger "${selector.name}" of table ${label(target)} is an internal constraint trigger; PostgreSQL derives its name from an OID, so no schema file can name it. Use ALL or USER, or write the statement in a hand-written migration`,
          )
        : refusal(
            "UndeclaredTrigger",
            `trigger "${selector.name}" for table "${target.name}" does not exist`,
            { missing: JSON.stringify(["trigger", key, selector.name]) },
          );
    }
    users = [{ name: selector.name, table: key }];
  } else {
    users = [...state.triggers.values()]
      .filter((trigger) => tableKey(trigger.target) === key)
      .map((trigger) => ({ name: trigger.name, table: key }));
    if (selector === "ALL") {
      for (const [name, table] of state.relations) {
        for (const entry of foreignKeysOf(table)) {
          const sides = foreignKeySides(state.relations, table, entry);
          if (name === key && sides.check) {
            checks.push({ name: entry.name, table: name });
          }
          if (targetOf(entry.constraint) === key && sides.action) {
            actions.push({ name: entry.name, table: name });
          }
        }
      }
    }
  }
  const reached = only
    ? { actions, checks, users }
    : descendantTargets(state, key, { actions, checks, users });
  for (const { name, table } of reached.users) {
    const id = JSON.stringify([table, name]);
    const found = state.triggers.get(id);
    if (found !== undefined) {
      state.triggers.set(id, withTriggerState(found, next));
    }
  }
  if (selector === "ALL" || reached.checks.length > 0 || reached.actions.length > 0) {
    const has = (list: readonly ForeignKeyRef[], table: string, name: string) =>
      list.some((item) => item.table === table && item.name === name);
    for (const [name, table] of state.relations) {
      const own = name === key && selector === "ALL";
      const names = new Map(foreignKeysOf(table).map((entry) => [entry.constraint, entry.name]));
      state.relations.set(
        name,
        mapTableConstraints(table, (item) => {
          if (isForeignKey(item)) {
            // A NOT ENFORCED foreign key has no internal triggers (PostgreSQL 18, checked natively).
            if (properties(item)["notEnforced"] === true) {
              return item;
            }
            const itemName = names.get(item) ?? "";
            const checked = has(reached.checks, name, itemName)
              ? withConstraintState(item, checkTriggersKey, next)
              : item;
            return has(reached.actions, name, itemName)
              ? withConstraintState(checked, actionTriggersKey, next)
              : checked;
          }
          return own && hasRecheckTrigger(item)
            ? withConstraintState(item, recheckTriggerKey, next)
            : item;
        }),
      );
    }
  }
  return undefined;
};

/**
 * `ALTER COLUMN … TYPE` re-creates the foreign keys that use the column on either side and the
 * deferrable keys on it, so their triggers are new and enabled in `origin` mode (PostgreSQL 18.7,
 * checked natively). Other states stay.
 */
const resetRebuiltStates = (state: Structure, key: string, column: string) => {
  const keyColumns = primaryKeyColumns(state.relations.get(key)!) ?? [];
  for (const [name, table] of state.relations) {
    const own = name === key;
    state.relations.set(
      name,
      mapTableConstraints(table, (item, inColumn) => {
        const columns =
          inColumn === undefined
            ? [
                ...strings(properties(item)["columns"]),
                ...strings(properties(item)["include"]),
                ...excludeColumns(item),
              ]
            : [inColumn];
        const listed = referencedColumns(item);
        const rebuilt = isForeignKey(item)
          ? (own && columns.includes(column)) ||
            (targetOf(item) === key && (listed.length ? listed : keyColumns).includes(column))
          : own && hasRecheckTrigger(item) && columns.includes(column);
        return rebuilt
          ? internalStateKeys.reduce(
              (kept, stateKey) => withConstraintState(kept, stateKey, undefined),
              item,
            )
          : item;
      }),
    );
  }
};

/** `table` with `map` applied to each constraint; the same constraint when `map` returns it. */
const mapConstraints = (
  table: DatabaseTable,
  map: (item: Constraint, column?: string) => Constraint,
): DatabaseTable => ({
  ...table,
  columns: table.columns.map((column) => ({
    ...column,
    constraints: column.constraints.map((item) => map(item, column.name)),
  })),
  constraints: table.constraints.map((item) => map(item)),
});

const deferrabilityKeys = ["deferrable", "initially"];

const withName = (item: Constraint, name: string): Constraint => ({
  ...item,
  properties: { ...item.properties, name },
});

/** `table` with the constraint `target` named `name`; a NOT NULL one is written if needed. */
const nameConstraint = (
  table: DatabaseTable,
  target: NamedConstraint,
  name: string,
): DatabaseTable => {
  if (target.kind !== "NotNull") {
    return mapConstraints(table, (item) =>
      item === target.constraint ? withName(item, name) : item,
    );
  }
  return {
    ...table,
    columns: table.columns.map((column) => {
      if (column.name !== target.column) {
        return column;
      }
      return {
        ...column,
        constraints: column.constraints.some((item) => item.kind === "NotNull")
          ? column.constraints.map((item) =>
              item.kind === "NotNull" ? withName(item, name) : item,
            )
          : [...column.constraints, { kind: "NotNull", properties: { name } }],
      };
    }),
  };
};

/**
 * `after`, which has the identities of `before` under a new table or column name, with the
 * sequence name PostgreSQL keeps recorded when it is no longer the derived one, and the record
 * dropped when it is (ADR 0056 Decision 2.9). Columns pair by position.
 */
const keepSequenceNames = (before: DatabaseTable, after: DatabaseTable): DatabaseTable => ({
  ...after,
  columns: after.columns.map((column, at) => {
    const was = before.columns[at];
    if (was === undefined || !was.constraints.some((item) => item.kind === "Identity")) {
      return column;
    }
    const kept = identitySequenceNameOf(before, was.name);
    const record = kept === identitySequenceName(after.name, column.name) ? undefined : kept;
    return {
      ...column,
      constraints: column.constraints.map((item) => {
        if (item.kind !== "Identity") {
          return item;
        }
        const { [sequenceNameProperty]: _record, ...rest } = item.properties;
        return {
          ...item,
          properties: record === undefined ? rest : { ...rest, [sequenceNameProperty]: record },
        };
      }),
    };
  }),
});

/**
 * `after`, which has the constraints of `before` under a new table or column name, with an
 * explicit name on each constraint whose derived name would change: PostgreSQL keeps the name it
 * gave.
 */
const keepNames = (before: DatabaseTable, after: DatabaseTable): DatabaseTable => {
  const names = namedConstraints(before);
  let result = keepSequenceNames(before, after);
  for (const [at, item] of names.entries()) {
    const next = namedConstraints(result)[at]!;
    if (item.derived && next.name !== item.name) {
      result = nameConstraint(result, next, item.name);
    }
  }
  return result;
};

/** The table with `change` applied to its expressions and to its foreign keys that reference it. */
const rewriteTable = (
  state: Structure,
  table: DatabaseTable,
  changed: DatabaseTable,
  change: RelationChange,
): DatabaseTable => {
  const own = tableKey(table.identity) === change.relation;
  const rename = (names: readonly string[]) =>
    names.map((name) => (name === change.column?.from ? change.column.to : name));
  const result = mapConstraints(table, (item) => {
    let next = properties(item);
    if (isForeignKey(item) && targetOf(item) === change.relation) {
      const key = item.kind === "References" ? "column" : "referencedColumns";
      next = {
        ...next,
        ...(change.table === undefined ? {} : { table: change.table }),
        ...(change.schema === undefined ? {} : { schema: change.schema }),
        ...(change.column === undefined || next[key] === undefined
          ? {}
          : {
              [key]:
                item.kind === "References"
                  ? rename(strings(next[key]))[0]
                  : rename(strings(next[key])),
            }),
      };
    }
    if (own) {
      for (const listed of ["columns", "include", "onDeleteColumns"]) {
        if (change.column !== undefined && next[listed] !== undefined) {
          next = { ...next, [listed]: rename(strings(next[listed])) };
        }
      }
      if (change.column !== undefined && next["withoutOverlaps"] !== undefined) {
        next = { ...next, withoutOverlaps: rename(strings(next["withoutOverlaps"]))[0] };
      }
      for (const read of ["elements", "expression", "where"]) {
        if (next[read] !== undefined) {
          next = {
            ...next,
            [read]: rewriteRelation(next[read], change, columnsOf(state), [tableEntry(changed)])
              .node,
          };
        }
      }
    }
    return next === item.properties
      ? item
      : { ...item, properties: next as Constraint["properties"] };
  });
  if (!own) {
    return result;
  }
  const key = result.options?.[partitionByOption];
  return {
    ...result,
    // The partition key keeps its columns under their new names.
    ...(key === undefined || change.column === undefined
      ? {}
      : {
          options: {
            ...result.options,
            [partitionByOption]: rewriteRelation(key, change, columnsOf(state), [
              tableEntry(changed),
            ]).node,
          },
        }),
    columns: result.columns.map((column) =>
      column.name === change.column?.from
        ? { ...column, key: change.column.to, name: change.column.to }
        : column,
    ),
    ...(change.table === undefined && change.schema === undefined
      ? {}
      : {
          identity: {
            ...table.identity,
            ...(change.table === undefined ? {} : { name: change.table }),
            ...(change.schema === undefined ? {} : { schema: change.schema }),
          },
          ...(change.table === undefined ? {} : { name: change.table }),
        }),
  };
};

const rewriteIndex = (
  state: Structure,
  table: DatabaseTable,
  index: DatabaseIndex,
  change: RelationChange,
): { readonly index: DatabaseIndex; readonly used: boolean } => {
  const terms = rewriteRelation(index.terms, change, columnsOf(state), [tableEntry(table)]);
  const where = rewriteRelation(index.where, change, columnsOf(state), [tableEntry(table)]);
  const include = strings(index.options?.[includeOption]);
  const covered = change.column !== undefined && include.includes(change.column.from);
  return {
    index: {
      ...index,
      terms: terms.node,
      where: where.node,
      ...(covered
        ? {
            options: {
              ...index.options,
              [includeOption]: include.map((name) =>
                name === change.column!.from ? change.column!.to : name,
              ),
            },
          }
        : {}),
    },
    used: terms.used || where.used || covered,
  };
};

/** Applies a rename of the table `change.relation` or of one of its columns to every dependent. */
const carry = (state: Structure, change: RelationChange): Refusal | undefined => {
  const key = change.relation;
  const table = state.relations.get(key)!;
  const read = columnsOf(state);
  const views = [...state.views].map(([viewKey, view]) => {
    const result = rewriteRelation(view.query, change, read);
    return { result, view, viewKey };
  });
  const blocked = views.find(({ result }) => result.unsupported !== undefined);
  if (blocked !== undefined) {
    return refusal(
      "IncompatibleChange",
      `view ${label(blocked.view.identity)} has ${blocked.result.unsupported}, which a rename cannot rewrite yet`,
    );
  }
  const functions = [...state.functions].map(([functionKey, fn]) => ({
    fn,
    functionKey,
    result: rewriteRelation(sqlBody(fn), change, read),
  }));
  const unreadable = functions.find(({ result }) => result.unsupported !== undefined);
  if (unreadable !== undefined) {
    return refusal(
      "IncompatibleChange",
      `function ${label(unreadable.fn.identity)} has ${unreadable.result.unsupported}, which a rename cannot rewrite yet`,
    );
  }
  const rules = carryRules(state, change, read);
  if (rules.refusal !== undefined) {
    return rules.refusal;
  }
  const carriedIdentity = {
    ...table.identity,
    ...(change.table === undefined ? {} : { name: change.table }),
    ...(change.schema === undefined ? {} : { schema: change.schema }),
  };
  const publications = carryPublications(state.publications, change, read, carriedIdentity);
  const externalMembers = carryPublications(
    state.externalPublicationMembers,
    change,
    read,
    carriedIdentity,
  );
  const unsupported = publications.unsupported ?? externalMembers.unsupported;
  if (unsupported !== undefined) {
    return refusal(
      "IncompatibleChange",
      `a publication has ${unsupported}, which a rename cannot rewrite yet`,
    );
  }
  const next = tableKey({
    ...table.identity,
    ...(change.table === undefined ? {} : { name: change.table }),
    ...(change.schema === undefined ? {} : { schema: change.schema }),
  });
  const indexes = (state.tableIndexes.get(key) ?? []).map(
    (index) => rewriteIndex(state, table, index, change).index,
  );
  const triggers = [...state.triggers].map(([identity, trigger]) => {
    if (tableKey(trigger.target) !== key) {
      return [identity, trigger] as const;
    }
    const definition = triggerCondition(trigger);
    const when =
      definition.when === undefined
        ? undefined
        : rewriteRelation(definition.when, change, read, triggerEntries(table)).node;
    const columns = definition.columns?.map((name) =>
      name === change.column?.from ? change.column.to : name,
    );
    const target = {
      ...trigger.target,
      ...(change.table === undefined ? {} : { name: change.table }),
      ...(change.schema === undefined ? {} : { schema: change.schema }),
    };
    return [
      JSON.stringify([next, trigger.name]),
      {
        ...trigger,
        definition: {
          ...(trigger.definition as { readonly [name: string]: SchemaValue }),
          ...(columns === undefined ? {} : { columns }),
          ...(when === undefined ? {} : { when }),
        },
        target,
      },
    ] as const;
  });
  const parent = {
    name: change.table ?? table.identity.name,
    schema: change.schema ?? table.identity.schema!,
  };
  const tables = [...state.relations].map(([tableName, item]) => {
    const rewritten = withRenamedPartitionParent(
      withRenamedParent(rewriteTable(state, item, table, change), key, parent),
      key,
      parent,
    );
    return [
      tableName === key ? next : tableName,
      tableName === key ? keepNames(item, rewritten) : rewritten,
    ] as const;
  });

  setIndexes(state, key, []);
  state.relations.clear();
  tables.forEach(([name, item]) => state.relations.set(name, item));
  setIndexes(state, next, indexes);
  // The indexes attached to an index of the table follow it into another schema.
  const moved = state.relations.get(next);
  if (change.schema !== undefined && change.schema !== table.identity.schema && moved) {
    for (const index of indexes) {
      const from = referenceTo(table, index);
      for (const child of attachedChildren(state, from)) {
        setIndexes(
          state,
          child.table,
          (state.tableIndexes.get(child.table) ?? []).map((item) =>
            item === child.index ? withAttachedTo(item, referenceTo(moved, index)) : item,
          ),
        );
      }
    }
  }
  for (const { result, view, viewKey } of views) {
    if (result.node !== view.query) {
      state.views.set(viewKey, { ...view, query: result.node });
    }
  }
  for (const { fn, functionKey, result } of functions) {
    if (result.node !== sqlBody(fn)) {
      state.functions.set(functionKey, withSqlBody(fn, result.node));
    }
  }
  state.triggers.clear();
  triggers.forEach(([identity, trigger]) => state.triggers.set(identity, trigger));
  const carried = {
    ...table.identity,
    ...(change.table === undefined ? {} : { name: change.table }),
    ...(change.schema === undefined ? {} : { schema: change.schema }),
  };
  retargetFrom(state, key, carried);
  publications.commit();
  externalMembers.commit();
  rules.commit();
  retargetRules(state.rules, key, carried);
  retargetPolicies(state.policies, key, carried);
  retargetStatistics(state.statistics, key, carried);
  const renamedColumn = (name: string) => (name === change.column?.from ? change.column.to : name);
  for (const [sequenceKey, sequence] of state.sequences) {
    if (sequence.owner !== undefined && tableKey(sequence.owner.table) === key) {
      state.sequences.set(sequenceKey, {
        ...sequence,
        owner: {
          column: renamedColumn(sequence.owner.column),
          table: state.relations.get(next)!.identity,
        },
      });
    }
  }
  // The comment of an index is keyed by its schema, so it follows a move.
  const movedSlots = new Map(
    change.schema === undefined
      ? []
      : (state.tableIndexes.get(next) ?? state.tableIndexes.get(key) ?? []).map(
          (index) =>
            [
              tableKey(relationIdentity(table.identity.schema, index.name)),
              tableKey(relationIdentity(change.schema, index.name)),
            ] as const,
        ),
  );
  moveComments(state, (kind, owner, name) => {
    if (kind === "index" && movedSlots.has(owner)) {
      return slot(kind, movedSlots.get(owner)!, name);
    }
    if (owner !== key) {
      return slot(kind, owner, name);
    }
    if (kind === "column" || isIdentitySequenceKind(kind)) {
      return slot(kind, next, renamedColumn(name!));
    }
    return kind === "table" || kind === "rowType" || kind === "constraint" || kind === "trigger"
      ? slot(kind, next, name)
      : slot(kind, owner, name);
  });
  return undefined;
};

export const renameTable = (state: Structure, key: string, name: string): Refusal | undefined => {
  const table = state.relations.get(key)!;
  const identity = { ...table.identity, name };
  const holder = holderOfName(state, identity);
  if (holder !== undefined) {
    return refusal("RelationNameCollision", `the name is taken by ${holder}`);
  }
  if (state.enums.has(tableKey(identity))) {
    return refusal("DuplicateType", "the name is taken by a type");
  }
  return carry(state, { relation: key, table: name });
};

/**
 * `ALTER TABLE … SET SCHEMA`: PostgreSQL's `AlterTableNamespace` moves the table with its indexes,
 * its constraints' indexes, its triggers, its comments and the sequences it owns, and every name
 * must be free in the target schema. A move to the schema the table is in has no effect.
 */
export const moveTable = (state: Structure, key: string, schema: string): Refusal | undefined => {
  const table = state.relations.get(key)!;
  if (table.identity.schema === schema) {
    return undefined;
  }
  const inTarget = (name: string) => ({ ...table.identity, name, schema });
  const owned = [...state.sequences].filter(
    ([, sequence]) => sequence.owner !== undefined && tableKey(sequence.owner.table) === key,
  );
  const implicit = [...state.relations.values()].flatMap((item) =>
    identitySequences([item]).map((sequence) => ({
      name: sequence.name,
      schema: sequence.table.schema,
    })),
  );
  const names = [
    table.name,
    ...(state.tableIndexes.get(key) ?? []).map((index) => index.name),
    ...tableConstraintNames(table)
      .filter((item) => hasOwnIndex(item.kind))
      .map((item) => item.name),
    ...identitySequences([table]).map((sequence) => sequence.name),
    ...owned.map(([, sequence]) => sequence.name),
  ];
  for (const name of names) {
    const taken =
      holderOfName(state, inTarget(name)) ??
      (implicit.some((item) => item.name === name && item.schema === schema)
        ? "an identity sequence"
        : undefined);
    if (taken !== undefined) {
      return refusal(
        "RelationNameCollision",
        `relation "${name}" already exists in schema "${schema}"`,
      );
    }
    if (name === table.name && state.enums.has(tableKey(inTarget(name)))) {
      return refusal("DuplicateType", `type "${name}" already exists in schema "${schema}"`);
    }
  }
  const refused = carry(state, { relation: key, schema });
  if (refused !== undefined) {
    return refused;
  }
  for (const [sequenceKey, sequence] of owned) {
    const moved = relocateSequence(
      state,
      sequenceKey,
      { ...sequence.identity, schema },
      {
        relation: sequenceKey,
        schema,
      },
    );
    if (moved !== undefined) {
      return moved;
    }
  }
  return undefined;
};

const undeclaredColumn = (table: DatabaseTable, column: string): Refusal =>
  refusal("UndeclaredColumn", `table ${label(table.identity)} does not declare column ${column}`, {
    column,
    missing: missingColumn(tableKey(table.identity), column),
  });

export const renameColumn = (
  state: Structure,
  key: string,
  from: string,
  to: string,
): Refusal | undefined => {
  const table = state.relations.get(key)!;
  if (!table.columns.some((column) => column.name === from)) {
    return undeclaredColumn(table, from);
  }
  if (table.columns.some((column) => column.name === to)) {
    return refusal("DuplicateColumn", `table ${label(table.identity)} already has column ${to}`, {
      column: to,
    });
  }
  return carry(state, { column: { from, to }, relation: key });
};

/**
 * Why a change of a column is refused for the routines whose `MERGE` action writes it, a limit of
 * the model and not a PostgreSQL refusal: PostgreSQL records no dependency there, so the routine
 * would keep a body that writes a column that is gone or has another type.
 */
const mergeLimit = (name: string, routines: readonly string[], change: string) =>
  routines.length === 0
    ? undefined
    : refusal(
        "NotModelledYet",
        `function ${routines[0]} writes column ${name} in a MERGE action of its BEGIN ATOMIC body, which PostgreSQL does not record as a dependency: ${change} would keep a body that writes ${change === "dropping it" ? "a dropped column" : "a column of another type"}`,
        { column: name },
      );

/** What a change of the column `name` of `table` reaches: dependents `CASCADE` drops. */
const columnDependents = (state: Structure, key: string, table: DatabaseTable, name: string) => {
  const change: RelationChange = { column: { from: name, to: name }, relation: key };
  const read = columnsOf(state);
  const uses = (node: unknown) => rewriteRelation(node, change, read, [tableEntry(table)]).used;
  return {
    change,
    foreign: columnForeignKeys(state, table, name),
    functions: new Map(
      [...state.functions]
        .filter(([, fn]) => rewriteRelation(sqlBody(fn), change, read).used)
        .map(([functionKey, fn]) => [functionKey, label(fn.identity)] as const),
    ),
    generated: table.columns.filter(
      (item) =>
        item.name !== name &&
        item.constraints.some(
          (constraint) =>
            constraint.kind === "Generated" && uses(properties(constraint)["expression"]),
        ),
    ),
    /** The routines only a `MERGE` action of whose body writes the column: PostgreSQL has no dependency. */
    merging: [...state.functions]
      .map(([, fn]) => [fn, rewriteRelation(sqlBody(fn), change, read)] as const)
      .filter(([, { mergeWritten, used }]) => mergeWritten && !used)
      .map(([fn]) => label(fn.identity)),
    /** The publications whose column list or row filter uses the column (ADR 0073 Decision 11.3). */
    publications: [
      ...publicationsUsingColumn(state.publications, key, (where) => uses(where), name),
      ...publicationsUsingColumn(
        state.externalPublicationMembers,
        key,
        (where) => uses(where),
        name,
      ),
    ],
    read,
    /** The rules that read the column, those on its table through `OLD` and `NEW` included. */
    rules: [
      ...[...(state.rules?.values() ?? [])].filter((rule) => rewriteRule(rule, change, read).used),
      ...[...(state.policies?.values() ?? [])].filter(
        (policy) => rewritePolicy(policy, change, read).used,
      ),
    ],
    triggers: [...state.triggers].filter(([, item]) => {
      const definition = triggerCondition(item);
      return (
        tableKey(item.target) === key &&
        ((definition.columns?.includes(name) ?? false) ||
          (definition.when !== undefined &&
            rewriteRelation(definition.when, change, read, triggerEntries(table)).used))
      );
    }),
    uses,
    views: [...state.views.values()].filter(
      (item) => rewriteRelation(item.query, change, read).used,
    ),
  };
};

/** The foreign keys that reference the column `name` of `table`: a column list or the key. */
export const columnForeignKeys = (
  state: Structure,
  table: DatabaseTable,
  name: string,
): readonly ForeignKeyOf[] =>
  referencing(state, tableKey(table.identity)).filter(({ constraint, item, table: owner }) => {
    const listed = referencedColumns(constraint);
    return (
      (listed.length ? listed : (primaryKeyColumns(table) ?? [])).includes(name) &&
      (tableKey(owner.identity) !== tableKey(table.identity) || !ownColumns(item).includes(name))
    );
  });

/**
 * `ALTER TABLE … DROP COLUMN`. With `cascade`, the views that read the column, the foreign keys
 * that reference it, the generated columns that use it (with their own dependents), the triggers
 * that name it and the defaults that use a sequence it owns go too (ADR 0056 Decision 9.1);
 * without it, each of these refuses.
 */
export const dropColumn = (
  state: Structure,
  key: string,
  name: string,
  ifExists = false,
  cascade = false,
): Refusal | undefined => {
  let table = state.relations.get(key)!;
  let column = table.columns.find((item) => item.name === name);
  if (column === undefined) {
    return ifExists ? undefined : undeclaredColumn(table, name);
  }
  if (table.columns.length === 1) {
    return refusal(
      "IncompatibleChange",
      `${name} is the last column of table ${label(table.identity)}`,
      { column: name },
    );
  }
  let found = columnDependents(state, key, table, name);
  if (cascade) {
    for (const item of found.generated) {
      // An earlier one may have taken this one with it.
      if (state.relations.get(key)!.columns.some((one) => one.name === item.name)) {
        const refused = dropColumn(state, key, item.name, false, true);
        if (refused !== undefined) {
          return refused;
        }
      }
    }
    removeViews(
      state,
      found.views.map((view) => tableKey(view.identity)),
    );
    removeRules(state, found.rules);
    const publishing = new Set(found.publications.map((item) => item.name));
    dropMemberFrom(state.publications, publishing, key);
    dropMemberFrom(state.externalPublicationMembers, publishing, key);
    removeForeignKeys(state, found.foreign);
    if (found.functions.size) {
      const refused = dropFunctions(state, found.functions, true);
      if (refused !== undefined) {
        return refused;
      }
    }
    for (const [id, trigger] of found.triggers) {
      state.triggers.delete(id);
      moveComments(state, (kind, owner, item) =>
        kind === "trigger" && owner === key && item === trigger.name
          ? undefined
          : slot(kind, owner, item),
      );
    }
    for (const [sequenceKey, sequence] of state.sequences) {
      if (
        sequence.owner !== undefined &&
        tableKey(sequence.owner.table) === key &&
        sequence.owner.column === name
      ) {
        releaseSequence(state, sequenceKey);
      }
    }
    table = state.relations.get(key)!;
    column = table.columns.find((item) => item.name === name)!;
    found = columnDependents(state, key, table, name);
  }
  const { change, uses } = found;
  const depends = (what: string) =>
    refusal("DependentObject", `${what} depends on column ${name}`, { column: name });
  const view = found.views[0];
  if (view !== undefined) {
    return depends(`view ${label(view.identity)}`);
  }
  const ruled = found.rules[0];
  if (ruled !== undefined) {
    return depends(ruleLabel(state, ruled));
  }
  const foreign = found.foreign[0];
  if (foreign !== undefined) {
    return depends(`constraint ${foreign.item.name} of table ${label(foreign.table.identity)}`);
  }
  const generated = found.generated[0];
  if (generated !== undefined) {
    return depends(`generated column ${generated.name}`);
  }
  const trigger = found.triggers[0]?.[1];
  if (trigger !== undefined) {
    return depends(`trigger ${trigger.name}`);
  }
  const published = found.publications[0];
  if (published !== undefined) {
    return depends(`publication of table ${table.name} in publication ${published.name}`);
  }
  const reading = [...found.functions.values()][0];
  if (reading !== undefined) {
    return depends(`function ${reading}`);
  }
  const merging = mergeLimit(name, found.merging, "dropping it");
  if (merging !== undefined) {
    return merging;
  }
  const owned: string[] = [];
  for (const [sequenceKey, sequence] of state.sequences) {
    if (
      sequence.owner !== undefined &&
      tableKey(sequence.owner.table) === key &&
      sequence.owner.column === name
    ) {
      const user = sequenceUser(state, sequenceKey, (at, item) => at === key && item === name);
      if (user !== undefined) {
        return refusal(
          "DependentObject",
          `${user} depends on sequence ${label(sequence.identity)}, which column ${name} owns`,
          { column: name },
        );
      }
      owned.push(sequenceKey);
    }
  }

  const excludeUses = (item: Constraint) =>
    uses(properties(item)["elements"]) ||
    uses(properties(item)["where"]) ||
    strings(properties(item)["include"]).includes(name);
  // Every index and constraint of the table that involves the column goes with it (H5).
  const removed = new Set(
    namedConstraints(table).flatMap((item) => {
      const constraint = item.constraint;
      if (constraint === undefined) {
        return item.column === name ? [item.name] : [];
      }
      const involved =
        constraint.kind === "Check"
          ? uses(properties(constraint)["expression"])
          : constraint.kind === "Exclude"
            ? excludeUses(constraint)
            : indexedColumns(item).includes(name);
      return involved ? [item.name] : [];
    }),
  );
  const keeps = (item: Constraint) =>
    item.kind === "Check"
      ? !uses(properties(item)["expression"])
      : item.kind === "Exclude"
        ? !excludeUses(item)
        : ![
            ...strings(properties(item)["columns"]),
            ...strings(properties(item)["include"]),
          ].includes(name);
  const dropsKey = primaryKeyColumns(table)?.includes(name) ?? false;
  const keyColumns = dropsKey ? primaryKeyColumns(table)! : [];
  const columns: DatabaseColumn[] = table.columns
    .filter((item) => item.name !== name)
    .map((item) => {
      const constraints = item.constraints.filter(
        (constraint) => constraint.kind !== "Check" || keeps(constraint),
      );
      // PostgreSQL keeps the other columns of a dropped primary key NOT NULL.
      return keyColumns.includes(item.name) &&
        !constraints.some((constraint) => constraint.kind === "NotNull")
        ? { ...item, constraints: [...constraints, { kind: "NotNull", properties: {} }] }
        : { ...item, constraints };
    });
  const next: DatabaseTable = {
    ...table,
    columns,
    constraints: [
      ...table.constraints.filter(keeps),
      // A CHECK written on the column that does not read it stays on the table.
      ...column.constraints.filter(
        (item) =>
          item.kind === "Check" &&
          !expressionColumns(properties(item)["expression"]).includes(name),
      ),
    ],
  };
  const indexes = state.tableIndexes.get(key) ?? [];
  const kept = indexes.filter((index) => !rewriteIndex(state, table, index, change).used);
  const gone = new Set([
    ...owned,
    ...indexes
      .filter((index) => !kept.includes(index))
      .map((index) => tableKey(relationIdentity(table.identity.schema, index.name))),
  ]);
  setIndexes(state, key, kept);
  // The statistics that read the column go with it, as its indexes do (`CASCADE` or not).
  for (const [id, item] of state.statistics ?? []) {
    if (tableKey(item.target) === key && rewriteStatistics(item, change, found.read).used) {
      state.statistics!.delete(id);
    }
  }
  state.relations.set(key, withSettledIndexProperties(state, next));
  for (const sequenceKey of owned) {
    state.sequences.delete(sequenceKey);
  }
  moveComments(state, (kind, owner, item) =>
    (owner === key &&
      (((kind === "column" || isIdentitySequenceKind(kind!)) && item === name) ||
        (kind === "constraint" && removed.has(item!)))) ||
    ((kind === "index" || kind === "sequence") && gone.has(owner))
      ? undefined
      : slot(kind, owner, item),
  );
  return undefined;
};

/** An `ALTER COLUMN` action other than `SET DEFAULT`, with its types and expressions resolved. */
export type ColumnAlteration =
  | { readonly _tag: "DropNotNull" }
  | {
      readonly _tag: "DropDefault" | "DropExpression" | "DropIdentity" | "SetNotNull";
      /** `IF EXISTS` of `DROP EXPRESSION` and `DROP IDENTITY`: no effect when there is none. */
      readonly ifExists?: true;
    }
  | { readonly _tag: "SetExpression"; readonly expression: Expression }
  | {
      readonly _tag: "AlterColumnType";
      readonly collation?: string;
      readonly collationSchema?: string;
      readonly dataType: DataType;
      readonly using?: Expression;
    }
  | { readonly _tag: "AddIdentity"; readonly constraint: Constraint }
  | { readonly _tag: "SetIdentity"; readonly changes: readonly AlterIdentityChange[] }
  | { readonly _tag: "SetStorage"; readonly storage: string }
  | { readonly _tag: "SetCompression"; readonly compression: string }
  | { readonly _tag: "SetStatistics"; readonly target?: string }
  | {
      readonly _tag: "ResetColumnOptions" | "SetColumnOptions";
      readonly parameters: readonly StorageParameter[];
    };

const integerTypes: readonly string[] = ["smallint", "integer", "bigint"];

const isIntegerType = (type: DataType): boolean =>
  type.schema === undefined && type.dimensions === undefined && integerTypes.includes(type.name);

/** The column with its NOT NULL entry `entry`, put after its collation if it had none. */
const withNotNullEntry = (column: DatabaseColumn, entry: Constraint): DatabaseColumn =>
  column.constraints.some((item) => item.kind === "NotNull")
    ? {
        ...column,
        constraints: column.constraints.map((item) => (item.kind === "NotNull" ? entry : item)),
      }
    : {
        ...column,
        constraints: [
          ...column.constraints.filter((item) => isLeadingKind(item.kind)),
          entry,
          ...column.constraints.filter((item) => !isLeadingKind(item.kind)),
        ],
      };

/** The column with its NOT NULL constraint added, after its collation. */
const withNotNull = (column: DatabaseColumn): DatabaseColumn =>
  column.constraints.some((item) => item.kind === "NotNull")
    ? column
    : withNotNullEntry(column, { kind: "NotNull", properties: {} });

/** `item` without the property `keys`; the same constraint when it has none of them. */
const withoutProperties = (item: Constraint, keys: readonly string[]): Constraint =>
  keys.some((key) => key in item.properties)
    ? {
        ...item,
        properties: Object.fromEntries(
          Object.entries(item.properties).filter(([key]) => !keys.includes(key)),
        ),
      }
    : item;

/** The name PostgreSQL gives the NOT NULL constraint of a column: the entry's own or the derived one. */
const notNullNameOf = (table: DatabaseTable, column: string, entry: Constraint | undefined) =>
  (entry === undefined ? undefined : (properties(entry)["name"] as string | undefined)) ??
  notNullName(table.name, column);

const without = (column: DatabaseColumn, kind: string): DatabaseColumn => ({
  ...column,
  constraints: column.constraints.filter((item) => item.kind !== kind),
});

/**
 * The identity after `changes`. PostgreSQL keeps every value a change does not set, so the
 * resolved sequence is changed and its defaults are left out again.
 */
const changedIdentity = (
  identity: Constraint,
  dataType: DatabaseColumn["dataType"],
  changes: readonly AlterIdentityChange[],
): Constraint => {
  const {
    generation,
    name,
    [sequenceNameProperty]: record,
    [sequencePersistenceProperty]: persistence,
    ...written
  } = properties(identity);
  const resolved = identitySequence(written as Record<string, SchemaValue>, dataType);
  const values: Record<string, SchemaValue> =
    resolved === undefined
      ? (written as Record<string, SchemaValue>)
      : sequenceProperties([
          { _tag: "Increment", value: String(resolved.increment) },
          { _tag: "MinValue", value: String(resolved.minValue) },
          { _tag: "MaxValue", value: String(resolved.maxValue) },
          { _tag: "Start", value: String(resolved.start) },
          { _tag: "Cache", value: String(resolved.cache) },
          { _tag: "Cycle", cycle: resolved.cycle },
        ]);
  let nextGeneration = generation;
  const options: SequenceOption[] = [];
  for (const change of changes) {
    if (change._tag === "Generation") {
      nextGeneration = change.generation;
      continue;
    }
    if (
      change._tag === "Restart" ||
      change._tag === "SequenceName" ||
      change._tag === "Persistence"
    ) {
      continue;
    }
    if (change._tag === "NoMinValue") {
      delete values["minValue"];
    } else if (change._tag === "NoMaxValue") {
      delete values["maxValue"];
    } else if (change._tag === "Cycle" && !change.cycle) {
      delete values["cycle"];
    }
    options.push(change);
  }
  return {
    ...identity,
    properties: {
      ...(name === undefined ? {} : { name: name as SchemaValue }),
      ...(record === undefined ? {} : { [sequenceNameProperty]: record as SchemaValue }),
      ...(persistence === undefined
        ? {}
        : { [sequencePersistenceProperty]: persistence as SchemaValue }),
      generation: nextGeneration as SchemaValue,
      ...canonicalSequenceValues(
        { ...values, ...sequenceProperties(options) },
        String((dataType as unknown as DataType | null)?.name),
      ),
    },
  };
};

/** What depends on the column in a way that PostgreSQL refuses a new type for. */
const retypeDependent = (
  state: Structure,
  table: DatabaseTable,
  name: string,
): string | undefined => {
  const found = columnDependents(state, tableKey(table.identity), table, name);
  const view = found.views[0];
  if (view !== undefined) {
    return `view ${label(view.identity)}`;
  }
  const generated = found.generated[0];
  if (generated !== undefined) {
    return `generated column ${generated.name}`;
  }
  const trigger = found.triggers[0]?.[1];
  if (trigger !== undefined) {
    return `trigger ${trigger.name}`;
  }
  const reading = [...found.functions.values()][0];
  return reading === undefined ? undefined : `function ${reading}`;
};

/** The column after `change`, or why PostgreSQL refuses it. Row-dependent changes are not checked. */
const alteredColumn = (
  state: Structure,
  table: DatabaseTable,
  column: DatabaseColumn,
  change: Exclude<ColumnAlteration, { readonly _tag: "DropNotNull" }>,
): DatabaseColumn | Refusal => {
  const name = column.name;
  const find = (kind: string) => column.constraints.find((item) => item.kind === kind);
  const identity = find("Identity");
  const generated = find("Generated");
  const incompatible = (reason: string) =>
    refusal("IncompatibleChange", `column ${name} ${reason}`, { column: name });
  const undeclaredIn = (expression: Expression) => {
    const unknown = expressionColumns(expression).find(
      (item) => item !== table.name && !table.columns.some((other) => other.name === item),
    );
    return unknown === undefined ? undefined : undeclaredColumn(table, unknown);
  };
  switch (change._tag) {
    case "DropDefault":
      return identity !== undefined
        ? incompatible("is an identity column; DROP IDENTITY removes its values")
        : generated !== undefined
          ? incompatible("is a generated column; DROP EXPRESSION removes its expression")
          : without(column, "Default");
    case "SetNotNull": {
      if ((primaryKeyColumns(table) ?? []).includes(name)) {
        return column;
      }
      const entry = find("NotNull");
      if (entry !== undefined && properties(entry)["noInherit"] === true) {
        return refusal(
          "IncompatibleChange",
          `cannot change NO INHERIT status of NOT NULL constraint "${notNullNameOf(table, name, entry)}" on relation "${table.name}"`,
          { column: name },
        );
      }
      // PostgreSQL validates a NOT VALID constraint that `SET NOT NULL` finds.
      return entry !== undefined && properties(entry)["notValid"] === true
        ? withNotNullEntry(column, withoutProperties(entry, ["notValid"]))
        : withNotNull(column);
    }
    case "DropIdentity":
      if (identity === undefined) {
        return incompatible("is not an identity column");
      }
      // PostgreSQL keeps the column NOT NULL.
      return without(
        (primaryKeyColumns(table) ?? []).includes(name) ? column : withNotNull(column),
        "Identity",
      );
    case "DropExpression":
      if (generated === undefined) {
        return incompatible("is not a generated column");
      }
      return properties(generated)["storage"] === "STORED"
        ? without(column, "Generated")
        : incompatible("is a virtual generated column, whose expression cannot be dropped");
    case "SetExpression": {
      if (generated === undefined) {
        return incompatible("is not a generated column");
      }
      return (
        undeclaredIn(change.expression) ?? {
          ...column,
          constraints: column.constraints.map((item) =>
            item === generated
              ? {
                  ...item,
                  properties: {
                    ...item.properties,
                    expression: change.expression as unknown as SchemaValue,
                  },
                }
              : item,
          ),
        }
      );
    }
    case "AddIdentity": {
      const type = column.dataType as unknown as DataType | null;
      const notNull = namedConstraints(table).some(
        (item) => item.kind === "NotNull" && item.column === name,
      );
      const reason =
        identity !== undefined
          ? "is already an identity column"
          : generated !== undefined
            ? "is a generated column"
            : find("Default") !== undefined
              ? "already has a default"
              : !notNull
                ? "must be NOT NULL before it becomes an identity column"
                : type !== null && !isIntegerType(type)
                  ? "is not smallint, integer or bigint, as an identity column must be"
                  : undefined;
      if (reason !== undefined) {
        return incompatible(reason);
      }
      const added = {
        ...column,
        constraints: [
          ...column.constraints,
          identityInTable(
            change.constraint,
            table.name,
            name,
            table.options?.[unloggedOption] === true,
          ),
        ],
      };
      return (
        identityNameProblem(
          state,
          { ...table, columns: table.columns.map((item) => (item === column ? added : item)) },
          [name],
        ) ?? added
      );
    }
    case "SetIdentity":
      // PostgreSQL's parser takes `SET SEQUENCE NAME`, `SET LOGGED` and `SET UNLOGGED`; the
      // sequence code refuses them (42601 and XX000).
      if (identity !== undefined) {
        const refused = change.changes.find(
          (item) => item._tag === "SequenceName" || item._tag === "Persistence",
        );
        if (refused !== undefined) {
          return refusal(
            "IncompatibleChange",
            refused._tag === "SequenceName"
              ? "invalid sequence option SEQUENCE NAME"
              : `option "${refused.unlogged ? "unlogged" : "logged"}" not recognized`,
            { column: name },
          );
        }
      }
      if (identity === undefined) {
        return incompatible("is not an identity column");
      }
      {
        const next = changedIdentity(identity, column.dataType, change.changes);
        const restart = change.changes.find((item) => item._tag === "Restart")?.value;
        const resolved = identitySequence(
          next.properties as Record<string, SchemaValue>,
          column.dataType,
        );
        if (restart !== undefined && resolved !== undefined) {
          const value = BigInt(restart);
          if (value < resolved.minValue) {
            return refusal(
              "IncompatibleChange",
              `RESTART value (${value}) cannot be less than MINVALUE (${resolved.minValue})`,
              { column: name },
            );
          }
          if (value > resolved.maxValue) {
            return refusal(
              "IncompatibleChange",
              `RESTART value (${value}) cannot be greater than MAXVALUE (${resolved.maxValue})`,
              { column: name },
            );
          }
        }
        return {
          ...column,
          constraints: column.constraints.map((item) => (item === identity ? next : item)),
        };
      }
    case "SetStorage":
    case "SetCompression":
    case "SetStatistics":
    case "SetColumnOptions":
    case "ResetColumnOptions": {
      const type = column.dataType as unknown as DataType | null;
      const [kind, checked] =
        change._tag === "SetStorage"
          ? [storageKind, storageEntry(type, change.storage)]
          : change._tag === "SetCompression"
            ? [compressionKind, compressionEntry(type, change.compression)]
            : change._tag === "SetStatistics"
              ? [statisticsKind, statisticsEntry(change.target)]
              : [
                  optionsKind,
                  optionsEntry(
                    find(optionsKind),
                    change.parameters,
                    change._tag === "ResetColumnOptions",
                  ),
                ];
      return "refusal" in checked
        ? refusal("IncompatibleChange", checked.refusal, { column: name })
        : { ...column, constraints: withLeadingEntry(column.constraints, kind, checked.entry) };
    }
    case "AlterColumnType": {
      const before = column.dataType as unknown as DataType | null;
      const after = change.dataType;
      if (change.using !== undefined) {
        const unknown = undeclaredIn(change.using);
        if (unknown !== undefined) {
          return unknown;
        }
        if (generated !== undefined) {
          return incompatible("is a generated column, whose type changes without USING");
        }
      } else if (
        before !== null &&
        !retypableWithoutUsing(before, after, [...(state.casts?.values() ?? [])])
      ) {
        return incompatible(
          `has type ${dataTypeLabel(before)}, which PostgreSQL does not cast to ${dataTypeLabel(after)} without USING`,
        );
      }
      if (identity !== undefined && !isIntegerType(after)) {
        return incompatible("is an identity column, which must stay smallint, integer or bigint");
      }
      const dependent = retypeDependent(state, table, name);
      if (dependent !== undefined) {
        return refusal("DependentObject", `${dependent} depends on column ${name}`, {
          column: name,
        });
      }
      // PostgreSQL 18.7 refuses it with 0A000 (`ATExecAlterColumnType`, tablecmds.c).
      const ruled = columnDependents(state, tableKey(table.identity), table, name).rules[0];
      if (ruled !== undefined) {
        return refusal(
          "IncompatibleChange",
          `cannot alter type of a column used ${isPolicy(ruled) ? "in a policy definition" : "by a view or rule"}: ${ruleLabel(state, ruled)} depends on column ${name}`,
          { column: name },
        );
      }
      // PostgreSQL 18.7 refuses a column of a column list too (`ATExecAlterColumnType`, tablecmds.c).
      const published = columnDependents(state, tableKey(table.identity), table, name)
        .publications[0];
      if (published !== undefined) {
        return refusal(
          "IncompatibleChange",
          `cannot alter type of a column used by a publication WHERE clause: publication of table ${table.name} in publication ${published.name} depends on column "${name}"`,
          { column: name },
        );
      }
      const merging = mergeLimit(
        name,
        columnDependents(state, tableKey(table.identity), table, name).merging,
        "changing its type",
      );
      if (merging !== undefined) {
        return merging;
      }
      // Without COLLATE the column takes the collation of its new type, and PostgreSQL gives it the
      // storage and compression of its new type; the statistics target and the options stay.
      return {
        ...column,
        constraints: [
          ...(change.collation === undefined ||
          (change.collation === "default" && change.collationSchema === undefined)
            ? []
            : collateEntries({
                collation: change.collation,
                collationSchema: change.collationSchema,
              })),
          ...column.constraints.filter(
            (item) =>
              item.kind !== collateKind &&
              item.kind !== storageKind &&
              item.kind !== compressionKind,
          ),
        ],
        dataType: after as unknown as DatabaseColumn["dataType"],
      };
    }
  }
};

/**
 * Whether `DROP EXPRESSION IF EXISTS` or `DROP IDENTITY IF EXISTS` finds nothing to drop on the
 * column: PostgreSQL only gives a notice, so the action has no effect. A virtual generated column
 * still refuses.
 */
export const skipsColumnDrop = (
  column: DatabaseColumn,
  change: { readonly _tag: string; readonly ifExists?: true },
): boolean =>
  change.ifExists === true &&
  ((change._tag === "DropExpression" &&
    !column.constraints.some((item) => item.kind === "Generated")) ||
    (change._tag === "DropIdentity" &&
      !column.constraints.some((item) => item.kind === "Identity")));

/**
 * Whether an `IF [NOT] EXISTS` action of a statement that applied found nothing to do on the table
 * as it was before: it gives no step and no cost. `ADD COLUMN IF NOT EXISTS` over a column that the
 * same statement drops earlier in PostgreSQL's pass order (`actions`) adds one: it is not skipped.
 */
export const skippedAction = (
  table: DatabaseTable,
  action: AlterTableStatementAction,
  actions: readonly AlterTableStatementAction[],
): boolean => {
  switch (action._tag) {
    case "AddColumn":
      return (
        action.ifNotExists === true &&
        table.columns.some((item) => item.name === action.column.name) &&
        !actions.some((item) => item._tag === "DropColumn" && item.column === action.column.name)
      );
    case "DropColumn":
      return action.ifExists === true && !table.columns.some((item) => item.name === action.column);
    case "DropConstraint":
      return (
        action.ifExists === true &&
        !namedConstraints(table).some((item) => item.name === action.name)
      );
    case "DropExpression":
    case "DropIdentity": {
      const column = table.columns.find((item) => item.name === action.column);
      return column !== undefined && skipsColumnDrop(column, action);
    }
    default:
      return false;
  }
};

export const alterColumn = (
  state: Structure,
  key: string,
  name: string,
  change: ColumnAlteration,
): Refusal | undefined => {
  const table = state.relations.get(key)!;
  const column = table.columns.find((item) => item.name === name);
  if (column === undefined) {
    return undeclaredColumn(table, name);
  }
  if (change._tag === "DropNotNull") {
    if (inReplicaIdentity(state, table, name)) {
      return refusal(
        "IncompatibleChange",
        `column "${name}" is in index used as replica identity`,
        {
          column: name,
        },
      );
    }
    const target = namedConstraints(table).find(
      (item) => item.kind === "NotNull" && item.column === name,
    );
    return target === undefined ? undefined : dropConstraint(state, key, target.name);
  }
  if (skipsColumnDrop(column, change)) {
    return undefined;
  }
  const next = alteredColumn(state, table, column, change);
  if ("reason" in next) {
    return next;
  }
  state.relations.set(key, {
    ...table,
    columns: table.columns.map((item) => (item === column ? next : item)),
  });
  if (change._tag === "AlterColumnType") {
    resetRebuiltStates(state, key, name);
  }
  // The sequence goes, with its access list: a later identity column gets a new one.
  if (change._tag === "DropIdentity") {
    moveComments(state, (kind, owner, member) =>
      isIdentitySequenceKind(kind) && owner === key && member === name
        ? undefined
        : slot(kind, owner, member),
    );
  }
  return undefined;
};

/** The columns of a unique index that a foreign key can reference: complete, of columns only. */
const indexKey = (index: DatabaseIndex): readonly string[] | undefined => {
  const columns = index.terms.map((term) =>
    termColumn((term as { readonly expression: unknown }).expression as Expression),
  );
  return index.unique && index.where === null && columns.every((item) => item !== undefined)
    ? (columns as readonly string[])
    : undefined;
};

/** The column sets a foreign key can reference: keys and complete unique indexes of columns. */
const keysOf = (
  state: Structure,
  table: DatabaseTable,
  without?: NamedConstraint,
  withoutIndexes?: ReadonlySet<DatabaseIndex>,
) => [
  ...namedConstraints(table).flatMap((item) =>
    (item.kind === "PrimaryKey" || item.kind === "Unique") &&
    item.constraint !== without?.constraint &&
    // A key WITHOUT OVERLAPS is not unique on its columns: only a PERIOD foreign key uses it.
    (item.constraint === undefined || !isTemporalKey(item.constraint))
      ? [ownColumns(item)]
      : [],
  ),
  ...(state.tableIndexes.get(tableKey(table.identity)) ?? []).flatMap((index) => {
    const columns = withoutIndexes?.has(index) ? undefined : indexKey(index);
    return columns === undefined ? [] : [columns];
  }),
];

/** The constraint of the table that `name` denotes, or why it denotes none. */
const constraintNamed = (
  state: Structure,
  table: DatabaseTable,
  name: string,
): NamedConstraint | Refusal => {
  const key = tableKey(table.identity);
  const found = namedConstraints(table).filter((item) => item.name === name);
  if (found.length > 1) {
    return refusal("IncompatibleChange", `several constraints have the name ${name}`);
  }
  if (found.length === 1) {
    return found[0]!;
  }
  return constraintTrigger(state, key, name) === undefined
    ? refusal("UndeclaredConstraint", `table ${label(table.identity)} has no constraint ${name}`, {
        missing: missingConstraint(key, name),
      })
    : refusal("WrongObjectKind", `${name} is a constraint trigger`);
};

/** The foreign keys that need the unique or primary key constraint `target` of `table`. */
export const constraintForeignKeys = (
  state: Structure,
  table: DatabaseTable,
  target: NamedConstraint,
): readonly ForeignKeyOf[] => {
  if (target.kind !== "PrimaryKey" && target.kind !== "Unique") {
    return [];
  }
  const columns = ownColumns(target);
  const temporal = target.constraint !== undefined && isTemporalKey(target.constraint);
  const served = keysOf(state, table, target).some((item) => sameSet(item, columns));
  return referencing(state, tableKey(table.identity)).filter(({ constraint }) => {
    if ((properties(constraint)["period"] === true) !== temporal) {
      return false;
    }
    const listed = referencedColumns(constraint);
    return listed.length ? !served && sameSet(listed, columns) : target.kind === "PrimaryKey";
  });
};

/** Removes from the partitions of `key`, recursively, the clones of the key `kind` with `definition`. */
const dropKeyClones = (state: Structure, key: string, kind: string, definition: string): void => {
  for (const childKey of partitionChildren(state.relations, key)) {
    const child = state.relations.get(childKey)!;
    const clone = keyConstraintsOf(child).find(
      (item) =>
        item.kind === kind && keyParents(item.constraint) > 0 && keyDefinition(item) === definition,
    );
    if (clone !== undefined) {
      state.relations.set(
        childKey,
        withSettledIndexProperties(state, {
          ...child,
          constraints: child.constraints.filter((item) => item !== clone.constraint),
        }),
      );
      moveComments(state, (type, owner, item) =>
        type === "constraint" && owner === childKey && item === clone.name
          ? undefined
          : slot(type, owner, item),
      );
    }
    dropKeyClones(state, childKey, kind, definition);
  }
};

/**
 * `ALTER TABLE … DROP CONSTRAINT`. With `cascade`, the foreign keys that need a dropped unique or
 * primary key go with it (the constraint only); without it they refuse.
 */
export const dropConstraint = (
  state: Structure,
  key: string,
  name: string,
  ifExists = false,
  cascade = false,
): Refusal | undefined => {
  let table = state.relations.get(key)!;
  const target = constraintNamed(state, table, name);
  if ("reason" in target) {
    // A constraint trigger of that name is still `WrongObjectKind`.
    return ifExists && target.code === "UndeclaredConstraint" ? undefined : target;
  }
  if (
    hasOwnIndex(target.kind) &&
    target.constraint !== undefined &&
    keyParents(target.constraint) > 0
  ) {
    return refusal(
      "IncompatibleChange",
      `cannot drop inherited constraint ${JSON.stringify(name)} of relation ${JSON.stringify(table.name)}`,
    );
  }
  if (
    target.constraint !== undefined &&
    isForeignKey(target.constraint) &&
    isForeignKeyClone(target.constraint)
  ) {
    // A clone on a partition, or a constraint per referenced partition (ADR 0056 Decision 5.8).
    return refusal(
      "IncompatibleChange",
      `cannot drop inherited constraint ${JSON.stringify(name)} of relation ${JSON.stringify(table.name)}`,
    );
  }
  const foreign = constraintForeignKeys(state, table, target);
  if (foreign.length && !cascade) {
    return refusal(
      "DependentObject",
      `constraint ${foreign[0]!.item.name} of table ${label(foreign[0]!.table.identity)} depends on constraint ${name}`,
    );
  }
  if (hasOwnIndex(target.kind) && isPartitioned(table)) {
    // The clones of a key go with it, `ONLY` or not (checked natively).
    const wanted = keyConstraintsOf(table).find((item) => item.constraint === target.constraint);
    if (wanted !== undefined) {
      dropKeyClones(state, key, wanted.kind, keyDefinition(wanted));
    }
  }
  if (foreign.length) {
    removeForeignKeys(state, foreign);
    // A foreign key of this table may have been among them.
    table = state.relations.get(key)!;
  }
  let next: DatabaseTable;
  if (target.kind === "NotNull") {
    const column = table.columns.find((item) => item.name === target.column)!;
    const reason = (primaryKeyColumns(table) ?? []).includes(column.name)
      ? "in the primary key"
      : column.constraints.some((item) => item.kind === "Identity")
        ? "an identity column"
        : undefined;
    if (reason !== undefined) {
      return refusal(
        "IncompatibleChange",
        `column ${column.name} is ${reason} and stays NOT NULL`,
        {
          column: column.name,
        },
      );
    }
    next = {
      ...table,
      columns: table.columns.map((item) =>
        item === column
          ? { ...item, constraints: item.constraints.filter((one) => one.kind !== "NotNull") }
          : item,
      ),
    };
  } else {
    // PostgreSQL keeps the columns of a dropped primary key NOT NULL.
    const keyColumns = target.kind === "PrimaryKey" ? ownColumns(target) : [];
    next = {
      ...table,
      columns: table.columns.map((column) => {
        const constraints = column.constraints.filter((item) => item !== target.constraint);
        return keyColumns.includes(column.name) &&
          !constraints.some((item) => item.kind === "NotNull" || item.kind === "Identity")
          ? {
              ...column,
              constraints: [
                ...constraints.filter((item) => isLeadingKind(item.kind)),
                { kind: "NotNull", properties: {} },
                ...constraints.filter((item) => !isLeadingKind(item.kind)),
              ],
            }
          : { ...column, constraints };
      }),
      constraints: table.constraints.filter((item) => item !== target.constraint),
    };
  }
  state.relations.set(key, withSettledIndexProperties(state, next));
  moveComments(state, (kind, owner, item) =>
    kind === "constraint" && owner === key && item === name ? undefined : slot(kind, owner, item),
  );
  return undefined;
};

/** Why `name` cannot be given to a constraint of the table; `indexed` for a key. */
const takenConstraintName = (
  state: Structure,
  table: DatabaseTable,
  name: string,
  indexed: boolean,
): Refusal | undefined => {
  const taken =
    tableConstraintNames(table).some((item) => item.name === name) ||
    constraintTrigger(state, tableKey(table.identity), name) !== undefined;
  const holder = indexed
    ? holderOfName(state, relationIdentity(table.identity.schema, name))
    : undefined;
  return taken
    ? refusal(
        "DuplicateConstraintName",
        `table ${label(table.identity)} already declares constraint ${JSON.stringify(name)}`,
      )
    : holder === undefined
      ? undefined
      : refusal("DuplicateConstraintName", `the name ${name} is taken by ${holder}`);
};

export const renameConstraint = (
  state: Structure,
  key: string,
  name: string,
  to: string,
): Refusal | undefined => {
  const table = state.relations.get(key)!;
  const target = constraintNamed(state, table, name);
  if ("reason" in target) {
    return target;
  }
  const taken = takenConstraintName(state, table, to, hasOwnIndex(target.kind));
  if (taken !== undefined) {
    return taken;
  }
  state.relations.set(
    key,
    hasOwnIndex(target.kind)
      ? withRenamedIndexProperties(nameConstraint(table, target, to), name, to)
      : nameConstraint(table, target, to),
  );
  moveComments(state, (kind, owner, item) =>
    slot(kind, owner, kind === "constraint" && owner === key && item === name ? to : item),
  );
  return undefined;
};

/**
 * `ADD [CONSTRAINT name] { UNIQUE | PRIMARY KEY } USING INDEX index [deferrability]` (ADR 0056
 * Decision 10.3), with the checks of `transformIndexConstraint` (`parse_utilcmd.c`) in its order,
 * checked natively on PostgreSQL 18.7. The index becomes the constraint's own: it takes the
 * constraint's name, and its `INCLUDE`, `WITH`, `TABLESPACE` and `NULLS NOT DISTINCT` become the
 * constraint's properties. A `PRIMARY KEY` makes its columns NOT NULL, as the model of a key does.
 */
export const addKeyUsingIndex = (
  state: Structure,
  key: string,
  action: Extract<AlterTableStatementAction, { readonly _tag: "AddConstraintUsingIndex" }>,
): Refusal | undefined => {
  const table = state.relations.get(key)!;
  const schema = table.identity.schema;
  const indexKey = tableKey(relationIdentity(schema, action.index));
  const incompatible = (reason: string) => refusal("IncompatibleChange", reason);
  const plain = state.indexes.get(indexKey);
  const owner = [...state.relations.values()].find(
    (other) =>
      other.identity.schema === schema &&
      namedConstraints(other).some((item) => item.name === action.index && hasOwnIndex(item.kind)),
  );
  if (plain === undefined && owner === undefined) {
    return holderOfName(state, relationIdentity(schema, action.index)) === undefined
      ? refusal("UndeclaredIndex", `index "${action.index}" does not exist`)
      : incompatible(`"${action.index}" is not an index`);
  }
  if ((plain !== undefined && plain.table !== key) || (owner !== undefined && owner !== table)) {
    return incompatible(`index "${action.index}" does not belong to table "${table.name}"`);
  }
  if (plain === undefined) {
    return incompatible(`index "${action.index}" is already associated with a constraint`);
  }
  const index = plain.index;
  if (!index.unique) {
    return incompatible(`"${action.index}" is not a unique index`);
  }
  const terms = index.terms as readonly { readonly [key: string]: SchemaValue }[];
  const columns = terms.map((term) => termColumn(term["expression"] as unknown as Expression));
  if (columns.some((column) => column === undefined)) {
    return incompatible(`index "${action.index}" contains expressions`);
  }
  if (index.where !== null) {
    return incompatible(`"${action.index}" is a partial index`);
  }
  // PostgreSQL accepts the default sort order, null order, operator class and collation written out;
  // the model omits the first three when they are the default.
  const unordered = terms.findIndex((term, at) => {
    const collation = table.columns
      .find((column) => column.name === columns[at])
      ?.constraints.find((item) => item.kind === collateKind)?.properties["collation"];
    return (
      (term["expression"] as unknown as Expression)._tag === "CollateExpression" ||
      Object.keys(term).some(
        (property) =>
          !(
            property === "expression" ||
            (property === "collation" && term[property] === "default")
          ) && !(property === "collation" && term[property] === collation),
      )
    );
  });
  if (unordered >= 0) {
    return incompatible(
      `index "${action.index}" column number ${unordered + 1} does not have default sorting behavior`,
    );
  }
  const name = action.name ?? action.index;
  if (name !== action.index) {
    const holder = holderOfName(state, relationIdentity(schema, name));
    if (holder !== undefined) {
      return refusal("RelationNameCollision", `relation "${name}" already exists`);
    }
  }
  if (action.key === "PrimaryKey") {
    if (primaryKeyColumns(table) !== undefined) {
      return incompatible(`multiple primary keys for table "${table.name}" are not allowed`);
    }
    for (const column of table.columns.filter((item) => columns.includes(item.name))) {
      const entry = column.constraints.find((item) => item.kind === "NotNull");
      if (entry !== undefined && properties(entry)["notValid"] === true) {
        return incompatible(
          `incompatible NOT VALID constraint "${notNullNameOf(table, column.name, entry)}" on relation "${table.name}"`,
        );
      }
      if (entry !== undefined && properties(entry)["noInherit"] === true) {
        return incompatible(
          `cannot change NO INHERIT status of NOT NULL constraint "${notNullNameOf(table, column.name, entry)}" on relation "${table.name}"`,
        );
      }
    }
  }
  if (state.comments.has(JSON.stringify(slot("index", indexKey, undefined)))) {
    return incompatible(
      `index "${action.index}" has a comment, which the model cannot keep on the index of a constraint`,
    );
  }
  const taken = takenConstraintName(state, table, name, false);
  if (taken !== undefined) {
    return taken;
  }
  const options = (index.options ?? {}) as Readonly<Record<string, SchemaValue>>;
  const constraint: Constraint = {
    kind: action.key,
    properties: {
      columns: columns as string[],
      name,
      ...(options[nullsNotDistinctOption] === true ? { nulls: "NOT DISTINCT" } : {}),
      ...(options[includeOption] === undefined ? {} : { include: options[includeOption] }),
      ...(options[parametersOption] === undefined ? {} : { parameters: options[parametersOption] }),
      ...(options[tablespaceOption] === undefined ? {} : { tablespace: options[tablespaceOption] }),
      ...(options[dependsOnOption] === undefined ? {} : { dependsOn: options[dependsOnOption] }),
      ...deferrabilityProperties(action),
    },
  };
  setIndexes(
    state,
    key,
    (state.tableIndexes.get(key) ?? []).filter((item) => item !== index),
  );
  state.relations.set(
    key,
    withSettledIndexProperties(
      state,
      withRenamedIndexProperties(
        { ...table, constraints: [...table.constraints, constraint] },
        action.index,
        name,
      ),
    ),
  );
  return undefined;
};

/**
 * `CREATE TABLE`: the column with the table-level `NOT NULL` `added` merged into its own, as
 * PostgreSQL merges them (always valid in a new table), or why they conflict.
 */
export const createdNotNull = (
  column: DatabaseColumn,
  added: Constraint,
): DatabaseColumn | string => {
  const entry = column.constraints.find((item) => item.kind === "NotNull");
  const { notValid: _valid, ...written } = properties(added);
  if (entry === undefined) {
    return withNotNullEntry(column, {
      kind: "NotNull",
      properties: written as Constraint["properties"],
    });
  }
  const was = properties(entry)["name"];
  const now = written["name"];
  if (was !== undefined && now !== undefined && was !== now) {
    return `conflicting not-null constraint names "${String(was)}" and "${String(now)}"`;
  }
  if ((properties(entry)["noInherit"] === true) !== (written["noInherit"] === true)) {
    return `conflicting NO INHERIT declaration for not-null constraint on column "${column.name}"`;
  }
  return withNotNullEntry(column, {
    kind: "NotNull",
    properties: { ...entry.properties, ...(now === undefined ? {} : { name: now as string }) },
  });
};

/**
 * `ALTER TABLE … ADD [CONSTRAINT name] NOT NULL column [NO INHERIT] [NOT VALID]`. A column that
 * has a NOT NULL constraint keeps it when the new one is compatible and is refused otherwise, as
 * PostgreSQL 18 does (checked natively).
 */
export const addNotNull = (
  state: Structure,
  key: string,
  columnName: string,
  added: Constraint,
): Refusal | undefined => {
  const table = state.relations.get(key)!;
  const column = table.columns.find((item) => item.name === columnName);
  if (column === undefined) {
    return undeclaredColumn(table, columnName);
  }
  const entry = column.constraints.find((item) => item.kind === "NotNull");
  const implied =
    entry === undefined &&
    ((primaryKeyColumns(table) ?? []).includes(columnName) ||
      column.constraints.some((item) => item.kind === "Identity"));
  const name = properties(added)["name"] as string | undefined;
  if (entry === undefined && !implied) {
    const taken = name === undefined ? undefined : takenConstraintName(state, table, name, false);
    if (taken !== undefined) {
      return taken;
    }
    state.relations.set(key, {
      ...table,
      columns: table.columns.map((item) =>
        item === column ? withNotNullEntry(column, added) : item,
      ),
    });
    return undefined;
  }
  const existing = notNullNameOf(table, columnName, entry);
  const incompatible = (reason: string) =>
    refusal("IncompatibleChange", reason, { column: columnName });
  if (name !== undefined && name !== existing) {
    return incompatible(
      `cannot create not-null constraint "${name}" on column "${columnName}" of table "${table.name}"`,
    );
  }
  if (
    (entry !== undefined && properties(entry)["noInherit"] === true) !==
    (properties(added)["noInherit"] === true)
  ) {
    return incompatible(
      `cannot change NO INHERIT status of NOT NULL constraint "${existing}" on relation "${table.name}"`,
    );
  }
  return entry !== undefined &&
    properties(entry)["notValid"] === true &&
    properties(added)["notValid"] !== true
    ? incompatible(`incompatible NOT VALID constraint "${existing}" on relation "${table.name}"`)
    : undefined;
};

/** `constraintNamed`, with PostgreSQL's message for a missing constraint of these actions. */
const constraintOf = (
  state: Structure,
  table: DatabaseTable,
  name: string,
): NamedConstraint | Refusal => {
  const target = constraintNamed(state, table, name);
  return "reason" in target && target.code === "UndeclaredConstraint"
    ? {
        ...target,
        reason: `constraint "${name}" of relation "${table.name}" does not exist`,
      }
    : target;
};

/** The constraint `name` of a table as its model entry: a NOT NULL one is its column's entry. */
const entryOf = (table: DatabaseTable, target: NamedConstraint): Constraint | undefined =>
  target.kind === "NotNull"
    ? table.columns
        .find((item) => item.name === target.column)
        ?.constraints.find((item) => item.kind === "NotNull")
    : target.constraint;

/**
 * `ALTER TABLE … VALIDATE CONSTRAINT`: the `CHECK`, foreign key or NOT NULL constraint becomes
 * valid; a `NOT ENFORCED` one cannot be (PostgreSQL 18, checked natively).
 */
export const validateConstraint = (
  state: Structure,
  key: string,
  name: string,
): Refusal | undefined => {
  const table = state.relations.get(key)!;
  const target = constraintOf(state, table, name);
  if ("reason" in target) {
    return target;
  }
  if (target.kind !== "Check" && target.kind !== "ForeignKey" && target.kind !== "NotNull") {
    return refusal(
      "IncompatibleChange",
      `cannot validate constraint "${name}" of relation "${table.name}"`,
    );
  }
  const entry = entryOf(table, target);
  if (entry !== undefined && properties(entry)["notEnforced"] === true) {
    return refusal("IncompatibleChange", "cannot validate NOT ENFORCED constraint");
  }
  if (entry !== undefined) {
    state.relations.set(
      key,
      mapConstraints(table, (item) =>
        item === entry ? withoutProperties(item, ["notValid"]) : item,
      ),
    );
  }
  return undefined;
};

/**
 * `ALTER TABLE … ALTER CONSTRAINT name [[NOT] DEFERRABLE] [INITIALLY …] [[NOT] ENFORCED]`, which
 * PostgreSQL 18 accepts on foreign keys only. Going from `NOT ENFORCED` to `ENFORCED` validates
 * the constraint and creates its triggers, in `origin` mode; the other way drops the triggers.
 */
export const alterConstraint = (
  state: Structure,
  key: string,
  change: {
    readonly deferrable?: boolean;
    readonly enforced?: boolean;
    readonly initially?: "DEFERRED" | "IMMEDIATE";
    readonly name: string;
  },
): Refusal | undefined => {
  const table = state.relations.get(key)!;
  const target = constraintOf(state, table, change.name);
  if ("reason" in target) {
    return target;
  }
  const deferral = change.deferrable !== undefined || change.initially !== undefined;
  const where = `constraint "${change.name}" of relation "${table.name}"`;
  if (deferral && target.kind !== "ForeignKey") {
    return refusal("IncompatibleChange", `${where} is not a foreign key constraint`);
  }
  if (change.enforced !== undefined && target.kind !== "ForeignKey") {
    return refusal("IncompatibleChange", `cannot alter enforceability of ${where}`);
  }
  const entry = target.constraint!;
  let next = entry;
  if (deferral) {
    next = {
      ...withoutProperties(next, deferrabilityKeys),
      properties: {
        ...withoutProperties(next, deferrabilityKeys).properties,
        ...deferrabilityProperties(change),
      },
    };
  }
  const enforced = properties(next)["notEnforced"] !== true;
  if (change.enforced === false && enforced) {
    next = {
      ...withoutProperties(next, [checkTriggersKey, actionTriggersKey]),
      properties: {
        ...withoutProperties(next, [checkTriggersKey, actionTriggersKey]).properties,
        notEnforced: true,
        notValid: true,
      },
    };
  } else if (change.enforced === true && !enforced) {
    next = withoutProperties(next, ["notEnforced", "notValid"]);
  }
  if (next !== entry) {
    state.relations.set(
      key,
      mapConstraints(table, (item) => (item === entry ? next : item)),
    );
  }
  return undefined;
};

/** `ALTER TABLE … ALTER CONSTRAINT name [NO] INHERIT`, which PostgreSQL 18 allows on NOT NULL constraints. */
export const setConstraintInheritance = (
  state: Structure,
  key: string,
  name: string,
  inherit: boolean,
): Refusal | undefined => {
  const table = state.relations.get(key)!;
  const target = constraintOf(state, table, name);
  if ("reason" in target) {
    return target;
  }
  if (target.kind !== "NotNull") {
    return refusal(
      "IncompatibleChange",
      `constraint "${name}" of relation "${table.name}" is not a not-null constraint`,
    );
  }
  const column = table.columns.find((item) => item.name === target.column)!;
  const entry = entryOf(table, target);
  if (entry === undefined && inherit) {
    return undefined;
  }
  const next: Constraint = inherit
    ? withoutProperties(entry!, ["noInherit"])
    : {
        kind: "NotNull",
        properties: { ...entry?.properties, noInherit: true },
      };
  state.relations.set(key, {
    ...table,
    columns: table.columns.map((item) => (item === column ? withNotNullEntry(column, next) : item)),
  });
  return undefined;
};

/**
 * Why the constraints `added`, with their columns, cannot join `table`. `next` is the table with
 * them. A foreign key's parent and key resolve against the structure with `next`.
 */
export const addedConstraintProblem = (
  state: Structure,
  table: DatabaseTable,
  next: DatabaseTable,
  added: readonly { readonly column?: string; readonly constraint: Constraint }[],
): Refusal | undefined => {
  const key = tableKey(table.identity);
  const declared = new Set(next.columns.map((column) => column.name));
  const names = new Set<string>();
  let hasKey = primaryKeyColumns(table) !== undefined;
  for (const { column, constraint } of added) {
    const indexed = hasOwnIndex(constraint.kind);
    const listed =
      column === undefined
        ? [
            ...strings(properties(constraint)["columns"]),
            ...strings(properties(constraint)["include"]),
            ...strings(properties(constraint)["onDeleteColumns"]),
            ...excludeColumns(constraint),
          ]
        : [column];
    const read =
      properties(constraint)["expression"] === undefined
        ? []
        : expressionColumns(properties(constraint)["expression"]).filter(
            (item) => item !== table.name,
          );
    const unknown = [...listed, ...read].find((item) => !declared.has(item));
    if (unknown !== undefined) {
      return undeclaredColumn(table, unknown);
    }
    const name = properties(constraint)["name"] as string | undefined;
    if (name !== undefined) {
      const taken = names.has(name)
        ? refusal("DuplicateConstraintName", `constraint ${JSON.stringify(name)} is added twice`)
        : takenConstraintName(state, table, name, indexed);
      if (taken !== undefined) {
        return taken;
      }
      names.add(name);
    }
    if (constraint.kind === "PrimaryKey") {
      if (hasKey) {
        return refusal(
          "IncompatibleChange",
          `table ${label(table.identity)} already has a primary key`,
        );
      }
      hasKey = true;
    }
    if (isForeignKey(constraint)) {
      const target = targetOf(constraint);
      const parent =
        target === key
          ? next
          : (state.relations.get(target) ??
            state.externalTables.find((item) => tableKey(item.identity) === target));
      const parentName = `${String(properties(constraint)["schema"])}.${String(properties(constraint)["table"])}`;
      if (parent === undefined) {
        const kind = relationKindOf(state, target);
        return refusal(
          "UndeclaredTable",
          kind === undefined
            ? `table ${parentName} is not declared by an earlier statement`
            : `${parentName} is ${kind}, not a table`,
          {
            missing: target,
            object: {
              table: {
                name: properties(constraint)["table"] as string,
                schema: properties(constraint)["schema"] as string,
              },
            },
          },
        );
      }
      const written = referencedColumns(constraint);
      const absent = written.find((item) => !parent.columns.some((other) => other.name === item));
      if (absent !== undefined) {
        const { column: _, ...problem } = undeclaredColumn(parent, absent);
        return { ...problem, object: { column: absent, table: parent.identity } };
      }
      const own = column === undefined ? strings(properties(constraint)["columns"]) : [column];
      const unlisted = strings(properties(constraint)["onDeleteColumns"]).find(
        (item) => !own.includes(item),
      );
      if (unlisted !== undefined) {
        return refusal(
          "IncompatibleChange",
          `column "${unlisted}" referenced in ON DELETE SET action must be part of foreign key`,
        );
      }
      const period = properties(constraint)["period"] === true;
      const pkColumns = primaryKeyColumns(parent);
      const periodProblem = periodReferenceProblem(
        parent,
        String(properties(constraint)["table"]),
        written,
        period,
        pkColumns !== undefined,
      );
      if (periodProblem !== undefined) {
        return refusal(periodProblem.code, periodProblem.message);
      }
      const referenced = written.length ? written : pkColumns;
      if (
        referenced === undefined ||
        (!period && !keysOf(state, parent).some((item) => sameSet(item, referenced)))
      ) {
        return refusal(
          "MissingReferencedKey",
          written.length
            ? `table ${parentName} has no primary key or unique constraint on (${written.join(", ")})`
            : `table ${parentName} has no primary key`,
        );
      }
      const forbidden = period
        ? periodActionProblem(
            properties(constraint)["onDelete"] as string | undefined,
            properties(constraint)["onUpdate"] as string | undefined,
          )
        : undefined;
      if (forbidden !== undefined) {
        return refusal(forbidden.code, forbidden.message);
      }
    }
  }
  return undefined;
};

/**
 * The tables and columns that `drop` takes from `state`, which is left as it was. None when it
 * refuses.
 */
export const dropLosses = (
  state: { readonly relations: ReadonlyMap<string, DatabaseTable> },
  drop: () => object | undefined,
): {
  readonly columns: readonly { readonly column: string; readonly table: TableIdentity }[];
  readonly tables: readonly TableIdentity[];
} => {
  const before = [...state.relations];
  const restore = saved(state);
  const refusal = drop();
  const kept = state.relations;
  const losses =
    refusal === undefined
      ? {
          columns: before.flatMap(([key, table]) =>
            kept.has(key)
              ? table.columns
                  .filter(
                    (column) => !kept.get(key)!.columns.some((item) => item.name === column.name),
                  )
                  .map((column) => ({ column: column.name, table: table.identity }))
              : [],
          ),
          tables: before.filter(([key]) => !kept.has(key)).map(([, table]) => table.identity),
        }
      : { columns: [], tables: [] };
  restore();
  return losses;
};

/** The maps and lists of `state`, with their content, to put back when a change is refused. */
export const saved = (state: object): (() => void) => {
  const copies = Object.values(state).flatMap((value): (() => void)[] => {
    if (value instanceof Map) {
      const entries = [...value];
      return [
        () => {
          value.clear();
          entries.forEach(([key, item]) => value.set(key, item));
        },
      ];
    }
    if (Array.isArray(value)) {
      const items = [...value];
      return [() => value.splice(0, Infinity, ...items)];
    }
    return [];
  });
  return () => copies.forEach((restore) => restore());
};
