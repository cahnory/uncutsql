import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { namedConstraints } from "../migration/names.ts";
import {
  collateKind,
  compressionKind,
  inheritedKind,
  isLeadingKind,
  storageKind,
} from "./constraints.ts";
import { inheritsOption } from "./table-options.ts";

/*
 * Table inheritance (ADR 0056 Decision 4): the merge of `CREATE TABLE … INHERITS`, `ALTER TABLE …
 * INHERIT` and `NO INHERIT` on table models, as PostgreSQL 18 does them (checked natively,
 * `tests/native/inheritance.ts`). The model keys are those of Decision 4.6: the table option
 * `postgresql:inherits`, the column entry `Inherited` { count, local? } and the constraint
 * properties `inherited` and `local`.
 */

/** A parent as the table option holds it: a folded name and its schema. */
export interface ParentName {
  readonly name: string;
  readonly schema: string;
}

/** Why a merge is refused, in the words of PostgreSQL. */
export interface InheritanceProblem {
  readonly code: string;
  readonly column?: string;
  readonly reason: string;
}

/** The parents of a table, in `INHERITS` order; none for a malformed option. */
export const parentsOf = (table: Pick<DatabaseTable, "options">): readonly ParentName[] => {
  const value = table.options?.[inheritsOption];
  return Array.isArray(value)
    ? value.flatMap((item) =>
        isRecord(item) && typeof item["name"] === "string" && typeof item["schema"] === "string"
          ? [{ name: item["name"], schema: item["schema"] }]
          : [],
      )
    : [];
};

/** The key of a parent in the table maps. */
export const parentKey = (parent: ParentName): string =>
  tableKey({ name: parent.name, schema: parent.schema });

/** `options` with the parents `parents`, or without the key when there are none. */
const withParents = (
  options: DatabaseTable["options"],
  parents: readonly ParentName[],
): NonNullable<DatabaseTable["options"]> => {
  const next: Record<string, SchemaValue> = {};
  for (const [name, item] of Object.entries(options ?? {})) {
    if (name !== inheritsOption) {
      next[name] = item;
    }
  }
  if (parents.length > 0) {
    next[inheritsOption] = parents.map(({ name, schema }) => ({ name, schema }));
  }
  return next;
};

const entryOf = (column: DatabaseColumn, kind: string): Constraint | undefined =>
  column.constraints.find((item) => item.kind === kind);

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const count = (item: Constraint | undefined, key: string): number => {
  const value = item?.properties[key];
  return typeof value === "number" ? value : 0;
};

/** The `Inherited` entry of a column, if it has one. */
const inheritedEntry = (column: DatabaseColumn): Constraint | undefined =>
  entryOf(column, inheritedKind);

/** `item` with the properties `set`, and without those of `unset`. */
const withProperties = (
  item: Constraint,
  set: { readonly [key: string]: SchemaValue },
  unset: readonly string[] = [],
): Constraint => ({
  ...item,
  properties: {
    ...Object.fromEntries(Object.entries(item.properties).filter(([key]) => !unset.includes(key))),
    ...set,
  },
});

/** The constraints of a column with its entry of `kind` replaced, added or, when absent, removed. */
const putEntry = (
  constraints: readonly Constraint[],
  kind: string,
  entry: Constraint | undefined,
): readonly Constraint[] => {
  if (constraints.some((item) => item.kind === kind)) {
    return constraints.flatMap((item) =>
      item.kind === kind ? (entry === undefined ? [] : [entry]) : [item],
    );
  }
  if (entry === undefined) {
    return constraints;
  }
  const leading = constraints.filter((item) => isLeadingKind(item.kind));
  const rest = constraints.filter((item) => !isLeadingKind(item.kind));
  return isLeadingKind(kind)
    ? [
        ...[...leading, entry].toSorted((a, b) => leadingRank(a.kind) - leadingRank(b.kind)),
        ...rest,
      ]
    : [...leading, entry, ...rest];
};

