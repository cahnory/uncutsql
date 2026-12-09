import { lowercaseAscii } from "@uncutsql/core/utils";

import type { CreateTable } from "./codecs/create-table-statement/create-table-statement-rule.ts";
export interface TableIdentity {
  readonly name: string;
  readonly schema: string;
}

// SQLite folds ASCII identifiers. Unicode lowercasing would conflate distinct names.
export const foldIdentifier = (name: string) => lowercaseAscii(name);
export const tableIdentity = (
  table: Pick<CreateTable, "name" | "schema" | "temporary">,
): TableIdentity => ({
  name: foldIdentifier(table.name),
  schema: foldIdentifier(table.schema ?? (table.temporary ? "temp" : "main")),
});
export const tableKey = (table: TableIdentity) => JSON.stringify([table.schema, table.name]);
