import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, need, phrase, reader, rejectForms, take } from "./create-table/clauses.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/**
 * `CREATE SCHEMA [IF NOT EXISTS] name`. The diagnostics about `public`, `pg_` names and
 * `information_schema` belong to the model, not to the parser.
 */
export interface CreateSchema {
  readonly _tag: "CreateSchema";
  readonly ifNotExists: boolean;
  readonly name: string;
}

const words = {
  create: keyword("CREATE"),
  ifNotExists: phrase("IF NOT EXISTS"),
  schema: keyword("SCHEMA"),
};

const authorization: readonly (readonly [Codec<void>, string])[] = [
  [keyword("AUTHORIZATION"), "AUTHORIZATION"],
];

/** Schema elements: the statements PostgreSQL accepts after the schema name. */
const schemaElements: readonly (readonly [Codec<void>, string])[] = [
  [keyword("CREATE"), "a schema element"],
  [keyword("GRANT"), "a schema element"],
  ...authorization,
];

/** Builds `CREATE SCHEMA [IF NOT EXISTS] name`; AUTHORIZATION and schema elements are rejected. */
export const createSchemaRule = (names: PostgresNames): Codec<CreateSchema> =>
  located(
    "CreateSchema",
    make<CreateSchema>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.schema)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE SCHEMA"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          yield* rejectForms(state, authorization);
          const name = yield* need(state, names.columnId);
          yield* rejectForms(state, schemaElements);
          return finish(state, { _tag: "CreateSchema" as const, ifNotExists, name });
        }),
      encode: (value) =>
        Effect.map(
          names.columnId.encode(value.name),
          (name) => `CREATE SCHEMA ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${name}`,
        ),
    }),
  );
