import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import type { DatabaseOption } from "./create-database.ts";
import { finish, memberUnion, need, nonEmpty, peek, reader, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import type { CharacterSetOption, CollateOption } from "./create-table/types.ts";
import { encodeError } from "./expression/members.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";
import { notSupportedYet } from "./unsupported.ts";

/** `ALTER {DATABASE | SCHEMA} name option […]`: new default charset and collation. */
export interface AlterDatabase {
  readonly _tag: "AlterDatabase";
  readonly keyword: "DATABASE" | "SCHEMA";
  readonly name: string;
  /** At least one. */
  readonly options: readonly DatabaseOption[];
}

/** `DROP {DATABASE | SCHEMA} name`. */
export interface DropDatabase {
  readonly _tag: "DropDatabase";
  readonly keyword: "DATABASE" | "SCHEMA";
  readonly name: string;
}

/** The codecs ALTER DATABASE and DROP DATABASE are built from. */
export interface DatabaseChangeRules {
  readonly characterSet: Codec<CharacterSetOption>;
  readonly collate: Codec<CollateOption>;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/** A form that is refused, by the codec that detects it and its name in the message. */
type Unread = readonly [Codec<void>, string];

const refuseUnread = (
  syntax: MysqlSyntax,
  state: Reader,
  forms: readonly Unread[],
): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, what] of forms) {
      if (yield* peek(state, codec)) {
        const { next } = yield* syntax.trivia.decode(state.cursor);
        return yield* Effect.fail(notSupportedYet(next, what));
      }
    }
  });

/** Reads `<verb> {DATABASE | SCHEMA}`; anything else fails uncommitted. */
const head = (syntax: MysqlSyntax, verb: "ALTER" | "DROP") => {
  const first = syntax.keyword(verb);
  const database = syntax.keyword("DATABASE");
  const schema = syntax.keyword("SCHEMA");
  return (state: Reader): Effect.Effect<"DATABASE" | "SCHEMA", ParseError> =>
    Effect.gen(function* () {
      const start = state.cursor;
      if ((yield* take(state, first)) !== undefined) {
        if ((yield* take(state, database)) !== undefined) {
          return "DATABASE" as const;
        }
        if ((yield* take(state, schema)) !== undefined) {
          return "SCHEMA" as const;
        }
      }
      return yield* Effect.fail(parseError(start, `${verb} DATABASE`));
    });
};

const encodeHead = (
  names: MysqlNames,
  verb: "ALTER" | "DROP",
  value: AlterDatabase | DropDatabase,
) =>
  Effect.gen(function* () {
    if (value.keyword !== "DATABASE" && value.keyword !== "SCHEMA") {
      return yield* encodeError(`Unknown ${verb} DATABASE keyword ${String(value.keyword)}`);
    }
    return `${verb} ${value.keyword} ${yield* names.identifier.encode(value.name)}`;
  });

/** Builds `ALTER {DATABASE | SCHEMA} name {charset and collation options}`. */
export const alterDatabaseRule = ({
  characterSet,
  collate,
  names,
  syntax,
}: DatabaseChangeRules): Codec<AlterDatabase> => {
  const readHead = head(syntax, "ALTER");
  const option = memberUnion<DatabaseOption>(
    { CharacterSet: characterSet, Collate: collate } as unknown as Readonly<
      Record<string, Codec<never>>
    >,
    "database option",
  );
  // The server also takes these without a name, for the current database.
  const unnamed: readonly Unread[] = ["CHARACTER", "CHARSET", "COLLATE", "DEFAULT"].map(
    (word) => [syntax.keyword(word), "ALTER DATABASE without a database name"] as const,
  );
  const unread: readonly Unread[] = [
    [syntax.keyword("ENCRYPTION"), "ENCRYPTION"],
    [syntax.phrase("DEFAULT ENCRYPTION"), "ENCRYPTION"],
    [syntax.phrase("READ ONLY"), "READ ONLY"],
  ];
  return located(
    "AlterDatabase",
    make<AlterDatabase>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const keyword = yield* readHead(state);
          yield* refuseUnread(syntax, state, unnamed);
          const name = yield* need(state, names.identifier);
          yield* refuseUnread(syntax, state, unread);
          const options: DatabaseOption[] = [yield* need(state, option)];
          while (true) {
            yield* refuseUnread(syntax, state, unread);
            const found = yield* take(state, option);
            if (found === undefined) {
              break;
            }
            options.push(found.value);
          }
          return finish(state, { _tag: "AlterDatabase" as const, keyword, name, options });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const parts = [yield* encodeHead(names, "ALTER", value)];
          for (const item of yield* nonEmpty(value.options, "database option")) {
            parts.push(yield* option.encode(item));
          }
          return parts.join(" ");
        }),
    }),
  );
};

/** Builds `DROP {DATABASE | SCHEMA} name`. */
export const dropDatabaseRule = ({ names, syntax }: DatabaseChangeRules): Codec<DropDatabase> => {
  const readHead = head(syntax, "DROP");
  const unread: readonly Unread[] = [[syntax.phrase("IF EXISTS"), "DROP DATABASE IF EXISTS"]];
  return located(
    "DropDatabase",
    make<DropDatabase>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const keyword = yield* readHead(state);
          yield* refuseUnread(syntax, state, unread);
          const name = yield* need(state, names.identifier);
          return finish(state, { _tag: "DropDatabase" as const, keyword, name });
        }),
      encode: (value) => encodeHead(names, "DROP", value),
    }),
  );
};
