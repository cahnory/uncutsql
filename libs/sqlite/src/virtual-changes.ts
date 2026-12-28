// What `diff` and `generate` do with virtual tables (ADR 0077, Decisions recorded at SQV-07 A to C).
import { Effect, Result } from "effect";

import { diffDatabases, schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DatabaseVirtualTable,
  TableIdentity,
  VirtualTableSupport,
} from "@uncutsql/core";

import { requiresRebuild } from "./add-column.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import { foldIdentifier } from "./schema-identity.ts";
import { syntaxConstraint } from "./schema-value.ts";
import {
  alsoDroppedShadowNames,
  createdShadowTables,
  isReadOnlyModule,
  knownModule,
  shippedModules,
} from "./virtual-modules.ts";
import { externalContent } from "./virtual-tables.ts";

/** The table of `tables` whose DROP TABLE drops the shadow table `name`; names are folded. */
export const shadowOwner = (
  tables: readonly DatabaseVirtualTable[],
  schema: string,
  name: string,
) =>
  tables.find(
    (table) =>
      table.identity.catalog === schema &&
      (createdShadowTables(table).some((item) => item.name === name) ||
        alsoDroppedShadowNames(table).includes(name)),
  );

interface CopiedColumn {
  readonly source: string;
  readonly target: string;
}

/** What a `copy` answer reads and writes. */
export interface VirtualCopy {
  /** The columns of the insert: the rowid first, where no id column is it. */
  readonly columns: readonly CopiedColumn[];
  /**
   * The id and the columns whose values SQLite could convert, when the target is an R*Tree that the
   * source does not prove them exact for.
   */
  readonly converted?: { readonly columns: readonly CopiedColumn[]; readonly id: CopiedColumn };
}

interface CopyDefinition {
  readonly columns?: readonly (string | { readonly hidden?: true })[];
  readonly content?: string;
  readonly languageid?: string;
  readonly locale?: true;
}

const isTree = (module: string) => module === "rtree" || module === "rtree_i32";

/** The columns that hold data: the declared hidden ones of `geopoly` are data too. */
const dataColumns = ({ columns, module }: DatabaseVirtualTable) =>
  columns?.filter((column) => module === "geopoly" || !column.hidden);

/**
 * The copy of the rows of `before` into `after` (ADR 0077, Decisions recorded at SQV-07 D);
 * `undefined` when `copy` is not offered, since it would lose something.
 */
export const virtualCopy = (
  before: DatabaseVirtualTable,
  after: DatabaseVirtualTable,
): VirtualCopy | undefined => {
  const old = before.definition as unknown as CopyDefinition;
  const next = after.definition as unknown as CopyDefinition;
  const sources = dataColumns(before);
  const targets = dataColumns(after);
  if (
    !sources ||
    !targets ||
    [before, after].some(
      (table) =>
        knownModule(table.module)?.readOnly !== false || externalContent(table) !== undefined,
    ) ||
    old.content === "" ||
    next.content === "" ||
    (before.module === "fts5" && old.locale) ||
    // A `SELECT` of the visible columns would leave a hidden one behind.
    (before.module === "geopoly" && sources.some((column) => column.hidden)) ||
    // Only an R*Tree keeps its rowid and coordinates as they are, and only `geopoly` its shapes.
    (isTree(after.module) && !isTree(before.module)) ||
    (after.module === "geopoly" && before.module !== "geopoly")
  ) {
    return undefined;
  }
  const names = new Map(targets.map((column) => [column.key, column.name]));
  if (sources.some((column) => !names.has(column.key))) {
    return undefined;
  }
  const columns: CopiedColumn[] = sources.map(({ key, name }) => ({
    source: name,
    target: names.get(key)!,
  }));
  if (before.module === "fts4" && old.languageid !== undefined) {
    if (
      after.module !== "fts4" ||
      next.languageid === undefined ||
      foldIdentifier(next.languageid) !== foldIdentifier(old.languageid)
    ) {
      return undefined;
    }
    columns.push({ source: old.languageid, target: next.languageid });
  }
  if (!isTree(before.module) || !isTree(after.module)) {
    if ([...sources, ...targets].some((column) => column.key === "rowid")) {
      return undefined;
    }
    columns.unshift({ source: "rowid", target: "rowid" });
  }
  if (!isTree(after.module)) {
    return { columns };
  }
  const coordinates = (next.columns as readonly string[]).map(foldIdentifier);
  const previous = (old.columns as readonly string[]).map(foldIdentifier);
  const copied = new Map(sources.map((column) => [column.key, column.name]));
  // Every new id and coordinate comes from the old table, and the id stays the id.
  if (coordinates.some((key) => !copied.has(key)) || coordinates[0] !== previous[0]) {
    return undefined;
  }
  const pair = (key: string) => ({ source: copied.get(key)!, target: names.get(key)! });
  const unproven = coordinates
    .slice(1)
    .filter((key) => before.module !== after.module || !previous.slice(1).includes(key));
  return {
    columns,
    ...(unproven.length
      ? { converted: { columns: unproven.map(pair), id: pair(coordinates[0]!) } }
      : {}),
  };
};

const answers: VirtualTableSupport["answers"] = (before, after) => {
  // A table of a read-only module holds no rows of its own.
  if (isReadOnlyModule(before.module)) {
    return [];
  }
  const external = externalContent(before) !== undefined;
  if (after === undefined) {
    return external ? ["drop"] : ["drop", "drop_if_empty", "migrate"];
  }
  const next = externalContent(after) !== undefined;
  if (external) {
    return next ? ["drop", "rebuild"] : ["drop"];
  }
  if (next && knownModule(before.module)) {
    return ["drop", "drop_if_empty", "migrate", "rebuild"];
  }
  return after && virtualCopy(before, after)
    ? ["drop", "drop_if_empty", "migrate", "copy"]
    : ["drop", "drop_if_empty", "migrate"];
};

