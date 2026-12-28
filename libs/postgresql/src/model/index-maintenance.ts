// `CLUSTER` and `REINDEX` (ADR 0075 Decisions 9.2 and 9.3): the relations and indexes they reach,
// PostgreSQL 18's refusals in its order (`cluster`, `ExecReindex`), and the two properties they
// change: the clustering index and the index tablespace. Compared with PostgreSQL in
// `native/maintenance.ts`.
import { tableKey } from "@uncutsql/core";
import type {
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  TableIdentity,
} from "@uncutsql/core";

import type { Cluster, Reindex } from "../codecs/maintenance.ts";
import { findIndex, indexEntriesOf, indexEntryName, moveIndex } from "./alter-index.ts";
import type { IndexEntry } from "./alter-index.ts";
import type { Structure } from "./alterations.ts";
import { isForeignTable } from "./foreign-tables.ts";
import { relationIdentity } from "./identity.ts";
import { clusteredOn, clusterOn } from "./index-properties.ts";
import { viewAsTable } from "./materialized-views.ts";
import {
  attachedChildren,
  indexIsComplete,
  keyConstraintsOf,
  keyDefinition,
  keyIsComplete,
  keyParents,
  referenceTo,
} from "./partition-indexes.ts";
import { isPartitioned } from "./partitioning.ts";
import { partitionChildren, partitionKeys } from "./partitions.ts";
import { clusterOnOption } from "./table-options.ts";
import { globalTablespace } from "./tablespaces.ts";
import { temporarySchema } from "./temporary-tables.ts";
import type { Temporaries } from "./temporary-tables.ts";
import { viewIndexes } from "./view-indexes.ts";
import { isMaterialized } from "./views.ts";

/** What a name opens as a relation. */
export type OpenedRelation =
  | {
      readonly external?: boolean;
      readonly kind: "table";
      readonly table: DatabaseTable;
      readonly temporary?: boolean;
    }
  | { readonly kind: "materialized view"; readonly view: DatabaseView }
  /** Any other relation: a view, a sequence, an index or a composite type. */
  | { readonly kind: "other" };

/** What the statements read and change. */
export interface IndexMaintenanceScope {
  /** Whether a schema of that name exists. */
  readonly hasSchema: (name: string) => boolean;
  readonly open: (schema: string | undefined, name: string) => OpenedRelation | undefined;
  readonly structure: Structure;
  readonly temporaries: Temporaries;
}

export interface MaintenanceRefusal {
  readonly code: string;
  /** The object the refusal is about, when it is no schema or option. */
  readonly identity?: TableIdentity;
  /** The relation key of a missing object, which later statements report nothing more about. */
  readonly missing?: string;
  readonly reason: string;
}

/** A relation with storage and indexes of it. */
export interface ReachedRelation {
  readonly indexes: readonly IndexEntry[];
  readonly key: string;
  readonly table: TableIdentity;
}

export type MaintenanceOutcome =
  | { readonly refusal: MaintenanceRefusal }
  | {
      /** The relations `CLUSTER` rewrites. */
      readonly rewritten: readonly TableIdentity[];
      /** The permanent or external relation the statement names. */
      readonly used?: TableIdentity;
    };

const unchanged: MaintenanceOutcome = { rewritten: [] };

const refused = (
  code: string,
  reason: string,
  more: Omit<MaintenanceRefusal, "code" | "reason"> = {},
): MaintenanceOutcome => ({ refusal: { code, reason, ...more } });

/** The temporary tables as a structure of their own, which holds their indexes. */
const temporaryStructure = ({ structure, temporaries }: IndexMaintenanceScope): Structure => {
  const tables = [...temporaries.values()].flatMap(({ table, view }) =>
    view === true ? [] : [table],
  );
  return {
    ...structure,
    indexes: new Map(),
    relations: new Map(tables.map((table) => [tableKey(table.identity), table])),
    sequences: new Map(),
    tableIndexes: new Map(
      tables.flatMap((table) =>
        table.indexes?.length ? [[tableKey(table.identity), [...table.indexes]]] : [],
      ),
    ),
    views: new Map(),
  };
};

/** Puts back the temporary tables that `changed` changed. */
const storeTemporaries = ({ temporaries }: IndexMaintenanceScope, changed: Structure): void => {
  for (const [name, entry] of temporaries) {
    if (entry.view === true) {
      continue;
    }
    const key = tableKey(entry.table.identity);
    const table = changed.relations.get(key)!;
    const indexes = changed.tableIndexes.get(key);
    const moved = indexes?.some((index, at) => index !== entry.table.indexes?.[at]) ?? false;
    if (table !== entry.table || moved) {
      temporaries.set(name, {
        ...entry,
        table: indexes === undefined ? table : { ...table, indexes },
      });
    }
  }
};

