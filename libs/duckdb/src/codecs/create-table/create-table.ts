import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeError } from "../expression/members.ts";
import { keyword } from "../lexical.ts";
import type { DuckdbNames } from "../lexical.ts";
import {
  anyOf,
  ddlMessages,
  finish,
  need,
  nonEmpty,
  peek,
  phrase,
  reader,
  take,
} from "./clauses.ts";
import type { DdlSyntax, RejectedForm } from "./clauses.ts";
import type { CreateTable, TableElement } from "./types.ts";

/** The codecs CREATE TABLE is built from. */
export interface CreateTableRules {
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
  readonly tableElement: Codec<TableElement>;
}

/**
 * `CREATE TABLE [IF NOT EXISTS] [schema.]name ( element [, …] )`. `OR REPLACE`, `TEMP`,
 * `TEMPORARY`, `… AS query`, three-part names and a trailing comma are committed errors naming
 * them.
 */
export const createTableRule = ({
  names,
  syntax,
  tableElement,
}: CreateTableRules): Codec<CreateTable> => {
  const {
    closeParen,
    comma,
    decodeQualifiedName,
    encodeQualifiedName,
    openParen,
    rejectAt,
    rejectForms,
  } = syntax;
  const words = {
    create: keyword("CREATE"),
    ifNotExists: phrase("IF NOT EXISTS"),
    table: keyword("TABLE"),
  };
  /** Between CREATE and TABLE. */
  const rejectedModifiers: readonly RejectedForm[] = [
    [phrase("OR REPLACE"), ddlMessages.orReplace],
    [anyOf(keyword("TEMP"), keyword("TEMPORARY")), ddlMessages.temporary],
  ];
  /** Between the name and the element list. */
  const rejectedHeads: readonly RejectedForm[] = [[keyword("AS"), ddlMessages.createTableAs]];
  return located(
    "CreateTable",
    make<CreateTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TABLE"));
          }
          yield* rejectForms(state, rejectedModifiers);
          if ((yield* take(state, words.table)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TABLE"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const { name, schema } = yield* decodeQualifiedName(names, state);
          yield* rejectForms(state, rejectedHeads);
          yield* need(state, openParen);
          const elements: TableElement[] = [];
          while (true) {
            elements.push(yield* need(state, tableElement));
            if ((yield* take(state, comma)) === undefined) {
              break;
            }
            if (yield* peek(state, closeParen)) {
              return yield* rejectAt(state.cursor, ddlMessages.trailingComma);
            }
          }
          yield* need(state, closeParen);
          return finish(state, {
            _tag: "CreateTable" as const,
            elements,
            ifNotExists,
            name,
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null) {
            return yield* encodeError("CREATE TABLE needs an object");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          const elements: string[] = [];
          for (const item of yield* nonEmpty<TableElement>(value.elements, "table element")) {
            elements.push(`  ${yield* tableElement.encode(item)}`);
          }
          const ifNotExists = value.ifNotExists === true ? "IF NOT EXISTS " : "";
          return `CREATE TABLE ${ifNotExists}${target} (\n${elements.join(",\n")}\n)`;
        }),
    }),
  );
};