const leadingOrder = [
  collateKind,
  storageKind,
  compressionKind,
  "Statistics",
  "Options",
  inheritedKind,
];

const leadingRank = (kind: string): number => leadingOrder.indexOf(kind);

/** The `CHECK` constraints a parent hands to its children, with the names they have in the parent. */
const inheritableChecks = (parent: DatabaseTable) =>
  namedConstraints(parent).flatMap((item) =>
    item.kind === "Check" &&
    item.constraint !== undefined &&
    item.constraint.properties["noInherit"] !== true
      ? [
          {
            expression: item.constraint.properties["expression"],
            name: item.name,
            notEnforced: item.constraint.properties["notEnforced"] === true,
          },
        ]
      : [],
  );

/** The `NOT NULL` constraints a parent hands to its children, by column. */
const inheritableNotNulls = (parent: DatabaseTable): ReadonlyMap<string, string> =>
  new Map(
    namedConstraints(parent).flatMap((item) => {
      const column = parent.columns.find((candidate) => candidate.name === item.column);
      return item.kind === "NotNull" &&
        column !== undefined &&
        entryOf(column, "NotNull")?.properties["noInherit"] !== true
        ? [[column.name, item.name] as const]
        : [];
    }),
  );

const collationOf = (column: DatabaseColumn): unknown =>
  entryOf(column, collateKind)?.properties["collation"];

/** A column a parent gives, merged over the parents that give it. */
interface Slot {
  readonly column: DatabaseColumn;
  readonly count: number;
  readonly notNull?: { readonly count: number; readonly name: string };
}

const checkEntry = (
  name: string,
  expression: unknown,
  notEnforced: boolean,
  inherited: number,
): Constraint => ({
  kind: "Check",
  properties: {
    expression: expression as SchemaValue,
    name,
    ...(notEnforced ? { notEnforced: true, notValid: true } : {}),
    inherited,
  },
});

/**
 * The model of a new table `own` (its own columns and constraints) with the parents `parents`, in
 * `INHERITS` order: the parents' columns first, merged by name, then the table's own columns that
 * merged with none, as `MergeAttributes` orders them.
 */