/** The relations with storage below `key`, or `key` itself when it has storage. */
const leafKeys = (state: Structure, key: string): readonly string[] => {
  const table = state.relations.get(key);
  if (table === undefined || !isPartitioned(table)) {
    return [key];
  }
  return partitionKeys(state.relations, key).filter((child) => {
    const found = state.relations.get(child);
    return !isPartitioned(found) && !isForeignTable(found);
  });
};

/** The index itself, or those of the leaf partitions that are attached to a partitioned index. */
const leafIndexes = (state: Structure, found: IndexEntry): readonly IndexEntry[] => {
  const key = found.kind === "plain" ? found.table : tableKey(found.table.identity);
  const table = state.relations.get(key);
  if (table === undefined || !isPartitioned(table)) {
    return [found];
  }
  if (found.kind === "plain") {
    return attachedChildren(state, referenceTo(table, found.index)).flatMap(({ index, table }) =>
      leafIndexes(state, { index, kind: "plain", table }),
    );
  }
  const definition = (entry: IndexEntry & { readonly kind: "key" }) =>
    keyConstraintsOf(entry.table).find((item) => item.constraint === entry.constraint.constraint)!;
  const wanted = keyDefinition(definition(found));
  return partitionChildren(state.relations, key).flatMap((child) =>
    indexEntriesOf(state, child, state.relations.get(child))
      .filter(
        (entry) =>
          entry.kind === "key" &&
          keyParents(entry.constraint.constraint!) > 0 &&
          keyDefinition(definition(entry)) === wanted,
      )
      .flatMap((entry) => leafIndexes(state, entry)),
  );
};

const identityAt = (state: Structure, key: string): TableIdentity =>
  (state.relations.get(key)?.identity ?? state.views.get(key)?.identity)!;

const reached = (
  state: Structure,
  key: string,
  indexes: readonly IndexEntry[] = indexEntriesOf(state, key, state.relations.get(key)),
): ReachedRelation => ({ indexes, key, table: identityAt(state, key) });

/** Every table with storage and materialized view, of `schema` when given. */
const storedKeys = (state: Structure, schema?: string): readonly string[] =>
  [
    ...[...state.relations].flatMap(([key, table]) =>
      isPartitioned(table) || isForeignTable(table) ? [] : [[key, table.identity] as const],
    ),
    ...[...state.views].flatMap(([key, view]) =>
      isMaterialized(view) ? [[key, view.identity] as const] : [],
    ),
  ].flatMap(([key, identity]) => (schema === undefined || identity.schema === schema ? [key] : []));

/** The key of the relation that holds the index. */
const holderKey = (found: IndexEntry): string =>
  found.kind === "plain" ? found.table : tableKey(found.table.identity);

/**
 * The relations with storage a `REINDEX` of an existing target reaches in `state`, each with the
 * indexes it rebuilds. `SYSTEM` reaches the catalogs only.
 */
export const reindexed = (
  state: Structure,
  { kind, name, schema }: Reindex,
): readonly ReachedRelation[] => {
  switch (kind) {
    case "SYSTEM":
      return [];
    case "DATABASE":
      return storedKeys(state).map((key) => reached(state, key));
    case "SCHEMA":
      return storedKeys(state, name).map((key) => reached(state, key));
    case "TABLE": {
      const key = tableKey(relationIdentity(schema, name!));
      return state.relations.has(key) || state.views.has(key)
        ? leafKeys(state, key).map((leaf) => reached(state, leaf))
        : [];
    }
    case "INDEX": {
      const found = findIndex(state, { name: name!, ...(schema === undefined ? {} : { schema }) });
      return found === undefined || "reason" in found
        ? []
        : leafIndexes(state, found).map((entry) => reached(state, holderKey(entry), [entry]));
    }
  }
};

