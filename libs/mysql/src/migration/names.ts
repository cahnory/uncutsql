import type { Constraint, DatabaseSchema, DatabaseTable, TableIdentity } from "@uncutsql/core";

import { foldKey } from "../model/names.ts";

/*
 * MySQL 8.4's derived constraint names (ADR 0010 Decision 1, "Names are always explicit").
 * Lowering writes these names explicitly, so a database built by migrations has the names of one
 * built from the formatted schema, and every live name is known from the model alone.
 */

/** The longest identifier MySQL accepts, in characters (`ER_TOO_LONG_IDENT`). */
export const maxNameLength = 64;

/** The name of the primary key, which MySQL always uses. */
export const primaryKeyName = "PRIMARY";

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

const declaredName = (item: Constraint): string | undefined =>
  typeof item.properties["name"] === "string" ? item.properties["name"] : undefined;

/**
 * The `CHECK` and `FOREIGN KEY` constraints of a table in model order (column checks in column
 * order, then table constraints), each with its declared name or else its positional derived
 * name. Unnamed checks and unnamed foreign keys are numbered separately from 1; named ones take
 * no number.
 */
export const constraintNames = (table: DatabaseTable): readonly NamedConstraint[] => {
  const counters = { Check: 0, ForeignKey: 0 };
  const named = (
    kind: "Check" | "ForeignKey",
    constraint: Constraint,
    column?: string,
  ): NamedConstraint => {
    const declared = declaredName(constraint);
    const name =
      declared ??
      (kind === "Check" ? checkName : foreignKeyName)(table.name, (counters[kind] += 1));
    return {
      constraint,
      ...(column === undefined ? {} : { column }),
      derived: declared === undefined,
      kind,
      name,
    };
  };
  return [
    ...table.columns.flatMap((column) =>
      column.constraints
        .filter((item) => item.kind === "Check")
        .map((item) => named("Check", item, column.key)),
    ),
    ...table.constraints.flatMap((item) =>
      item.kind === "Check" || item.kind === "ForeignKey" ? [named(item.kind, item)] : [],
    ),
  ];
};

/**
 * The name a `CHECK` or foreign key has after `RENAME TABLE from TO to`: MySQL rewrites every
 * name that starts with `<from>_chk_` or `<from>_ibfk_`, declared or derived, to the `to` prefix.
 * Other names, and index names, are unchanged.
 */
export const renamedConstraintName = (name: string, from: string, to: string): string => {
  for (const infix of ["_chk_", "_ibfk_"]) {
    const prefix = `${from}${infix}`;
    if (name.startsWith(prefix)) {
      return `${to}${infix}${name.slice(prefix.length)}`;
    }
  }
  return name;
};

// Supporting foreign-key indexes are computed in the model layer, which names derived `UNIQUE`
// keys with the same rule.
export { supportIndexes } from "../model/indexes.ts";

// ---------------------------------------------------------------------------
// Derived-name problems, which lowering reports (`DerivedNameTooLong`, `DerivedNameCollision`).

/** A derived constraint name that MySQL would refuse. */
export interface DerivedNameIssue {
  readonly kind: "Check" | "ForeignKey";
  readonly name: string;
  readonly table: TableIdentity;
}

/** The derived names of a model longer than 64 characters, in table and model order. */
export const longDerivedNames = (model: DatabaseSchema): readonly DerivedNameIssue[] =>
  model.tables.flatMap((table) =>
    constraintNames(table)
      .filter((item) => item.derived && [...item.name].length > maxNameLength)
      .map((item) => ({
        kind: item.kind,
        name: item.name,
        table: table.identity,
      })),
  );

/**
 * The derived names of a model equal, ASCII letters folded, to another `CHECK` or foreign-key
 * name of the same database, in table and model order.
 */
export const derivedNameCollisions = (model: DatabaseSchema): readonly DerivedNameIssue[] => {
  const all = model.tables.flatMap((table) =>
    constraintNames(table).map((item) => ({
      item,
      key: JSON.stringify([table.identity.schema ?? null, foldKey(item.name)]),
      table,
    })),
  );
  const counts = new Map<string, number>();
  for (const { key } of all) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return all
    .filter(({ item, key }) => item.derived && counts.get(key)! > 1)
    .map(({ item, table }) => ({
      kind: item.kind,
      name: item.name,
      table: table.identity,
    }));
};
