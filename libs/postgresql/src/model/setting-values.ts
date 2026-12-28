// The names and values of parameters (ADR 0075 Decision 5, planner decisions S5, S6, S11 and S12
// of PGS-03): what PostgreSQL 18.7 refuses of them, and what replay does not model yet.
// `tests/native/session-settings.ts` checks each rule on the engine. It holds no state, so that
// `setting-changes.ts` and `transactions.ts` can read it.
import { OpaqueStatement } from "@uncutsql/core";

import type { FunctionSettingValue } from "../codecs/create-function.ts";
import type {
  ResetAllSettings,
  ResetSetting,
  SetSetting,
  ShowAllSettings,
  ShowSetting,
} from "../codecs/session-setting.ts";
import { builtinSettingParameters, encodingName } from "./builtin-catalog.ts";
import type { BuiltinSettingParameter } from "./builtin-catalog.ts";
import { listSettings, settingText } from "./function-settings.ts";
import { contextRefusals, hiddenContexts, notResettable, parameterName } from "./role-settings.ts";

export type SessionSettingStatement =
  | ResetAllSettings
  | ResetSetting
  | SetSetting
  | ShowAllSettings
  | ShowSetting;

export interface SettingRefusal {
  readonly code: "IncompatibleChange" | "UndeclaredParameter" | typeof OpaqueStatement;
  readonly message: string;
}

const userString: BuiltinSettingParameter = { context: "user", type: "string" };

/** The parameters `SET` reaches that `pg_settings` hides (`GUC_NO_SHOW_ALL`). */
export const hiddenParameters: ReadonlyMap<string, BuiltinSettingParameter> = new Map([
  ["is_superuser", { context: "internal", type: "bool" }],
  ["role", userString],
  ["seed", { context: "user", max: 1, min: -1, type: "real" }],
  ["session_authorization", userString],
  ["ssl_renegotiation_limit", { context: "user", max: 0, min: 0, type: "integer" }],
]);

/** The other spellings of a Boolean that some enum parameters take and `enumvals` omits. */
const booleanSpellings = ["true", "false", "yes", "no", "1", "0"];

/** The values PostgreSQL accepts and `pg_settings.enumvals` omits (hidden entries of `guc_tables.c`). */
export const hiddenEnumValues: ReadonlyMap<string, readonly string[]> = new Map([
  ["backslash_quote", booleanSpellings],
  ["client_min_messages", ["debug", "info"]],
  ["compute_query_id", booleanSpellings],
  ["constraint_exclusion", booleanSpellings],
  ["debug_parallel_query", booleanSpellings],
  ["icu_validation_level", ["debug", "info"]],
  ["log_min_error_statement", ["debug"]],
  ["log_min_messages", ["debug"]],
  ["synchronous_commit", booleanSpellings],
  ["wal_compression", booleanSpellings],
]);

/** `parse_bool`: a prefix of `true`, `false`, `yes`, `no`, `on` or `off` (two letters), `1` or `0`. */
export const parseBoolean = (text: string): boolean | undefined => {
  const lower = text.toLowerCase();
  const prefixOf = (word: string, least = 1) => lower.length >= least && word.startsWith(lower);
  if (prefixOf("true") || prefixOf("yes") || prefixOf("on", 2) || lower === "1") {
    return true;
  }
  return prefixOf("false") || prefixOf("no") || prefixOf("off", 2) || lower === "0"
    ? false
    : undefined;
};

/** The size of each unit in bytes or in milliseconds, largest first (`guc.c`). */
const unitTables: readonly (readonly (readonly [unit: string, size: number])[])[] = [
  [
    ["TB", 1024 ** 4],
    ["GB", 1024 ** 3],
    ["MB", 1024 ** 2],
    ["kB", 1024],
    ["B", 1],
  ],
  [
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["min", 60_000],
    ["s", 1000],
    ["ms", 1],
    ["us", 0.001],
  ],
];

/** `rint`: to the nearest integer, ties to the even one. */
const roundEven = (value: number): number => {
  const down = Math.floor(value);
  const rest = value - down;
  return rest > 0.5 || (rest === 0.5 && down % 2 !== 0) ? down + 1 : down;
};

