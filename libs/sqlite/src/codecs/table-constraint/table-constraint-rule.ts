import { located, taggedUnion } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { lexeme } from "../../operators/lexeme.ts";
import { namedConstraint } from "../../operators/named-constraint.ts";
import type {
  ColumnConstraintCodec,
  ColumnConstraintMembers,
  ColumnConstraintOf,
  TaggedColumnConstraintMembers,
} from "../column-constraint/column-constraint-rule.ts";
import type { ExpressionGrammar } from "../expression/expression-rule.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import { checkTableConstraint } from "./check-table-constraint.ts";
import type { CheckTableConstraint } from "./check-table-constraint.ts";
import { foreignKeyTableConstraint } from "./foreign-key-table-constraint.ts";
import { primaryKeyTableConstraint } from "./primary-key-table-constraint.ts";
import { uniqueTableConstraint } from "./unique-table-constraint.ts";

/** Table constraint forms, each under the `_tag` of the constraint it reads and writes. */
export type TableConstraintMembers = ColumnConstraintMembers;
/** Requires each member to read and write the table constraint named by its key. */
export type TaggedTableConstraintMembers<Members extends TableConstraintMembers> =
  TaggedColumnConstraintMembers<Members>;
/** The table constraint read by a record of members: one of their values, optionally named. */
export type TableConstraintOf<Members extends TableConstraintMembers> = ColumnConstraintOf<Members>;
/** The codec built by {@link tableConstraintRule} from a record of members. */
export type TableConstraintCodec<Members extends TableConstraintMembers> =
  ColumnConstraintCodec<Members>;

/** The SQLite table constraint forms over an expression type `Self`. */
export type SqliteTableConstraintMembers<Self = Expression> = {
  readonly Check: Codec<CheckTableConstraint<Self>>;
  readonly ForeignKey: typeof foreignKeyTableConstraint;
  readonly PrimaryKey: typeof primaryKeyTableConstraint;
  readonly Unique: typeof uniqueTableConstraint;
};

/** Builds the SQLite table constraint forms. CHECK reads the expression of `grammar`. */
export const sqliteTableConstraintMembers = <Self extends ExpressionNode>(
  grammar: ExpressionGrammar<Self>,
): SqliteTableConstraintMembers<Self> => ({
  // Forms are tried in record order. Object keys are sorted within a group, so
  // each blank line below fixes a position: keep it.
  PrimaryKey: primaryKeyTableConstraint,
  Unique: uniqueTableConstraint,

  Check: checkTableConstraint(grammar),
  ForeignKey: foreignKeyTableConstraint,
});

/**
 * Builds a table constraint codec from a record of members: an optional
 * `CONSTRAINT name` label followed by one of the members, tried in record
 * order. Its value type is the union of the members' values.
 */
export const tableConstraintRule = <const Members extends TableConstraintMembers>(
  members: TaggedTableConstraintMembers<Members>,
): TableConstraintCodec<Members> =>
  lexeme(located("TableConstraint", namedConstraint(taggedUnion(members))));
