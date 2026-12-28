import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseIndex } from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { derivedIndexName, derivedKeyName } from "../migration/names.ts";
import { holderOfName, setIndexes, uniqueOnForeignPartitionRefusal } from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { isForeignTable } from "./foreign-tables.ts";
import { relationIdentity } from "./identity.ts";
import { includeOption } from "./indexes.ts";
import {
  adoptedKey,
  attachedToOf,
  cloneOfIndex,
  cloneOfKey,
  indexesMatch,
  keyConstraintsOf,
  keyDefinition,
  keyParents,
  referenceTo,
  withAttachedTo,
} from "./partition-indexes.ts";
import type { IndexReference } from "./partition-indexes.ts";
import { isPartitioned, keyedConstraintProblem } from "./partitioning.ts";
import { partitionChildren, partitionKeys } from "./partitions.ts";
import { constraintInTablespace, indexInTablespace } from "./tablespaces.ts";
import { mapTableConstraints } from "./trigger-states.ts";

/*
 * Replay of what a partition gets from its parent's indexes and keys (ADR 0056 Decisions 5.5 and
 * 5.8), checked natively (`tests/native/partitioned-indexes.ts`): at `CREATE INDEX`, `ADD`
 * constraint, `PARTITION OF` and `ATTACH`, PostgreSQL adopts an equal unattached index or key the
 * partition has, else builds one named as it names an unnamed index.
 */

const includeOf = (index: DatabaseIndex): readonly string[] => {
  const value = index.options?.[includeOption];
  return Array.isArray(value) ? (value as readonly string[]) : [];
};

/** The index of the partition `childKey` for `parent`: adopted or built, then its partitions' own. */
const ensureIndex = (
  state: Structure,
  parentKey: string,
  parent: DatabaseIndex,
  childKey: string,
): void => {
  const parentTable = state.relations.get(parentKey)!;
  const child = state.relations.get(childKey)!;
  // PostgreSQL builds no index on a foreign partition (a unique one is refused before).
  if (isForeignTable(child)) {
    return;
  }
  const reference = referenceTo(parentTable, parent);
  const own = state.tableIndexes.get(childKey) ?? [];
  if (
    own.some(
      (item) =>
        attachedToOf(item)?.name === reference.name &&
        attachedToOf(item)?.schema === reference.schema,
    )
  ) {
    return;
  }
  const adoptable = own.find(
    (item) => attachedToOf(item) === undefined && indexesMatch(item, parent),
  );
  if (adoptable !== undefined) {
    setIndexes(
      state,
      childKey,
      own.map((item) => (item === adoptable ? withAttachedTo(item, reference) : item)),
    );
    return;
  }
  const name = derivedIndexName(
    child.name,
    parent.terms as unknown as readonly { readonly expression: Expression }[],
    includeOf(parent),
    (taken) => holderOfName(state, relationIdentity(child.identity.schema, taken)) !== undefined,
  );
  const built = indexInTablespace(cloneOfIndex(parent, name, reference), state.indexTablespace);
  setIndexes(state, childKey, [...own, built]);
  if (isPartitioned(child)) {
    for (const grandchild of partitionChildren(state.relations, childKey)) {
      ensureIndex(state, childKey, built, grandchild);
    }
  }
};

/**
 * Runs `run`, then checks the partitioned tables of the trees `roots` name as PostgreSQL checks a
 * key on them (`DefineIndex`: the key must hold every partition column). When one fails, the
 * structure is as it was before `run` and the refusal is returned.
 */
const guarded = (
  state: Structure,
  roots: readonly string[],
  run: () => void,
): Refusal | undefined => {
  const saved = {
    indexes: new Map(state.indexes),
    relations: new Map(state.relations),
    tableIndexes: new Map([...state.tableIndexes].map(([key, list]) => [key, [...list]] as const)),
  };
  run();
  for (const root of roots) {
    for (const key of [root, ...partitionKeys(state.relations, root)]) {
      const table = state.relations.get(key);
      const problem =
        table === undefined
          ? undefined
          : keyedConstraintProblem(table, state.tableIndexes.get(key) ?? []);
      if (problem !== undefined) {
        for (const name of ["indexes", "relations", "tableIndexes"] as const) {
          const target = state[name] as Map<string, unknown>;
          target.clear();
          saved[name].forEach((value, at) => target.set(at, value));
        }
        return {
          code: problem.code,
          ...(problem.column === undefined ? {} : { column: problem.column }),
          reason: problem.reason,
        };
      }
    }
  }
  return undefined;
};

/**
 * The partition index of each partition of `ownerKey` for the new index `index`, recursively
 * (none with `only`). `place` puts the index in the structure; a refusal undoes it too.
 */