/** `convert_to_base_unit`; a fraction is rounded to the next smaller unit. */
const toBaseUnit = (value: number, written: string, base: string): number | undefined => {
  const found = /^([^ \t\n\r\f\v]{1,3})[ \t\n\r\f\v]*$/.exec(written);
  // `8kB` is eight times `kB`.
  const [, count, baseName] = /^(\d*)(.*)$/.exec(base)!;
  const table = unitTables.find((units) => units.some(([unit]) => unit === baseName));
  const at = table?.findIndex(([unit]) => unit === found?.[1]) ?? -1;
  if (table === undefined || at < 0) {
    return undefined;
  }
  const baseSize = Number(count || 1) * table.find(([unit]) => unit === baseName)![1];
  const converted = (value * table[at]![1]) / baseSize;
  const smaller = table[at + 1];
  if (smaller === undefined) {
    return converted;
  }
  const step = smaller[1] / baseSize;
  return roundEven(converted / step) * step;
};

const integerPrefix = /^[ \t\n\r\f\v]*([+-]?)(0[xX][\da-fA-F]+|0[0-7]*|[1-9]\d*)/;
const realPrefix =
  /^[ \t\n\r\f\v]*[+-]?(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?)/;

/** `parse_int` and `parse_real` before the range check: the number in the base unit. */
export const parseNumber = (
  text: string,
  type: "integer" | "real",
  unit?: string,
): number | undefined => {
  let value: number | undefined;
  let end = 0;
  const integer = type === "integer" ? integerPrefix.exec(text) : null;
  if (integer !== null && !/^[.eE]/.test(text.slice(integer[0].length))) {
    const digits = integer[2]!;
    const radix = /^0[xX]/.test(digits) ? 16 : digits.startsWith("0") ? 8 : 10;
    value = (integer[1] === "-" ? -1 : 1) * parseInt(digits.replace(/^0[xX]/, ""), radix);
    end = integer[0].length;
  } else if (integer !== null || type === "real" || text.startsWith(".")) {
    const real = realPrefix.exec(text);
    if (
      real !== null &&
      (/inf/i.test(real[0]) || Number.isFinite(Number(real[0].trim().replace(/^[+-]/, ""))))
    ) {
      const unsigned = real[0].trim().replace(/^[+-]/, "");
      const magnitude = /^inf/i.test(unsigned) ? Infinity : Number(unsigned);
      value = real[0].trim().startsWith("-") ? -magnitude : magnitude;
      end = real[0].length;
    }
  }
  if (value === undefined) {
    return undefined;
  }
  const rest = text.slice(end).replace(/^[ \t\n\r\f\v]+/, "");
  if (rest !== "") {
    const converted = unit === undefined ? undefined : toBaseUnit(value, rest, unit);
    if (converted === undefined) {
      return undefined;
    }
    value = converted;
  }
  if (type === "real") {
    return value;
  }
  const rounded = roundEven(value);
  return rounded > 2_147_483_647 || rounded < -2_147_483_648 ? undefined : rounded;
};

/** C's `%g`. */
const general = (value: number): string => {
  if (!Number.isFinite(value)) {
    return value > 0 ? "Infinity" : "-Infinity";
  }
  if (value === 0) {
    return "0";
  }
  const [mantissa, power] = value.toExponential(5).split("e") as [string, string];
  const exponent = Number(power);
  const trim = (text: string) => (text.includes(".") ? text.replace(/\.?0+$/, "") : text);
  return exponent < -4 || exponent >= 6
    ? `${trim(mantissa)}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`
    : trim(value.toFixed(5 - exponent));
};

/** `SplitIdentifierString` at commas: unquoted names are folded; `undefined` for bad syntax. */
export const splitList = (text: string): readonly string[] | undefined => {
  const found: string[] = [];
  const space = /[ \t\n\r\f\v]*/y;
  const item = /"((?:[^"]|"")*)"|([^, \t\n\r\f\v]+)/y;
  let at = 0;
  const skip = () => {
    space.lastIndex = at;
    space.exec(text);
    at = space.lastIndex;
  };
  skip();
  if (at === text.length) {
    return found;
  }
  for (;;) {
    item.lastIndex = at;
    const match = item.exec(text);
    if (match === null || (match[2] !== undefined && match[2].startsWith('"'))) {
      return undefined;
    }
    found.push(match[1]?.replaceAll('""', '"') ?? match[2]!.toLowerCase());
    at = item.lastIndex;
    skip();
    if (at === text.length) {
      return found;
    }
    if (text[at] !== ",") {
      return undefined;
    }
    at += 1;
    skip();
  }
};

/**
 * `check_datestyle` from the value `current`, whose parts the text does not name are kept: the
 * style and order it gives, or `undefined`.
 */