export const mergedWithParents = (
  own: DatabaseTable,
  parents: readonly DatabaseTable[],
): { readonly table: DatabaseTable } | { readonly problem: InheritanceProblem } => {
  const refuse = (reason: string, code = "IncompatibleChange", column?: string) => ({
    problem: { code, ...(column === undefined ? {} : { column }), reason },
  });
  const slots = new Map<string, Slot>();
  const checks = new Map<string, { count: number; expression: unknown; notEnforced: boolean }>();
  for (const parent of parents) {
    const notNulls = inheritableNotNulls(parent);
    for (const column of parent.columns) {
      const found = slots.get(column.name);
      const notNull = notNulls.get(column.name);
      if (found === undefined) {
        slots.set(column.name, {
          column,
          count: 1,
          ...(notNull === undefined ? {} : { notNull: { count: 1, name: notNull } }),
        });
        continue;
      }
      const label = JSON.stringify(column.name);
      if (!same(found.column.dataType, column.dataType)) {
        return refuse(`inherited column ${label} has a type conflict`, undefined, column.name);
      }
      if (!same(collationOf(found.column), collationOf(column))) {
        return refuse(`inherited column ${label} has a collation conflict`, undefined, column.name);
      }
      if (!same(entryOf(found.column, storageKind), entryOf(column, storageKind))) {
        return refuse(
          `inherited column ${label} has a storage parameter conflict`,
          undefined,
          column.name,
        );
      }
      if (!same(entryOf(found.column, compressionKind), entryOf(column, compressionKind))) {
        return refuse(`column ${label} has a compression method conflict`, undefined, column.name);
      }
      const generated = [found.column, column].map((item) => entryOf(item, "Generated"));
      if (generated[0] !== undefined || generated[1] !== undefined) {
        if (generated[0] === undefined || generated[1] === undefined) {
          return refuse(
            `inherited column ${label} has a generation conflict`,
            undefined,
            column.name,
          );
        }
        if (!same(generated[0], generated[1])) {
          return refuse(
            `column ${label} inherits conflicting generation expressions`,
            undefined,
            column.name,
          );
        }
      }
      const defaults = [found.column, column].map((item) => entryOf(item, "Default"));
      if (
        defaults[0] !== undefined &&
        defaults[1] !== undefined &&
        !same(defaults[0], defaults[1])
      ) {
        return refuse(
          `column ${label} inherits conflicting default values`,
          undefined,
          column.name,
        );
      }
      slots.set(column.name, {
        column:
          defaults[0] === undefined && defaults[1] !== undefined
            ? { ...found.column, constraints: [...found.column.constraints, defaults[1]] }
            : found.column,
        count: found.count + 1,
        ...(found.notNull !== undefined
          ? {
              notNull: {
                count: found.notNull.count + (notNull === undefined ? 0 : 1),
                name: found.notNull.name,
              },
            }
          : notNull === undefined
            ? {}
            : { notNull: { count: 1, name: notNull } }),
      });
    }
    for (const check of inheritableChecks(parent)) {
      const found = checks.get(check.name);
      if (found !== undefined && !same(found.expression, check.expression)) {
        return refuse(
          `check constraint name ${JSON.stringify(check.name)} appears multiple times but with different expressions`,
        );
      }
      checks.set(check.name, { ...check, count: (found?.count ?? 0) + 1 });
    }
  }

  const label = JSON.stringify(own.name);
  const ownColumns = new Map(own.columns.map((column) => [column.name, column]));
  const merged: DatabaseColumn[] = [];
  for (const [name, slot] of slots) {
    const local = ownColumns.get(name);
    const base = slot.column;
    const column = JSON.stringify(name);
    const inherited: Constraint = {
      kind: inheritedKind,
      properties: { count: slot.count, ...(local === undefined ? {} : { local: true }) },
    };
    if (local === undefined) {
      const kept = base.constraints.filter(
        (item) =>
          item.kind !== "Statistics" &&
          item.kind !== "Options" &&
          item.kind !== inheritedKind &&
          item.kind !== "NotNull" &&
          item.kind !== "Identity" &&
          item.kind !== "PrimaryKey" &&
          item.kind !== "Unique" &&
          item.kind !== "Check" &&
          item.kind !== "References",
      );
      const leading = kept.filter((item) => isLeadingKind(item.kind));
      merged.push({
        ...base,
        constraints: [
          ...leading,
          inherited,
          ...(slot.notNull === undefined
            ? []
            : [
                {
                  kind: "NotNull",
                  properties: { inherited: slot.notNull.count, name: slot.notNull.name },
                },
              ]),
          ...kept.filter((item) => !isLeadingKind(item.kind)),
        ],
      });
      continue;
    }
    if (!same(local.dataType, base.dataType)) {
      return refuse(`column ${column} has a type conflict`, undefined, name);
    }
    if (!same(collationOf(local), collationOf(base))) {
      return refuse(`column ${column} has a collation conflict`, undefined, name);
    }
    const baseGenerated = entryOf(base, "Generated");
    const localGenerated = entryOf(local, "Generated");
    if (baseGenerated === undefined && localGenerated !== undefined) {
      return refuse(`child column ${column} specifies generation expression`, undefined, name);
    }
    if (baseGenerated !== undefined && entryOf(local, "Default") !== undefined) {
      return refuse(
        `column ${column} inherits from generated column but specifies default`,
        undefined,
        name,
      );
    }
    if (baseGenerated !== undefined && entryOf(local, "Identity") !== undefined) {
      return refuse(
        `column ${column} inherits from generated column but specifies identity`,
        undefined,
        name,
      );
    }
    let constraints = [...local.constraints];
    // Storage and compression are the parent's.
    for (const kind of [storageKind, compressionKind]) {
      const parentEntry = entryOf(base, kind);
      constraints = [...putEntry(constraints, kind, parentEntry)];
    }
    constraints = [...putEntry(constraints, inheritedKind, inherited)];
    const ownNotNull = entryOf(local, "NotNull");
    if (slot.notNull !== undefined) {
      constraints = [
        ...putEntry(
          constraints,
          "NotNull",
          ownNotNull === undefined
            ? {
                kind: "NotNull",
                properties: { inherited: slot.notNull.count, name: slot.notNull.name },
              }
            : withProperties(ownNotNull, { inherited: slot.notNull.count, local: true }),
        ),
      ];
    }
    if (baseGenerated !== undefined && localGenerated === undefined) {
      constraints = [...constraints, baseGenerated];
    } else if (
      baseGenerated === undefined &&
      entryOf(local, "Default") === undefined &&
      entryOf(base, "Default") !== undefined
    ) {
      constraints = [...constraints, entryOf(base, "Default")!];
    }
    merged.push({ ...local, constraints });
  }
  for (const column of own.columns) {
    if (!slots.has(column.name)) {
      merged.push(column);
    }
  }

  // Checks: the same name and expression merge; the same name and another expression is refused.
  const taken = namedConstraints(own).filter(
    (item) => item.kind === "Check" && item.constraint !== undefined,
  );
  const replaced = new Map<Constraint, Constraint>();
  const added: Constraint[] = [];
  for (const [name, check] of checks) {
    const match = taken.find((item) => item.name === name);
    if (match === undefined) {
      added.push(checkEntry(name, check.expression, check.notEnforced, check.count));
    } else if (!same(match.constraint!.properties["expression"], check.expression)) {
      return refuse(`constraint ${JSON.stringify(name)} for relation ${label} already exists`);
    } else {
      replaced.set(
        match.constraint!,
        withProperties(match.constraint!, { inherited: check.count, local: true }),
      );
    }
  }
  const replace = (item: Constraint): Constraint => replaced.get(item) ?? item;
  return {
    table: {
      ...own,
      columns: merged.map((column) => ({
        ...column,
        constraints: column.constraints.map(replace),
      })),
      constraints: [...added, ...own.constraints.map(replace)],
      options: withParents(
        own.options,
        parents.map(({ identity }) => ({ name: identity.name, schema: identity.schema! })),
      ),
    },
  };
};

