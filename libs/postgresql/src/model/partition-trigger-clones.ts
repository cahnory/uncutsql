import { tableKey } from "@uncutsql/core";
import type { DatabaseTrigger } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Refusal, Structure } from "./alterations.ts";
import { dependsOnOption } from "./indexes.ts";
import { partitionChildren, partitionLinkOf } from "./partitions.ts";

/*
 * What a partition gets from the row-level triggers of its parent (ADR 0056 Decision 5.8), checked
 * natively (`tests/native/partition-clones.ts`, PostgreSQL 18.7): each row-level user trigger of a
 * partitioned table, constraint triggers included, is cloned to each partition, recursively, with
 * the parent's name, definition and state. A statement trigger is not. A partition that has a
 * trigger of that name refuses the statement; nothing is adopted. At `DETACH` the clones go.
 */

/** The definition, which a model read from JSON may hold malformed. */
const definitionOf = (trigger: DatabaseTrigger) =>
  (isRecord(trigger.definition) ? trigger.definition : {}) as {
    readonly inherited?: unknown;
    readonly level?: unknown;
  };

/** Whether a trigger is a clone: its table is a partition and its parent gives it. */
export const isTriggerClone = (trigger: DatabaseTrigger): boolean =>
  definitionOf(trigger).inherited === true;

const isRowTrigger = (trigger: DatabaseTrigger): boolean => definitionOf(trigger).level === "row";

const idOf = (key: string, name: string): string => JSON.stringify([key, name]);

/** A clone has the parent's definition but not its dependency on an extension (checked natively). */
const cloneOf = (trigger: DatabaseTrigger, child: DatabaseTrigger["target"]): DatabaseTrigger => {
  const { [dependsOnOption]: _depends, ...definition } = trigger.definition as {
    readonly [name: string]: unknown;
  };
  return {
    ...trigger,
    definition: { ...definition, inherited: true } as DatabaseTrigger["definition"],
    target: child,
  };
};

/**
 * The clones that `triggers` of the table `parentKey` give to its partitions, recursively, or the
 * refusal of the first partition that has a trigger of the same name.
 */
export const triggerClonePlan = (
  state: Structure,
  parentKey: string,
  triggers: readonly DatabaseTrigger[],
  only?: string,
): { readonly clones: readonly DatabaseTrigger[] } | { readonly refusal: Refusal } => {
  const clones: DatabaseTrigger[] = [];
  const give = (from: string, items: readonly DatabaseTrigger[]): Refusal | undefined => {
    const rows = items.filter(isRowTrigger);
    if (rows.length === 0) {
      return undefined;
    }
    for (const childKey of only !== undefined && from === parentKey
      ? [only]
      : partitionChildren(state.relations, from)) {
      const child = state.relations.get(childKey)!;
      const given: DatabaseTrigger[] = [];
      for (const trigger of rows) {
        if (state.triggers.has(idOf(childKey, trigger.name))) {
          return {
            code: "DuplicateTrigger",
            reason: `trigger "${trigger.name}" for relation "${child.name}" already exists`,
          };
        }
        given.push(cloneOf(trigger, child.identity));
      }
      clones.push(...given);
      const failure = give(childKey, given);
      if (failure !== undefined) {
        return failure;
      }
    }
    return undefined;
  };
  const refusal = give(parentKey, triggers);
  return refusal === undefined ? { clones } : { refusal };
};

/** Adds the clones of a plan. */
export const addTriggerClones = (state: Structure, clones: readonly DatabaseTrigger[]): void => {
  for (const clone of clones) {
    state.triggers.set(idOf(tableKey(clone.target), clone.name), clone);
  }
};

/** The row-level triggers of a table: what its partitions get. */
export const rowTriggersOf = (state: Structure, key: string): readonly DatabaseTrigger[] =>
  [...state.triggers.values()].filter(
    (trigger) => tableKey(trigger.target) === key && isRowTrigger(trigger),
  );

/** `trigger`'s clones on the partitions of its table, recursively. */
export const triggerClonesOf = (
  state: Structure,
  key: string,
  name: string,
): readonly DatabaseTrigger[] =>
  partitionChildren(state.relations, key).flatMap((childKey) => {
    const clone = state.triggers.get(idOf(childKey, name));
    return clone !== undefined && isTriggerClone(clone)
      ? [clone, ...triggerClonesOf(state, childKey, name)]
      : [];
  });

/**
 * Drops the clones that no trigger of the parent gives any more: after `DROP TRIGGER` of a parent's
 * trigger and after `DETACH PARTITION`. Returns the ones it dropped.
 */
export const pruneTriggerClones = (state: Structure): readonly DatabaseTrigger[] => {
  const dropped: DatabaseTrigger[] = [];
  let again = true;
  while (again) {
    again = false;
    for (const [id, trigger] of state.triggers) {
      if (!isTriggerClone(trigger)) {
        continue;
      }
      const link = partitionLinkOf(state.relations.get(tableKey(trigger.target)));
      const parent =
        link === undefined
          ? undefined
          : state.triggers.get(idOf(tableKey(link.parent), trigger.name));
      if (parent === undefined || !isRowTrigger(parent)) {
        state.triggers.delete(id);
        dropped.push(trigger);
        again = true;
      }
    }
  }
  return dropped;
};
