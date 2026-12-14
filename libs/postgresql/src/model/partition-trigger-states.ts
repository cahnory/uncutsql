import { tableKey } from "@uncutsql/core";
import type { DatabaseTable } from "@uncutsql/core";

import type { Structure } from "./alterations.ts";
import { foreignKeyParent, foreignKeysOf, isForeignKeyClone } from "./partition-foreign-keys.ts";
import { isTriggerClone } from "./partition-trigger-clones.ts";
import { partitionChildren } from "./partitions.ts";

/*
 * Which triggers `ENABLE | DISABLE TRIGGER` reaches on a partitioned table (ADR 0056 Decision 8.4,
 * checked natively, `tests/native/partition-clones.ts`, PostgreSQL 18.7). PostgreSQL walks the
 * clones of each trigger it sets, by the link of a clone to its parent (`tgparentid`), unless `ONLY`
 * is written: the clones of a user trigger, the check triggers of the clones of a foreign key and
 * the action triggers of the constraints per referenced partition. A trigger a partition declares,
 * and the recheck triggers of cloned keys, are not linked, so they are not reached.
 */

/** A foreign key of a table, by the table's key and the key's name. */
export interface ForeignKeyRef {
  readonly name: string;
  readonly table: string;
}

/** The triggers one statement sets. */
export interface TriggerTargets {
  /** The foreign keys whose action triggers are set. */
  readonly actions: readonly ForeignKeyRef[];
  /** The foreign keys whose check triggers are set. */
  readonly checks: readonly ForeignKeyRef[];
  /** The user triggers, by table key and name. */
  readonly users: readonly ForeignKeyRef[];
}

const same = (left: ForeignKeyRef, right: ForeignKeyRef) =>
  left.table === right.table && left.name === right.name;

const clonesOf = (
  state: Structure,
  childKey: string,
  child: DatabaseTable,
  parentKey: string,
  selection: Pick<TriggerTargets, "actions" | "checks">,
): Pick<TriggerTargets, "actions" | "checks"> => {
  const checks: ForeignKeyRef[] = [];
  const actions: ForeignKeyRef[] = [];
  for (const entry of foreignKeysOf(child)) {
    if (!isForeignKeyClone(entry.constraint)) {
      continue;
    }
    const parent = foreignKeyParent(state.relations, child, entry);
    if (parent !== undefined && tableKey(parent.table.identity) === parentKey) {
      if (
        selection.checks.some((item) => same(item, { name: parent.entry.name, table: parentKey }))
      ) {
        checks.push({ name: entry.name, table: childKey });
      }
    }
  }
  for (const [ownerKey, owner] of state.relations) {
    for (const entry of foreignKeysOf(owner)) {
      if (
        !isForeignKeyClone(entry.constraint) ||
        tableKey({
          name: entry.constraint.properties["table"] as string,
          schema: entry.constraint.properties["schema"] as string,
        }) !== childKey
      ) {
        continue;
      }
      const parent = foreignKeyParent(state.relations, owner, entry);
      if (
        parent !== undefined &&
        parent.table === owner &&
        selection.actions.some((item) => same(item, { name: parent.entry.name, table: ownerKey }))
      ) {
        actions.push({ name: entry.name, table: ownerKey });
      }
    }
  }
  return { actions, checks };
};

/**
 * The triggers a statement sets on the table `key` and, without `only`, on its partitions below it,
 * recursively: `users` and, for `ALL`, the foreign-key sides, given as the selection of `key`.
 */
export const descendantTargets = (
  state: Structure,
  key: string,
  selection: TriggerTargets,
): TriggerTargets => {
  let checks = [...selection.checks];
  let actions = [...selection.actions];
  let users = [...selection.users];
  const walk = (parentKey: string, given: TriggerTargets) => {
    for (const childKey of partitionChildren(state.relations, parentKey)) {
      const child = state.relations.get(childKey)!;
      const here = given.users.flatMap((item) => {
        const trigger = state.triggers.get(JSON.stringify([childKey, item.name]));
        return trigger !== undefined && isTriggerClone(trigger)
          ? [{ name: item.name, table: childKey }]
          : [];
      });
      const sides = clonesOf(state, childKey, child, parentKey, given);
      checks = [...checks, ...sides.checks];
      actions = [...actions, ...sides.actions];
      users = [...users, ...here];
      walk(childKey, { ...sides, users: here });
    }
  };
  walk(key, selection);
  return { actions, checks, users };
};
