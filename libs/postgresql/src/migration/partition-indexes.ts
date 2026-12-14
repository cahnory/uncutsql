import type { DatabaseIndex, DatabaseTable } from "@uncutsql/core";

import type { IndexReference } from "../model/partition-indexes.ts";
import type { MigrationOperation } from "./plan.ts";

/*
 * `generate` for partitioned indexes (ADR 0056 Decision 6.6). The shape of each index comes from
 * `indexWritings` (`model/partition-index-writing.ts`), the module the write-back uses too; this
 * file holds what only a migration needs.
 */

/** A `CREATE INDEX` on a kept table for an index that is attached to a parent index. */
export interface AttachedCreate {
  readonly index: DatabaseIndex;
  readonly operation: MigrationOperation;
  readonly schema: string;
  readonly table: DatabaseTable;
}

/** `ALTER INDEX parent ATTACH PARTITION name`, for the index `name` of `schema`. */
export const attachOperation = (
  parent: IndexReference,
  schema: string,
  name: string,
): MigrationOperation => ({
  _tag: "AlterIndex",
  statement: {
    _tag: "AlterIndexAttach",
    name: parent.name,
    partition: { name, schema },
    schema: parent.schema,
  },
});