const recreated: VirtualTableSupport["recreated"] = (before, after) => {
  const next = new Map(
    (after.virtualTables ?? []).map((item) => [tableKey(item.identity), item] as const),
  );
  const previous = before.virtualTables ?? [];
  const kept = previous.flatMap((table) => {
    const found = next.get(tableKey(table.identity));
    const content = externalContent(table);
    return found &&
      content &&
      found.module === table.module &&
      schemaValueEqual(found.definition, table.definition)
      ? [{ after: found, content, table }]
      : [];
  });
  return kept.length ? affectedReaders(before, after, previous, next, kept) : [];
};

const schemaOf = (identity: TableIdentity) => identity.catalog ?? "main";

const affectedReaders = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  previous: readonly DatabaseVirtualTable[],
  next: ReadonlyMap<string, DatabaseVirtualTable>,
  kept: readonly {
    readonly after: DatabaseVirtualTable;
    readonly content: NonNullable<ReturnType<typeof externalContent>>;
    readonly table: DatabaseVirtualTable;
  }[],
): readonly TableIdentity[] => {
  const compared = Effect.runSync(Effect.result(diffDatabases(before, after)));
  // `generate` has compared these schemas before it asks; if it could not, every reader is asked.
  if (Result.isFailure(compared)) {
    return kept.map(({ table }) => table.identity);
  }
  const { changes } = compared.success;
  /** The tables that are dropped, renamed or rebuilt, and the views that are changed. */
  const gone = new Set<string>();
  const changedViews = new Set<string>();
  /** The schemas whose views and triggers are dropped and created again. */
  const affected = new Set<string>();
  const removed = new Set<string>();
  const added = new Set<string>();
  const affect = (schema: string) => affected.add(schema).add("temp");
  for (const change of changes) {
    if (change._tag === "TableRemoved") {
      gone.add(tableKey(change.table));
      removed.add(schemaOf(change.table));
    } else if (change._tag === "TableAdded") {
      added.add(schemaOf(change.table));
    } else if (change._tag === "TableChanged") {
      const alterations = change.changes.map((item) =>
        item._tag === "ColumnAdded"
          ? {
              _tag: item._tag,
              column: {
                constraints: item.column.constraints.map(syntaxConstraint),
                name: item.column.name,
              } as unknown as ColumnDefinition,
            }
          : { _tag: item._tag },
      );
      if (requiresRebuild(alterations, change.before.columns, change.after.columns)) {
        gone.add(tableKey(change.table));
        affect(schemaOf(change.table));
      }
    } else if (change._tag === "ViewChanged") {
      changedViews.add(tableKey(change.before.identity));
    } else if (change._tag === "ViewRemoved") {
      changedViews.add(tableKey(change.view.identity));
    } else if (change._tag === "VirtualTableChanged") {
      affect(schemaOf(change.before.identity));
    }
  }
  // A removed table may be answered as renamed to an added one.
  for (const schema of removed) {
    if (added.has(schema)) {
      affect(schema);
    }
  }
  for (const change of changes) {
    if (
      change._tag === "VirtualTableRemoved" &&
      shippedModules.has(change.virtualTable.module) &&
      changes.some(
        (item) =>
          item._tag === "VirtualTableAdded" &&
          item.virtualTable.module === change.virtualTable.module &&
          item.virtualTable.identity.catalog === change.virtualTable.identity.catalog &&
          schemaValueEqual(item.virtualTable.definition, change.virtualTable.definition),
      )
    ) {
      affect(schemaOf(change.virtualTable.identity));
    }
  }
  const tables = new Set(before.tables.map((table) => tableKey(table.identity)));
  const views = new Set((before.views ?? []).map((view) => tableKey(view.identity)));
  const virtual = new Map(previous.map((table) => [tableKey(table.identity), table] as const));
  const listed = new Map<string, TableIdentity>();
  const lost = (table: DatabaseVirtualTable) => {
    const key = tableKey(table.identity);
    const found = next.get(key);
    return (
      listed.has(key) ||
      !found ||
      found.module !== table.module ||
      !schemaValueEqual(found.definition, table.definition)
    );
  };
  const sourceLost = (schema: string, name: string) => {
    const key = tableKey({ catalog: schema, name });
    if (tables.has(key)) {
      return gone.has(key);
    }
    if (views.has(key)) {
      return changedViews.has(key) || affected.has(schema);
    }
    const source = virtual.get(key) ?? shadowOwner(previous, schema, name);
    return source !== undefined && lost(source);
  };
  for (let size = -1; size < listed.size;) {
    size = listed.size;
    for (const { after: replacement, content, table } of kept) {
      const key = tableKey(table.identity);
      const schema = schemaOf(table.identity);
      if (
        !listed.has(key) &&
        (sourceLost(schema, content.source) ||
          !schemaValueEqual(
            (table.columns ?? []).map((column) => column.key),
            (replacement.columns ?? []).map((column) => column.key),
          ))
      ) {
        listed.set(key, table.identity);
        affect(schema);
      }
    }
  }
  return [...listed.values()];
};

export const virtualTableSupport: VirtualTableSupport = {
  answers,
  recreated,
  renames: ({ module }) => shippedModules.has(foldIdentifier(module)),
};
