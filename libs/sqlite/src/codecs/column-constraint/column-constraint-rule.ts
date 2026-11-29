import type { Effect } from "effect";

import { located, taggedUnion } from "@uncutsql/codec";
import type { Codec, Cursor, Errors, Read, Requirements, Value } from "@uncutsql/codec";

import { lexeme } from "../../operators/lexeme.ts";
import type { Named } from "../../operators/named-constraint.ts";
import type { ExpressionGrammar } from "../expression/expression-rule.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import type { SqliteLexical } from "../lexical.ts";
import { checkColumnConstraint } from "./check-column-constraint.ts";
import type { CheckColumnConstraint } from "./check-column-constraint.ts";
import { collateColumnConstraint } from "./collate-column-constraint.ts";
import type { CollateColumnConstraint } from "./collate-column-constraint.ts";
import { defaultColumnConstraint } from "./default-column-constraint.ts";
import type { DefaultColumnConstraint } from "./default-column-constraint.ts";
import { generatedColumnConstraint } from "./generated-column-constraint.ts";
import type { GeneratedColumnConstraint } from "./generated-column-constraint.ts";
import { notNullColumnConstraint } from "./not-null-column-constraint.ts";
import { primaryKeyColumnConstraint } from "./primary-key-column-constraint.ts";
import { referencesColumnConstraint } from "./references-column-constraint.ts";
import type { ReferencesColumnConstraint } from "./references-column-constraint.ts";
import { uniqueColumnConstraint } from "./unique-column-constraint.ts";

/**
 * A column constraint form: a codec of one tagged constraint. `encode` is
 * declared as a method, whose parameter is compared bivariantly, so that the
 * codec of any tagged constraint type is a member.
 */
export interface ColumnConstraintMember {
  decode(cursor: Cursor): Effect.Effect<Read<{ readonly _tag: string }>, unknown, unknown>;
  encode(value: { readonly _tag: string }): Effect.Effect<string, unknown, unknown>;
}

/** Column constraint forms, each under the `_tag` of the constraint it reads and writes. */
export type ColumnConstraintMembers = Readonly<Record<string, ColumnConstraintMember>>;

/** Requires each member to read and write the constraint named by its key. */
export type TaggedColumnConstraintMembers<Members extends ColumnConstraintMembers> = Members & {
  readonly [Tag in keyof Members]: Value<Members[Tag]> extends { readonly _tag: Tag }
    ? unknown
    : never;
};

/** The constraint read by a record of members: one of their values, optionally named. */
export type ColumnConstraintOf<Members extends ColumnConstraintMembers> = Named<
  Value<Members[keyof Members]>
>;

/** The codec built by {@link columnConstraintRule} from a record of members. */
export type ColumnConstraintCodec<Members extends ColumnConstraintMembers> = Codec<
  ColumnConstraintOf<Members>,
  Errors<Members[keyof Members]>,
  Requirements<Members[keyof Members]>
>;

/** The SQLite column constraint forms over an expression type `Self`. */
export type SqliteColumnConstraintMembers<Self = Expression> = {
  readonly Check: Codec<CheckColumnConstraint<Self>>;
  readonly Collate: Codec<CollateColumnConstraint>;
  readonly Default: Codec<DefaultColumnConstraint<Self>>;
  readonly Generated: Codec<GeneratedColumnConstraint<Self>>;
  readonly NotNull: typeof notNullColumnConstraint;
  readonly PrimaryKey: typeof primaryKeyColumnConstraint;
  readonly References: Codec<ReferencesColumnConstraint>;
  readonly Unique: typeof uniqueColumnConstraint;
};

/**
 * Builds the SQLite column constraint forms over the expression of `grammar`.
 * DEFAULT, CHECK and GENERATED read and write that expression; COLLATE and
 * REFERENCES read the names of `lexical`.
 */
export const sqliteColumnConstraintMembers = <Self extends ExpressionNode>(
  grammar: ExpressionGrammar<Self>,
  lexical: SqliteLexical,
): SqliteColumnConstraintMembers<Self> => ({
  // Forms are tried in record order. Object keys are sorted within a group, so
  // each blank line below fixes a position: keep them.
  PrimaryKey: primaryKeyColumnConstraint,

  NotNull: notNullColumnConstraint,
  Unique: uniqueColumnConstraint,

  Default: defaultColumnConstraint(grammar),

  Check: checkColumnConstraint(grammar),
  References: referencesColumnConstraint(lexical),

  Collate: collateColumnConstraint(lexical),
  Generated: generatedColumnConstraint(grammar),
});

/**
 * Builds a column constraint codec from a record of members: an optional
 * `CONSTRAINT name` label, spelled by `lexical`, followed by one of the
 * members, tried in record order. Its value type is the union of the members'
 * values.
 */
export const columnConstraintRule = <const Members extends ColumnConstraintMembers>(
  members: TaggedColumnConstraintMembers<Members>,
  lexical: SqliteLexical,
): ColumnConstraintCodec<Members> =>
  lexeme(
    located("ColumnConstraint", lexical.constraintLabels.namedConstraint(taggedUnion(members))),
  );
