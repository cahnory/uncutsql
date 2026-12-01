import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { ddlMessages, finish, need, phrase, reader, take } from "./create-table/clauses.ts";
import type { DdlSyntax, RejectedForm } from "./create-table/clauses.ts";
import { encodeError } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { DuckdbNames } from "./lexical.ts";

/**
 * `CREATE SCHEMA [IF NOT EXISTS] name`. Diagnostics about predefined schemas (`main`, `temp`,
 * …) belong to the model.
 */
export interface CreateSchema {
  readonly _tag: "CreateSchema";
  readonly ifNotExists: boolean;
  readonly name: string;
}

/** The codecs CREATE SCHEMA is built from. */
export interface CreateSchemaRules {
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
}

/**
 * Builds `CREATE SCHEMA [IF NOT EXISTS] name`. `OR REPLACE`, a qualified name and
 * `AUTHORIZATION` are committed errors naming them.
 */
export const createSchemaRule = ({ names, syntax }: CreateSchemaRules): Codec<CreateSchema> => {
  const { dot, rejectForms } = syntax;
  const words = {
    create: keyword("CREATE"),
    ifNotExists: phrase("IF NOT EXISTS"),
    schema: keyword("SCHEMA"),
  };
  const rejectedModifiers: readonly RejectedForm[] = [
    [phrase("OR REPLACE"), ddlMessages.orReplace],
  ];
  const rejectedTails: readonly RejectedForm[] = [
    [dot, ddlMessages.qualifiedName],
    [keyword("AUTHORIZATION"), ddlMessages.authorization],
  ];
  return located(
    "CreateSchema",
    make<CreateSchema>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE SCHEMA"));
          }
          yield* rejectForms(state, rejectedModifiers);
          if ((yield* take(state, words.schema)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE SCHEMA"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          yield* rejectForms(state, rejectedTails);
          return finish(state, { _tag: "CreateSchema" as const, ifNotExists, name });
        }),
      encode: (value) =>
        typeof value === "object" && value !== null
          ? Effect.map(
              names.columnId.encode(value.name),
              (name) =>
                `CREATE SCHEMA ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${name}`,
            )
          : encodeError("CREATE SCHEMA needs an object"),
    }),
  );
};