/**
 * `child` after `INHERIT parent`: the child keeps its columns and constraints, which must match the
 * parent's as `MergeAttributesIntoExisting` and `MergeConstraintsIntoExisting` require, and each
 * counts the new parent.
 */
export const attachedToParent = (
  child: DatabaseTable,
  parent: DatabaseTable,
): { readonly table: DatabaseTable } | { readonly problem: InheritanceProblem } => {
  const refuse = (reason: string, column?: string) => ({
    problem: {
      code: "IncompatibleChange",
      ...(column === undefined ? {} : { column }),
      reason,
    },
  });
  const childLabel = JSON.stringify(child.name);
  const notNulls = inheritableNotNulls(parent);
  const childNotNulls = new Set(
    namedConstraints(child).flatMap((item) => (item.kind === "NotNull" ? [item.column] : [])),
  );
  const columns: DatabaseColumn[] = [];
  const touched = new Map<string, DatabaseColumn>();
  for (const column of parent.columns) {
    const found = child.columns.find((item) => item.name === column.name);
    const label = JSON.stringify(column.name);
    if (found === undefined) {
      return refuse(`child table is missing column ${label}`, column.name);
    }
    if (!same(found.dataType, column.dataType)) {
      return refuse(
        `child table ${childLabel} has different type for column ${label}`,
        column.name,
      );
    }
    if (!same(collationOf(found), collationOf(column))) {
      return refuse(
        `child table ${childLabel} has different collation for column ${label}`,
        column.name,
      );
    }
    const parentGenerated = entryOf(column, "Generated") !== undefined;
    const childGenerated = entryOf(found, "Generated") !== undefined;
    if (parentGenerated !== childGenerated) {
      return refuse(
        `column ${label} in child table must ${parentGenerated ? "" : "not "}be a generated column`,
        column.name,
      );
    }
    if (notNulls.has(column.name) && !childNotNulls.has(column.name)) {
      return refuse(
        `column ${label} in child table ${childLabel} must be marked NOT NULL`,
        column.name,
      );
    }
    touched.set(column.name, found);
  }
  for (const column of child.columns) {
    const parentColumn = parent.columns.find((item) => item.name === column.name);
    if (parentColumn === undefined) {
      columns.push(column);
      continue;
    }
    const entry = entryOf(column, inheritedKind);
    let constraints = putEntry(column.constraints, inheritedKind, {
      kind: inheritedKind,
      properties: {
        count: count(entry, "count") + 1,
        ...(entry === undefined || entry.properties["local"] === true ? { local: true } : {}),
      },
    });
    const notNull = notNulls.has(column.name);
    if (notNull) {
      const own = entryOf(column, "NotNull");
      const inherited = count(own, "inherited");
      constraints = putEntry(
        constraints,
        "NotNull",
        own === undefined
          ? { kind: "NotNull", properties: { inherited: 1, local: true } }
          : withProperties(own, {
              inherited: inherited + 1,
              ...(inherited === 0 || own.properties["local"] === true ? { local: true } : {}),
            }),
      );
    }
    columns.push({ ...column, constraints });
  }
  const named = namedConstraints(child);
  const replaced = new Map<Constraint, Constraint>();
  for (const check of inheritableChecks(parent)) {
    const match = named.find((item) => item.kind === "Check" && item.name === check.name);
    if (match?.constraint === undefined) {
      return refuse(`child table is missing constraint ${JSON.stringify(check.name)}`);
    }
    if (!same(match.constraint.properties["expression"], check.expression)) {
      return refuse(
        `child table ${childLabel} has different definition for check constraint ${JSON.stringify(check.name)}`,
      );
    }
    const inherited = count(match.constraint, "inherited");
    replaced.set(
      match.constraint,
      withProperties(match.constraint, {
        inherited: inherited + 1,
        ...(inherited === 0 || match.constraint.properties["local"] === true
          ? { local: true }
          : {}),
      }),
    );
  }
  const replace = (item: Constraint): Constraint => replaced.get(item) ?? item;
  return {
    table: {
      ...child,
      columns: columns.map((column) => ({
        ...column,
        constraints: column.constraints.map(replace),
      })),
      constraints: child.constraints.map(replace),
      options: withParents(child.options, [
        ...parentsOf(child),
        { name: parent.identity.name, schema: parent.identity.schema! },
      ]),
    },
  };
};

