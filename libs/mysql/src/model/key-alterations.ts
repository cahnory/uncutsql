import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseTable,
  SchemaValue,
} from "@uncutsql/core";

import type { AlterTableAction } from "../codecs/alter-table.ts";
import type { ForeignKeyElement } from "../codecs/create-table/types.ts";
import { constraintNames } from "../migration/names.ts";
import type { NamedConstraint } from "../migration/names.ts";
import { keyPartColumns } from "./constraints.ts";
import { relationIdentity, relationLabel } from "./identity.ts";
import { checkIndexName, coveringTerms, covers, supportIndexes, surviving } from "./indexes.ts";
import type { LiveKey } from "./indexes.ts";
import { foldKey } from "./names.ts";
import type { ModelRules, UsableKeyPart } from "./profile.ts";
import type { Report } from "./tables.ts";

/*
 * The key and constraint parts of `ALTER TABLE` (ADR 0036 Decision 3), as MySQL 8.4 applies them.
 *
 * Drops and `RENAME INDEX` name what the table holds before the statement. The keys InnoDB
 * generated for foreign keys are indexes of the table: one that `supportIndexes` no longer gives
 * (its foreign key dropped, or renamed by the model) joins the model's indexes and stays marked as
 * generated (`LiveKey.modeled`), since a later key that covers it still replaces it. Renaming such
 * a key makes it an ordinary index.
 */

type Fail = (action: AlterTableAction, code: string, message: string, column?: string) => void;

const columnsOf = (item: Constraint, key: "columns" | "referencedColumns"): readonly string[] =>
  item.properties[key] as readonly string[];

const primaryParts = (table: DatabaseTable): readonly SchemaValue[] | undefined =>
  table.constraints.find((item) => item.kind === "PrimaryKey")?.properties["parts"] as
    | readonly SchemaValue[]
    | undefined;

const keyId = (name: string, columns: readonly string[]): string =>
  JSON.stringify([foldKey(name), columns]);

const supportIds = (table: DatabaseTable, usable: UsableKeyPart): ReadonlySet<string> =>
  new Set(
    supportIndexes(table, usable).map((item) => keyId(item.name, keyPartColumns(item.terms))),
  );

/** The index a generated key is. */
export const generatedIndex = (name: string, columns: readonly string[]): DatabaseIndex => ({
  key: foldKey(name),
  name,
  terms: columns.map((column) => ({ column })),
  unique: false,
  where: null,
});

const withIndexes = (table: DatabaseTable, indexes: readonly DatabaseIndex[]): DatabaseTable => {
  const { indexes: _, ...rest } = table;
  return indexes.length ? { ...rest, indexes } : rest;
};

/**
 * Moves into the model's indexes the generated keys that `supportIndexes` gave for `before` and
 * no longer gives for `after`.
 */
export const adoptKeys = (
  before: DatabaseTable,
  after: DatabaseTable,
  live: readonly LiveKey[],
  usable: UsableKeyPart,
): { readonly live: readonly LiveKey[]; readonly table: DatabaseTable } => {
  const given = supportIds(before, usable);
  let table = after;
  const keys = [...live];
  // An adopted key takes its name, which may change the names of the others.
  for (let changed = true; changed;) {
    changed = false;
    const expected = supportIds(table, usable);
    const at = keys.findIndex(
      (key) =>
        !key.modeled &&
        given.has(keyId(key.name, key.columns)) &&
        !expected.has(keyId(key.name, key.columns)),
    );
    if (at >= 0) {
      const key = keys[at]!;
      keys[at] = { ...key, modeled: true };
      table = withIndexes(table, [...(table.indexes ?? []), generatedIndex(key.name, key.columns)]);
      changed = true;
    }
  }
  return { live: keys, table };
};

export interface DroppedKeys {
  readonly live: readonly LiveKey[];
  /** The `CHECK` and foreign-key names of the table before the statement. */
  readonly names: readonly NamedConstraint[];
  /** The constraints the statement drops. */
  readonly removed: ReadonlySet<Constraint>;
  /** The table without what the statement drops, with its indexes renamed. */
  readonly table: DatabaseTable;
}

