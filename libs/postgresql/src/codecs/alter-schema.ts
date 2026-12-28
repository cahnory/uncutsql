// `ALTER SCHEMA … RENAME TO` and `ALTER SCHEMA … OWNER TO` (ADR 0061 Decision 6.2).
import { Effect } from "effect";

import { make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import { finish, need, phrase, reader, tagged, take } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `ALTER SCHEMA name RENAME TO new_name`. */
export interface AlterSchemaRename {
  readonly _tag: "AlterSchemaRename";
  readonly name: string;
  readonly target: string;
}

/** `ALTER SCHEMA name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterSchemaOwner {
  readonly _tag: "AlterSchemaOwner";
  readonly name: string;
  readonly role: string;
}

/** The `ALTER SCHEMA` statements. */
export type AlterSchema = AlterSchemaOwner | AlterSchemaRename;

const words = {
  alter: keyword("ALTER"),
  ownerTo: phrase("OWNER TO"),
  renameTo: phrase("RENAME TO"),
  schema: keyword("SCHEMA"),
};

/** Builds `ALTER SCHEMA`. */
export const alterSchemaRule = (names: PostgresNames): Codec<AlterSchema> =>
  tagged(
    make<AlterSchema>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.schema)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER SCHEMA"));
          }
          const name = yield* need(state, names.columnId);
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const target = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterSchemaRename" as const, name, target });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterSchemaOwner" as const, name, role });
          }
          return yield* rejectAt(state.cursor, "RENAME TO or OWNER TO");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER SCHEMA ${yield* names.columnId.encode(value.name)}`;
          return value._tag === "AlterSchemaRename"
            ? `${head} RENAME TO ${yield* names.columnId.encode(value.target)}`
            : `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
        }),
    }),
  );
