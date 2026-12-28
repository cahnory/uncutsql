// What `LOCK` locks (ADR 0075 Decision 10.4, planner decision X4).
import { tableKey } from "@uncutsql/core";
import type { DatabaseView, TableIdentity } from "@uncutsql/core";

import type { LockTable } from "../codecs/session-data.ts";
import type { Structure } from "./alterations.ts";
import { isForeignTable } from "./foreign-tables.ts";
import { relationIdentity } from "./identity.ts";
import { treeDescendantKeys } from "./inheritance.ts";
import { treeRelations } from "./partition-tree.ts";
import { externalTable, temporaryOf, temporarySchema } from "./temporary-tables.ts";
import type { Temporaries } from "./temporary-tables.ts";
import { isMaterialized, rewriteReferences } from "./views.ts";

/**
 * The relations a `LOCK` that is not refused locks, each once: those it names; without `ONLY`,
 * their descendants and partitions; and for a view, the tables and views its query reads, at any
 * depth. The query of a temporary view is not kept, so what it reads is not listed.
 */
export const lockedRelations = (
  structure: Structure,
  temporaries: Temporaries,
  { tables }: LockTable,
): readonly TableIdentity[] => {
  const tree = treeRelations(structure.relations, temporaries);
  const found = new Map<string, TableIdentity>();
  const followed = new Set<string>();
  const addTable = (identity: TableIdentity, only: boolean) => {
    const key = tableKey(identity);
    found.set(key, identity);
    for (const below of only ? [] : treeDescendantKeys(tree, key)) {
      found.set(below, tree.get(below)!.identity);
    }
  };
  const addView = (identity: TableIdentity, view: DatabaseView) => {
    const key = tableKey(identity);
    found.set(key, identity);
    if (followed.has(key)) {
      return;
    }
    followed.add(key);
    rewriteReferences(view.query, (reference, cte) => {
      if (!cte) {
        read(
          { name: String(reference["table"]), schema: String(reference["schema"]) },
          reference["only"] === true,
        );
      }
      return reference;
    });
  };
  /** A relation a view reads: a foreign table, materialized view or sequence is not locked. */
  const read = (identity: TableIdentity, only: boolean) => {
    const key = tableKey(identity);
    const view = structure.views.get(key);
    if (view !== undefined) {
      if (!isMaterialized(view)) {
        addView(identity, view);
      }
      return;
    }
    const table = structure.relations.get(key) ?? externalTable(structure, key);
    if (table !== undefined && !isForeignTable(table)) {
      addTable(identity, only);
    }
  };
  for (const { name, only, schema } of tables) {
    if (temporaryOf(temporaries, schema, name) !== undefined) {
      addTable({ name, schema: temporarySchema }, only === true);
      continue;
    }
    const identity = relationIdentity(schema, name);
    const view = structure.views.get(tableKey(identity));
    if (view === undefined) {
      addTable(identity, only === true);
    } else {
      addView(identity, view);
    }
  }
  return [...found.values()];
};