/** The relations a `CLUSTER` rewrites in `state`, each with the index it sorts the rows by. */
export const clustered = (
  state: Structure,
  { index, schema, table }: Cluster,
): readonly { readonly index: string; readonly key: string; readonly table: TableIdentity }[] => {
  const marked = (key: string) => {
    const holder = state.relations.get(key) ?? state.views.get(key);
    const name = holder?.options?.[clusterOnOption];
    return typeof name === "string" ? [{ index: name, key, table: holder!.identity }] : [];
  };
  if (table === undefined) {
    return storedKeys(state).flatMap(marked);
  }
  const key = tableKey(relationIdentity(schema, table));
  const holder = state.relations.get(key);
  if (index === undefined) {
    return marked(key);
  }
  if (holder === undefined || !isPartitioned(holder)) {
    return state.relations.has(key) || state.views.has(key)
      ? [{ index, key, table: identityAt(state, key) }]
      : [];
  }
  const found = indexEntriesOf(state, key, holder).find((item) => indexEntryName(item) === index);
  return found === undefined
    ? []
    : leafIndexes(state, found).map((entry) => ({
        index: indexEntryName(entry),
        key: holderKey(entry),
        table: identityAt(state, holderKey(entry)),
      }));
};

/** Why PostgreSQL does not open the name as a table or materialized view, and what it opened. */
const openTable = (
  scope: IndexMaintenanceScope,
  schema: string | undefined,
  name: string,
):
  | { readonly refusal: MaintenanceRefusal }
  | { readonly opened: Exclude<OpenedRelation, { readonly kind: "other" }> } => {
  const opened = scope.open(schema, name);
  const identity = relationIdentity(schema, name);
  if (opened === undefined) {
    const written = schema === undefined ? name : `${schema}.${name}`;
    return {
      refusal: {
        identity,
        missing: tableKey(identity),
        ...(schema === undefined || scope.hasSchema(schema)
          ? { code: "UndeclaredTable", reason: `relation "${written}" does not exist` }
          : { code: "UndeclaredNamespace", reason: `schema "${schema}" does not exist` }),
      },
    };
  }
  return opened.kind === "other" || (opened.kind === "table" && isForeignTable(opened.table))
    ? {
        refusal: {
          code: "WrongObjectKind",
          identity,
          reason: `"${name}" is not a table or materialized view`,
        },
      }
    : { opened };
};

/** The index `name` as `REINDEX INDEX` finds it, temporary ones first. */
const openIndex = (
  scope: IndexMaintenanceScope,
  schema: string | undefined,
  name: string,
):
  | { readonly refusal: MaintenanceRefusal }
  | { readonly found: IndexEntry; readonly state: Structure; readonly temporary: boolean } => {
  if (schema === undefined || schema === temporarySchema) {
    const state = temporaryStructure(scope);
    const found = [...state.relations]
      .flatMap(([key, table]) => indexEntriesOf(state, key, table))
      .find((entry) => indexEntryName(entry) === name);
    if (found !== undefined) {
      return { found, state, temporary: true };
    }
  }
  const identity = relationIdentity(schema, name);
  const found = findIndex(scope.structure, { name, ...(schema === undefined ? {} : { schema }) });
  if (found !== undefined && !("reason" in found)) {
    return { found, state: scope.structure, temporary: false };
  }
  if (found !== undefined || scope.open(schema, name) !== undefined) {
    return {
      refusal: { code: "WrongObjectKind", identity, reason: `"${name}" is not an index` },
    };
  }
  const written = schema === undefined ? name : `${schema}.${name}`;
  return {
    refusal: {
      identity,
      missing: tableKey(identity),
      ...(schema === undefined || scope.hasSchema(schema)
        ? { code: "UndeclaredIndex", reason: `relation "${written}" does not exist` }
        : { code: "UndeclaredNamespace", reason: `schema "${schema}" does not exist` }),
    },
  };
};

/**
 * Whether `CLUSTER` or `REINDEX` names a partitioned table or an index of one, which PostgreSQL
 * refuses in a transaction block once it has found it.
 */
export const namesPartitioned = (
  scope: IndexMaintenanceScope,
  statement: Cluster | Reindex,
): boolean => {
  if (statement._tag === "Reindex" && statement.kind === "INDEX") {
    const opened = openIndex(scope, statement.schema, statement.name!);
    return (
      !("refusal" in opened) && isPartitioned(opened.state.relations.get(holderKey(opened.found)))
    );
  }
  const name = statement._tag === "Cluster" ? statement.table : statement.name;
  if (name === undefined || (statement._tag === "Reindex" && statement.kind !== "TABLE")) {
    return false;
  }
  const opened = scope.open(statement.schema, name);
  return opened?.kind === "table" && isPartitioned(opened.table);
};

/**
 * `CLUSTER` (Decision 9.3). `inBlock` is whether a transaction is open, where a partitioned table
 * is refused by the block rules, which run beside this.
 */
