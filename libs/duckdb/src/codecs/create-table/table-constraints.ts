import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../lexical.ts";
import { finish, member, memberUnion, need, phrase, reader, take } from "./clauses.ts";
import type { DdlSyntax, RejectedForm } from "./clauses.ts";
import {
  decodeParenthesized,
  encodeParenthesized,
  rejectedConstraintName,
  rejectedDeferrable,
  rejectedReferentialActions,
} from "./column-attributes.ts";
import type { ElementLexical } from "./column-attributes.ts";
import type {
  CheckConstraint,
  ColumnDefinition,
  ForeignKeyConstraint,
  PrimaryKeyConstraint,
  TableConstraint,
  TableElement,
  UniqueConstraint,
} from "./types.ts";

/** The DuckDB table constraint forms, each under the `_tag` it reads and writes. */
export interface DuckdbTableConstraintMembers {
  readonly Check: Codec<CheckConstraint>;
  readonly ForeignKey: Codec<ForeignKeyConstraint>;
  readonly PrimaryKey: Codec<PrimaryKeyConstraint>;
  readonly Unique: Codec<UniqueConstraint>;
}

/** Builds the DuckDB table constraint forms. Forms are tried in record order. */
export const duckdbTableConstraintMembers = ({
  expression,
  names,
  syntax,
}: ElementLexical): DuckdbTableConstraintMembers => {
  const { decodeQualifiedName, encodeQualifiedName } = syntax;
  const columns = syntax.nameList(names);
  const words = {
    check: keyword("CHECK"),
    foreignKey: phrase("FOREIGN KEY"),
    primaryKey: phrase("PRIMARY KEY"),
    references: keyword("REFERENCES"),
    unique: keyword("UNIQUE"),
  };
  const key = <Tag extends "PrimaryKey" | "Unique">(
    tag: Tag,
    text: string,
    leading: Codec<void>,
  ): Codec<{ readonly _tag: Tag; readonly columns: readonly string[] }> =>
    member(
      text,
      leading,
      (state) => Effect.map(need(state, columns), (list) => ({ _tag: tag, columns: list })),
      (value) => Effect.map(columns.encode(value.columns), (list) => `${text} ${list}`),
    );
  return {
    Check: member(
      "CHECK",
      words.check,
      (state) =>
        Effect.map(decodeParenthesized(syntax, expression, state), (value) => ({
          _tag: "Check" as const,
          expression: value,
        })),
      (value: CheckConstraint) =>
        Effect.map(encodeParenthesized(expression, value.expression), (text) => `CHECK ${text}`),
    ),
    ForeignKey: member(
      "FOREIGN KEY",
      words.foreignKey,
      (state) =>
        Effect.gen(function* () {
          const local = yield* need(state, columns);
          yield* need(state, words.references);
          const { name, schema } = yield* decodeQualifiedName(names, state);
          const referenced = yield* take(state, columns);
          return {
            _tag: "ForeignKey" as const,
            columns: local,
            ...(referenced === undefined ? {} : { referencedColumns: referenced.value }),
            ...(schema === undefined ? {} : { schema }),
            table: name,
          };
        }),
      (value: ForeignKeyConstraint) =>
        Effect.gen(function* () {
          const local = yield* columns.encode(value.columns);
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          const referenced =
            value.referencedColumns === undefined
              ? ""
              : ` ${yield* columns.encode(value.referencedColumns)}`;
          return `FOREIGN KEY ${local} REFERENCES ${target}${referenced}`;
        }),
    ),
    PrimaryKey: key("PrimaryKey", "PRIMARY KEY", words.primaryKey),
    Unique: key("Unique", "UNIQUE", words.unique),
  };
};

/**
 * Builds the table element codec: a table constraint from the member record, tried in record
 * order, or else a column definition. `CONSTRAINT name` before an element, and referential
 * actions and deferral after a constraint, are committed errors.
 */
export const tableElementRule = (
  members: DuckdbTableConstraintMembers,
  columnDefinition: Codec<ColumnDefinition>,
  syntax: DdlSyntax,
): Codec<TableElement> => {
  const { rejectForms, tokenStart } = syntax;
  const leading: readonly RejectedForm[] = [rejectedConstraintName()];
  const trailing: readonly RejectedForm[] = [
    ...rejectedReferentialActions(),
    ...rejectedDeferrable(),
  ];
  const constraint = memberUnion<TableConstraint>(
    members as unknown as Readonly<Record<string, Codec<never>>>,
    "table constraint",
  );
  return located(
    "TableElement",
    make<TableElement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* rejectForms(state, leading);
          state.cursor = yield* tokenStart(state.cursor);
          const found = yield* take(state, constraint);
          if (found !== undefined) {
            yield* rejectForms(state, trailing);
            return finish(state, found.value);
          }
          const column = yield* take(state, columnDefinition);
          return column === undefined
            ? yield* Effect.fail(parseError(cursor, "column definition or table constraint"))
            : finish(state, column.value);
        }),
      encode: (value) =>
        value?._tag === "ColumnDefinition"
          ? columnDefinition.encode(value)
          : constraint.encode(value as TableConstraint),
    }),
  );
};
