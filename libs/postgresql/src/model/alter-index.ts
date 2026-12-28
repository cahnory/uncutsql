import { NotModelledYet, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseIndex,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type {
  AlterIndex,
  AlterIndexAction,
  AlterIndexAttach,
  AlterIndexDependsOn,
  AlterIndexMoveAll,
  AlterIndexRename,
} from "../codecs/alter-index.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { excludeColumns, namedConstraints } from "../migration/names.ts";
import type { NamedConstraint } from "../migration/names.ts";
import {
  holderOfName,
  indexHolder,
  moveComments,
  renameConstraint,
  setIndexes,
  slot,
} from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { hasOwnIndex } from "./constraints.ts";
import { maxNameBytes, nameTooLong, relationIdentity } from "./identity.ts";
import { withRenamedIndexProperties } from "./index-properties.ts";
import {
  dependsOnOption,
  includeOption,
  methodOption,
  statisticsOption,
  termColumn,
  withoutAlterOptions,
} from "./indexes.ts";
import { withRenamedViewIndex } from "./materialized-views.ts";
import { attachIndex } from "./partition-index-clones.ts";
import {
  adoptedKey,
  attachedChildren,
  attachedToOf,
  indexesMatch,
  keyConstraintsOf,
  keyDefinition,
  keyParents,
  referenceTo,
} from "./partition-indexes.ts";
import { isPartitioned } from "./partitioning.ts";
import { partitionLinkOf } from "./partitions.ts";
import { indexStorageParameters } from "./storage-parameters.ts";
import {
  defaultTablespace,
  ownedByAny,
  parameterKey,
  parametersOption,
  tablespaceOption,
} from "./table-options.ts";
import { mapTableConstraints } from "./trigger-states.ts";
import { isMaterialized } from "./views.ts";

/*
 * `ALTER INDEX` (ADR 0056 Decisions 2, 3 and 3.4). A plain index holds its properties as
 * `postgresql:` options; the index of a primary key or unique constraint holds them in the
 * constraint's properties, under the same names without the prefix. A property equal to
 * PostgreSQL's default is absent.
 */

/** The properties of an index that `ALTER INDEX` changes. */
export interface IndexProperties {
  readonly dependsOn: readonly string[];
  readonly parameters: readonly string[];
  readonly statistics: readonly { readonly column: number; readonly target: number }[];
  readonly tablespace: string | undefined;
}

type Properties = IndexProperties;

/** The index `ALTER INDEX` finds: a plain index, or the index of a key constraint. */
/** An index of the structure: a plain one, or that of a key constraint. */
export type IndexEntry = Found;

type Found =
  | { readonly index: DatabaseIndex; readonly kind: "plain"; readonly table: string }
  | { readonly constraint: NamedConstraint; readonly kind: "key"; readonly table: DatabaseTable };

const refusal = (code: string, reason: string, more: Partial<Refusal> = {}): Refusal => ({
  code,
  reason,
  ...more,
});

const incompatible = (reason: string): Refusal => refusal("IncompatibleChange", reason);

const texts = (value: unknown): readonly string[] =>
  Array.isArray(value) ? (value as readonly string[]) : [];

/** The key that `schema.name` of a statement denotes, as the written name for messages. */
const written = (statement: { readonly name: string; readonly schema?: string }): string =>
  statement.schema === undefined ? statement.name : `${statement.schema}.${statement.name}`;

/** The index `statement` names, or why it names none (`undefined` when nothing has that name). */
const find = (
  state: Structure,
  statement: { readonly name: string; readonly schema?: string },
): Found | Refusal | undefined => {
  const identity = relationIdentity(statement.schema, statement.name);
  const plain = state.indexes.get(tableKey(identity));
  if (plain !== undefined) {
    return { index: plain.index, kind: "plain", table: plain.table };
  }
  for (const table of state.relations.values()) {
    const constraint =
      table.identity.schema === identity.schema
        ? namedConstraints(table).find(
            (item) => item.name === identity.name && hasOwnIndex(item.kind),
          )
        : undefined;
    if (constraint?.constraint !== undefined) {
      return { constraint, kind: "key", table };
    }
  }
  return holderOfName(state, identity) === undefined
    ? undefined
    : refusal("WrongObjectKind", `"${statement.name}" is not an index`);
};

const isRefusal = (found: Found | Refusal): found is Refusal => "reason" in found;

/** The missing index of a statement without `IF EXISTS`. */
const missing = (statement: { readonly name: string; readonly schema?: string }): Refusal =>
  refusal("UndeclaredIndex", `relation "${written(statement)}" does not exist`, {
    missing: tableKey(relationIdentity(statement.schema, statement.name)),
  });

/** The properties of the index of a primary key or unique constraint, from its properties. */
export const keyIndexProperties = (
  item: Readonly<Record<string, SchemaValue>>,
): IndexProperties => ({
  dependsOn: texts(item["dependsOn"]),
  parameters: texts(item["parameters"]),
  statistics: [],
  tablespace: typeof item["tablespace"] === "string" ? item["tablespace"] : undefined,
});

/** The properties of a plain index, from its options. */
export const plainIndexProperties = (index: DatabaseIndex): IndexProperties => {
  const options = index.options ?? {};
  return {
    dependsOn: texts(options[dependsOnOption]),
    parameters: texts(options[parametersOption]),
    statistics: (Array.isArray(options[statisticsOption])
      ? options[statisticsOption]
      : []) as IndexProperties["statistics"],
    tablespace:
      typeof options[tablespaceOption] === "string" ? options[tablespaceOption] : undefined,
  };
};

const propertiesOf = (found: Found): Properties =>
  found.kind === "key"
    ? keyIndexProperties(found.constraint.constraint!.properties)
    : plainIndexProperties(found.index);

/** `values` under `prefix` keys, each key absent when its value is. */
const entries = (
  keys: {
    readonly dependsOn: string;
    readonly parameters: string;
    readonly statistics?: string;
    readonly tablespace: string;
  },
  next: Properties,
): Readonly<Record<string, SchemaValue | undefined>> => ({
  [keys.dependsOn]: next.dependsOn.length === 0 ? undefined : [...next.dependsOn],
  [keys.parameters]: next.parameters.length === 0 ? undefined : [...next.parameters],
  ...(keys.statistics === undefined
    ? {}
    : {
        [keys.statistics]:
          next.statistics.length === 0
            ? undefined
            : next.statistics.map((item) => ({ column: item.column, target: item.target })),
      }),
  [keys.tablespace]: next.tablespace,
});

/** `record` with each key of `changes` set, or removed when its value is `undefined`. */
const merged = (
  record: Readonly<Record<string, SchemaValue>> | undefined,
  changes: Readonly<Record<string, SchemaValue | undefined>>,
): { [key: string]: SchemaValue } => {
  const next: { [key: string]: SchemaValue } = {};
  for (const [key, item] of Object.entries(record ?? {})) {
    if (!Object.hasOwn(changes, key)) {
      next[key] = item;
    }
  }
  for (const [key, item] of Object.entries(changes)) {
    if (item !== undefined) {
      next[key] = item;
    }
  }
  return next;
};

/** Stores `next` as the properties of `found`. */
const store = (state: Structure, found: Found, next: Properties): void => {
  if (found.kind === "key") {
    const target = found.constraint.constraint!;
    const key = tableKey(found.table.identity);
    const changed = merged(
      target.properties,
      entries({ dependsOn: "dependsOn", parameters: "parameters", tablespace: "tablespace" }, next),
    );
    state.relations.set(
      key,
      mapTableConstraints(state.relations.get(key)!, (item): Constraint =>
        item === target ? { ...item, properties: changed as Constraint["properties"] } : item,
      ),
    );
    return;
  }
  const options = merged(
    found.index.options,
    entries(
      {
        dependsOn: dependsOnOption,
        parameters: parametersOption,
        statistics: statisticsOption,
        tablespace: tablespaceOption,
      },
      next,
    ),
  );
  const { options: _options, ...bare } = found.index;
  const index: DatabaseIndex = Object.keys(options).length === 0 ? bare : { ...bare, options };
  setIndexes(
    state,
    found.table,
    (state.tableIndexes.get(found.table) ?? []).map((item) =>
      item === found.index ? index : item,
    ),
  );
};

/** The columns of an index in PostgreSQL's order: its terms, then the `INCLUDE` columns. */
const columnsOf = (
  index: DatabaseIndex,
): { readonly key: number; readonly names: readonly (string | undefined)[] } => {
  const terms = index.terms.map((term) =>
    termColumn((term as { readonly expression: unknown }).expression as Expression),
  );
  return {
    key: terms.length,
    names: [...terms, ...texts(index.options?.[includeOption])],
  };
};

/** The columns of the index of a key: its columns, then the `INCLUDE` ones; all are columns. */
const keyColumnsOf = (found: Extract<Found, { readonly kind: "key" }>) => {
  const item = found.constraint.constraint!.properties;
  // The terms of an `EXCLUDE` can be expressions, which have no column name.
  const own: readonly (string | undefined)[] =
    found.constraint.kind === "Exclude"
      ? (Array.isArray(item["elements"]) ? item["elements"] : []).map((element) =>
          termColumn((element as { readonly expression: unknown }).expression as Expression),
        )
      : found.constraint.column === undefined
        ? texts(item["columns"])
        : [found.constraint.column];
  return { key: own.length, names: [...own, ...texts(item["include"])] };
};

/** The statistics target of `SET STATISTICS` and the refusals of `ATExecSetStatistics`, in order. */
const statisticsAction = (
  found: Found,
  action: Extract<AlterIndexAction, { readonly _tag: "SetStatistics" }>,
  current: Properties,
  name: string,
): Properties | Refusal => {
  const target = action.target === undefined ? -1 : Number(action.target);
  if (target < -1) {
    return incompatible(`statistics target ${target} is too low`);
  }
  const { key, names } = found.kind === "plain" ? columnsOf(found.index) : keyColumnsOf(found);
  if (action.column > names.length) {
    return incompatible(`column number ${action.column} of relation "${name}" does not exist`);
  }
  if (action.column > key) {
    return incompatible(
      `cannot alter statistics on included column "${names[action.column - 1]}" of index "${name}"`,
    );
  }
  const column = names[action.column - 1];
  if (column === undefined && found.kind === "key") {
    // The statistics of an expression column of a constraint index are not recorded.
    return incompatible(
      `cannot alter statistics on expression column ${action.column} of the index "${name}" of a constraint: not supported`,
    );
  }
  if (column !== undefined) {
    return incompatible(
      `cannot alter statistics on non-expression column "${column}" of index "${name}"`,
    );
  }
  const kept = current.statistics.filter((item) => item.column !== action.column);
  const stored =
    target === -1 ? kept : [...kept, { column: action.column, target: Math.min(target, 10000) }];
  return { ...current, statistics: stored.toSorted((a, b) => a.column - b.column) };
};

/** The properties after one action, or the refusal of PostgreSQL. */
const applyAction = (
  found: Found,
  action: AlterIndexAction,
  current: Properties,
  name: string,
): Properties | Refusal => {
  switch (action._tag) {
    case "SetTablespace":
      return {
        ...current,
        tablespace: action.tablespace === defaultTablespace ? undefined : action.tablespace,
      };
    case "SetParameters": {
      const method =
        found.kind === "plain"
          ? found.index.options?.[methodOption]
          : found.constraint.constraint?.properties["withoutOverlaps"] === undefined
            ? undefined
            : "gist";
      // A `toast.` item is read and ignored: an index has no TOAST table (checked natively).
      const foreign = action.parameters.find(
        (item) => item.namespace !== undefined && item.namespace !== "toast",
      );
      if (foreign !== undefined) {
        return incompatible(`unrecognized parameter namespace "${foreign.namespace}"`);
      }
      const checked = indexStorageParameters(
        typeof method === "string" ? method : "btree",
        action.parameters.filter((item) => item.namespace === undefined),
      );
      if ("refusal" in checked) {
        return incompatible(checked.refusal);
      }
      const replaced = new Set(checked.parameters.map(parameterKey));
      return {
        ...current,
        parameters: [
          ...current.parameters.filter((text) => !replaced.has(parameterKey(text))),
          ...checked.parameters,
        ].toSorted(compareCodePoints),
      };
    }
    case "ResetParameters": {
      if (action.parameters.some((item) => item.value !== undefined)) {
        return incompatible("RESET must not include values for parameters");
      }
      const removed = new Set(
        action.parameters.map((item) =>
          item.namespace === undefined ? item.name : `${item.namespace}.${item.name}`,
        ),
      );
      return {
        ...current,
        parameters: current.parameters.filter((text) => !removed.has(parameterKey(text))),
      };
    }
    case "SetStatistics":
      return statisticsAction(found, action, current, name);
  }
};

/** The range PostgreSQL reads for a column number, before it looks up the index. */
const columnRange = (actions: readonly AlterIndexAction[]): Refusal | undefined => {
  const bad = actions.find(
    (action) => action._tag === "SetStatistics" && (action.column < 1 || action.column > 32767),
  );
  return bad === undefined
    ? undefined
    : incompatible("column number must be in range from 1 to 32767");
};

/** `ALTER INDEX … action [, …]`: all actions apply, or none. */
export const alterIndex = (state: Structure, statement: AlterIndex): Refusal | undefined => {
  const range = columnRange(statement.actions);
  if (range !== undefined) {
    return range;
  }
  const found = find(state, statement);
  if (found === undefined) {
    return statement.ifExists === true ? undefined : missing(statement);
  }
  if (isRefusal(found)) {
    return found;
  }
  // A partitioned index has no storage parameters of its own (checked natively).
  const stored = statement.actions.find(
    (action) => action._tag === "SetParameters" || action._tag === "ResetParameters",
  );
  if (stored !== undefined && isPartitioned(tableOf(state, found))) {
    return refusal(
      "WrongObjectKind",
      `ALTER action ${stored._tag === "SetParameters" ? "SET" : "RESET"} cannot be performed on relation "${statement.name}"`,
    );
  }
  if (statement.actions.filter((action) => action._tag === "SetTablespace").length > 1) {
    return incompatible("cannot have multiple SET TABLESPACE subcommands");
  }
  let next = propertiesOf(found);
  for (const action of statement.actions) {
    const applied = applyAction(found, action, next, statement.name);
    if ("reason" in applied) {
      return applied;
    }
    next = applied;
  }
  store(state, found, next);
  return undefined;
};

/** `ALTER INDEX … RENAME TO`: a key's index renames its constraint. */
export const renameIndex = (state: Structure, statement: AlterIndexRename): Refusal | undefined => {
  const found = find(state, statement);
  if (found === undefined) {
    return statement.ifExists === true ? undefined : missing(statement);
  }
  if (isRefusal(found)) {
    return found;
  }
  const schema = relationIdentity(statement.schema, statement.name).schema;
  const to = statement.target;
  if (nameTooLong(to)) {
    return refusal(
      "NameTooLong",
      `name ${JSON.stringify(to)} is longer than ${maxNameBytes} bytes`,
    );
  }
  if (holderOfName(state, relationIdentity(schema, to)) !== undefined) {
    return refusal("RelationNameCollision", `relation "${to}" already exists`);
  }
  if (found.kind === "key") {
    return renameConstraint(state, tableKey(found.table.identity), statement.name, to);
  }
  // The index of a materialized view has no table properties or attached indexes.
  const owner = state.relations.get(found.table);
  const index: DatabaseIndex = { ...found.index, key: to, name: to };
  // The indexes attached to this one follow its name.
  const attached =
    owner === undefined ? [] : attachedChildren(state, referenceTo(owner, found.index));
  setIndexes(
    state,
    found.table,
    (state.tableIndexes.get(found.table) ?? []).map((item) =>
      item === found.index ? index : item,
    ),
  );
  for (const child of attached) {
    attachIndex(state, child.table, child.index, referenceTo(owner!, index));
  }
  if (owner !== undefined) {
    state.relations.set(found.table, withRenamedIndexProperties(owner, statement.name, to));
  }
  const view = state.views.get(found.table);
  if (view !== undefined) {
    state.views.set(found.table, withRenamedViewIndex(view, statement.name, to));
  }
  const from = tableKey(relationIdentity(schema, statement.name));
  const target = tableKey(relationIdentity(schema, to));
  moveComments(state, (kind, owned, item) =>
    slot(kind, kind === "index" && owned === from ? target : owned, item),
  );
  return undefined;
};

/** `ALTER INDEX … [NO] DEPENDS ON EXTENSION`; `declared` tells which extensions exist. */
export const dependIndex = (
  state: Structure,
  statement: AlterIndexDependsOn,
  declared: (name: string) => boolean,
): Refusal | undefined => {
  const found = find(state, statement);
  if (found === undefined) {
    return missing(statement);
  }
  if (isRefusal(found)) {
    return found;
  }
  if (!declared(statement.extension)) {
    return refusal("UndeclaredExtension", `extension "${statement.extension}" does not exist`, {
      missing: JSON.stringify(["extension", statement.extension]),
    });
  }
  const current = propertiesOf(found);
  const others = current.dependsOn.filter((name) => name !== statement.extension);
  store(state, found, {
    ...current,
    dependsOn: (statement.depends ? [...others, statement.extension] : others).toSorted(
      compareCodePoints,
    ),
  });
  return undefined;
};

/** The plain indexes of the relation `key`, then those of the keys of `table`. */
export const indexEntriesOf = (
  state: Structure,
  key: string,
  table: DatabaseTable | undefined,
): readonly IndexEntry[] => [
  ...(state.tableIndexes.get(key) ?? []).map((index): Found => ({
    index,
    kind: "plain",
    table: key,
  })),
  ...(table === undefined
    ? []
    : namedConstraints(table).flatMap((constraint): Found[] =>
        constraint.constraint !== undefined && hasOwnIndex(constraint.kind)
          ? [{ constraint, kind: "key", table }]
          : [],
      )),
];

/** The index a statement names, why it names none, or `undefined` when nothing has the name. */
export const findIndex = (
  state: Structure,
  statement: { readonly name: string; readonly schema?: string },
): IndexEntry | Refusal | undefined => find(state, statement);

/** Moves the index to `tablespace`, as `ALTER INDEX … SET TABLESPACE` does. */
export const moveIndex = (state: Structure, found: IndexEntry, tablespace: string): void => {
  const next = applyAction(
    found,
    { _tag: "SetTablespace", tablespace },
    propertiesOf(found),
    indexEntryName(found),
  );
  if (!("reason" in next)) {
    store(state, found, next);
  }
};

export const indexEntryName = (found: IndexEntry): string =>
  found.kind === "plain" ? found.index.name : found.constraint.name;

/** The identity of an index of `found`. */
const identityOf = (found: Found, state: Structure): TableIdentity =>
  relationIdentity(
    found.kind === "plain"
      ? indexHolder(state, found.table).identity.schema
      : found.table.identity.schema,
    indexEntryName(found),
  );

export const indexEntryIdentity = (state: Structure, found: IndexEntry): TableIdentity =>
  identityOf(found, state);

/**
 * The indexes `ALTER INDEX ALL IN TABLESPACE` moves: the plain indexes and the indexes of keys of
 * structure tables that are in the tablespace, those of the tables owned by one of `OWNED BY`.
 */
const movedBy = (
  state: Structure,
  statement: AlterIndexMoveAll,
): readonly { readonly found: Found; readonly properties: Properties }[] => {
  if (statement.tablespace === statement.target) {
    return [];
  }
  const moved: { found: Found; properties: Properties }[] = [];
  const holders = [
    ...[...state.relations].map(([key, table]) => ({ key, options: table.options, table })),
    ...[...state.views]
      .filter(([, view]) => isMaterialized(view))
      .map(([key, view]) => ({ key, options: view.options ?? {}, table: undefined })),
  ];
  for (const { key, options, table } of holders) {
    if (!ownedByAny(options, statement.owners)) {
      continue;
    }
    for (const found of indexEntriesOf(state, key, table)) {
      const properties = propertiesOf(found);
      if ((properties.tablespace ?? defaultTablespace) === statement.tablespace) {
        moved.push({ found, properties });
      }
    }
  }
  return moved;
};

/** `ALTER INDEX ALL IN TABLESPACE`: the indexes of `movedBy` move to the target. */
export const moveAllIndexes = (state: Structure, statement: AlterIndexMoveAll): void => {
  const tablespace = statement.target === defaultTablespace ? undefined : statement.target;
  for (const { found, properties } of movedBy(state, statement)) {
    store(state, found, { ...properties, tablespace });
  }
};

/** The identities of the indexes `ALTER INDEX ALL IN TABLESPACE` moves. */
export const movedIndexes = (
  state: Structure,
  statement: AlterIndexMoveAll,
): readonly TableIdentity[] =>
  movedBy(state, statement).map(({ found }) => identityOf(found, state));

/** The identity and tablespace of the index a statement names; `undefined` when it names none. */
export const indexTablespaceOf = (
  state: Structure,
  statement: { readonly name: string; readonly schema?: string },
): { readonly identity: TableIdentity; readonly tablespace: string } | undefined => {
  const found = find(state, statement);
  return found === undefined || isRefusal(found)
    ? undefined
    : {
        identity: identityOf(found, state),
        tablespace: propertiesOf(found).tablespace ?? defaultTablespace,
      };
};

/** The plain indexes that depend on the extension, with the identities `DROP INDEX` takes. */
export const dependentIndexes = (state: Structure, extension: string) => {
  const plain = [...state.tableIndexes].flatMap(([key, indexes]) =>
    indexes
      .filter((index) => texts(index.options?.[dependsOnOption]).includes(extension))
      .map((index) => relationIdentity(indexHolder(state, key).identity.schema, index.name)),
  );
  const keys = [...state.relations.values()].flatMap((table) =>
    namedConstraints(table).flatMap((item) =>
      hasOwnIndex(item.kind) && texts(item.constraint?.properties["dependsOn"]).includes(extension)
        ? [relationIdentity(table.identity.schema, item.name)]
        : [],
    ),
  );
  return { keys, plain };
};

/** Whether `value` holds a reference to `column`. */
const references = (value: unknown, column: string): boolean => {
  if (Array.isArray(value)) {
    return value.some((item) => references(item, column));
  }
  if (!isRecord(value)) {
    return false;
  }
  return (
    (value["_tag"] === "ColumnReference" && value["column"] === column) ||
    Object.values(value).some((item) => references(item, column))
  );
};

/** Whether the index reads `column` in a term, its predicate or `INCLUDE`. */
export const indexUsesColumn = (index: DatabaseIndex, column: string): boolean =>
  references(index.terms, column) ||
  references(index.where, column) ||
  texts(index.options?.[includeOption]).includes(column);

/** Whether the index of a key constraint reads `column`, which `inColumn` declares it on. */
export const keyUsesColumn = (item: Constraint, column: string, inColumn?: string): boolean => {
  const props = item.properties as Record<string, unknown>;
  return (
    inColumn === column ||
    texts(props["columns"]).includes(column) ||
    texts(props["include"]).includes(column) ||
    excludeColumns(item).includes(column)
  );
};

/**
 * After `ALTER COLUMN … TYPE`: PostgreSQL rebuilds the indexes that use the column, and the
 * rebuilt index has no statistics target and no extension dependency (checked natively on 18.7).
 */
export const resetRebuiltIndexes = (state: Structure, key: string, column: string): void => {
  const indexes = state.tableIndexes.get(key);
  if (indexes !== undefined) {
    setIndexes(
      state,
      key,
      indexes.map((index) => (indexUsesColumn(index, column) ? withoutAlterOptions(index) : index)),
    );
  }
  const table = state.relations.get(key)!;
  state.relations.set(
    key,
    mapTableConstraints(table, (item, inColumn) => {
      const props = item.properties as Record<string, unknown>;
      if (
        !hasOwnIndex(item.kind) ||
        props["dependsOn"] === undefined ||
        !keyUsesColumn(item, column, inColumn)
      ) {
        return item;
      }
      const { dependsOn: _depends, ...rest } = props;
      return { ...item, properties: rest as Constraint["properties"] };
    }),
  );
};

/** The table that holds the index `found`. */
const tableOf = (state: Structure, found: Found): DatabaseTable | undefined =>
  found.kind === "plain" ? state.relations.get(found.table) : found.table;

/**
 * `ALTER INDEX parent ATTACH PARTITION child` (ADR 0056 Decision 5.5; `ATExecAttachPartitionIdx`,
 * checked natively). The parent must be an index of a partitioned table and the child an index of
 * one of its partitions; both can be the index of a key constraint, which then makes the child's
 * constraint a clone. Refusals, in PostgreSQL's order: the child is no index of a partition, it
 * is attached already or another index of the partition is attached to the parent, and the
 * definitions differ.
 */
export const attachPartitionIndex = (
  state: Structure,
  statement: AlterIndexAttach,
): Refusal | undefined => {
  const parent = find(state, statement);
  if (parent === undefined) {
    return missing(statement);
  }
  if (isRefusal(parent)) {
    return parent;
  }
  const parentTable = tableOf(state, parent);
  if (parentTable === undefined || !isPartitioned(parentTable)) {
    return refusal(
      "WrongObjectKind",
      `ALTER action ATTACH PARTITION cannot be performed on relation "${statement.name}"`,
    );
  }
  const child = find(state, statement.partition);
  if (child === undefined) {
    return missing(statement.partition);
  }
  if (isRefusal(child)) {
    return { ...child, code: "IncompatibleChange" };
  }
  const refuse = () =>
    incompatible(
      `cannot attach index "${indexEntryName(child)}" as a partition of index "${indexEntryName(parent)}"`,
    );
  const childTable = tableOf(state, child);
  if (childTable === undefined) {
    return refuse();
  }
  const childKey = tableKey(childTable.identity);
  const link = partitionLinkOf(childTable);
  if (link === undefined || tableKey(link.parent) !== tableKey(parentTable.identity)) {
    return refuse();
  }
  const keyOf = (found: Extract<Found, { readonly kind: "key" }>) =>
    keyConstraintsOf(found.table).find((item) => item.constraint === found.constraint.constraint)!;
  if (parent.kind === "plain" && child.kind === "plain") {
    const reference = referenceTo(parentTable, parent.index);
    const attached = attachedToOf(child.index);
    if (attached !== undefined) {
      return attached.name === reference.name && attached.schema === reference.schema
        ? undefined
        : refuse();
    }
    const other = (state.tableIndexes.get(childKey) ?? []).some((item) => {
      const to = attachedToOf(item);
      return to !== undefined && to.name === reference.name && to.schema === reference.schema;
    });
    if (other || !indexesMatch(parent.index, child.index)) {
      return refuse();
    }
    attachIndex(state, childKey, child.index, reference);
    return undefined;
  }
  if (parent.kind === "key" && child.kind === "key") {
    const wanted = keyOf(parent);
    const have = keyOf(child);
    const same = wanted.kind === have.kind && keyDefinition(wanted) === keyDefinition(have);
    if (keyParents(have.constraint) > 0) {
      return same ? undefined : refuse();
    }
    const other = keyConstraintsOf(childTable).some(
      (item) =>
        keyParents(item.constraint) > 0 &&
        item.kind === wanted.kind &&
        keyDefinition(item) === keyDefinition(wanted),
    );
    if (other || !same) {
      return refuse();
    }
    state.relations.set(
      childKey,
      mapTableConstraints(childTable, (item): Constraint =>
        item === have.constraint ? adoptedKey(item) : item,
      ),
    );
    return undefined;
  }
  if (parent.kind === "plain") {
    // PostgreSQL attaches the index of a constraint to a plain index; the model holds that
    // attachment on plain indexes only (a key's index is its constraint).
    return refusal(
      NotModelledYet,
      `the index "${indexEntryName(child)}" of a constraint cannot be attached to the plain index "${indexEntryName(parent)}": the model holds no attachment of a constraint's index to a plain one yet`,
    );
  }
  // A plain index never matches the index of a key.
  return refuse();
};
