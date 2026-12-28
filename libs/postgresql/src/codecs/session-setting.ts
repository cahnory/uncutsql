// `SET`, `RESET` and `SHOW` of settings and of the role (ADR 0075 Decision 5.1, ADR 0074 Decision
// 12), as PostgreSQL 18's `VariableSetStmt`, `VariableResetStmt` and `VariableShowStmt`. Spellings
// of one parameter give one node (planner decisions S1 and S2 of PGS-03). The transaction forms of
// `SET` are in `transaction.ts`.
import { Effect } from "effect";

import { encodeError, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import type { FunctionSettingValue } from "./create-function.ts";
import {
  flag,
  isFlag,
  need,
  needString,
  peek,
  phrase,
  statementCodec,
  take,
  takeWordOrString,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, numberValue, punctuation, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { assigns, settingCodecs } from "./settings.ts";

/** How long a role switch lasts, as written; without it, as `SESSION`. */
export type RoleSwitchScope = "LOCAL" | "SESSION";

/** `SET [SESSION | LOCAL] ROLE { name | 'name' | NONE }`, or the same through the parameter `role`. */
export interface SetRole {
  readonly _tag: "SetRole";
  /** Absent for `NONE`, which PostgreSQL also reads from `none` as a name or a string. */
  readonly role?: string;
  readonly scope?: RoleSwitchScope;
}

/**
 * `SET [SESSION | LOCAL] SESSION AUTHORIZATION { name | 'name' | DEFAULT }`, or the same through
 * the parameter `session_authorization`.
 */
export interface SetSessionAuthorization {
  readonly _tag: "SetSessionAuthorization";
  /** Absent for `DEFAULT`. */
  readonly role?: string;
  readonly scope?: RoleSwitchScope;
}

/** `RESET ROLE`. */
export interface ResetRole {
  readonly _tag: "ResetRole";
}

/** `RESET SESSION AUTHORIZATION`. */
export interface ResetSessionAuthorization {
  readonly _tag: "ResetSessionAuthorization";
}

/** `INTERVAL 'text' [HOUR [TO MINUTE] | MINUTE]` or `INTERVAL(p) 'text'` of `SET TIME ZONE`. */
export interface TimeZoneInterval {
  readonly fields?: "HOUR" | "HOUR TO MINUTE" | "MINUTE";
  readonly kind: "interval";
  /** Never with `fields`. */
  readonly precision?: number;
  readonly value: string;
}

/** What a `SET` gives a parameter: at least one value, a keyword form, or a time zone interval. */
export type SettingValue =
  | readonly FunctionSettingValue[]
  | "DEFAULT"
  | "FROM CURRENT"
  | TimeZoneInterval;

/** `SET [SESSION | LOCAL] name …`; `SESSION` is dropped. */
export interface SetSetting {
  readonly _tag: "SetSetting";
  readonly local?: true;
  /** Folded unless quoted; `TimeZone` in every case it is written. */
  readonly name: string;
  readonly value: SettingValue;
}

/** `RESET name`. */
export interface ResetSetting {
  readonly _tag: "ResetSetting";
  readonly name: string;
}

/** `RESET ALL`. */
export interface ResetAllSettings {
  readonly _tag: "ResetAllSettings";
}

/** `SHOW name`. */
export interface ShowSetting {
  readonly _tag: "ShowSetting";
  readonly name: string;
}

/** `SHOW ALL`. */
export interface ShowAllSettings {
  readonly _tag: "ShowAllSettings";
}

export type SetRoleStatement = SetRole | SetSessionAuthorization;
export type ResetRoleStatement = ResetRole | ResetSessionAuthorization;
export type SetSettingStatement = SetRoleStatement | SetSetting;
export type ResetSettingStatement = ResetAllSettings | ResetRoleStatement | ResetSetting;
export type ShowSettingStatement = ShowAllSettings | ShowSetting;

const words = {
  all: keyword("ALL"),
  default: keyword("DEFAULT"),
  interval: keyword("INTERVAL"),
  local: keyword("LOCAL"),
  names: keyword("NAMES"),
  none: keyword("NONE"),
  reset: keyword("RESET"),
  role: keyword("ROLE"),
  schema: keyword("SCHEMA"),
  session: keyword("SESSION"),
  sessionAuthorization: phrase("SESSION AUTHORIZATION"),
  set: keyword("SET"),
  show: keyword("SHOW"),
  timeZone: phrase("TIME ZONE"),
  transactionIsolation: phrase("TRANSACTION ISOLATION LEVEL"),
  xmlOption: phrase("XML OPTION"),
};
const open = punctuation("(");
const close = punctuation(")");

const intervalFields = [
  ["YEAR", keyword("YEAR")],
  ["MONTH", keyword("MONTH")],
  ["DAY", keyword("DAY")],
  ["HOUR", keyword("HOUR")],
  ["MINUTE", keyword("MINUTE")],
  ["SECOND", keyword("SECOND")],
] as const;
const intervalTo = keyword("TO");

/** The parameter a name stands for, where PostgreSQL's grammar or the role switches need one. */
const parameterName = (name: string): string => {
  const lower = name.toLowerCase();
  return lower === "timezone"
    ? "TimeZone"
    : lower === "role" || lower === "session_authorization"
      ? lower
      : name;
};

const isRoleParameter = (name: string) => name === "role" || name === "session_authorization";

/** Takes `codec`'s word, unless it is here the name of the parameter being assigned. */
const takeWord = (state: Reader, codec: Codec<void>) =>
  Effect.gen(function* () {
    const start = state.cursor;
    const read = state.nodes.length;
    if ((yield* take(state, codec)) === undefined) {
      return false;
    }
    if (yield* assigns(state)) {
      state.cursor = start;
      state.nodes.length = read;
      return false;
    }
    return true;
  });

/** A role as `SET ROLE` writes it, which may not be empty. */
const readRoleName = (names: PostgresNames, state: Reader, expected: string) =>
  Effect.gen(function* () {
    const found = yield* takeWordOrString(names, state);
    return found === undefined || found.value === ""
      ? yield* rejectAt(state.cursor, expected)
      : found.value;
  });

/** `SET ROLE x`: `none`, written in any way, is `NONE`. */
const setRole = (role: string | undefined, scope: RoleSwitchScope | undefined): SetRole => ({
  _tag: "SetRole",
  ...(scope === undefined ? {} : { scope }),
  ...(role === undefined || role === "none" ? {} : { role }),
});

const setSessionAuthorization = (
  role: string | undefined,
  scope: RoleSwitchScope | undefined,
): SetSessionAuthorization => ({
  _tag: "SetSessionAuthorization",
  ...(scope === undefined ? {} : { scope }),
  ...(role === undefined ? {} : { role }),
});

const unknownTag = (value: unknown) =>
  encodeError(`Unknown setting statement ${String((value as { _tag?: unknown })._tag)}`);

/** Builds `SET` of a parameter, of the role and of the session user. */
export const setSettingRule = (names: PostgresNames): Codec<SetSettingStatement> => {
  const settings = settingCodecs(names);

  /** The `opt_interval` of a time zone, after its string. */
  const readIntervalFields = (state: Reader) =>
    Effect.gen(function* () {
      const start = state.cursor;
      const takeField = Effect.gen(function* () {
        for (const [field, codec] of intervalFields) {
          if ((yield* take(state, codec)) !== undefined) {
            return field;
          }
        }
        return undefined;
      });
      const first = yield* takeField;
      if (first === undefined) {
        return undefined;
      }
      const last = (yield* take(state, intervalTo)) === undefined ? undefined : yield* takeField;
      const fields = last === undefined ? first : `${first} TO ${last}`;
      return fields === "HOUR" || fields === "HOUR TO MINUTE" || fields === "MINUTE"
        ? (fields as NonNullable<TimeZoneInterval["fields"]>)
        : yield* rejectAt(
            start,
            "HOUR or HOUR TO MINUTE (time zone interval must be HOUR or HOUR TO MINUTE)",
          );
    });

  /** PostgreSQL's `zone_value`. */
  const readZone = (state: Reader): Effect.Effect<SettingValue, ParseError> =>
    Effect.gen(function* () {
      if (
        (yield* take(state, words.local)) !== undefined ||
        (yield* take(state, words.default)) !== undefined
      ) {
        return "DEFAULT" as const;
      }
      if ((yield* take(state, words.interval)) !== undefined) {
        if ((yield* take(state, open)) !== undefined) {
          const at = state.cursor;
          const precision = yield* need(state, numberValue);
          if (!/^\d+$/.test(precision) || Number(precision) > 2147483647) {
            return yield* rejectAt(at, "an integer precision");
          }
          yield* need(state, close);
          const value = yield* needString(state);
          return { kind: "interval" as const, precision: Number(precision), value };
        }
        const value = yield* needString(state);
        const fields = yield* readIntervalFields(state);
        return { kind: "interval" as const, value, ...(fields === undefined ? {} : { fields }) };
      }
      const word = yield* take(state, names.identifier);
      if (word !== undefined) {
        return [{ kind: "identifier" as const, value: word.value }];
      }
      const start = state.cursor;
      const value = yield* settings.decodeValue(state);
      // Another key word is not a zone.
      return value.kind === "identifier"
        ? yield* rejectAt(start, "a time zone, LOCAL or DEFAULT")
        : [value];
    });

  return statementCodec<SetSettingStatement>(
    (state, cursor) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.set)) === undefined) {
          return yield* Effect.fail(parseError(cursor, "SET"));
        }
        // `SESSION` is the scope unless it starts `SESSION AUTHORIZATION`.
        const scope = (yield* takeWord(state, words.local))
          ? ("LOCAL" as const)
          : !(yield* peek(state, words.sessionAuthorization)) &&
              (yield* takeWord(state, words.session))
            ? ("SESSION" as const)
            : undefined;
        const set = (name: string, value: SettingValue): SetSetting => ({
          _tag: "SetSetting",
          ...flag("local", scope === "LOCAL"),
          name,
          value,
        });
        if ((yield* take(state, words.sessionAuthorization)) !== undefined) {
          return setSessionAuthorization(
            (yield* take(state, words.default)) === undefined
              ? yield* readRoleName(names, state, "a role name or DEFAULT")
              : undefined,
            scope,
          );
        }
        if (yield* takeWord(state, words.role)) {
          return setRole(yield* readRoleName(names, state, "a role name or NONE"), scope);
        }
        if ((yield* take(state, words.timeZone)) !== undefined) {
          return set("TimeZone", yield* readZone(state));
        }
        if (yield* takeWord(state, words.schema)) {
          return set("search_path", [{ kind: "string", value: yield* needString(state) }]);
        }
        if (yield* takeWord(state, words.names)) {
          const encoding = yield* take(state, stringValue);
          if (encoding !== undefined) {
            return set("client_encoding", [{ kind: "string", value: encoding.value }]);
          }
          yield* take(state, words.default);
          return set("client_encoding", "DEFAULT");
        }
        if ((yield* take(state, words.xmlOption)) !== undefined) {
          for (const value of ["document", "content"] as const) {
            if ((yield* take(state, keyword(value))) !== undefined) {
              return set("xmloption", [{ kind: "identifier", value }]);
            }
          }
          return yield* rejectAt(state.cursor, "DOCUMENT or CONTENT");
        }
        const option = yield* settings.decodeSet(state);
        const name = parameterName(option.name);
        const value =
          option._tag === "Set"
            ? option.values
            : option._tag === "SetDefault"
              ? "DEFAULT"
              : "FROM CURRENT";
        if (!isRoleParameter(name) || value === "FROM CURRENT") {
          return set(name, value);
        }
        if (value !== "DEFAULT" && value.length !== 1) {
          return yield* rejectAt(state.cursor, `one value (SET ${name} takes only one argument)`);
        }
        const role = value === "DEFAULT" ? undefined : value[0]!.value;
        if (role === "") {
          return yield* rejectAt(state.cursor, "a role name");
        }
        return name === "role" ? setRole(role, scope) : setSessionAuthorization(role, scope);
      }),
    (value) =>
      Effect.gen(function* () {
        if (value._tag === "SetSetting") {
          if (!isFlag(value.local)) {
            return yield* encodeError("local is true or absent");
          }
          const set = value.local === true ? "SET LOCAL" : "SET";
          const written = value.value;
          if (typeof written === "object" && "kind" in written) {
            const { fields, precision } = written;
            if (
              value.name !== "TimeZone" ||
              (fields !== undefined && precision !== undefined) ||
              (fields !== undefined && !["HOUR", "HOUR TO MINUTE", "MINUTE"].includes(fields)) ||
              (precision !== undefined && !(Number.isInteger(precision) && precision >= 0))
            ) {
              return yield* encodeError("Invalid time zone interval");
            }
            const string = yield* stringValue.encode(written.value);
            const interval = precision === undefined ? "INTERVAL" : `INTERVAL(${precision})`;
            return `${set} TIME ZONE ${interval} ${string}${fields === undefined ? "" : ` ${fields}`}`;
          }
          if (
            parameterName(value.name) !== value.name ||
            (isRoleParameter(value.name) && written !== "FROM CURRENT")
          ) {
            return yield* encodeError(`SetSetting cannot set ${value.name}`);
          }
          const { name } = value;
          const encoded = yield* settings.encodeSetting(
            written === "DEFAULT"
              ? { _tag: "SetDefault", name, operator: "TO" }
              : written === "FROM CURRENT"
                ? { _tag: "SetFromCurrent", name }
                : { _tag: "Set", name, operator: "TO", values: written },
          );
          return `${set}${encoded.slice("SET".length)}`;
        }
        if (value._tag !== "SetRole" && value._tag !== "SetSessionAuthorization") {
          return yield* unknownTag(value);
        }
        const { scope } = value;
        if (scope !== undefined && scope !== "LOCAL" && scope !== "SESSION") {
          return yield* encodeError(`Unknown SET scope ${String(scope)}`);
        }
        const start = scope === undefined ? "SET" : `SET ${scope}`;
        const role =
          value.role === undefined ? undefined : yield* names.columnId.encode(value.role);
        if (value._tag === "SetSessionAuthorization") {
          return `${start} SESSION AUTHORIZATION ${role ?? "DEFAULT"}`;
        }
        return value.role === "none"
          ? yield* encodeError("SET ROLE none is SET ROLE NONE: leave the role out")
          : `${start} ROLE ${role ?? "NONE"}`;
      }),
  );
};

