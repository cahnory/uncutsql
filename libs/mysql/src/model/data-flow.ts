import type { DataFlow, TableIdentity, ValueExpression } from "@uncutsql/core";

/** The statement location of one replay position. */
export interface DataLocation {
  readonly document?: number;
  readonly statement: number;
}

/**
 * The shared Total removal flow of the restricted internal slice (MYF-05): a Total write of the
 * target with no assignments, no declared reads and no side writes — side writes are valid only
 * inside the no-FK, no-external boundary of `model/data-resolution.ts`. `mayAbort` is true,
 * matching the PostgreSQL base pattern. Pure: no expressions, defaults, domains, costs, guards,
 * structure flows, externals or version producers.
 */
const lowerTotalRemoval = (
  write: "truncate" | "delete",
  target: TableIdentity,
  location: DataLocation,
): DataFlow => ({
  _tag: "DataFlow",
  assignments: [],
  mayAbort: true,
  reads: [],
  rows: { shape: { _tag: "Total" }, sources: [target] },
  sideWrites: [],
  target,
  write,
  ...location,
});

/**
 * Lowers one resolved TRUNCATE to its data flow: the shared Total removal. The AUTO_INCREMENT
 * reset and the implicit commit are not represented.
 */
export const lowerTruncate = (target: TableIdentity, location: DataLocation): DataFlow =>
  lowerTotalRemoval("truncate", target, location);

/**
 * Lowers one resolved DELETE FROM to its data flow: the same Total removal — core clears the
 * target's origin and added rows for a Total delete — with no condition, since only the
 * unfiltered form is accepted. Any trigger or foreign-key action is not represented.
 */
export const lowerDelete = (target: TableIdentity, location: DataLocation): DataFlow =>
  lowerTotalRemoval("delete", target, location);

/**
 * Lowers one resolved INSERT to its data flow (MYF-05 restricted internal slice): a Total write
 * of the target row with the proven assignments in written (or model) order, no reads, and empty
 * side writes. The empty `sideWrites` is justified only by the closed replay envelope of
 * `model/data-resolution.ts`: the public Statement union has no trigger members and the internal
 * replay refuses hand-built unknown tags, so no trigger can fire inside an accepted replay. This
 * is a closed managed-model assumption, not discovery of triggers on a live database. `mayAbort`
 * is a conservative abort flag, not a transaction, FK, trigger or fit proof; no domains are
 * attached, so core invents no fit verdict.
 */
export const lowerInsert = (
  target: TableIdentity,
  assignments: readonly { readonly column: string; readonly value: ValueExpression }[],
  location: DataLocation,
): DataFlow => ({
  _tag: "DataFlow",
  assignments,
  mayAbort: true,
  reads: [],
  rows: { shape: { _tag: "Total" }, sources: [] },
  sideWrites: [],
  target,
  write: "insert",
  ...location,
});
