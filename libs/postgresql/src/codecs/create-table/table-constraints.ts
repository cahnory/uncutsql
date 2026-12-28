import { Effect } from "effect";

import { make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { decodeIndexMethod } from "../create-index.ts";
import { rejectAt } from "../expression/members.ts";
import { keyword } from "../lexical.ts";
import { sortOperatorRule } from "../query/order-limit.ts";
import {
  closeParen,
  columnList,
  comma,
  decodeAttributes,
  decodeDeferrability,
  decodeReferences,
  encodeAttributes,
  encodeDeferrability,
  encodeReferences,
  finish,
  markedColumnList,
  need,
  needWrapped,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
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
  ExcludeElement,
  ExcludeTableConstraint,
  ForeignKeyTableConstraint,
  NotNullTableConstraint,
  PrimaryKeyTableConstraint,
  TableConstraint,
  UniqueTableConstraint,
} from "./types.ts";

/** The PostgreSQL table constraint forms, each under the `_tag` it reads and writes. */
export interface PostgresqlTableConstraintMembers {
  readonly Check: Codec<CheckTableConstraint>;
  readonly Exclude: Codec<ExcludeTableConstraint>;
  readonly ForeignKey: Codec<ForeignKeyTableConstraint>;
  readonly NotNull: Codec<NotNullTableConstraint>;
  readonly PrimaryKey: Codec<PrimaryKeyTableConstraint>;
  readonly Unique: Codec<UniqueTableConstraint>;
}

/** The columns of a key with its `WITHOUT OVERLAPS` mark, as the list codec reads them. */
const keyList = (value: {
  readonly columns: readonly string[];
  readonly withoutOverlaps?: true;
}) => ({ columns: value.columns, marked: value.withoutOverlaps === true });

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
  exclude: keyword("EXCLUDE"),
  foreignKey: phrase("FOREIGN KEY"),
  include: keyword("INCLUDE"),
  notNull: phrase("NOT NULL"),
  primaryKey: phrase("PRIMARY KEY"),
  references: keyword("REFERENCES"),
  unique: keyword("UNIQUE"),
  using: keyword("USING"),
  where: keyword("WHERE"),
  with: keyword("WITH"),
};

/**
 * The start of `EXCLUDE`, an unreserved key word: it starts a constraint only before `(` or
 * `USING`; `exclude integer` stays a column.
 */
const excludeLead = make<void>({
  decode: (cursor) =>
    Effect.gen(function* () {
      const state = reader(cursor);
      if (
        (yield* take(state, words.exclude)) === undefined ||
        !((yield* peek(state, openParen)) || (yield* peek(state, words.using)))
      ) {
        return yield* Effect.fail(parseError(cursor, "EXCLUDE"));
      }
      return finish(state, undefined);
    }),
  encode: () => Effect.succeed("EXCLUDE"),
});

/**
 * Builds the PostgreSQL table constraint forms: CHECK reads the full expression, the others
 * column lists of the names. Forms are tried in record order.
 */
