import type { DataFlow, TableIdentity, ValueExpression } from "@uncutsql/core";

/** The statement location of one replay position. */
export interface DataLocation {
  readonly document?: number;
  readonly statement: number;
}

/**
 * A Total removal of the target: no assignments, reads or side writes, and `mayAbort`, as
 * PostgreSQL. Empty side writes hold only inside the no-foreign-key, no-external boundary of
 * `model/data-resolution.ts`.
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
 * Lowers one resolved INSERT to a Total write with the proven assignments, no reads and no side
 * writes: the replayed model has no triggers, which says nothing of a live database. `mayAbort`
 * is conservative, and no domains are attached, so core gives no fit verdict.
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