/** Builds `RESET`. */
export const resetSettingRule = (names: PostgresNames): Codec<ResetSettingStatement> => {
  const settings = settingCodecs(names);
  return statementCodec<ResetSettingStatement>(
    (state) =>
      Effect.gen(function* () {
        yield* need(state, words.reset);
        if ((yield* take(state, words.all)) !== undefined) {
          return { _tag: "ResetAllSettings" };
        }
        if ((yield* take(state, words.sessionAuthorization)) !== undefined) {
          return { _tag: "ResetSessionAuthorization" };
        }
        const name =
          (yield* take(state, words.timeZone)) !== undefined
            ? "TimeZone"
            : (yield* take(state, words.transactionIsolation)) !== undefined
              ? "transaction_isolation"
              : parameterName(yield* settings.decodeName(state));
        return name === "role"
          ? { _tag: "ResetRole" }
          : name === "session_authorization"
            ? { _tag: "ResetSessionAuthorization" }
            : { _tag: "ResetSetting", name };
      }),
    (value) => {
      switch (value._tag) {
        case "ResetAllSettings":
          return Effect.succeed("RESET ALL");
        case "ResetRole":
          return Effect.succeed("RESET ROLE");
        case "ResetSessionAuthorization":
          return Effect.succeed("RESET SESSION AUTHORIZATION");
        case "ResetSetting":
          return parameterName(value.name) !== value.name || isRoleParameter(value.name)
            ? encodeError(`ResetSetting cannot reset ${value.name}`)
            : Effect.map(settings.encodeName(value.name), (name) => `RESET ${name}`);
        default:
          return unknownTag(value);
      }
    },
  );
};

/** Builds `SHOW`. */
export const showSettingRule = (names: PostgresNames): Codec<ShowSettingStatement> => {
  const settings = settingCodecs(names);
  return statementCodec<ShowSettingStatement>(
    (state) =>
      Effect.gen(function* () {
        yield* need(state, words.show);
        if ((yield* take(state, words.all)) !== undefined) {
          return { _tag: "ShowAllSettings" };
        }
        const name =
          (yield* take(state, words.timeZone)) !== undefined
            ? "TimeZone"
            : (yield* take(state, words.transactionIsolation)) !== undefined
              ? "transaction_isolation"
              : (yield* take(state, words.sessionAuthorization)) !== undefined
                ? "session_authorization"
                : parameterName(yield* settings.decodeName(state));
        return { _tag: "ShowSetting", name };
      }),
    (value) => {
      switch (value._tag) {
        case "ShowAllSettings":
          return Effect.succeed("SHOW ALL");
        case "ShowSetting":
          return parameterName(value.name) !== value.name
            ? encodeError(`ShowSetting cannot show ${value.name}`)
            : Effect.map(settings.encodeName(value.name), (name) => `SHOW ${name}`);
        default:
          return unknownTag(value);
      }
    },
  );
};