export const postgresqlTableConstraintMembers = ({
  checkExpression,
  indexPredicate,
  indexTerm,
  names,
}: ConstraintLexical): PostgresqlTableConstraintMembers => {
  const columns = columnList(names);
  const keyColumns = markedColumnList(names, "WITHOUT OVERLAPS");
  const periodColumns = markedColumnList(names, "PERIOD");
  const indexParameters = constraintIndexParameters(names);
  const operatorRule = sortOperatorRule(names);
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
    Exclude: member<ExcludeTableConstraint>(
      "EXCLUDE",
      excludeLead,
      (state) =>
        Effect.gen(function* () {
          const method =
            (yield* take(state, words.using)) === undefined
              ? undefined
              : yield* decodeIndexMethod(names, state);
          yield* need(state, openParen);
          const elements: ExcludeElement[] = [];
          do {
            const term = yield* need(state, indexTerm);
            yield* need(state, words.with);
            elements.push({ ...term, operator: yield* operatorRule.decode(state) });
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          const index = yield* readIndex(state);
          const where =
            (yield* take(state, words.where)) === undefined
              ? undefined
              : yield* decodeParenthesized(indexPredicate, state);
          return {
            _tag: "Exclude" as const,
            elements,
            ...index,
            ...(method === undefined ? {} : { method }),
            ...(where === undefined ? {} : { where }),
            ...(yield* decodeDeferrability(state, "EXCLUDE")),
          };
        }),
      (value: ExcludeTableConstraint) =>
        Effect.gen(function* () {
          const parts: string[] = [];
          for (const element of yield* nonEmpty(value.elements, "EXCLUDE element")) {
            parts.push(
              `${yield* indexTerm.encode(element)} WITH ${yield* operatorRule.encode(element.operator)}`,
            );
          }
          const method =
            value.method === undefined
              ? ""
              : ` USING ${yield* names.columnId.encode(value.method)}`;
          const where =
            value.where === undefined
              ? ""
              : ` WHERE (${yield* indexPredicate.encode(value.where)})`;
          return `EXCLUDE${method} (${parts.join(", ")})${yield* encodeIndex(value)}${where}${encodeDeferrability(value)}`;
        }),
    ),
    Unique: member(
      "UNIQUE",
      words.unique,
      (state) =>
        Effect.gen(function* () {
          const nulls = yield* decodeNulls(state);
          const keys = yield* needWrapped(state, keyColumns, "ConstraintColumns");
          const index = yield* readIndex(state);
          return {
            _tag: "Unique" as const,
            columns: keys.columns,
            ...(keys.marked ? { withoutOverlaps: true as const } : {}),
            ...(nulls === undefined ? {} : { nulls }),
            ...index,
            ...(yield* decodeDeferrability(state, "UNIQUE")),
          };
        }),
      (value: UniqueTableConstraint) =>
        Effect.gen(function* () {
          const nulls = value.nulls === undefined ? "" : ` NULLS ${value.nulls}`;
          return `UNIQUE${nulls} ${yield* keyColumns.encode(keyList(value))}${yield* encodeIndex(value)}${encodeDeferrability(value)}`;
        }),
    ),

    PrimaryKey: member(
      "PRIMARY KEY",
      words.primaryKey,
      (state) =>
        Effect.gen(function* () {
          const keys = yield* needWrapped(state, keyColumns, "ConstraintColumns");
          const index = yield* readIndex(state);
          return {
            _tag: "PrimaryKey" as const,
            columns: keys.columns,
            ...(keys.marked ? { withoutOverlaps: true as const } : {}),
            ...index,
            ...(yield* decodeDeferrability(state, "PRIMARY KEY")),
          };
        }),
      (value: PrimaryKeyTableConstraint) =>
        Effect.gen(function* () {
          const text = yield* keyColumns.encode(keyList(value));
          return `PRIMARY KEY ${text}${yield* encodeIndex(value)}${encodeDeferrability(value)}`;
        }),
    ),

    ForeignKey: member(
      "FOREIGN KEY",
      words.foreignKey,
      (state) =>
        Effect.gen(function* () {
          const keys = yield* needWrapped(state, periodColumns, "ConstraintColumns");
          yield* need(state, words.references);
          const start = state.cursor;
          const { columns: referenced, ...clause } = yield* decodeReferences(
            names,
            state,
            periodColumns,
          );
          if (referenced !== undefined && referenced.marked !== keys.marked) {
            return yield* rejectAt(start, "PERIOD in both column lists or in neither");
          }
          return {
            _tag: "ForeignKey" as const,
            columns: keys.columns,
            ...(keys.marked ? { period: true as const } : {}),
            ...clause,
            ...(referenced === undefined ? {} : { referencedColumns: referenced.columns }),
            ...(yield* decodeAttributes(state, "FOREIGN KEY", {
              deferrable: true,
              enforced: true,
              notValid: true,
            })),
          };
        }),
      (value: ForeignKeyTableConstraint) =>
        Effect.gen(function* () {
          const period = value.period === true;
          const keys = yield* periodColumns.encode({ columns: value.columns, marked: period });
          const referenced =
            value.referencedColumns === undefined
              ? ""
              : yield* periodColumns.encode({ columns: value.referencedColumns, marked: period });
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
  );
