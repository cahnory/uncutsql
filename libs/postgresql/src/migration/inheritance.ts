import { Effect } from "effect";

import { schemaValueEqual } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  MigrationProcedure,
  SchemaValue,
  TableAlteration,
  TableIdentity,
} from "@uncutsql/core";

import { hasOwnIndex, inheritedKind } from "../model/constraints.ts";
import { defaultNamespace } from "../model/identity.ts";
import {
  checksOf,
  declaredPart,
  detachedFromParent,
  markedConstraint,
  parentKey,
  parentsOf,
} from "../model/inheritance.ts";
import type { ParentName } from "../model/inheritance.ts";
import { inheritedOnly } from "../model/inheritance.ts";
import { attachedToOf, withAttachedTo } from "../model/partition-indexes.ts";
import { partitionLinkOf, partitionOfSyntax, withoutMarks } from "../model/partitions.ts";
import type { PartitionLink } from "../model/partitions.ts";
import { inheritsOption, partitionOfOption } from "../model/table-options.ts";
import { namedConstraints, resolvedTableKey } from "./names.ts";
import type { MigrationDiagnostic, MigrationOperation, MigrationWarning } from "./plan.ts";

/*
 * `generate` for inheritance (ADR 0056 Decisions 6.1, 6.3, 6.5 and 6.7). PostgreSQL carries what
 * a parent gets to its descendants, so the plan is made on each table's declared part: the columns
 * and constraints a table declares itself, without the ones its parents alone give. What a
 * migration leaves of the inheritance marks is computed here, and a mark `generate` cannot reach is
 * refused.
 */

type Procedure = MigrationProcedure;

/** What lowering reads once inheritance is taken out of the way. */
export interface InheritancePlan {
  readonly after: DatabaseSchema;
  /** `INHERIT` and `ATTACH PARTITION` for the kept tables whose parents change, after the other changes. */
  readonly attach: readonly MigrationOperation[];
  readonly before: DatabaseSchema;
  /** Whether a child's own additions must precede its parent's, so that PostgreSQL merges them. */
  readonly childFirst: boolean;
  /** `NO INHERIT` and `DETACH PARTITION`, before the changes that would recurse to the old parents. */
  readonly detach: readonly MigrationOperation[];
  readonly diagnostics: readonly MigrationDiagnostic[];
  readonly procedures: readonly Procedure[];
  /** `RowsMayFail` of each `ATTACH PARTITION`. */
  readonly warnings: readonly MigrationWarning[];
}

const schemaOf = (identity: TableIdentity): string => identity.schema ?? defaultNamespace;

const qualified = (identity: TableIdentity) => ({
  name: identity.name,
  schema: schemaOf(identity),
});

const label = (identity: TableIdentity): string => `${schemaOf(identity)}.${identity.name}`;

const keyOf = (identity: TableIdentity): string => resolvedTableKey(identity);

const withoutParents = (table: DatabaseTable): DatabaseTable => ({
  ...table,
  options: Object.fromEntries(
    Object.entries(table.options ?? {}).filter(([key]) => key !== inheritsOption),
  ),
});

/** The part of a table that its own `CREATE TABLE` declares, without the parents. */
const declaredOf = (table: DatabaseTable): DatabaseTable => withoutParents(declaredPart(table));

/** A mark a column or constraint holds: how many parents give it, and whether the table declares it. */
interface Mark {
  readonly column?: string;
  readonly inherited: number;
  readonly local: boolean;
  readonly name: string;
}

const numberOf = (value: unknown): number => (typeof value === "number" ? value : 0);

