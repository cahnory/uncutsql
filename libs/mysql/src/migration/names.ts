import type { DatabaseSchema, TableIdentity } from "@uncutsql/core";

import { constraintNames, mysqlDerivedNames } from "../model/constraint-names.ts";
import type { DerivedNames } from "../model/constraint-names.ts";
import { foldKey } from "../model/names.ts";
import { mysqlConstraintNameScope } from "../model/profile.ts";
import type { ConstraintNameScope } from "../model/profile.ts";

/*
 * Lowering writes derived constraint names (`model/constraint-names.ts`) explicitly, so a
 * database built by migrations has the names of one built from the formatted schema, and every
 * live name is known from the model alone.
 */

export {
  checkName,
  constraintNames,
  foreignKeyName,
  mysqlDerivedNames,
} from "../model/constraint-names.ts";
export type {
  DerivedNameContext,
  DerivedNames,
  NamedConstraint,
} from "../model/constraint-names.ts";

/** The longest identifier MySQL accepts, in characters (`ER_TOO_LONG_IDENT`). */
export const maxNameLength = 64;

/** The name of the primary key, which MySQL always uses. */
export const primaryKeyName = "PRIMARY";

export { renamedConstraintName } from "../model/rename.ts";
export type { RenameRule } from "../model/rename.ts";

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
