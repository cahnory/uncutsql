import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseTable, FiringWrite } from "@uncutsql/core";

import { foreignKeyName, namedConstraints, tableConstraintNames } from "../migration/names.ts";
import type { Structure } from "./alterations.ts";
import { foreignKeyReferences } from "./constraints.ts";
import { isPartitioned } from "./partitioning.ts";
import { partitionChildren, partitionLinkOf } from "./partitions.ts";
import { firesIn } from "./trigger-states.ts";

/*
 * What a partition gets from the foreign keys of its parent, and what a foreign key that
 * references a partitioned table gets (ADR 0056 Decision 5.8), checked natively
 * (`tests/native/partition-clones.ts`, PostgreSQL 18.7):
 *
 * - A foreign key of a partitioned table is cloned to each partition, recursively, with the
 *   parent's name (a counter after it when the partition has a constraint of that name). The clone
 *   has the check triggers of the partition only. An equal key the partition has is adopted at
 *   `ATTACH`.
 * - A foreign key that references a partitioned table gets, on the referencing table, one
 *   constraint per partition of the referenced table, recursively and depth first, named from the
 *   key's name and a counter. It has the action triggers on that partition only.
 *
 * Both are marked `inherited: 1` with no `local`, as other clones are. The clones follow the
 * partitions and the keys they come from: `reconcileForeignKeys` makes them so after a statement.
 */

type Properties = Readonly<Record<string, unknown>>;

const properties = (item: Constraint): Properties => item.properties as Properties;

const strings = (value: unknown): readonly string[] =>
  value === undefined ? [] : ([value].flat() as unknown as readonly string[]);

const isForeignKeyModel = (item: Constraint): boolean =>
  item.kind === "References" || item.kind === "ForeignKey";

/** A foreign key of a table with its name in the catalog; `column` for a column constraint. */
export interface ForeignKeyEntry {
  readonly column?: string;
  readonly constraint: Constraint;
  readonly name: string;
}

/** The foreign keys of a table, column constraints first. */
export const foreignKeysOf = (table: DatabaseTable): readonly ForeignKeyEntry[] =>
  namedConstraints(table).flatMap((item) =>
    item.constraint !== undefined && isForeignKeyModel(item.constraint)
      ? [
          {
            ...(item.column === undefined ? {} : { column: item.column }),
            constraint: item.constraint,
            name: item.name,
          },
        ]
      : [],
  );

/** Whether a foreign key is a clone: a parent gives it and the table does not declare it. */
export const isForeignKeyClone = (item: Constraint): boolean => {
  const count = properties(item)["inherited"];
  return typeof count === "number" && count > 0 && properties(item)["local"] !== true;
};

const columnsOfEntry = (entry: ForeignKeyEntry): readonly string[] =>
  entry.column === undefined ? strings(properties(entry.constraint)["columns"]) : [entry.column];

const referencedOfEntry = (entry: ForeignKeyEntry): readonly string[] =>
  strings(
    properties(entry.constraint)[
      entry.constraint.kind === "References" ? "column" : "referencedColumns"
    ],
  );

interface Target {
  readonly name: string;
  readonly schema: string;
}

const targetOfEntry = (entry: ForeignKeyEntry): Target => ({
  name: properties(entry.constraint)["table"] as string,
  schema: properties(entry.constraint)["schema"] as string,
});

/**
 * What makes two foreign keys the same one for a clone: all but names, validity, states and the
 * attributes `ALTER CONSTRAINT` changes on a parent and its clones (`syncedKeys`).
 */
const shapeOf = (entry: ForeignKeyEntry, target: Target = targetOfEntry(entry)): string => {
  const p = properties(entry.constraint);
  return JSON.stringify([
    columnsOfEntry(entry),
    [target.schema, target.name],
    referencedOfEntry(entry),
    p["match"] ?? null,
    p["onDelete"] ?? null,
    p["onDeleteColumns"] ?? null,
    p["onUpdate"] ?? null,
    p["period"] === true,
  ]);
};