/** The inheritance marks of the columns, `CHECK` and `NOT NULL` constraints of a table. */
const marksOf = (table: DatabaseTable): ReadonlyMap<string, Mark> => {
  const marks = new Map<string, Mark>();
  for (const column of table.columns) {
    const entry = column.constraints.find((item) => item.kind === inheritedKind);
    marks.set(`column ${column.name}`, {
      column: column.name,
      inherited: numberOf(entry?.properties["count"]),
      local: entry === undefined || entry.properties["local"] === true,
      name: `column ${column.name}`,
    });
  }
  for (const item of namedConstraints(table)) {
    if (item.kind !== "Check" && item.kind !== "NotNull") {
      continue;
    }
    const entry = markedConstraint(table, item.name)?.entry;
    const inherited = numberOf(entry?.properties["inherited"]);
    const name =
      item.kind === "Check"
        ? `check constraint ${item.name}`
        : `NOT NULL constraint of column ${item.column}`;
    marks.set(item.kind === "Check" ? `check ${item.name}` : `not null ${item.column}`, {
      ...(item.kind === "NotNull" ? { column: item.column! } : {}),
      inherited,
      local: inherited === 0 || entry?.properties["local"] === true,
      name,
    });
  }
  return marks;
};

/** The keys of `marksOf` that a parent hands to its children. */
const givenBy = (parent: DatabaseTable): ReadonlySet<string> => {
  const given = new Set<string>();
  for (const column of parent.columns) {
    given.add(`column ${column.name}`);
  }
  for (const check of checksOf(parent)) {
    given.add(`check ${check.name}`);
  }
  for (const item of namedConstraints(parent)) {
    const column = parent.columns.find((candidate) => candidate.name === item.column);
    if (
      item.kind === "NotNull" &&
      column !== undefined &&
      column.constraints.find((entry) => entry.kind === "NotNull")?.properties["noInherit"] !== true
    ) {
      given.add(`not null ${column.name}`);
    }
  }
  return given;
};

const inheritanceOf = (table: DatabaseTable): boolean =>
  parentsOf(table).length > 0 ||
  partitionLinkOf(table) !== undefined ||
  table.columns.some((column) => column.constraints.some((item) => item.kind === inheritedKind));

/** The table keys of the tables that `procedures` rename, from the before key to the after identity. */
const renamesOf = (procedures: readonly Procedure[]): ReadonlyMap<string, TableIdentity> =>
  new Map(
    procedures.flatMap((procedure) =>
      procedure._tag === "RenameTable"
        ? [[keyOf(procedure.before.identity), procedure.after.identity] as const]
        : [],
    ),
  );

/** `changes` of a kept table, kept only for what its declared part writes. */
const declaredChanges = (
  changes: readonly TableAlteration[],
  before: DatabaseTable,
  after: DatabaseTable,
  /** Whether a column's type is its parents' (not for a table that is detached and attached). */
  followsParent = true,
): readonly TableAlteration[] => {
  const beforeColumns = new Map(before.columns.map((column) => [column.key, column]));
  const afterColumns = new Map(after.columns.map((column) => [column.key, column]));
  /** The column as the child alone writes it: its type is its parents'. */
  const sameType = (
    old: DatabaseColumn,
    next: DatabaseColumn,
    inherited: boolean,
  ): DatabaseColumn => (inherited ? { ...next, dataType: old.dataType } : next);
  const result: TableAlteration[] = [];
  for (const change of changes) {
    switch (change._tag) {
      case "ColumnAdded":
        if (afterColumns.has(change.column.key) && !beforeColumns.has(change.column.key)) {
          result.push({ ...change, column: afterColumns.get(change.column.key)! });
        }
        break;
      case "ColumnRemoved":
        if (beforeColumns.has(change.column.key) && !afterColumns.has(change.column.key)) {
          result.push({ ...change, column: beforeColumns.get(change.column.key)! });
        }
        break;
      case "ColumnChanged":
      case "ColumnRenamed": {
        const old = beforeColumns.get(change.before.key);
        const next = afterColumns.get(change.after.key);
        if (old === undefined || next === undefined) {
          break;
        }
        const target = sameType(
          old,
          next,
          followsParent && change.before.constraints.some(isInherited),
        );
        const fields: ("dataType" | "constraints")[] = [];
        if (!schemaValueEqual(old.dataType, target.dataType)) {
          fields.push("dataType");
        }
        if (!sameValue(old.constraints, target.constraints)) {
          fields.push("constraints");
        }
        if (change._tag === "ColumnRenamed") {
          result.push({ ...change, after: target, before: old, fields });
        } else if (fields.length > 0) {
          result.push({ ...change, after: target, before: old, fields });
        }
        break;
      }
      case "ColumnOrderChanged": {
        const kept = before.columns.filter((column) => afterColumns.has(column.key));
        const order = after.columns.filter((column) => beforeColumns.has(column.key));
        const [oldOrder, newOrder] = [kept.map(({ key }) => key), order.map(({ key }) => key)];
        if (!schemaValueEqual(oldOrder, newOrder)) {
          result.push({ ...change, after: newOrder, before: oldOrder });
        }
        break;
      }
      case "TableConstraintsChanged":
        if (!sameValue(before.constraints, after.constraints)) {
          result.push({ ...change, after: after.constraints, before: before.constraints });
        }
        break;
      case "TableOptionsChanged":
        if (!schemaValueEqual(before.options, after.options)) {
          result.push({ ...change, after: after.options, before: before.options });
        }
        break;
      default:
        result.push(change);
    }
  }
  return result;
};