export const cluster = (
  scope: IndexMaintenanceScope,
  statement: Cluster,
  inBlock: boolean,
): MaintenanceOutcome => {
  const { index, schema, table: name } = statement;
  if (name === undefined) {
    return unchanged;
  }
  const target = openTable(scope, schema, name);
  if ("refusal" in target) {
    return target;
  }
  const { opened } = target;
  const temporary = opened.kind === "table" && opened.temporary === true;
  const external = opened.kind === "table" && opened.external === true;
  const holder = opened.kind === "table" ? opened.table : viewAsTable(opened.view);
  const identity = relationIdentity(schema, name);
  const used = temporary ? {} : { used: identity };
  const state = temporary ? temporaryStructure(scope) : scope.structure;
  const partitioned = isPartitioned(holder);
  const notClustered = () =>
    refused("UndeclaredIndex", `there is no previously clustered index for table "${name}"`, {
      identity,
    });
  if (index === undefined) {
    return partitioned || typeof holder.options?.[clusterOnOption] !== "string"
      ? notClustered()
      : { rewritten: [holder.identity], ...used };
  }
  const problem = clusterOn(state, holder, index);
  // A partitioned table is refused in a block once the index name is found, before its checks.
  if (partitioned && inBlock && problem?.code !== "UndeclaredIndex") {
    return unchanged;
  }
  if (problem !== undefined) {
    return refused(problem.code, problem.reason, { identity });
  }
  // An external table's properties are not the schema's.
  if (external) {
    return { rewritten: [], ...used };
  }
  if (partitioned) {
    const key = tableKey(holder.identity);
    const plain = state.tableIndexes.get(key)?.find((item) => item.name === index);
    const complete =
      plain === undefined
        ? keyIsComplete(
            state,
            key,
            keyConstraintsOf(holder).find((item) => item.name === index)!,
          )
        : indexIsComplete(state, key, plain);
    if (!complete) {
      return refused("IncompatibleChange", `cannot cluster on invalid index "${index}"`, {
        identity,
      });
    }
  }
  const targets = temporary
    ? clustered(state, { ...statement, schema: holder.identity.schema!, table: holder.name })
    : clustered(state, statement);
  for (const { index: clusterIndex, key } of targets) {
    const relation = state.relations.get(key);
    if (relation !== undefined) {
      state.relations.set(key, clusteredOn(relation, clusterIndex));
    } else {
      state.views.set(key, clusteredOn(state.views.get(key)!, clusterIndex));
    }
  }
  if (temporary) {
    storeTemporaries(scope, state);
  }
  return { rewritten: targets.map((item) => item.table), ...used };
};

const isExclusion = (entry: IndexEntry): boolean =>
  entry.kind === "key" && entry.constraint.kind === "Exclude";

/**
 * `REINDEX` (Decision 9.3), after the tablespace it names is found. Only `TABLESPACE` changes
 * anything: the tablespace of each index the statement rebuilds.
 */
export const reindex = (
  scope: IndexMaintenanceScope,
  statement: Reindex,
  inBlock: boolean,
): MaintenanceOutcome => {
  const { concurrently, kind, name, schema, tablespace } = statement;
  const databaseWide = kind === "SCHEMA" || kind === "DATABASE" || kind === "SYSTEM";
  if (inBlock && (concurrently === true || databaseWide)) {
    return unchanged;
  }
  let state = scope.structure;
  let temporary = false;
  let used: TableIdentity | undefined;
  let target = statement;
  if (kind === "SYSTEM" && concurrently === true) {
    return refused("IncompatibleChange", "cannot reindex system catalogs concurrently");
  }
  if (kind === "SCHEMA" && (name === temporarySchema || !scope.hasSchema(name!))) {
    return refused("UndeclaredNamespace", `schema "${name}" does not exist`);
  }
  if (kind === "TABLE") {
    const found = openTable(scope, schema, name!);
    if ("refusal" in found) {
      return found;
    }
    const { opened } = found;
    temporary = opened.kind === "table" && opened.temporary === true;
    used = temporary ? undefined : relationIdentity(schema, name!);
    if (temporary && opened.kind === "table") {
      state = temporaryStructure(scope);
      target = { ...statement, name: opened.table.name, schema: opened.table.identity.schema! };
    }
    if (inBlock && opened.kind === "table" && isPartitioned(opened.table)) {
      return unchanged;
    }
  }
  if (kind === "INDEX") {
    const opened = openIndex(scope, schema, name!);
    if ("refusal" in opened) {
      return opened;
    }
    ({ state, temporary } = opened);
    if (inBlock && isPartitioned(state.relations.get(holderKey(opened.found)))) {
      return unchanged;
    }
    if (temporary) {
      const { identity } = state.relations.get(holderKey(opened.found))!;
      target = { ...statement, schema: identity.schema! };
    }
  }
  // PostgreSQL rebuilds the indexes of a temporary table without `CONCURRENTLY`.
  const concurrent = concurrently === true && !temporary;
  let relations = reindexed(state, target);
  if (concurrent) {
    if (kind === "INDEX" && relations.some(({ indexes }) => indexes.some(isExclusion))) {
      return refused(
        "IncompatibleChange",
        "concurrent index creation for exclusion constraints is not supported",
      );
    }
    relations = relations.map((relation) => ({
      ...relation,
      indexes: relation.indexes.filter((entry) => !isExclusion(entry)),
    }));
  }
  const done: MaintenanceOutcome = { rewritten: [], ...(used === undefined ? {} : { used }) };
  if (tablespace === undefined) {
    return done;
  }
  if (tablespace === globalTablespace && relations.some(({ indexes }) => indexes.length > 0)) {
    return refused(
      "IncompatibleChange",
      concurrent
        ? `cannot move non-shared relation to tablespace "${tablespace}"`
        : `only shared relations can be placed in ${globalTablespace} tablespace`,
    );
  }
  for (const entry of relations.flatMap(({ indexes }) => indexes)) {
    moveIndex(state, entry, tablespace);
  }
  if (temporary) {
    storeTemporaries(scope, state);
  }
  return done;
};

