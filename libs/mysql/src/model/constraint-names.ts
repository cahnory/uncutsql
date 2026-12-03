import type { Constraint, DatabaseTable } from "@uncutsql/core";

import { foldKey } from "./names.ts";

/*
 * Derived constraint names (ADR 0010 Decision 1, "Names are always explicit"), MySQL 8.4's by
 * default; a model or lowering profile replaces the rules (ADR 0012 Decision 4).
 */

/** `<table>_chk_<n>`: the `n`th unnamed `CHECK` of a `CREATE TABLE`. */
export const checkName = (table: string, n: number): string => `${table}_chk_${n}`;

/** `<table>_ibfk_<n>`: the `n`th unnamed `FOREIGN KEY` of a `CREATE TABLE`. */
export const foreignKeyName = (table: string, n: number): string => `${table}_ibfk_${n}`;

/** A `CHECK` or `FOREIGN KEY` of a table with its live name. */
export interface NamedConstraint {
  /** The column of a column-level `CHECK`. */
  readonly column?: string;
  /** The model constraint, with its declared `name` if any. */
  readonly constraint: Constraint;
  /** Whether the name is derived (the constraint declares none). */
  readonly derived: boolean;
  readonly kind: "Check" | "ForeignKey";
  readonly name: string;
}

/** What a derived-name rule knows of one `CHECK` or foreign key that declares no name. */
export interface DerivedNameContext {
  /** The column's name (as spelled) for a column-level `CHECK`. */
  readonly column?: string;
  /** The model constraint; a foreign key's `index` property is its declared index name. */
  readonly constraint: Constraint;
  /** Its position, from 1, among the table's constraints of its kind that declare no name. */
  readonly ordinal: number;
  /** The table's `CHECK`s and foreign keys before it in model order, with their names. */
  readonly previous: readonly NamedConstraint[];
  /** The table's name. */
  readonly table: string;
  /**
   * Whether a `CHECK` or foreign key of the table has the name, ASCII letters folded: a
   * declared name anywhere in the table, or a name given before this one.
   */
  readonly taken: (name: string) => boolean;
}

/** The name rules of `CHECK`s and foreign keys that declare no name, in model order. */
export interface DerivedNames {
  readonly check: (context: DerivedNameContext) => string;
  readonly foreignKey: (context: DerivedNameContext) => string;
}

/** What a name rule of `ALTER TABLE` knows of one added constraint that declares no name. */
export interface AddedNameContext {
  /** The column's name (as spelled) for a column-level `CHECK`. */
  readonly column?: string;
  /** The model constraint. */
  readonly constraint: Constraint;
  /** The names of the foreign keys the statement drops. */
  readonly dropped: readonly string[];
  /** The constraints the table keeps, then those the statement named before this one. */
  readonly previous: readonly Pick<NamedConstraint, "kind" | "name">[];
  /** The table's name. */
  readonly table: string;
  /**
   * Whether a kept constraint, one the statement declares or one named before this one has the
   * name, ASCII letters folded.
   */
  readonly taken: (name: string) => boolean;
}

/** The name rules of the unnamed `CHECK`s and foreign keys that `ALTER TABLE` adds. */
export interface AddedNames {
  readonly check: (context: AddedNameContext) => string;
  readonly foreignKey: (context: AddedNameContext) => string;
}

/** MySQL's rules: `<table>_chk_<n>` and `<table>_ibfk_<n>`, numbered per kind. */
export const mysqlDerivedNames: DerivedNames = Object.freeze({
  check: (context: DerivedNameContext) => checkName(context.table, context.ordinal),
  foreignKey: (context: DerivedNameContext) => foreignKeyName(context.table, context.ordinal),
});

/** The highest positive number that follows `prefix` in one of the names, or 0. */
export const highestNumber = (names: readonly string[], prefix: string): number =>
  names.reduce((max, name) => {
    const rest = name.startsWith(prefix) ? name.slice(prefix.length) : "";
    return /^[1-9]\d*$/.test(rest) ? Math.max(max, Number(rest)) : max;
  }, 0);

/**
 * MySQL's `ALTER TABLE` rules: the number after the highest `<table>_chk_<n>` or `_ibfk_<n>`
 * the table keeps. The server also counts the foreign keys the statement drops, not the `CHECK`s.
 */
export const mysqlAddedNames: AddedNames = Object.freeze({
  check: ({ previous, table }: AddedNameContext) =>
    checkName(
      table,
      highestNumber(
        previous.map((item) => item.name),
        `${table}_chk_`,
      ) + 1,
    ),
  foreignKey: ({ dropped, previous, table }: AddedNameContext) =>
    foreignKeyName(
      table,
      highestNumber([...previous.map((item) => item.name), ...dropped], `${table}_ibfk_`) + 1,
    ),
});

const declaredName = (item: Constraint): string | undefined =>
  typeof item.properties["name"] === "string" ? item.properties["name"] : undefined;

/**
 * The `CHECK` and `FOREIGN KEY` constraints of a table in model order (column checks in column
 * order, then table constraints), each with its declared name or else the name `derivedNames`
 * gives it (MySQL's by default: unnamed checks and unnamed foreign keys are numbered separately
 * from 1; named ones take no number).
 */
export const constraintNames = (
  table: DatabaseTable,
  derivedNames: DerivedNames = mysqlDerivedNames,
): readonly NamedConstraint[] => {
  const entries = [
    ...table.columns.flatMap((column) =>
      column.constraints
        .filter((item) => item.kind === "Check")
        .map((item) => ({ column, item, kind: "Check" as const })),
    ),
    ...table.constraints.flatMap((item) =>
      item.kind === "Check" || item.kind === "ForeignKey"
        ? [{ column: undefined, item, kind: item.kind as "Check" | "ForeignKey" }]
        : [],
    ),
  ];
  const taken = new Set(
    entries.flatMap(({ item }) => {
      const declared = declaredName(item);
      return declared === undefined ? [] : [foldKey(declared)];
    }),
  );
  const counters = { Check: 0, ForeignKey: 0 };
  const result: NamedConstraint[] = [];
  for (const { column, item, kind } of entries) {
    const declared = declaredName(item);
    const name =
      declared ??
      (kind === "Check" ? derivedNames.check : derivedNames.foreignKey)({
        ...(column === undefined ? {} : { column: column.name }),
        constraint: item,
        ordinal: (counters[kind] += 1),
        previous: [...result],
        table: table.name,
        taken: (candidate) => taken.has(foldKey(candidate)),
      });
    taken.add(foldKey(name));
    result.push({
      constraint: item,
      ...(column === undefined ? {} : { column: column.key }),
      derived: declared === undefined,
      kind,
      name,
    });
  }
  return result;
};
