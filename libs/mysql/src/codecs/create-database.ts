import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, memberUnion, need, outOfScope, reader, take } from "./create-table/clauses.ts";
import type { RejectedForm } from "./create-table/clauses.ts";
import type { CharacterSetOption, CollateOption } from "./create-table/types.ts";
import { encodeError } from "./expression/members.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";

/** A CREATE DATABASE option: the charset or collation table options. */
export type DatabaseOption = CharacterSetOption | CollateOption;

/**
 * `CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] name [option …]`. The AST keeps the spelling; the
 * model does not distinguish them. Diagnostics about system databases belong to the model.
 */
export interface CreateDatabase {
  readonly _tag: "CreateDatabase";
  readonly ifNotExists: boolean;
  readonly keyword: "DATABASE" | "SCHEMA";
  readonly name: string;
  readonly options: readonly DatabaseOption[];
}

/** The codecs CREATE DATABASE is built from. */
export interface CreateDatabaseRules {
  readonly characterSet: Codec<CharacterSetOption>;
  readonly collate: Codec<CollateOption>;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/** Builds `CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] name [charset and collation options]`. */
export const createDatabaseRule = ({
  characterSet,
  collate,
  names,
  syntax: { keyword, phrase, rejectForms },
}: CreateDatabaseRules): Codec<CreateDatabase> => {
  const words = {
    create: keyword("CREATE"),
    database: keyword("DATABASE"),
    ifNotExists: phrase("IF NOT EXISTS"),
    schema: keyword("SCHEMA"),
  };
  const rejectedOptions: readonly RejectedForm[] = [
    outOfScope(keyword("ENCRYPTION"), "ENCRYPTION"),
    outOfScope(phrase("DEFAULT ENCRYPTION"), "ENCRYPTION"),
    outOfScope(phrase("READ ONLY"), "READ ONLY"),
  ];
  const option = memberUnion<DatabaseOption>(
    { CharacterSet: characterSet, Collate: collate } as unknown as Readonly<
      Record<string, Codec<never>>
    >,
    "database option",
  );
  return located(
    "CreateDatabase",
    make<CreateDatabase>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE DATABASE"));
          }
          const spelling =
            (yield* take(state, words.database)) !== undefined
              ? ("DATABASE" as const)
              : (yield* take(state, words.schema)) !== undefined
                ? ("SCHEMA" as const)
                : undefined;
          if (spelling === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE DATABASE"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const name = yield* need(state, names.identifier);
          const options: DatabaseOption[] = [];
          while (true) {
            yield* rejectForms(state, rejectedOptions);
            const found = yield* take(state, option);
            if (found === undefined) {
              break;
            }
            options.push(found.value);
          }
          return finish(state, {
            _tag: "CreateDatabase" as const,
            ifNotExists,
            keyword: spelling,
            name,
            options,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.keyword !== "DATABASE" && value.keyword !== "SCHEMA") {
            return yield* encodeError(`Unknown CREATE DATABASE keyword ${String(value.keyword)}`);
          }
          if (!Array.isArray(value.options)) {
            return yield* encodeError("CREATE DATABASE needs an option list");
          }
          const parts = [
            `CREATE ${value.keyword}${value.ifNotExists === true ? " IF NOT EXISTS" : ""}`,
            yield* names.identifier.encode(value.name),
          ];
          for (const item of value.options) {
            parts.push(yield* option.encode(item));
          }
          return parts.join(" ");
        }),
    }),
  );
};
