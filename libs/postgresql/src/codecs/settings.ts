// `SET …` and `RESET …` of a setting, as PostgreSQL's `SetResetClause` and `generic_set`: read by
// `ALTER ROLE`, `ALTER DATABASE`, `ALTER SYSTEM` and the session's `SET`, `RESET` and `SHOW`.
import { Effect } from "effect";

import { encodeError } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";

import { commonOptionCodecs } from "./create-function.ts";
import type { CommonFunctionOption, SetDefaultOption } from "./create-function.ts";
import { peek, phrase, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { keyword, operator, punctuation } from "./lexical.ts";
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

/** What follows the name of a parameter in a generic `SET`. */
const assignments = [keyword("TO"), operator("="), punctuation("."), phrase("FROM CURRENT")];

/** Whether a generic `SET` of the parameter named by the word just read goes on here. */
export const assigns = (state: Reader) =>
  Effect.gen(function* () {
    for (const codec of assignments) {
      if (yield* peek(state, codec)) {
        return true;
      }
    }
    return false;
  });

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

  /** `name {TO | =} value [, …] | DEFAULT` or `name FROM CURRENT`, after `SET`. */
  const decodeSet = (state: Reader) => common.decodeSet(state, true);

  return {
    decodeName: common.decodeSettingName,
    decodeSet,
    decodeValue: common.decodeSettingValue,
    encodeName: common.encodeSettingName,
    encodeSetting,
    readSetting,
  };
};