const dateStyle = (text: string, current = "ISO, MDY"): string | undefined => {
  const tokens = splitList(text);
  if (tokens === undefined) {
    return undefined;
  }
  let style: string | undefined;
  let order: string | undefined;
  let germanOrder = false;
  let conflicting = false;
  const setStyle = (next: string) => {
    conflicting ||= style !== undefined && style !== next;
    style = next;
  };
  const setOrder = (next: string) => {
    conflicting ||= order !== undefined && order !== next;
    order = next;
  };
  for (const token of tokens) {
    const word = token.toUpperCase();
    if (word === "ISO" || word === "SQL") {
      setStyle(word);
    } else if (word.startsWith("POSTGRES")) {
      setStyle("Postgres");
    } else if (word === "GERMAN") {
      setStyle("German");
      germanOrder = true;
    } else if (word === "YMD") {
      setOrder("YMD");
    } else if (word === "DMY" || word.startsWith("EURO")) {
      setOrder("DMY");
    } else if (word === "MDY" || word === "US" || word.startsWith("NONEURO")) {
      setOrder("MDY");
    } else if (word === "DEFAULT") {
      style ??= "ISO";
      order ??= "MDY";
    } else {
      return undefined;
    }
  }
  const [currentStyle, currentOrder] = current.split(", ") as [string, string];
  return conflicting
    ? undefined
    : `${style ?? currentStyle}, ${order ?? (germanOrder ? "DMY" : currentOrder)}`;
};

/** The elements a list setting with fixed words takes. */
const listWords: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["createrole_self_grant", new Set(["inherit", "set"])],
  ["restrict_nonsystem_relation_kind", new Set(["foreign-table", "view"])],
]);

/**
 * The value as replay compares it, or `undefined` when PostgreSQL refuses a string value. Only the
 * checks that need the text alone (S5); any other string is kept.
 */
const stringValueOf = (name: string, text: string, current?: string): string | undefined => {
  if (name === "DateStyle") {
    return dateStyle(text, current);
  }
  if (name === "client_encoding") {
    return encodingName(text);
  }
  if (name === "backtrace_functions") {
    return /^[0-9A-Za-z_ \n,]*$/.test(text) ? text : undefined;
  }
  if (!listSettings.has(name)) {
    return text;
  }
  const elements = splitList(text);
  const words = listWords.get(name);
  return elements === undefined ||
    (words !== undefined && !elements.every((element) => words.has(element.toLowerCase())))
    ? undefined
    : JSON.stringify(elements);
};

/**
 * The value as replay compares it, or PostgreSQL's message. `current` is the value `DateStyle`
 * changes.
 */
export const parameterValue = (
  name: string,
  parameter: BuiltinSettingParameter,
  text: string,
  current?: string,
): { readonly value: string } | { readonly message: string } => {
  const invalid = { message: `invalid value for parameter "${name}": "${text}"` };
  const { max, min, type, unit } = parameter;
  if (type === "bool") {
    const found = parseBoolean(text);
    return found === undefined
      ? { message: `parameter "${name}" requires a Boolean value` }
      : { value: found ? "on" : "off" };
  }
  if (type === "enum") {
    const lower = text.toLowerCase();
    const found = [...(parameter.enumValues ?? []), ...(hiddenEnumValues.get(name) ?? [])].find(
      (value) => value.toLowerCase() === lower,
    );
    return found === undefined ? invalid : { value: found };
  }
  if (type === "string") {
    const value = stringValueOf(name, text, current);
    return value === undefined ? invalid : { value };
  }
  const value = parseNumber(text, type, unit);
  if (value === undefined) {
    return invalid;
  }
  if (value < min! || value > max!) {
    const format = type === "real" ? general : String;
    const suffix = unit === undefined ? "" : ` ${unit}`;
    return {
      message: `${format(value)}${suffix} is outside the valid range for parameter "${name}" (${format(min!)}${suffix} .. ${format(max!)}${suffix})`,
    };
  }
  return { value: String(value) };
};

/** The settings of Decision 5.4: replay reads them, so their value must be known statically. */
export const catalogSettings: ReadonlySet<string> = new Set([
  "default_table_access_method",
  "default_tablespace",
  "default_text_search_config",
  "default_transaction_deferrable",
  "default_transaction_isolation",
  "default_transaction_read_only",
  "row_security",
  "search_path",
  "session_replication_role",
  "standard_conforming_strings",
  "transform_null_equals",
]);

/**
 * The value `parameterValue` gives the start value of each setting of ADR 0075 Decisions 5.4 and
 * 5.5; `null` where it is not known, so any value differs.
 */
