import { Effect } from "effect";

import { make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { keyword } from "../lexical.ts";
import {
  columnList,
  decodeAttributes,
  decodeDeferrability,
  decodeReferences,
  encodeAttributes,
  encodeDeferrability,
  encodeReferences,
  finish,
  need,
  needWrapped,
  openParen,
  phrase,
  reader,
  sequence,
  take,
} from "./clauses.ts";
import type { Reader } from "./clauses.ts";
import {
  constraintIndexParameters,
  decodeNulls,
  decodeParenthesized,
  namedConstraintRule,
} from "./column-constraints.ts";
import type { ConstraintLexical } from "./column-constraints.ts";
import type {
  CheckTableConstraint,
  ConstraintIndexParameters,
  ForeignKeyTableConstraint,
  NotNullTableConstraint,
  PrimaryKeyTableConstraint,
  TableConstraint,
  UniqueTableConstraint,
} from "./types.ts";

/** The PostgreSQL table constraint forms, each under the `_tag` it reads and writes. */
export interface PostgresqlTableConstraintMembers {
  readonly Check: Codec<CheckTableConstraint>;
  readonly ForeignKey: Codec<ForeignKeyTableConstraint>;
  readonly NotNull: Codec<NotNullTableConstraint>;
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
  include: keyword("INCLUDE"),
  notNull: phrase("NOT NULL"),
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
  const indexParameters = constraintIndexParameters(names);
  /** `[INCLUDE (columns)]`, then `[WITH (…)] [USING INDEX TABLESPACE name]`. */
  const readIndex = (state: Reader) =>
    Effect.gen(function* () {
      const include =
        (yield* take(state, words.include)) === undefined
          ? undefined
          : yield* needWrapped(state, columns, "ConstraintColumns");
      return {
        ...(include === undefined ? {} : { include }),
        ...(yield* indexParameters.read(state)),
      };
    });
  /** The same clauses as text, with a leading space each. */
  const encodeIndex = (
    value: ConstraintIndexParameters & { readonly include?: readonly string[] },
  ) =>
    Effect.gen(function* () {
      const include =
        value.include === undefined ? "" : ` INCLUDE ${yield* columns.encode(value.include)}`;
      return `${include}${yield* indexParameters.encode(value)}`;
    });
  return {
    Check: member(
      "CHECK",
      words.check,
      (state) =>
        Effect.gen(function* () {
          const value = yield* decodeParenthesized(checkExpression, state);
          const attributes = yield* decodeAttributes(state, "CHECK", {
            enforced: true,
            noInherit: true,
            notValid: true,
          });
          return { _tag: "Check" as const, expression: value, ...attributes };
        }),
      (value: CheckTableConstraint) =>
        Effect.map(
          checkExpression.encode(value.expression),
          (text) =>
            `CHECK (${text})${value.noInherit === true ? " NO INHERIT" : ""}${encodeAttributes(value)}`,
        ),
    ),
    Unique: member(
      "UNIQUE",
      words.unique,
      (state) =>
        Effect.gen(function* () {
          const nulls = yield* decodeNulls(state);
          const keys = yield* needWrapped(state, columns, "ConstraintColumns");
          const index = yield* readIndex(state);
          return {
            _tag: "Unique" as const,
            columns: keys,
            ...(nulls === undefined ? {} : { nulls }),
            ...index,
            ...(yield* decodeDeferrability(state, "UNIQUE")),
          };
        }),
      (value: UniqueTableConstraint) =>
        Effect.gen(function* () {
          const nulls = value.nulls === undefined ? "" : ` NULLS ${value.nulls}`;
          return `UNIQUE${nulls} ${yield* columns.encode(value.columns)}${yield* encodeIndex(value)}${encodeDeferrability(value)}`;
        }),
    ),

    PrimaryKey: member(
      "PRIMARY KEY",
      words.primaryKey,
      (state) =>
        Effect.gen(function* () {
          const keys = yield* needWrapped(state, columns, "ConstraintColumns");
          const index = yield* readIndex(state);
          return {
            _tag: "PrimaryKey" as const,
            columns: keys,
            ...index,
            ...(yield* decodeDeferrability(state, "PRIMARY KEY")),
          };
        }),
      (value: PrimaryKeyTableConstraint) =>
        Effect.gen(function* () {
          const text = yield* columns.encode(value.columns);
          return `PRIMARY KEY ${text}${yield* encodeIndex(value)}${encodeDeferrability(value)}`;
        }),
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
            ...(yield* decodeAttributes(state, "FOREIGN KEY", {
              deferrable: true,
              enforced: true,
              notValid: true,
            })),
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
          return `FOREIGN KEY ${keys} ${clause}${encodeAttributes(value)}`;
        }),
    ),
    NotNull: member(
      "NOT NULL",
      words.notNull,
      (state) =>
        Effect.gen(function* () {
          const column = yield* needWrapped(state, names.columnId, "ConstraintColumns");
          const { noInherit, notValid } = yield* decodeAttributes(state, "NOT NULL", {
            noInherit: true,
            notValid: true,
          });
          return {
            _tag: "NotNull" as const,
            column,
            ...(noInherit === undefined ? {} : { noInherit }),
            ...(notValid === undefined ? {} : { notValid }),
          };
        }),
      (value: NotNullTableConstraint) =>
        Effect.map(
          names.columnId.encode(value.column),
          (column) =>
            `NOT NULL ${column}${value.noInherit === true ? " NO INHERIT" : ""}${value.notValid === true ? " NOT VALID" : ""}`,
        ),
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