export const cloneIndexToPartitions = (
  state: Structure,
  ownerKey: string,
  index: DatabaseIndex,
  only: boolean,
  place: () => void,
): Refusal | undefined =>
  (index.unique && !only ? uniqueOnForeignPartitionRefusal(state, ownerKey) : undefined) ??
  guarded(state, [ownerKey], () => {
    place();
    for (const child of only ? [] : partitionChildren(state.relations, ownerKey)) {
      ensureIndex(state, ownerKey, index, child);
    }
  });

/**
 * `child` gets a clone of each key of `parentKey` that `only` names (all when it is absent), on the
 * model that `state` holds: an equal key the child declares is adopted, else a clone is added. The
 * partitions below the child get clones of the child's keys that came from those.
 */
const cloneKeys = (
  state: Structure,
  parentKey: string,
  childKey: string,
  only: ReadonlySet<string> | undefined,
): void => {
  const parent = state.relations.get(parentKey)!;
  let child = state.relations.get(childKey)!;
  if (isForeignTable(child)) {
    return;
  }
  const matched = new Set<string>();
  for (const key of keyConstraintsOf(parent)) {
    if (only !== undefined && !only.has(key.name)) {
      continue;
    }
    const definition = keyDefinition(key);
    const equal = (item: ReturnType<typeof keyConstraintsOf>[number]) =>
      !matched.has(item.name) && item.kind === key.kind && keyDefinition(item) === definition;
    const clone = keyConstraintsOf(child).find(
      (item) => equal(item) && keyParents(item.constraint) > 0,
    );
    if (clone !== undefined) {
      matched.add(clone.name);
      continue;
    }
    const adoptable = keyConstraintsOf(child).find(
      (item) => equal(item) && keyParents(item.constraint) === 0,
    );
    if (adoptable !== undefined) {
      matched.add(adoptable.name);
      child = mapTableConstraints(child, (item): Constraint =>
        item === adoptable.constraint ? adoptedKey(item) : item,
      );
      continue;
    }
    const taken = (name: string) =>
      holderOfName(state, relationIdentity(child.identity.schema, name)) !== undefined;
    const added = cloneOfKey(key, undefined);
    const name = derivedKeyName(child.name, added, taken);
    // The name is written only where it is not the one the model derives.
    const stored = constraintInTablespace(
      name === derivedKeyName(child.name, added, () => false) ? added : cloneOfKey(key, name),
      state.indexTablespace,
    );
    matched.add(name);
    child = { ...child, constraints: [...child.constraints, stored] };
    state.relations.set(childKey, child);
  }
  state.relations.set(childKey, child);
  if (isPartitioned(child)) {
    for (const grandchild of partitionChildren(state.relations, childKey)) {
      cloneKeys(state, childKey, grandchild, matched);
    }
  }
};

/** The partitions of `parentKey` get clones of the keys `names` (all keys when absent). */
export const cloneKeysToPartitions = (
  state: Structure,
  parentKey: string,
  names?: ReadonlySet<string>,
): Refusal | undefined =>
  uniqueOnForeignPartitionRefusal(state, parentKey) ??
  guarded(state, [parentKey], () => {
    for (const child of partitionChildren(state.relations, parentKey)) {
      cloneKeys(state, parentKey, child, names);
    }
  });

/** What a new or attached partition gets from its parent: an index for each, a clone of each key. */
export const inheritIndexesAndKeys = (
  state: Structure,
  parentKey: string,
  childKey: string,
  place: () => void,
): Refusal | undefined =>
  guarded(state, [childKey], () => {
    place();
    for (const index of state.tableIndexes.get(parentKey) ?? []) {
      ensureIndex(state, parentKey, index, childKey);
    }
    cloneKeys(state, parentKey, childKey, undefined);
  });

/** After `DETACH PARTITION`: the partition's indexes stay and are no longer attached to the parent. */
export const detachIndexes = (state: Structure, childKey: string, parentKey: string): void => {
  const own = state.tableIndexes.get(childKey) ?? [];
  const next = own.map((item) => {
    const attached = attachedToOf(item);
    return attached !== undefined &&
      state.indexes.get(tableKey(relationIdentity(attached.schema, attached.name)))?.table ===
        parentKey
      ? withAttachedTo(item, undefined)
      : item;
  });
  if (next.some((item, at) => item !== own[at])) {
    setIndexes(state, childKey, next);
  }
};

/** `index` of the table `key` attached to `parent`, or detached when `undefined`. */
export const attachIndex = (
  state: Structure,
  key: string,
  index: DatabaseIndex,
  parent: IndexReference | undefined,
): void => {
  setIndexes(
    state,
    key,
    (state.tableIndexes.get(key) ?? []).map((item) =>
      item === index ? withAttachedTo(item, parent) : item,
    ),
  );
};
