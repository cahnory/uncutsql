import { Effect } from "effect";

import { make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { keyword } from "../lexical.ts";
import {
  columnList,
  decodeDeferrability,
  decodeReferences,
  deferrabilityOf,
  encodeDeferrability,
  encodeReferences,
  finish,
  need,
  needWrapped,
  openParen,
  phrase,
  reader,
  rejectedAttributes,
  rejectForms,
  sequence,
  take,
} from "./clauses.ts";
import type { Reader } from "./clauses.ts";
import {
  decodeNulls,
  decodeParenthesized,
  namedConstraintRule,
  rejectedIndexParameters,
} from "./column-constraints.ts";
import type { ConstraintLexical } from "./column-constraints.ts";
import type {
  CheckTableConstraint,
  ForeignKeyTableConstraint,
  PrimaryKeyTableConstraint,
  TableConstraint,
  UniqueTableConstraint,
} from "./types.ts";

/** The PostgreSQL table constraint forms, each under the `_tag` it reads and writes. */
export interface PostgresqlTableConstraintMembers {
  readonly Check: Codec<CheckTableConstraint>;
  readonly ForeignKey: Codec<ForeignKeyTableConstraint>;
  readonly PrimaryKey: Codec<PrimaryKeyTableConstraint>;
  readonly Unique: Codec<UniqueTableConstraint>;
}

const member = <A>(
  expected: string,
  leading: Codec<void>,
  rest: (state: Reader) => Effect.Effect<A, ParseError>,
  encode: (value: A) => Effect.Effect<string, EncodeError>,
): Codec<A> =>
  make<A>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, leading)) === undefined) {
          return yield* Effect.fail(parseError(cursor, expected));
        }
        return finish(state, yield* rest(state));
      }),
    encode,
  });

const words = {
  check: keyword("CHECK"),
  foreignKey: phrase("FOREIGN KEY"),
  primaryKey: phrase("PRIMARY KEY"),
  references: keyword("REFERENCES"),
  unique: keyword("UNIQUE"),
};

/**
 * Table constraints outside the subset. `EXCLUDE` is an unreserved key word, so it starts a
 * constraint only before `(` or `USING`; `exclude integer` stays a column.
 */
const rejectedTableConstraints: readonly (readonly [Codec<void>, string])[] = [
  [sequence("EXCLUDE (", [keyword("EXCLUDE"), openParen]), "EXCLUDE"],
  [phrase("EXCLUDE USING"), "EXCLUDE"],
  [phrase("NOT NULL"), "a table-level NOT NULL constraint"],
];

/**
 * Builds the PostgreSQL table constraint forms: CHECK reads the full expression, the others
 * column lists of the names. Forms are tried in record order.
 */
export const postgresqlTableConstraintMembers = ({
  checkExpression,
  names,
}: ConstraintLexical): PostgresqlTableConstraintMembers => {
  const columns = columnList(names);
  return {
    Check: member(
      "CHECK",
      words.check,
      (state) =>
        Effect.gen(function* () {
          const value = yield* decodeParenthesized(checkExpression, state);
          yield* rejectForms(state, rejectedAttributes);
          return { _tag: "Check" as const, expression: value };
        }),
      (value: CheckTableConstraint) =>
        Effect.map(checkExpression.encode(value.expression), (text) => `CHECK (${text})`),
    ),
    Unique: member(
      "UNIQUE",
      words.unique,
      (state) =>
        Effect.gen(function* () {
          const nulls = yield* decodeNulls(state);
          const keys = yield* needWrapped(state, columns, "ConstraintColumns");
          yield* rejectForms(state, rejectedIndexParameters);
          return {
            _tag: "Unique" as const,
            columns: keys,
            ...(nulls === undefined ? {} : { nulls }),
            ...(yield* decodeDeferrability(state)),
          };
        }),
      (value: UniqueTableConstraint) =>
        Effect.gen(function* () {
          const nulls = value.nulls === undefined ? "" : ` NULLS ${value.nulls}`;
          return `UNIQUE${nulls} ${yield* columns.encode(value.columns)}${encodeDeferrability(value)}`;
        }),
    ),

    PrimaryKey: member(
      "PRIMARY KEY",
      words.primaryKey,
      (state) =>
        Effect.gen(function* () {
          const keys = yield* needWrapped(state, columns, "ConstraintColumns");
          yield* rejectForms(state, rejectedIndexParameters);
          return {
            _tag: "PrimaryKey" as const,
            columns: keys,
            ...(yield* decodeDeferrability(state)),
          };
        }),
      (value: PrimaryKeyTableConstraint) =>
        Effect.map(
          columns.encode(value.columns),
          (text) => `PRIMARY KEY ${text}${encodeDeferrability(value)}`,
        ),
    ),

    ForeignKey: member(
      "FOREIGN KEY",
      words.foreignKey,
      (state) =>
        Effect.gen(function* () {
          const keys = yield* needWrapped(state, columns, "ConstraintColumns");
          yield* need(state, words.references);
          const { columns: referenced, ...clause } = yield* decodeReferences(names, state, columns);
          return {
            _tag: "ForeignKey" as const,
            columns: keys,
            ...clause,
            ...(referenced === undefined ? {} : { referencedColumns: referenced }),
            ...(yield* decodeDeferrability(state)),
          };
        }),
      (value: ForeignKeyTableConstraint) =>
        Effect.gen(function* () {
          const keys = yield* columns.encode(value.columns);
          const referenced =
            value.referencedColumns === undefined
              ? ""
              : yield* columns.encode(value.referencedColumns);
          const clause = yield* encodeReferences(names, value, referenced);
          return `FOREIGN KEY ${keys} ${clause}${encodeDeferrability(deferrabilityOf(value))}`;
        }),
    ),
  };
};

/** Builds the table constraint codec over a member record. */
export const tableConstraintRule = (
  members: PostgresqlTableConstraintMembers,
  names: ConstraintLexical["names"],
): Codec<TableConstraint> =>
  namedConstraintRule<TableConstraint>(
    "TableConstraint",
    members as unknown as Parameters<typeof namedConstraintRule>[1],
    names,
    rejectedTableConstraints,
  );
