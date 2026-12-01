import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeError } from "../expression/members.ts";
import type { MysqlNames } from "../lexical.ts";
import type { MysqlSyntax } from "../syntax.ts";
import { encodeTableName, finish, need, nonEmpty, outOfScope, reader, take } from "./clauses.ts";
import type { RejectedForm } from "./clauses.ts";
import type { CreateTable, TableElement, TableOption } from "./types.ts";

/** The codecs CREATE TABLE is built from. */
export interface CreateTableRules {
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
  readonly tableElement: Codec<TableElement>;
  readonly tableOption: Codec<TableOption>;
}

const asSelect = "CREATE TABLE … AS SELECT";

/**
 * `CREATE TABLE [IF NOT EXISTS] [db.]name ( element [, …] ) [option [[,] …]]`. The forms of ADR
 * 0009 Decision 4's Out lists are committed errors naming them.
 */
export const createTableRule = ({
  names,
  syntax,
  tableElement,
  tableOption,
}: CreateTableRules): Codec<CreateTable> => {
  const { closeParen, comma, decodeTableName, keyword, openParen, phrase, rejectAt, rejectForms } =
    syntax;
  const words = {
    create: keyword("CREATE"),
    ifNotExists: phrase("IF NOT EXISTS"),
    table: keyword("TABLE"),
  };
  /** Between CREATE and TABLE. */
  const rejectedPersistence: readonly RejectedForm[] = [
    outOfScope(keyword("TEMPORARY"), "TEMPORARY"),
  ];
  /** Between the name and the element list. */
  const rejectedHeads: readonly RejectedForm[] = [
    outOfScope(keyword("LIKE"), "CREATE TABLE … LIKE"),
    outOfScope(keyword("AS"), asSelect),
    outOfScope(keyword("SELECT"), asSelect),
    outOfScope(keyword("IGNORE"), asSelect),
    outOfScope(keyword("REPLACE"), asSelect),
  ];
  /** After the table options. */
  const rejectedTails: readonly RejectedForm[] = [
    outOfScope(phrase("PARTITION BY"), "PARTITION BY"),
    outOfScope(phrase("START TRANSACTION"), "START TRANSACTION"),
    ...rejectedHeads.slice(1),
  ];
  return located(
    "CreateTable",
    make<CreateTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TABLE"));
          }
          yield* rejectForms(state, rejectedPersistence);
          if ((yield* take(state, words.table)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TABLE"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const { database, name } = yield* decodeTableName(names, state);
          yield* rejectForms(state, rejectedHeads);
          yield* need(state, openParen);
          const elements: TableElement[] = [];
          do {
            elements.push(yield* need(state, tableElement));
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          const options: TableOption[] = [];
          let separated = false;
          while (true) {
            const option = yield* take(state, tableOption);
            if (option === undefined) {
              if (separated) {
                return yield* rejectAt(state.cursor, "table option");
              }
              break;
            }
            options.push(option.value);
            separated = (yield* take(state, comma)) !== undefined;
          }
          yield* rejectForms(state, rejectedTails);
          return finish(state, {
            _tag: "CreateTable" as const,
            ...(database === undefined ? {} : { database }),
            elements,
            ifNotExists,
            name,
            options,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.options)) {
            return yield* encodeError("CREATE TABLE needs an option list");
          }
          const target = yield* encodeTableName(
            names,
            value.database === undefined
              ? { name: value.name }
              : { database: value.database, name: value.name },
          );
          const elements: string[] = [];
          for (const item of yield* nonEmpty(value.elements, "table element")) {
            elements.push(`  ${yield* tableElement.encode(item)}`);
          }
          const options: string[] = [];
          for (const option of value.options) {
            options.push(` ${yield* tableOption.encode(option)}`);
          }
          const ifNotExists = value.ifNotExists === true ? "IF NOT EXISTS " : "";
          return `CREATE TABLE ${ifNotExists}${target} (\n${elements.join(",\n")}\n)${options.join("")}`;
        }),
    }),
  );
};