/** Applies the drops and `RENAME INDEX` actions of a statement. */
export const dropKeys = (
  table: DatabaseTable,
  live: readonly LiveKey[],
  actions: readonly AlterTableAction[],
  refuse: Fail,
  rules: ModelRules,
): DroppedKeys => {
  const label = relationLabel(table.identity);
  const names = constraintNames(table);
  const removed = new Set<Constraint>();
  // The indexes of the table, generated keys included, by folded name.
  const indexes = new Set([
    ...(table.indexes ?? []).map((index) => index.key),
    ...live.map((key) => foldKey(key.name)),
  ]);
  const dropped = new Set<string>();
  const renamed = new Map<string, { readonly action: AlterTableAction; readonly name: string }>();
  const primary = table.constraints.find((item) => item.kind === "PrimaryKey");
  const dropPrimary = (action: AlterTableAction) => {
    if (primary === undefined || removed.has(primary)) {
      refuse(action, "UndeclaredConstraint", `${label} has no primary key`);
    } else {
      removed.add(primary);
    }
  };
  const index = (action: AlterTableAction, name: string): string | undefined => {
    const key = foldKey(name);
    if (!indexes.has(key) || dropped.has(key) || renamed.has(key)) {
      refuse(action, "UndeclaredIndex", `${name} is not an index of ${label}`);
      return undefined;
    }
    return key;
  };
  for (const action of actions) {
    switch (action._tag) {
      case "DropPrimaryKey":
        dropPrimary(action);
        break;
      case "DropCheck":
      case "DropForeignKey": {
        const kind = action._tag === "DropCheck" ? "Check" : "ForeignKey";
        const found = names.find(
          (item) => item.kind === kind && foldKey(item.name) === foldKey(action.name),
        );
        if (found === undefined || removed.has(found.constraint)) {
          refuse(
            action,
            "UndeclaredConstraint",
            `${action.name} is not a ${kind === "Check" ? "CHECK" : "foreign key"} of ${label}`,
          );
        } else {
          removed.add(found.constraint);
        }
        break;
      }
      case "DropIndex": {
        if (foldKey(action.name) === "primary") {
          dropPrimary(action);
          break;
        }
        const key = index(action, action.name);
        if (key !== undefined) {
          dropped.add(key);
        }
        break;
      }
      case "RenameIndex": {
        const key = index(action, action.name);
        if (key !== undefined) {
          renamed.set(key, { action, name: action.target });
        }
        break;
      }
    }
  }

  // Index names are free once every drop and rename has applied.
  const taken = new Set([...indexes].filter((key) => !dropped.has(key) && !renamed.has(key)));
  for (const { action, name } of renamed.values()) {
    checkIndexName(name, taken, label, (code, message) => refuse(action, code, message));
    taken.add(foldKey(name));
  }

  const touched = (key: string) => dropped.has(key) || renamed.has(key);
  const kept = (table.indexes ?? []).flatMap((item) => {
    if (dropped.has(item.key)) {
      return [];
    }
    const next = renamed.get(item.key);
    return [next === undefined ? item : { ...item, key: foldKey(next.name), name: next.name }];
  });
  for (const key of live) {
    const next = renamed.get(foldKey(key.name));
    if (next !== undefined && !key.modeled) {
      kept.push(generatedIndex(next.name, key.columns));
    }
  }
  const pruned = withIndexes(
    {
      ...table,
      columns: table.columns.map((column) =>
        column.constraints.some((item) => removed.has(item))
          ? { ...column, constraints: column.constraints.filter((item) => !removed.has(item)) }
          : column,
      ),
      constraints: table.constraints.filter((item) => !removed.has(item)),
    },
    kept,
  );
  const remaining = live.filter((key) => !touched(foldKey(key.name)));
  const adopted = [...removed].some((item) => item.kind === "ForeignKey")
    ? adoptKeys(table, pruned, remaining, rules.usableKeyPart)
    : { live: remaining, table: pruned };
  return { ...adopted, names, removed };
};

/**
 * The generated keys after a statement adds the foreign keys `added`: as in `CREATE TABLE`, no key
 * is kept that an index, a key with more columns or a later one with the same columns covers.
 * `indexes` are the table's, and lose the generated keys that go.
 */