/** The structure of a model, as far as `CLUSTER` and `REINDEX` read it. */
const modelStructure = (model: DatabaseSchema): Structure => {
  const holders = [
    ...model.tables.map((table) => ({ identity: table.identity, indexes: table.indexes ?? [] })),
    ...(model.views ?? []).map((view) => ({
      identity: view.identity,
      indexes: viewIndexes(view),
    })),
  ];
  const indexes = new Map<string, { readonly index: DatabaseIndex; readonly table: string }>(
    holders.flatMap(({ identity, indexes }) =>
      indexes.map((index) => [
        tableKey(relationIdentity(identity.schema, index.name)),
        { index, table: tableKey(identity) },
      ]),
    ),
  );
  return {
    comments: new Map(),
    declaredExternalFunctions: [],
    enums: new Map(),
    externalTables: [],
    functions: new Map(),
    indexes,
    relations: new Map(model.tables.map((table) => [tableKey(table.identity), table])),
    sequences: new Map(),
    tableIndexes: new Map(
      holders.map(({ identity, indexes }) => [tableKey(identity), [...indexes]]),
    ),
    triggers: new Map(),
    views: new Map((model.views ?? []).map((view) => [tableKey(view.identity), view])),
  };
};

/** What a `CLUSTER` or `REINDEX` reaches in a model. */
export interface MaintenanceReach {
  /** The relations `CLUSTER` rewrites, each with the index it sorts the rows by. */
  readonly clustered: readonly {
    readonly index: string;
    readonly name: string;
    readonly schema: string;
  }[];
  /** The indexes `REINDEX` rebuilds. */
  readonly reindexed: readonly { readonly name: string; readonly schema: string }[];
  /** The relations `REINDEX` reaches, those without an index included. */
  readonly relations: readonly { readonly name: string; readonly schema: string }[];
}

/** What `statement` reaches in the canonical `model`; expressions are not read. */
export const maintenanceReach = (
  model: DatabaseSchema,
  statement: Cluster | Reindex,
): MaintenanceReach => {
  const state = modelStructure(model);
  const rebuilt = statement._tag === "Cluster" ? [] : reindexed(state, statement);
  // `CONCURRENTLY` skips the indexes of exclusion constraints.
  const concurrent = statement._tag === "Reindex" && statement.concurrently === true;
  return statement._tag === "Cluster"
    ? {
        clustered: clustered(state, statement).map(({ index, table }) => ({
          index,
          name: table.name,
          schema: table.schema ?? "public",
        })),
        reindexed: [],
        relations: [],
      }
    : {
        clustered: [],
        reindexed: rebuilt.flatMap(({ indexes, table }) =>
          indexes
            .filter((entry) => !concurrent || !isExclusion(entry))
            .map((entry) => ({ name: indexEntryName(entry), schema: table.schema ?? "public" })),
        ),
        relations: rebuilt.map(({ table }) => ({
          name: table.name,
          schema: table.schema ?? "public",
        })),
      };
};
