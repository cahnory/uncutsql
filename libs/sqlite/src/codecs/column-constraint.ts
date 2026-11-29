import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import type {
  ColumnConstraintOf,
  SqliteColumnConstraintMembers,
} from "./column-constraint/column-constraint-rule.ts";

/*
 * The published column constraint codec is a field of the default grammar. The
 * rule itself is `columnConstraintRule`; `sqliteGrammar` assembles it from a
 * member record. Rules that the grammar assembles must not import this module.
 */
export type ColumnConstraint = ColumnConstraintOf<SqliteColumnConstraintMembers>;
export const columnConstraint: Codec<ColumnConstraint> = grammar.columnConstraint;
export {
  columnConstraintRule,
  sqliteColumnConstraintMembers,
} from "./column-constraint/column-constraint-rule.ts";
export type {
  ColumnConstraintCodec,
  ColumnConstraintMember,
  ColumnConstraintMembers,
  ColumnConstraintOf,
  SqliteColumnConstraintMembers,
  TaggedColumnConstraintMembers,
} from "./column-constraint/column-constraint-rule.ts";
export type { CheckColumnConstraint } from "./column-constraint/check-column-constraint.ts";
export type { DefaultColumnConstraint } from "./column-constraint/default-column-constraint.ts";
export type { GeneratedColumnConstraint } from "./column-constraint/generated-column-constraint.ts";
