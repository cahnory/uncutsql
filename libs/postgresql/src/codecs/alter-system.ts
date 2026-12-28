// `ALTER SYSTEM SET | RESET` (ADR 0074 Decision 9.1), as PostgreSQL 18's `AlterSystemStmt`: a
// `generic_set` or `generic_reset`, so no `FROM CURRENT` and none of the special spellings.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, need, reader, tagged, take } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { settingCodecs } from "./settings.ts";
import type { RoleSetting } from "./settings.ts";

export interface AlterSystem {
  readonly _tag: "AlterSystem";
  readonly setting: Exclude<RoleSetting, { readonly _tag: "SetFromCurrent" }>;
}

const words = { alter: keyword("ALTER"), system: keyword("SYSTEM") };

/** Builds `ALTER SYSTEM`. */
export const alterSystemRule = (names: PostgresNames): Codec<AlterSystem> => {
  const { encodeSetting, readSetting } = settingCodecs(names);
  return tagged(
    make<AlterSystem>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alter)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER"));
          }
          yield* need(state, words.system);
          const start = state.cursor;
          const setting = yield* readSetting(state);
          if (setting === undefined) {
            return yield* rejectAt(state.cursor, "SET or RESET");
          }
          if (setting._tag === "SetFromCurrent") {
            return yield* rejectAt(start, "SET name TO or =, not FROM CURRENT");
          }
          return finish(state, { _tag: "AlterSystem" as const, setting });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if ((value.setting as RoleSetting)._tag === "SetFromCurrent") {
            return yield* encodeError("ALTER SYSTEM has no FROM CURRENT");
          }
          return `ALTER SYSTEM ${yield* encodeSetting(value.setting)}`;
        }),
    }),
  );
};