const sameValue = (left: unknown, right: unknown): boolean =>
  schemaValueEqual(left as SchemaValue, right as SchemaValue);

const isInherited = (item: { readonly kind: string }): boolean => item.kind === inheritedKind;

/** The depth of a table below its roots, by table key. */
const depthOf = (
  tables: ReadonlyMap<string, DatabaseTable>,
  table: DatabaseTable,
  seen: ReadonlySet<string> = new Set(),
): number => {
  const parents = parentsOf(table).flatMap((parent) => {
    const found = tables.get(parentKey(parent));
    return found === undefined || seen.has(parentKey(parent)) ? [] : [found];
  });
  return parents.length === 0
    ? 0
    : 1 +
        Math.max(
          ...parents.map((parent) =>
            depthOf(tables, parent, new Set([...seen, keyOf(table.identity)])),
          ),
        );
};

/** The tables of `tables` that are kept, ordered children first. */
export const childrenFirst = <T extends { readonly after: DatabaseTable }>(
  tables: readonly T[],
  after: DatabaseSchema,
): readonly T[] => {
  const byKey = new Map(after.tables.map((table) => [keyOf(table.identity), table]));
  return tables
    .map((item, index) => ({
      depth: depthOf(byKey, byKey.get(keyOf(item.after.identity)) ?? item.after),
      index,
      item,
    }))
    .toSorted((left, right) => right.depth - left.depth || left.index - right.index)
    .map(({ item }) => item);
};

/** A key, foreign key or exclusion that a parent's index gives a partition: PostgreSQL clones it. */
const isKeyClone = (item: Constraint): boolean =>
  inheritedOnly(item) &&
  (hasOwnIndex(item.kind) || item.kind === "References" || item.kind === "ForeignKey");

/**
 * A partition as its own `CREATE TABLE` and `ALTER TABLE` write it (ADR 0056 Decision 6.5): without
 * the link, the marks and the clones of keys and foreign keys. `inherited` keeps what the parent
 * gives as the table's own, for a table that is detached and attached.
 */
const ownPartition = (table: DatabaseTable, inherited: boolean): DatabaseTable => {
  const clean = (items: readonly Constraint[]) =>
    items
      .filter((item) => !isKeyClone(item) && (inherited || !inheritedOnly(item)))
      .map(withoutMarks);
  const { [partitionOfOption]: _link, ...options } = table.options ?? {};
  return {
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      constraints: clean(column.constraints.filter((item) => !isInherited(item))),
    })),
    constraints: clean(table.constraints),
    options,
  };
};

/**
 * The indexes of a partition that is detached and attached again (ADR 0056 Decision 6.6): between
 * the two statements they are the table's own, so none is attached. `ATTACH` adopts the ones that
 * equal its parent's and builds the others itself, so an attached index that the table does not
 * have is not written.
 */
