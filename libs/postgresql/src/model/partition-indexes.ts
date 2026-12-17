import type { Constraint, DatabaseIndex, DatabaseTable, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { namedConstraints } from "../migration/names.ts";
import type { Structure } from "./alterations.ts";
import { hasOwnIndex } from "./constraints.ts";
import {
  attachedToOption,
  concurrentlyOption,
  dependsOnOption,
  includeOption,
  methodOption,
  nullsNotDistinctOption,
  statisticsOption,
} from "./indexes.ts";
import { partitionChildren } from "./partitions.ts";

/*
 * Partitioned indexes and cloned keys (ADR 0056 Decisions 5.5, 5.7 and 5.8): the helpers that
 * read and build what PostgreSQL 18 attaches to an index of a partitioned parent. They hold no
 * state; `partition-index-clones.ts` applies them to the structure.
 */

/** An index as another one names it: `postgresql:attachedTo`. */
export interface IndexReference {
  readonly name: string;
  readonly schema: string;
}

/** The parent index that `index` is attached to, `undefined` when it is not attached. */
export const attachedToOf = (index: DatabaseIndex): IndexReference | undefined => {
  const value = index.options?.[attachedToOption];
  return isRecord(value) && typeof value["name"] === "string" && typeof value["schema"] === "string"
    ? { name: value["name"], schema: value["schema"] }
    : undefined;
};

/** `index` attached to `parent`, or detached when `parent` is `undefined`. */
export const withAttachedTo = (
  index: DatabaseIndex,
  parent: IndexReference | undefined,
): DatabaseIndex => {
  const { [attachedToOption]: _old, ...rest } = index.options ?? {};
  const options =
    parent === undefined
      ? rest
      : { ...rest, [attachedToOption]: { name: parent.name, schema: parent.schema } };
  const { options: _options, ...bare } = index;
  return Object.keys(options).length === 0 ? bare : { ...bare, options };
};

/** The name of an index of the table `table` that another index can name. */
export const referenceTo = (
  table: Pick<DatabaseTable, "identity">,
  index: DatabaseIndex,
): IndexReference => ({
  name: index.name,
  schema: table.identity.schema!,
});

const sameReference = (left: IndexReference | undefined, right: IndexReference): boolean =>
  left !== undefined && left.name === right.name && left.schema === right.schema;

/**
 * What `CompareIndexInfo` compares: uniqueness, access method, terms with their collations,
 * operator classes and ordering, the predicate, the included columns and `NULLS NOT DISTINCT`.
 * Names, storage parameters, the tablespace and the options `ALTER INDEX` sets are not compared.
 */
export const indexesMatch = (left: DatabaseIndex, right: DatabaseIndex): boolean => {
  const read = (index: DatabaseIndex) =>
    JSON.stringify([
      index.unique,
      index.terms,
      index.where,
      index.options?.[methodOption] ?? null,
      index.options?.[includeOption] ?? null,
      index.options?.[nullsNotDistinctOption] ?? null,
    ]);
  return read(left) === read(right);
};

/**
 * The index that PostgreSQL builds on a partition for `parent` (`generateClonedIndexStmt`): the
 * parent's definition, storage parameters and tablespace, attached to it. Statistics targets and
 * extension dependencies are not copied.
 */
export const cloneOfIndex = (
  parent: DatabaseIndex,
  name: string,
  attachedTo: IndexReference,
): DatabaseIndex => {
  const {
    [attachedToOption]: _attached,
    [concurrentlyOption]: _concurrently,
    [dependsOnOption]: _depends,
    [statisticsOption]: _statistics,
    ...options
  } = parent.options ?? {};
  return {
    key: name,
    name,
    options: {
      ...options,
      [attachedToOption]: { name: attachedTo.name, schema: attachedTo.schema },
    },
    terms: parent.terms,
    unique: parent.unique,
    where: parent.where,
  };
};

/** The indexes attached to `parent`, with the key of the table that holds each. */
export const attachedChildren = (
  state: Pick<Structure, "indexes" | "relations">,
  parent: IndexReference,
): readonly {
  readonly index: DatabaseIndex;
  readonly reference: IndexReference;
  readonly table: string;
}[] =>
  [...state.indexes.values()].flatMap(({ index, table }) =>
    sameReference(attachedToOf(index), parent)
      ? [{ index, reference: referenceTo(state.relations.get(table)!, index), table }]
      : [],
  );

/** `roots` and every index attached to one of them, recursively, by `schema.name`. */
export const attachedClosure = (
  state: Pick<Structure, "indexes" | "relations">,
  roots: readonly IndexReference[],
): readonly IndexReference[] => {
  const found = [...roots];
  for (let at = 0; at < found.length; at++) {
    for (const { reference } of attachedChildren(state, found[at]!)) {
      if (!found.some((item) => sameReference(item, reference))) {
        found.push(reference);
      }
    }
  }
  return found;
};

/**
 * Whether the index `index` of the table `key` is complete, as PostgreSQL's `indisvalid` has it for
 * a partitioned index: every partition has an index attached to it, and an index of a partitioned
 * partition is complete too (`validatePartitionedIndex`).
 */
export const indexIsComplete = (
  state: Pick<Structure, "relations" | "tableIndexes">,
  key: string,
  index: DatabaseIndex,
): boolean => {
  const table = state.relations.get(key)!;
  const here = referenceTo(table, index);
  return partitionChildren(state.relations, key).every((child) => {
    const attached = (state.tableIndexes.get(child) ?? []).find((item) =>
      sameReference(attachedToOf(item), here),
    );
    return attached !== undefined && indexIsComplete(state, child, attached);
  });
};

// Key constraints.

/** A `PRIMARY KEY`, `UNIQUE` or `EXCLUDE` constraint of a table, with its name. */
export interface KeyConstraint {
  readonly constraint: Constraint;
  readonly kind: string;
  readonly name: string;
  /** The properties in table-constraint shape: a column constraint has its `columns`. */
  readonly properties: { readonly [key: string]: SchemaValue };
}

/** The key constraints of `table`, column and table constraints, in declaration order. */
export const keyConstraintsOf = (table: DatabaseTable): readonly KeyConstraint[] =>
  namedConstraints(table).flatMap((item) =>
    item.constraint !== undefined && hasOwnIndex(item.kind)
      ? [
          {
            constraint: item.constraint,
            kind: item.kind,
            name: item.name,
            properties:
              item.column === undefined
                ? item.constraint.properties
                : { ...item.constraint.properties, columns: [item.column] },
          },
        ]
      : [],
  );

/** How many parents give a key constraint (`coninhcount`); 0 when the table declares it alone. */
export const keyParents = (item: Constraint): number => {
  const count = item.properties["inherited"];
  return typeof count === "number" ? count : 0;
};

const ignoredKeyProperties = new Set([
  "dependsOn",
  "inherited",
  "local",
  "name",
  "parameters",
  "recheckTrigger",
  "tablespace",
]);

/** What makes two key constraints the same index for PostgreSQL's adoption: all but names and storage. */
export const keyDefinition = (key: KeyConstraint): string =>
  JSON.stringify([
    key.kind,
    Object.entries(key.properties)
      .filter(([name]) => !ignoredKeyProperties.has(name))
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  ]);

/** The key constraint PostgreSQL clones onto a partition: `name` is absent when derived. */
export const cloneOfKey = (key: KeyConstraint, name: string | undefined): Constraint => {
  const {
    dependsOn: _depends,
    inherited: _inherited,
    local: _local,
    name: _name,
    recheckTrigger: _recheck,
    ...rest
  } = key.properties;
  return {
    kind: key.kind,
    properties: { ...rest, ...(name === undefined ? {} : { name }), inherited: 1 },
  };
};

/** `item`, a key the table declared, as a clone of its parent's key: the parent gives it. */
export const adoptedKey = (item: Constraint): Constraint => {
  const { local: _local, ...rest } = item.properties;
  return { ...item, properties: { ...rest, inherited: 1 } };
};

/** Whether `key` of `table` has a clone in each partition of `key` below it, recursively. */
export const keyIsComplete = (
  state: Pick<Structure, "relations">,
  tableName: string,
  key: KeyConstraint,
): boolean => {
  const definition = keyDefinition(key);
  return partitionChildren(state.relations, tableName).every((child) => {
    const clone = keyConstraintsOf(state.relations.get(child)!).find(
      (item) => keyParents(item.constraint) > 0 && keyDefinition(item) === definition,
    );
    return clone !== undefined && keyIsComplete(state, child, clone);
  });
};
