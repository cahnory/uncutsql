import { tableKey } from "@uncutsql/core";
import type { DatabaseTable } from "@uncutsql/core";

import { treeDescendantKeys } from "./inheritance.ts";
import { isPartitioned, keyColumnNames } from "./partitioning.ts";
import { partitionLinkOf } from "./partitions.ts";
import { temporarySchema } from "./temporary-tables.ts";

/*
 * Reads and writes on a partition tree (ADR 0056 Decisions 4.3, 4.4 and 5.4): a partitioned table
 * holds no rows, so what a statement on it reads or writes is in its leaf partitions.
 */

/**
 * The keys of the tables whose rows a write of `key` reaches: the leaf partitions of a partitioned
 * table, and for any other table itself and every descendant. `ONLY` stops at the named table,
 * which holds no row when it is partitioned.
 */
export const writtenKeys = (
  relations: ReadonlyMap<string, DatabaseTable>,
  key: string,
  only: boolean,
): readonly string[] =>
  [key, ...(only ? [] : treeDescendantKeys(relations, key))].filter(
    (item) => !isPartitioned(relations.get(item)),
  );

/**
 * The columns that the bound of the partition `key` reads: the partition key columns of each
 * partitioned ancestor up to the ones of `stops`, which are written by name. Empty for a table
 * that is not a partition.
 */
export const boundColumns = (
  relations: ReadonlyMap<string, DatabaseTable>,
  key: string,
  stops: ReadonlySet<string>,
): readonly string[] => {
  const found = new Set<string>();
  const seen = new Set<string>();
  let current = key;
  while (!stops.has(current) && !seen.has(current)) {
    seen.add(current);
    const link = partitionLinkOf(relations.get(current));
    if (link === undefined) {
      break;
    }
    current = tableKey(link.parent);
    const parent = relations.get(current);
    if (parent !== undefined) {
      keyColumnNames(parent).forEach((name) => found.add(name));
    }
  }
  return [...found].toSorted();
};

/**
 * `relations` with the temporary tables of a partition tree added under `pg_temp` (ADR 0056
 * Decision 5.10): they are kept apart from the structure, and a tree reads and writes the same
 * either way. `relations` itself when no temporary table is part of a tree.
 */
export const treeRelations = (
  relations: Map<string, DatabaseTable>,
  temporaries: ReadonlyMap<string, { readonly table: DatabaseTable }>,
): Map<string, DatabaseTable> => {
  const trees = [...temporaries].filter(
    ([, { table }]) => isPartitioned(table) || partitionLinkOf(table) !== undefined,
  );
  if (trees.length === 0) {
    return relations;
  }
  const identity = (name: string) => ({ name, schema: temporarySchema });
  return new Map([
    ...relations,
    ...trees.map(([name, { table }]): [string, DatabaseTable] => [
      tableKey(identity(name)),
      { ...table, identity: identity(name) },
    ]),
  ]);
};