/** The attributes `ALTER CONSTRAINT` changes on a key and, with it, on its clones. */
const syncedKeys = ["deferrable", "initially", "notEnforced"] as const;

/** What PostgreSQL compares to adopt a foreign key at `ATTACH`: the shape and these attributes. */
const adoptionShapeOf = (entry: ForeignKeyEntry, target?: Target): string =>
  JSON.stringify([
    shapeOf(entry, target),
    syncedKeys.map((key) => properties(entry.constraint)[key] ?? null),
  ]);

/** `clone` with the synced attributes of `source`. */
const syncedWith = (clone: Constraint, source: Constraint): Constraint => {
  const now = properties(clone);
  const wanted = properties(source);
  const next: Record<string, unknown> = { ...now };
  for (const key of syncedKeys) {
    if (wanted[key] === undefined) {
      delete next[key];
    } else {
      next[key] = wanted[key];
    }
  }
  if (wanted["notEnforced"] === true) {
    next["notValid"] = true;
  }
  return JSON.stringify(next) === JSON.stringify(now)
    ? clone
    : { ...clone, properties: next as Constraint["properties"] };
};

type Relations = ReadonlyMap<string, DatabaseTable>;

/** The foreign key of the parent of a partition that a clone on the partition comes from. */
const referencingParent = (
  relations: Relations,
  table: DatabaseTable,
  entry: ForeignKeyEntry,
): { readonly entry: ForeignKeyEntry; readonly table: DatabaseTable } | undefined => {
  const link = partitionLinkOf(table);
  const parent = link === undefined ? undefined : relations.get(tableKey(link.parent));
  if (parent === undefined) {
    return undefined;
  }
  const shape = shapeOf(entry);
  const found = foreignKeysOf(parent).filter((item) => shapeOf(item) === shape);
  const match = found.find((item) => item.name === entry.name) ?? found[0];
  return match === undefined ? undefined : { entry: match, table: parent };
};

/** The foreign key of the same table whose per-partition constraint `entry` is, if any. */
const referencedParent = (
  relations: Relations,
  table: DatabaseTable,
  entry: ForeignKeyEntry,
): ForeignKeyEntry | undefined => {
  const target = relations.get(tableKey(targetOfEntry(entry)));
  const link = partitionLinkOf(target);
  if (link === undefined) {
    return undefined;
  }
  const shape = shapeOf(entry, link.parent);
  return foreignKeysOf(table).find((item) => item !== entry && shapeOf(item) === shape);
};

/** The triggers a foreign key has: the check side on its table, the action side on the target. */
export interface Sides {
  readonly action: boolean;
  readonly check: boolean;
}

const bothSides: Sides = { action: true, check: true };

/**
 * The sides of a foreign key that exist as triggers. A key a table declares has both; a clone on a
 * partition has the check side only, a constraint per referenced partition the action side only.
 * What cannot be told apart has both, which is the cautious reading.
 */
export const foreignKeySides = (
  relations: Relations,
  table: DatabaseTable,
  entry: ForeignKeyEntry,
): Sides => {
  if (!isForeignKeyClone(entry.constraint)) {
    return bothSides;
  }
  const referencing = referencingParent(relations, table, entry) !== undefined;
  const referenced = referencedParent(relations, table, entry) !== undefined;
  return referencing === referenced ? bothSides : { action: referenced, check: referencing };
};

/** The parent of a clone: the key of the partitioned parent or of the referencing table. */
export const foreignKeyParent = (
  relations: Relations,
  table: DatabaseTable,
  entry: ForeignKeyEntry,
): { readonly entry: ForeignKeyEntry; readonly table: DatabaseTable } | undefined => {
  if (!isForeignKeyClone(entry.constraint)) {
    return undefined;
  }
  const referenced = referencedParent(relations, table, entry);
  const referencing = referencingParent(relations, table, entry);
  return referencing !== undefined && referenced === undefined
    ? referencing
    : referenced !== undefined && referencing === undefined
      ? { entry: referenced, table }
      : undefined;
};