export const addGeneratedKeys = (
  primary: readonly SchemaValue[] | undefined,
  indexes: readonly DatabaseIndex[],
  live: readonly LiveKey[],
  added: readonly { readonly action: AlterTableAction; readonly element: ForeignKeyElement }[],
  spelling: (column: string) => string,
  label: string,
  refuse: Fail,
  rules: ModelRules,
): { readonly indexes: readonly DatabaseIndex[]; readonly live: readonly LiveKey[] } => {
  const modeled = new Set(live.filter((key) => key.modeled).map((key) => foldKey(key.name)));
  const explicit = [
    ...(primary === undefined ? [] : [primary]),
    ...coveringTerms(indexes.filter((index) => !modeled.has(index.key))),
  ];
  const candidates = [
    ...live.map((key) => ({ columns: key.columns, key })),
    ...added.map((item) => ({ added: item, columns: item.element.columns.map(foldKey) })),
  ];
  const survivors = new Set(surviving(candidates, explicit, rules.usableKeyPart));
  const gone = new Set(
    candidates.flatMap((item) =>
      "key" in item && !survivors.has(item) ? [foldKey(item.key.name)] : [],
    ),
  );
  const next = indexes.filter((index) => !(modeled.has(index.key) && gone.has(index.key)));
  const keys: LiveKey[] = [];
  const taken = new Set(["primary", ...next.map((index) => index.key)]);
  for (const item of candidates) {
    if (survivors.has(item) && "key" in item) {
      keys.push(item.key);
      taken.add(foldKey(item.key.name));
    }
  }
  for (const item of candidates) {
    if (!survivors.has(item) || !("added" in item)) {
      continue;
    }
    const { action, element } = item.added;
    const declared = element.constraint ?? element.name;
    let name = declared ?? spelling(item.columns[0]!);
    if (declared === undefined) {
      for (let suffix = 2; taken.has(foldKey(name)); suffix++) {
        name = `${spelling(item.columns[0]!)}_${suffix}`;
      }
    } else {
      checkIndexName(declared, taken, label, (code, message) => refuse(action, code, message));
    }
    taken.add(foldKey(name));
    keys.push({
      columns: item.columns,
      foreignKey: element.constraint ?? `(${element.columns.join(", ")})`,
      name,
    });
  }
  return { indexes: next, live: keys };
};

/**
 * Gives the new `CHECK`s and foreign keys that declare no name the names MySQL gives them in
 * `ALTER TABLE` (after the highest `<table>_chk_<n>` or `_ibfk_<n>` the statement keeps), and
 * writes in the model every name that its position no longer derives. `previous` holds the names
 * the table's constraints keep; `added`, in statement order, the new ones. The server also counts
 * the foreign keys the statement drops (`dropped`), not the `CHECK`s.
 */
export const nameConstraints = (
  table: DatabaseTable,
  previous: ReadonlyMap<Constraint, NamedConstraint>,
  added: readonly Constraint[],
  dropped: readonly string[],
): {
  readonly names: readonly string[];
  readonly renamed: boolean;
  readonly table: DatabaseTable;
} => {
  const live = new Map<Constraint, string>();
  for (const [item, named] of previous) {
    live.set(item, named.name);
  }
  const highest = (infix: string): number => {
    const prefix = `${table.name}${infix}`;
    const counted = infix === "_ibfk_" ? [...live.values(), ...dropped] : [...live.values()];
    return counted.reduce((max, name) => {
      const rest = name.startsWith(prefix) ? name.slice(prefix.length) : "";
      return /^[1-9]\d*$/.test(rest) ? Math.max(max, Number(rest)) : max;
    }, 0);
  };
  const next = { Check: highest("_chk_"), ForeignKey: highest("_ibfk_") };
  for (const item of added) {
    const declared = item.properties["name"];
    const kind = item.kind as "Check" | "ForeignKey";
    live.set(
      item,
      typeof declared === "string"
        ? declared
        : `${table.name}_${kind === "Check" ? "chk" : "ibfk"}_${(next[kind] += 1)}`,
    );
  }
  let result = table;
  let renamed = false;
  for (let changed = true; changed;) {
    changed = false;
    for (const { constraint, derived, name } of constraintNames(result)) {
      const expected = live.get(constraint);
      if (!derived || expected === undefined || expected === name) {
        continue;
      }
      const written = { ...constraint, properties: { name: expected, ...constraint.properties } };
      live.set(written, expected);
      const replace = (item: Constraint) => (item === constraint ? written : item);
      result = {
        ...result,
        columns: result.columns.map((column): DatabaseColumn =>
          column.constraints.includes(constraint)
            ? { ...column, constraints: column.constraints.map(replace) }
            : column,
        ),
        constraints: result.constraints.map(replace),
      };
      changed = renamed = true;
      break;
    }
  }
  return { names: constraintNames(result).map((item) => item.name), renamed, table: result };
};