/**
 * `child` after `NO INHERIT parent`: each column and constraint that `parent` gives counts one
 * parent less; one that reaches 0 loses its entry or keys and is local.
 */
export const detachedFromParent = (child: DatabaseTable, parent: DatabaseTable): DatabaseTable => {
  const notNulls = inheritableNotNulls(parent);
  const checks = new Set(inheritableChecks(parent).map((item) => item.name));
  const lowered = (item: Constraint): Constraint => {
    const inherited = count(item, "inherited");
    return inherited > 1
      ? withProperties(item, { inherited: inherited - 1 })
      : withProperties(item, {}, ["inherited", "local"]);
  };
  const names = new Map(namedConstraints(child).map((item) => [item.constraint, item.name]));
  const reduce = (item: Constraint): Constraint =>
    item.kind === "Check" && checks.has(names.get(item) ?? "") && count(item, "inherited") > 0
      ? lowered(item)
      : item;
  return {
    ...child,
    columns: child.columns.map((column) => {
      if (!parent.columns.some((item) => item.name === column.name)) {
        return column;
      }
      const entry = entryOf(column, inheritedKind);
      const remaining = count(entry, "count") - 1;
      let constraints = putEntry(
        column.constraints,
        inheritedKind,
        entry === undefined || remaining < 1
          ? undefined
          : withProperties(entry, { count: remaining }),
      );
      const notNull = entryOf(
        constraints.length === 0 ? column : { ...column, constraints },
        "NotNull",
      );
      if (notNulls.has(column.name) && notNull !== undefined && count(notNull, "inherited") > 0) {
        constraints = putEntry(constraints, "NotNull", lowered(notNull));
      }
      return { ...column, constraints: constraints.map(reduce) };
    }),
    constraints: child.constraints.map(reduce),
    options: withParents(
      child.options,
      parentsOf(child).filter(
        (item) => parentKey(item) !== tableKey(parent.identity as TableIdentity),
      ),
    ),
  };
};