const copied = [
  "deferrable",
  "initially",
  "match",
  "notEnforced",
  "notValid",
  "onDelete",
  "onDeleteColumns",
  "onUpdate",
  "period",
] as const;

/** The table-level foreign key that clones `source` onto `table`, referencing `target`. */
const cloneOf = (
  table: DatabaseTable,
  source: ForeignKeyEntry,
  target: Target,
  name: string,
): Constraint => {
  const p = properties(source.constraint);
  const referenced = referencedOfEntry(source);
  const columns = columnsOfEntry(source);
  return {
    kind: "ForeignKey",
    properties: {
      columns: [...columns],
      schema: target.schema,
      table: target.name,
      ...(referenced.length === 0 ? {} : { referencedColumns: [...referenced] }),
      ...Object.fromEntries(
        copied.filter((key) => p[key] !== undefined).map((key) => [key, p[key]]),
      ),
      ...(name === foreignKeyName(table.name, columns) ? {} : { name }),
      inherited: 1,
    } as Constraint["properties"],
  };
};

const withoutMarks = (item: Constraint): Constraint => {
  const { inherited: _inherited, local: _local, ...rest } = item.properties;
  return { ...item, properties: rest };
};

/** The directly referenced partitions of `key`, depth first, as PostgreSQL walks them. */
const partitionsDepthFirst = (relations: Relations, key: string): readonly string[] =>
  partitionChildren(relations, key).flatMap((child) => [
    child,
    ...partitionsDepthFirst(relations, child),
  ]);

/** The tables in the order their clones are made: a partition after its parent. */
const reconcileOrder = (relations: Relations): readonly string[] => {
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (key: string) => {
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    order.push(key);
    partitionChildren(relations, key).forEach(visit);
  };
  for (const [key, table] of relations) {
    const link = partitionLinkOf(table);
    if (link === undefined || !relations.has(tableKey(link.parent))) {
      visit(key);
    }
  }
  return order;
};

/**
 * Makes the clones of the foreign keys what PostgreSQL 18 has after a statement: adds the missing
 * ones (with every trigger in `origin` mode), keeps the others with their names and states, and
 * drops those that no key or partition gives any more. `adopt` names the tables just attached,
 * whose equal foreign keys become the clones.
 */
