import type { Constraint, DatabaseSchema, DatabaseTable, TableIdentity } from "@uncutsql/core";

import { foldKey } from "../model/names.ts";
import { mysqlConstraintNameScope } from "../model/profile.ts";
import type { ConstraintNameScope } from "../model/profile.ts";

/*
 * Derived constraint names (ADR 0010 Decision 1, "Names are always explicit"), MySQL 8.4's by
 * default; a lowering profile replaces the rules (ADR 0012 Decision 4). Lowering writes these
 * names explicitly, so a database built by migrations has the names of one built from the
 * formatted schema, and every live name is known from the model alone.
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

/** MySQL's rules: `<table>_chk_<n>` and `<table>_ibfk_<n>`, numbered per kind. */
export const mysqlDerivedNames: DerivedNames = Object.freeze({
  check: (context: DerivedNameContext) => checkName(context.table, context.ordinal),
  foreignKey: (context: DerivedNameContext) => foreignKeyName(context.table, context.ordinal),
});

/** The name a `CHECK` or foreign key has after `RENAME TABLE from TO to`. */
export type RenameRule = (name: string, from: string, to: string) => string;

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

/**
 * MySQL's rename rule (ADR 0010 fact 6): `RENAME TABLE from TO to` rewrites every `CHECK` or
 * foreign-key name that starts with `<from>_chk_` or `<from>_ibfk_`, declared or derived, to the
 * `to` prefix. Other names, and index names, are unchanged.
 */
export const renamedConstraintName: RenameRule = (name, from, to) => {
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

/** A derived constraint name that the server would refuse. */
export interface DerivedNameIssue {
  readonly kind: "Check" | "ForeignKey";
  readonly name: string;
  readonly table: TableIdentity;
}

/** The derived names of a model longer than 64 characters, in table and model order. */
export const longDerivedNames = (
  model: DatabaseSchema,
  derivedNames: DerivedNames = mysqlDerivedNames,
): readonly DerivedNameIssue[] =>
  model.tables.flatMap((table) =>
    constraintNames(table, derivedNames)
      .filter((item) => item.derived && [...item.name].length > maxNameLength)
      .map((item) => ({
        kind: item.kind,
        name: item.name,
        table: table.identity,
      })),
  );

/**
 * The derived names of a model equal, ASCII letters folded, to another `CHECK` or foreign-key
 * name of the same name space (`scope`: per database by default), in table and model order.
 */
export const derivedNameCollisions = (
  model: DatabaseSchema,
  derivedNames: DerivedNames = mysqlDerivedNames,
  scope: ConstraintNameScope = mysqlConstraintNameScope,
): readonly DerivedNameIssue[] => {
  const all = model.tables.flatMap((table) =>
    constraintNames(table, derivedNames).map((item) => ({
      item,
      key: JSON.stringify([scope.scope(table.identity), foldKey(item.name)]),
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
