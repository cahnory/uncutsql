import type { DataFlow, TableIdentity } from "@uncutsql/core";

/** The statement location of one replay position. */
export interface DataLocation {
  readonly document?: number;
  readonly statement: number;
}

/**
 * Lowers one resolved TRUNCATE to its data flow (MYF-05 restricted internal slice): a Total write
 * of the target that reads the target's rows, with no assignments, no declared reads and no side
 * writes — side writes are valid only inside the no-FK, no-external boundary of
 * `model/data-resolution.ts`. `mayAbort` is true, matching the PostgreSQL base pattern. The
 * AUTO_INCREMENT reset and the implicit commit are not represented. Pure: no expressions,
 * defaults, domains, costs, guards, structure flows, externals or version producers.
 */
export const lowerTruncate = (target: TableIdentity, location: DataLocation): DataFlow => ({
  _tag: "DataFlow",
  assignments: [],
  mayAbort: true,
  reads: [],
  rows: { shape: { _tag: "Total" }, sources: [target] },
  sideWrites: [],
  target,
  write: "truncate",
  ...location,
});