const detachedIndexes = (
  next: DatabaseTable,
  old: DatabaseTable,
): readonly [DatabaseTable, DatabaseTable] => {
  const held = new Set((old.indexes ?? []).map((item) => item.name));
  const own = (items: readonly DatabaseIndex[]) =>
    items.map((item) => withAttachedTo(item, undefined));
  return [
    withIndexes(
      next,
      (next.indexes ?? []).filter(
        (item) => attachedToOf(item) === undefined || held.has(item.name),
      ),
      own,
    ),
    withIndexes(old, old.indexes ?? [], own),
  ];
};

const withIndexes = (
  table: DatabaseTable,
  indexes: readonly DatabaseIndex[],
  map: (items: readonly DatabaseIndex[]) => readonly DatabaseIndex[],
): DatabaseTable => (table.indexes === undefined ? table : { ...table, indexes: map(indexes) });

/**
 * `source` on the columns of `target`: the columns of a partition are its parent's, so the
 * parent's additions, removals, renames and type changes are not the partition's changes. A
 * column keeps what the partition declares of it.
 */
const withColumnsOf = (
  source: DatabaseTable,
  target: DatabaseTable,
  procedures: readonly Procedure[],
  next: DatabaseTable,
): DatabaseTable => {
  const renamedFrom = new Map(
    procedures.flatMap((procedure) =>
      (procedure._tag === "AlterTable" || procedure._tag === "RenameTable") &&
      keyOf(procedure.after.identity) === keyOf(next.identity)
        ? procedure.changes.flatMap((change) =>
            change._tag === "ColumnRenamed" ? [[change.after.key, change.before.key] as const] : [],
          )
        : [],
    ),
  );
  const was = new Map(source.columns.map((column) => [column.key, column]));
  return {
    ...source,
    columns: target.columns.map((column) => {
      const old = was.get(renamedFrom.get(column.key) ?? column.key);
      return old === undefined
        ? column
        : { ...old, dataType: column.dataType, key: column.key, name: column.name };
    }),
  };
};

/** The bound of a partition as `FOR VALUES` writes it, for a message. */
const boundLabel = (bound: PartitionLink["bound"]): string => {
  if (bound === "default") {
    return "DEFAULT";
  }
  const list = (value: unknown) => (Array.isArray(value) ? value.join(", ") : String(value));
  const record = bound as Record<string, unknown>;
  if ("in" in record) {
    return `FOR VALUES IN (${list(record["in"])})`;
  }
  if ("from" in record) {
    return `FOR VALUES FROM (${list(record["from"])}) TO (${list(record["to"])})`;
  }
  return `FOR VALUES WITH (MODULUS ${String(record["modulus"])}, REMAINDER ${String(record["remainder"])})`;
};

/** The column order that `ATTACH` leaves, as a diagnostic when it is not the table's wanted order. */
const columnOrderDiagnostics = (
  detached: DatabaseTable,
  next: DatabaseTable,
): readonly MigrationDiagnostic[] => {
  const nextKeys = new Set(next.columns.map((column) => column.key));
  const expected = [
    ...detached.columns.filter((column) => nextKeys.has(column.key)).map((column) => column.key),
    ...next.columns
      .filter((column) => !detached.columns.some((item) => item.key === column.key))
      .map((column) => column.key),
  ];
  const wantedOrder = next.columns.map((column) => column.key);
  if (schemaValueEqual(expected, wantedOrder)) {
    return [];
  }
  const column = next.columns.find((item, index) => item.key !== expected[index]);
  return [
    {
      code: "UnsupportedColumnPosition",
      ...(column === undefined ? {} : { column: column.name }),
      message: `Table ${label(next.identity)}: PostgreSQL adds a column to a table and its descendants after their existing columns; keep the column order of the table and its parents`,
      table: qualified(next.identity),
    },
  ];
};