/** Whether a constraint is inherited only: its parents give it and the table does not declare it. */
const inheritedOnly = (item: Constraint): boolean =>
  count(item, "inherited") > 0 && item.properties["local"] !== true;

/**
 * `table` as `CREATE TABLE` declares it (ADR 0056 Decision 6.1): the columns and constraints that
 * its parents alone give are left out, and the marks of the others are not written. The same
 * table when it has no parent.
 */
export const declaredPart = (table: DatabaseTable): DatabaseTable => {
  if (parentsOf(table).length === 0) {
    return table;
  }
  const bare = (item: Constraint): Constraint => withProperties(item, {}, ["inherited", "local"]);
  const own = (items: readonly Constraint[]) =>
    items.filter((item) => !inheritedOnly(item)).map(bare);
  return {
    ...table,
    columns: (table.columns ?? [])
      .filter((column) => {
        const entry = inheritedEntry(column);
        return entry === undefined || entry.properties["local"] === true;
      })
      .map((column) => ({
        ...column,
        constraints: own((column.constraints ?? []).filter((item) => item.kind !== inheritedKind)),
      })),
    constraints: own(table.constraints ?? []),
  };
};

/** `tables` with each child after its parents, the other tables where they were. */
export const parentsFirst = (tables: readonly DatabaseTable[]): readonly DatabaseTable[] => {
  if (!tables.some((table) => parentsOf(table).length > 0)) {
    return tables;
  }
  const byKey = new Map(tables.map((table) => [tableKey(table.identity as TableIdentity), table]));
  const ordered: DatabaseTable[] = [];
  const seen = new Set<DatabaseTable>();
  const place = (table: DatabaseTable) => {
    if (seen.has(table)) {
      return;
    }
    seen.add(table);
    for (const parent of parentsOf(table)) {
      const found = byKey.get(parentKey(parent));
      if (found !== undefined) {
        place(found);
      }
    }
    ordered.push(table);
  };
  tables.forEach(place);
  return ordered;
};

/** The table keys of every descendant of `key`, nearest first. */
export const descendantKeys = (
  relations: ReadonlyMap<string, DatabaseTable>,
  key: string,
): readonly string[] => {
  const found: string[] = [];
  const queue = [key];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const [childKey, table] of relations) {
      if (
        !found.includes(childKey) &&
        parentsOf(table).some((parent) => parentKey(parent) === current)
      ) {
        found.push(childKey);
        queue.push(childKey);
      }
    }
  }
  return found;
};

/** The direct children of `key`. */
export const childKeys = (
  relations: ReadonlyMap<string, DatabaseTable>,
  key: string,
): readonly string[] =>
  [...relations]
    .filter(([, table]) => parentsOf(table).some((parent) => parentKey(parent) === key))
    .map(([childKey]) => childKey);

/** `table` with the parent entry of `from` rewritten to `to`, when it has one. */
export const withRenamedParent = (
  table: DatabaseTable,
  from: string,
  to: ParentName,
): DatabaseTable => {
  const parents = parentsOf(table);
  return parents.some((parent) => parentKey(parent) === from)
    ? {
        ...table,
        options: withParents(
          table.options,
          parents.map((parent) => (parentKey(parent) === from ? to : parent)),
        ),
      }
    : table;
};
