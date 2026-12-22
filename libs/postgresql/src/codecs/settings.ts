// `SET …` and `RESET …` of a setting, as PostgreSQL's `SetResetClause` and `generic_set`: read by
// `ALTER ROLE`, `ALTER DATABASE` and `ALTER SYSTEM`.
import { Effect } from "effect";

import { encodeError } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";

import { commonOptionCodecs } from "./create-function.ts";
import type { CommonFunctionOption, SetDefaultOption } from "./create-function.ts";
import { peek, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The `SET` of a setting, as the function `SET` reads and writes it. */
export type RoleSet =
  | Extract<CommonFunctionOption, { readonly _tag: "Set" | "SetFromCurrent" }>
  | SetDefaultOption;

/** `SET …`, `RESET name` or `RESET ALL`. */
export type RoleSetting =
  | RoleSet
  | { readonly _tag: "Reset"; readonly name: string }
  | { readonly _tag: "ResetAll" };

const words = { all: keyword("ALL"), reset: keyword("RESET"), set: keyword("SET") };

/** The reader and writer of a setting clause. */
export const settingCodecs = (names: PostgresNames) => {
  const common = commonOptionCodecs(names);

  /** `undefined` when neither `SET` nor `RESET` starts here. */
  const readSetting = (state: Reader): Effect.Effect<RoleSetting | undefined, ParseError> =>
    Effect.gen(function* () {
      if (yield* peek(state, words.set)) {
        const option = yield* common.decode(state, true);
        return option as RoleSet;
      }
      if ((yield* take(state, words.reset)) !== undefined) {
        if ((yield* take(state, words.all)) !== undefined) {
          return { _tag: "ResetAll" as const };
        }
        return { _tag: "Reset" as const, name: yield* common.decodeSettingName(state) };
      }
      return undefined;
    });

  const encodeSetting = (setting: RoleSetting): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (setting._tag) {
        case "Reset":
          return `RESET ${yield* common.encodeSettingName(setting.name)}`;
        case "ResetAll":
          return "RESET ALL";
        case "Set":
        case "SetDefault":
        case "SetFromCurrent":
          return (yield* common.encode(setting)) ?? (yield* encodeError("Unknown setting"));
        default:
          return yield* encodeError("Unknown setting");
      }
    });

  return { encodeSetting, readSetting };
};