export const settingStartValues: ReadonlyMap<string, string | null> = new Map([
  ["DateStyle", "ISO, MDY"],
  ["IntervalStyle", "postgres"],
  ["TimeZone", null],
  ["array_nulls", "on"],
  ["bytea_output", "hex"],
  ["default_table_access_method", "heap"],
  ["default_tablespace", ""],
  ["default_text_search_config", null],
  ["default_transaction_deferrable", "off"],
  ["default_transaction_isolation", "read committed"],
  ["default_transaction_read_only", "off"],
  ["extra_float_digits", "1"],
  ["lc_monetary", null],
  ["lc_numeric", null],
  ["lc_time", null],
  ["row_security", "on"],
  ["search_path", JSON.stringify(["public"])],
  ["session_replication_role", "origin"],
  ["standard_conforming_strings", "on"],
  ["transform_null_equals", "off"],
  ["xmloption", "content"],
]);

/** The settings that change how later text is read, refused by design away from the start value. */
const opaqueSettings: ReadonlyMap<string, string> = new Map([
  [
    "standard_conforming_strings",
    "standard_conforming_strings = off changes how later string constants are read: write E'…' strings instead",
  ],
  [
    "transform_null_equals",
    "transform_null_equals = on changes how later comparisons with NULL are read: write IS NULL instead",
  ],
]);

/** A number as PostgreSQL's lexer reads it: an integer constant reaches the setting in decimal. */
const written = (value: FunctionSettingValue): FunctionSettingValue => {
  if (value.kind !== "number") {
    return value;
  }
  const match = /^(-?)(0[xXoObB]_?[\da-fA-F_]+|\d[\d_]*)$/.exec(value.value);
  if (match === null) {
    return value;
  }
  const magnitude = Number(match[2]!.replaceAll("_", ""));
  return magnitude > 2_147_483_647
    ? value
    : { kind: "number", value: `${magnitude === 0 ? "" : match[1]}${magnitude}` };
};

/** The text PostgreSQL gives the parameter for the values of a `SET`, or its refusal. */
export const writtenText = (
  name: string,
  values: readonly FunctionSettingValue[],
): { readonly text: string } | { readonly message: string } =>
  settingText(
    name,
    values.map((item) => written(item)),
  );

const incompatible = (message: string): SettingRefusal => ({
  code: "IncompatibleChange",
  message,
});

/**
 * Why replay does not accept giving the parameter written `writtenName` a value: `text`,
 * `undefined` for its start value, or `null` for a value that is not checked (the interval of a
 * time zone).
 */
export const settingRefusal = (
  writtenName: string,
  text: string | null | undefined,
): SettingRefusal | undefined => {
  const found = parameterName(writtenName);
  if ("code" in found) {
    return found;
  }
  const { name } = found;
  // A placeholder has no row: any value.
  const parameter = hiddenParameters.get(name) ?? builtinSettingParameters().get(name);
  if (parameter === undefined) {
    return undefined;
  }
  const reason = contextRefusals.get(hiddenContexts.get(name) ?? parameter.context);
  if (reason !== undefined) {
    return incompatible(`parameter "${name}" ${reason}`);
  }
  if (text === undefined) {
    return notResettable.has(name)
      ? incompatible(`parameter "${name}" cannot be reset`)
      : undefined;
  }
  let normalized: string | undefined;
  if (text !== null) {
    const checked = parameterValue(name, parameter, text);
    if ("message" in checked) {
      return incompatible(checked.message);
    }
    normalized = checked.value;
  }
  const start = settingStartValues.get(name);
  if (start === undefined || start === normalized) {
    return undefined;
  }
  // Replay models every other setting at any value.
  const opaque = opaqueSettings.get(name);
  return opaque === undefined ? undefined : { code: OpaqueStatement, message: opaque };
};

/**
 * Why replay does not accept a statement on a parameter: PostgreSQL's refusal, a form refused by
 * design. `undefined` for a statement replay accepts.
 */
export const sessionSettingRefusal = (
  statement: SessionSettingStatement,
): SettingRefusal | undefined => {
  if (statement._tag === "ResetAllSettings" || statement._tag === "ShowAllSettings") {
    return undefined;
  }
  if (statement._tag !== "SetSetting") {
    if (statement._tag === "ResetSetting") {
      return settingRefusal(statement.name, undefined);
    }
    const found = parameterName(statement.name);
    return "code" in found ? found : undefined;
  }
  const { name, value } = statement;
  if (value === "DEFAULT") {
    return settingRefusal(name, undefined);
  }
  if (value === "FROM CURRENT") {
    // Changes nothing: only the name and its context are checked, as for a value of its own.
    const found = settingRefusal(name, null);
    return found?.code === OpaqueStatement ? undefined : found;
  }
  if ("kind" in value) {
    return settingRefusal(name, null);
  }
  // PostgreSQL counts the values before it looks the name up.
  const found = parameterName(name);
  const joined = writtenText("name" in found ? found.name : name, value);
  return "message" in joined ? incompatible(joined.message) : settingRefusal(name, joined.text);
};