export const reconcileForeignKeys = (
  state: Structure,
  adopt: ReadonlySet<string> = new Set(),
): void => {
  const { relations } = state;
  if (![...relations.values()].some((item) => isPartitioned(item) || partitionLinkOf(item))) {
    return;
  }
  for (const key of reconcileOrder(relations)) {
    const table = relations.get(key)!;
    const entries = foreignKeysOf(table);
    const marked = entries.filter((item) => isForeignKeyClone(item.constraint));
    const own = entries.filter((item) => !isForeignKeyClone(item.constraint));
    const wanted: {
      readonly base: string;
      readonly kind: "referenced" | "referencing";
      readonly shape: string;
      readonly source: ForeignKeyEntry;
      readonly target: Target;
    }[] = [];
    const link = partitionLinkOf(table);
    const parent = link === undefined ? undefined : relations.get(tableKey(link.parent));
    if (parent !== undefined) {
      for (const source of foreignKeysOf(parent)) {
        if (foreignKeySides(relations, parent, source).check) {
          wanted.push({
            base: source.name,
            kind: "referencing",
            shape: shapeOf(source),
            source,
            target: targetOfEntry(source),
          });
        }
      }
    }
    for (const source of own) {
      const root = targetOfEntry(source);
      const rootKey = tableKey(root);
      if (isPartitioned(relations.get(rootKey))) {
        for (const partitionKey of partitionsDepthFirst(relations, rootKey)) {
          const partition = relations.get(partitionKey)!;
          const target = { name: partition.name, schema: partition.identity.schema! };
          wanted.push({
            base: source.name,
            kind: "referenced",
            shape: shapeOf(source, target),
            source,
            target,
          });
        }
      }
    }
    if (wanted.length === 0 && marked.length === 0) {
      continue;
    }
    const kept = new Set<ForeignKeyEntry>();
    const adopted = new Map<Constraint, Constraint>();
    const added: Constraint[] = [];
    const pending = new Set<string>();
    const sameSchema = [...relations.values()].filter(
      (item) => item.identity.schema === table.identity.schema,
    );
    const taken = (name: string) =>
      pending.has(name) ||
      sameSchema.some((item) => tableConstraintNames(item).some((other) => other.name === name));
    const counted = (base: string): string => {
      for (let counter = 1; ; counter += 1) {
        const name = `${base}_${counter}`;
        if (!taken(name)) {
          return name;
        }
      }
    };
    for (const item of wanted) {
      const have = marked.find((other) => !kept.has(other) && shapeOf(other) === item.shape);
      if (have !== undefined) {
        kept.add(have);
        const synced = syncedWith(have.constraint, item.source.constraint);
        if (synced !== have.constraint) {
          adopted.set(have.constraint, synced);
        }
        continue;
      }
      const equal =
        item.kind === "referencing" && adopt.has(key)
          ? own.find(
              (other) =>
                !adopted.has(other.constraint) &&
                adoptionShapeOf(other) === adoptionShapeOf(item.source, item.target) &&
                // A key that is not validated is not adopted by one that is.
                (properties(other.constraint)["notValid"] !== true ||
                  properties(item.source.constraint)["notValid"] === true),
            )
          : undefined;
      if (equal !== undefined) {
        adopted.set(equal.constraint, {
          ...equal.constraint,
          properties: { ...withoutMarks(equal.constraint).properties, inherited: 1 },
        });
        continue;
      }
      const here = new Set(tableConstraintNames(table).map((other) => other.name));
      const name =
        item.kind === "referencing" && !here.has(item.base) && !pending.has(item.base)
          ? item.base
          : counted(item.base);
      pending.add(name);
      added.push(cloneOf(table, item.source, item.target, name));
    }
    const dropped = new Set(
      marked.filter((item) => !kept.has(item)).map((item) => item.constraint),
    );
    if (added.length === 0 && adopted.size === 0 && dropped.size === 0) {
      continue;
    }
    const keep = (item: Constraint): readonly Constraint[] =>
      dropped.has(item) ? [] : [adopted.get(item) ?? item];
    relations.set(key, {
      ...table,
      columns: table.columns.map((column) => ({
        ...column,
        constraints: column.constraints.flatMap(keep),
      })),
      constraints: [...table.constraints.flatMap(keep), ...added],
    });
  }
};

/**
 * `DETACH PARTITION`: the clones of the partition's foreign keys become its own, with their
 * check triggers as they are (the action triggers are new, in `origin` mode, and the model holds
 * none on a clone). The partition is still linked to its parent.
 */
export const detachForeignKeys = (state: Structure, childKey: string): void => {
  const { relations } = state;
  const table = relations.get(childKey);
  if (table === undefined) {
    return;
  }
  const own = new Set(
    foreignKeysOf(table)
      .filter(
        (item) =>
          isForeignKeyClone(item.constraint) &&
          referencingParent(relations, table, item) !== undefined,
      )
      .map((item) => item.constraint),
  );
  if (own.size === 0) {
    return;
  }
  const bare = (item: Constraint): Constraint => {
    if (!own.has(item)) {
      return item;
    }
    const { actionTriggers: _action, ...rest } = withoutMarks(item).properties as Properties & {
      actionTriggers?: unknown;
    };
    return { ...item, properties: rest as Constraint["properties"] };
  };
  relations.set(childKey, {
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map(bare),
    })),
    constraints: table.constraints.map(bare),
  });
};