/** Whether the table's primary key or a unique index without prefix is on exactly `columns`. */
export const hasReferencedKey = (table: DatabaseTable, columns: readonly string[]): boolean => {
  const matches = (parts: readonly SchemaValue[], prefixes: boolean) =>
    parts.length === columns.length &&
    parts.every((part, i) => {
      const term = part as { readonly column?: string; readonly length?: SchemaValue };
      return term.column === columns[i] && (prefixes || term.length === undefined);
    });
  const primary = primaryParts(table);
  return (
    (primary !== undefined && matches(primary, true)) ||
    (table.indexes ?? []).some((index) => index.unique && matches(index.terms, false))
  );
};

const serves = (
  table: DatabaseTable,
  live: readonly LiveKey[],
  columns: readonly string[],
  usable: UsableKeyPart,
): boolean => {
  const primary = primaryParts(table);
  return [
    ...(primary === undefined ? [] : [primary]),
    ...coveringTerms(table.indexes ?? []),
    ...live.map((key) => key.columns.map((column) => ({ column }))),
  ].some((terms) => covers(terms, columns, usable));
};

/**
 * Refuses a statement that drops a key some foreign key needs: an index of its own table, or the
 * primary or unique key it references, without another that serves it. `foreignKeys` are those
 * that remain after the statement, with their columns before and after it.
 */
export const checkNeededKeys = (
  action: AlterTableAction,
  before: { readonly live: readonly LiveKey[]; readonly table: DatabaseTable },
  after: { readonly live: readonly LiveKey[]; readonly table: DatabaseTable },
  tables: readonly DatabaseTable[],
  removed: ReadonlySet<Constraint>,
  renamed: (column: string) => string,
  refuse: Fail,
  usable: UsableKeyPart,
): void => {
  const self = tableKey(before.table.identity);
  for (const other of tables) {
    const own = tableKey(other.identity) === self;
    for (const item of own ? before.table.constraints : other.constraints) {
      if (item.kind !== "ForeignKey" || removed.has(item)) {
        continue;
      }
      const columns = columnsOf(item, "columns");
      const label = `foreign key ${String(item.properties["name"] ?? `(${columns.join(", ")})`)}${own ? "" : ` of table ${relationLabel(other.identity)}`}`;
      if (
        own &&
        serves(before.table, before.live, columns, usable) &&
        !serves(after.table, after.live, columns.map(renamed), usable)
      ) {
        refuse(action, "DependentObject", `${label} needs the index, and no other serves it`);
      }
      const target = relationIdentity(
        item.properties["database"] as string | undefined,
        item.properties["table"] as string,
      );
      const referenced = columnsOf(item, "referencedColumns");
      if (
        tableKey(target) === self &&
        hasReferencedKey(before.table, referenced) &&
        !hasReferencedKey(after.table, referenced.map(renamed))
      ) {
        refuse(
          action,
          "DependentObject",
          `${label} references the key, and no other unique key serves it`,
        );
      }
    }
  }
};

/** Reports why a new foreign key's parent table, columns or key are missing. */
export const checkReference = (
  constraint: Constraint,
  table: DatabaseTable,
  tables: readonly DatabaseTable[],
  report: Report,
): void => {
  const target = relationIdentity(
    constraint.properties["database"] as string | undefined,
    constraint.properties["table"] as string,
  );
  const key = tableKey(target);
  const parent =
    key === tableKey(table.identity)
      ? table
      : tables.find((item) => tableKey(item.identity) === key);
  const label = relationLabel(target);
  if (parent === undefined) {
    report("UndeclaredTable", `table ${label} is not declared by an earlier statement`);
    return;
  }
  const referenced = columnsOf(constraint, "referencedColumns");
  const absent = referenced.find((name) => !parent.columns.some((column) => column.key === name));
  if (absent !== undefined) {
    report("UndeclaredColumn", `${absent} is not a column of ${label}`, absent);
  } else if (referenced.length !== columnsOf(constraint, "columns").length) {
    report("IncompatibleChange", "the foreign key and its reference differ in column count");
  } else if (!hasReferencedKey(parent, referenced)) {
    report(
      "MissingReferencedKey",
      `table ${label} has no primary key or unique index on (${referenced.join(", ")})`,
    );
  }
};
