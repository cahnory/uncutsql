import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import type {
  SqliteTableConstraintMembers,
  TableConstraintOf,
} from "./table-constraint/table-constraint-rule.ts";

/*
 * The published table constraint codec is a field of the default grammar. The
 * rule itself is `tableConstraintRule`. Rules that the grammar assembles must
 * not import this module.
 */
export type TableConstraint = TableConstraintOf<SqliteTableConstraintMembers>;
export const tableConstraint: Codec<TableConstraint> = grammar.tableConstraint;
export {
  sqliteTableConstraintMembers,
  tableConstraintRule,
} from "./table-constraint/table-constraint-rule.ts";
export type {
  SqliteTableConstraintMembers,
  TableConstraintCodec,
  TableConstraintMembers,
  TableConstraintOf,
} from "./table-constraint/table-constraint-rule.ts";