/**
 * The plan of the inheritance of a migration, or `undefined` when neither model holds any (the
 * generated migration is then the one of a schema without inheritance).
 */
export const planInheritance = (
  procedures: readonly Procedure[],
  original: DatabaseSchema,
  after: DatabaseSchema,
): InheritancePlan | undefined => {
  if (!original.tables.some(inheritanceOf) && !after.tables.some(inheritanceOf)) {
    return undefined;
  }
  const renames = renamesOf(procedures);
  const beforeTables = new Map(original.tables.map((table) => [keyOf(table.identity), table]));
  const afterTables = new Map(after.tables.map((table) => [keyOf(table.identity), table]));
  const created = new Set(
    procedures.flatMap((procedure) =>
      procedure._tag === "CreateTable" ? [keyOf(procedure.table.identity)] : [],
    ),
  );
  const diagnostics: MigrationDiagnostic[] = [];
  const warnings: MigrationWarning[] = [];
  /** The tables whose own changes are written even though they are partitions or were. */
  const relinked = new Set<string>();
  const detach: MigrationOperation[] = [];
  const attach: MigrationOperation[] = [];
  /** The before tables as the plan reads them: kept ones without the parents' marks. */
  const sources = new Map<string, DatabaseTable>();
  /** The after tables as the plan reads them. */
  const targets = new Map<string, DatabaseTable>();

  for (const table of after.tables) {
    const key = keyOf(table.identity);
    if (inheritanceOf(table)) {
      targets.set(
        key,
        partitionLinkOf(table) !== undefined && created.has(key)
          ? { ...ownPartition(table, false), options: table.options }
          : created.has(key)
            ? declaredPart(table)
            : declaredOf(table),
      );
    }
  }

  const renamedKey = (parent: ParentName): string => {
    const key = resolvedTableKey({ name: parent.name, schema: parent.schema });
    const renamed = renames.get(key);
    return renamed === undefined ? key : keyOf(renamed);
  };

  for (const table of original.tables) {
    const key = keyOf(table.identity);
    const next = afterTables.get(keyOf(renames.get(key) ?? table.identity));
    if (next === undefined || created.has(keyOf(next.identity))) {
      continue;
    }
    if (!inheritanceOf(table) && !inheritanceOf(next)) {
      continue;
    }
    const linkBefore = partitionLinkOf(table);
    const linkAfter = partitionLinkOf(next);
    if (linkBefore !== undefined || linkAfter !== undefined) {
      // Decisions 6.2 and 6.5: a partition keeps its parent's columns and clones; a changed bound or
      // parent is DETACH and ATTACH, between which the table is an ordinary table.
      const same =
        linkBefore !== undefined &&
        linkAfter !== undefined &&
        renamedKey(linkBefore.parent) === parentKey(linkAfter.parent) &&
        schemaValueEqual(linkBefore.bound, linkAfter.bound);
      const [attached, own] = same
        ? [ownPartition(next, false), ownPartition(table, false)]
        : detachedIndexes(ownPartition(next, true), ownPartition(table, true));
      const detached = same ? withColumnsOf(own, attached, procedures, next) : own;
      sources.set(key, detached);
      targets.set(keyOf(next.identity), attached);
      if (!same) {
        relinked.add(keyOf(next.identity));
      }
      if (same) {
        continue;
      }
      if (linkBefore !== undefined) {
        detach.push({
          _tag: "AlterTable",
          action: { _tag: "DetachPartition", partition: qualified(table.identity) },
          table: qualified(linkBefore.parent),
        });
      }
      if (linkAfter !== undefined) {
        const syntax = Effect.runSync(
          Effect.result(partitionOfSyntax(`Table ${label(next.identity)}`, linkAfter)),
        );
        if (syntax._tag === "Failure") {
          diagnostics.push({
            code: "UnsupportedTableOption",
            message: syntax.failure.message,
            table: qualified(next.identity),
          });
          continue;
        }
        attach.push({
          _tag: "AlterTable",
          action: {
            _tag: "AttachPartition",
            bound: syntax.success.bound,
            partition: qualified(next.identity),
          },
          table: qualified(linkAfter.parent),
        });
        warnings.push({
          code: "RowsMayFail",
          message: `Attaching ${label(next.identity)} to ${linkAfter.parent.schema}.${linkAfter.parent.name} ${boundLabel(linkAfter.bound)}: PostgreSQL scans the table (and the parent's default partition) and the migration fails if a row is outside the bound.`,
          table: qualified(next.identity),
        });
        diagnostics.push(...columnOrderDiagnostics(detached, next));
      }
      continue;
    }
    // Decision 6.7: the parents from the first position that differs are detached and attached.
    const source = parentsOf(table);
    const desired = parentsOf(next);
    const renamedSource = source.map(renamedKey);
    const wanted = desired.map(parentKey);
    let first = 0;
    while (
      first < source.length &&
      first < desired.length &&
      renamedSource[first] === wanted[first]
    ) {
      first++;
    }
    let from = first;
    const sourceMarks = marksOf(table);
    const targetMarks = marksOf(next);
    // A mark the target holds local and the source inherited: only `NO INHERIT` reaches it.
    for (const [index, parent] of source.entries()) {
      const model = beforeTables.get(
        resolvedTableKey({ name: parent.name, schema: parent.schema }),
      );
      if (model === undefined || index >= from) {
        continue;
      }
      const reaches = [...givenBy(model)].some((mark) => {
        const wantedMark = targetMarks.get(mark);
        const found = sourceMarks.get(mark);
        return (
          wantedMark !== undefined &&
          wantedMark.local &&
          found !== undefined &&
          !found.local &&
          found.inherited > 0
        );
      });
      if (reaches) {
        from = index;
        break;
      }
    }
    // The table without the parents from `from` on.
    let detached = table;
    for (const parent of source.slice(from)) {
      const model = beforeTables.get(
        resolvedTableKey({ name: parent.name, schema: parent.schema }),
      );
      if (model !== undefined) {
        detached = detachedFromParent(detached, model);
      }
    }
    const detachedMarks = marksOf(detached);
    // What `INHERIT` adds first, as local marks.
    const required = new Set<string>();
    for (const parent of desired.slice(from)) {
      const model = afterTables.get(parentKey(parent));
      if (model === undefined) {
        continue;
      }
      for (const mark of givenBy(model)) {
        if (!detachedMarks.has(mark)) {
          required.add(mark);
        }
      }
    }
    const touched = source.length > from || desired.length > from;
    if (touched || required.size > 0) {
      const reasons = new Map<string, string>();
      for (const [mark, wantedMark] of targetMarks) {
        const kept = detachedMarks.get(mark);
        const local = kept === undefined ? required.has(mark) || undefined : kept.local;
        if (local === undefined || wantedMark.local === local) {
          continue;
        }
        reasons.set(
          mark,
          local
            ? `${wantedMark.name} is inherited only in the desired schema, but PostgreSQL leaves it local (property local) once the table is detached and inherits again; PostgreSQL never makes a local column or constraint inherited only again, so re-create the table and migrate its data`
            : `${wantedMark.name} is local in the desired schema, but PostgreSQL leaves it inherited only (property local); no NO INHERIT of its parents makes it local`,
        );
      }
      for (const [mark, reason] of reasons) {
        diagnostics.push({
          code: "UnsupportedTableOption",
          ...(targetMarks.get(mark)!.column === undefined
            ? {}
            : { column: targetMarks.get(mark)!.column! }),
          message: `Table ${label(next.identity)}: ${reason}`,
          table: qualified(next.identity),
        });
      }
    } else {
      // Nothing detached or attached: the marks stay as they are.
      for (const [mark, wantedMark] of targetMarks) {
        const kept = sourceMarks.get(mark);
        if (kept !== undefined && kept.inherited > 0 && wantedMark.local !== kept.local) {
          diagnostics.push({
            code: "UnsupportedTableOption",
            ...(wantedMark.column === undefined ? {} : { column: wantedMark.column }),
            message: `Table ${label(next.identity)}: ${wantedMark.name} is ${wantedMark.local ? "local" : "inherited only"} in the desired schema, but PostgreSQL leaves it ${kept.local ? "local" : "inherited only"} (property local); PostgreSQL never makes a local column or constraint inherited only again, so re-create the table and migrate its data`,
            table: qualified(next.identity),
          });
        }
      }
    }
    for (const parent of source.slice(from)) {
      detach.push({
        _tag: "AlterTable",
        action: {
          _tag: "NoInherit",
          parent: qualified({ name: parent.name, schema: parent.schema }),
        },
        table: qualified(table.identity),
      });
    }
    for (const parent of desired.slice(from)) {
      attach.push({
        _tag: "AlterTable",
        action: {
          _tag: "Inherit",
          parent: qualified({ name: parent.name, schema: parent.schema }),
        },
        table: qualified(next.identity),
      });
    }
    sources.set(key, declaredOf(detached));
    // The column order PostgreSQL leaves: the kept columns, then the added ones as the target has them.
    diagnostics.push(...columnOrderDiagnostics(detached, next));
  }

  const beforeSide: DatabaseSchema = {
    ...original,
    tables: original.tables.map((table) => sources.get(keyOf(table.identity)) ?? table),
  };
  const afterSide: DatabaseSchema = {
    ...after,
    tables: after.tables.map((table) => targets.get(keyOf(table.identity)) ?? table),
  };

  const rewritten = procedures.flatMap((procedure): readonly Procedure[] => {
    if (procedure._tag !== "AlterTable" && procedure._tag !== "RenameTable") {
      return [procedure];
    }
    const source = sources.get(keyOf(procedure.before.identity));
    const target = targets.get(keyOf(procedure.after.identity));
    if (source === undefined && target === undefined) {
      return [procedure];
    }
    const oldTable = source ?? procedure.before;
    const newTable = target ?? procedure.after;
    const key = keyOf(procedure.after.identity);
    const partition =
      partitionLinkOf(procedure.before) !== undefined ||
      partitionLinkOf(procedure.after) !== undefined;
    const kept = relinked.has(key) || !partition;
    const changes = declaredChanges(
      procedure.changes,
      oldTable,
      newTable,
      !relinked.has(key),
    ).filter(
      // The columns of a partition are its parent's: only what it declares itself is written.
      (change) =>
        kept ||
        !["ColumnAdded", "ColumnOrderChanged", "ColumnRemoved", "ColumnRenamed"].includes(
          change._tag,
        ),
    );
    if (changes.length === 0 && procedure._tag === "AlterTable") {
      return [];
    }
    return [{ ...procedure, after: newTable, before: oldTable, changes }];
  });

  const kinds: readonly TableAlteration["_tag"][] = [
    "ColumnAdded",
    "ColumnChanged",
    "TableConstraintsChanged",
  ];
  /** Whether the procedures change the table in one of the `kinds` of change. */
  const changesTable = (list: readonly Procedure[], table: DatabaseTable): boolean =>
    list.some(
      (procedure) =>
        (procedure._tag === "AlterTable" || procedure._tag === "RenameTable") &&
        keyOf(procedure.after.identity) === keyOf(table.identity) &&
        procedure.changes.some((change) => kinds.includes(change._tag)),
    );
  const childFirst = after.tables.some(
    (table) =>
      !created.has(keyOf(table.identity)) &&
      changesTable(rewritten, table) &&
      parentsOf(table).some((parent) => {
        const found = afterTables.get(parentKey(parent));
        return (
          found !== undefined &&
          !created.has(keyOf(found.identity)) &&
          changesTable(procedures, found)
        );
      }),
  );

  return {
    after: afterSide,
    attach,
    before: beforeSide,
    childFirst,
    detach,
    diagnostics,
    procedures: rewritten,
    warnings,
  };
};