/** The constraints that `DROP … CASCADE` of a referenced partition takes besides its own. */
export const cloneFamily = (
  state: Structure,
  owner: DatabaseTable,
  entry: ForeignKeyEntry,
): readonly { readonly entry: ForeignKeyEntry; readonly table: DatabaseTable }[] => {
  const { relations } = state;
  let root = { entry, table: owner };
  for (;;) {
    const up = foreignKeyParent(relations, root.table, root.entry);
    if (up === undefined) {
      break;
    }
    root = up;
  }
  const family = [root];
  for (let at = 0; at < family.length; at += 1) {
    const member = family[at]!;
    for (const table of relations.values()) {
      for (const candidate of foreignKeysOf(table)) {
        const up = foreignKeyParent(relations, table, candidate);
        if (
          up !== undefined &&
          up.entry.constraint === member.entry.constraint &&
          !family.some((item) => item.entry.constraint === candidate.constraint)
        ) {
          family.push({ entry: candidate, table });
        }
      }
    }
  }
  return family;
};

/**
 * The name of a foreign key of the partitioned `parentKey` that `table`, a new partition, already
 * has a constraint of: PostgreSQL clones the keys first, so its own constraint then fails.
 */
export const foreignKeyNameClash = (
  relations: Relations,
  parentKey: string,
  table: DatabaseTable,
): string | undefined => {
  const parent = relations.get(parentKey);
  if (parent === undefined) {
    return undefined;
  }
  const own = new Set(tableConstraintNames(table).map((item) => item.name));
  return foreignKeysOf(parent).find(
    (entry) => foreignKeySides(relations, parent, entry).check && own.has(entry.name),
  )?.name;
};

/** `table` without its foreign key clones: the write-back never writes one, only the key it comes from. */
export const withoutForeignKeyClones = (table: DatabaseTable): DatabaseTable => {
  const kept = (item: Constraint) => !(isForeignKeyModel(item) && isForeignKeyClone(item));
  return table.columns.some((column) => column.constraints.some((item) => !kept(item))) ||
    table.constraints.some((item) => !kept(item))
    ? {
        ...table,
        columns: table.columns.map((column) => ({
          ...column,
          constraints: column.constraints.filter(kept),
        })),
        constraints: table.constraints.filter(kept),
      }
    : table;
};

/** Whether a foreign key of `table` has no action triggers on the table it references. */
const noActionSide = (
  relations: Relations,
  table: DatabaseTable,
  constraint: Constraint,
): boolean => {
  const entry = foreignKeysOf(table).find((item) => item.constraint === constraint);
  return entry !== undefined && !foreignKeySides(relations, table, entry).action;
};

/** A write that a foreign-key action makes on a referencing table, with the action it comes from. */
export interface ForeignKeyAction {
  readonly action: string;
  readonly write: FiringWrite;
}

/**
 * The writes that the foreign-key actions of the tables referencing `table` make when it is
 * written (ADR 0048, D2): `ON DELETE CASCADE` deletes, every other action updates the key columns
 * (those of `SET NULL (cols)` and `SET DEFAULT (cols)` of ON DELETE when listed). An insert runs no
 * action; neither does a `RESTRICT` or `NOT ENFORCED` key, nor one whose action triggers do not
 * fire in the replication role at the statement (ADR 0056 Decision 8), nor a clone on a partition,
 * which has none.
 */
export const foreignKeyActions = (
  structure: Pick<Structure, "externalTables" | "relations" | "replicationRole">,
  { kind, table }: FiringWrite,
): readonly ForeignKeyAction[] =>
  kind === "insert"
    ? []
    : [...structure.relations.values(), ...structure.externalTables].flatMap((child) =>
        foreignKeyReferences(child).flatMap((key): ForeignKeyAction[] => {
          const action = kind === "update" ? key.onUpdate : key.onDelete;
          if (
            action === undefined ||
            tableKey(key.target) !== tableKey(table) ||
            action === "RESTRICT" ||
            key.notEnforced === true ||
            !firesIn(key.actionTriggers, structure.replicationRole) ||
            noActionSide(structure.relations, child, key.constraint)
          ) {
            return [];
          }
          return [
            {
              action,
              write:
                action === "CASCADE" && kind !== "update"
                  ? { kind: "delete", table: child.identity }
                  : {
                      columns:
                        kind !== "update" && key.onDeleteColumns !== undefined
                          ? key.onDeleteColumns
                          : key.columns,
                      kind: "update",
                      table: child.identity,
                    },
            },
          ];
        }),
      );
