// The settings that change how values print or read (ADR 0075 Decision 5.5, planner decision S10 of
// PGS-03): which of them a conversion depends on. The table of forms is in `DEVELOPMENT.md`, and
// `tests/native/session-settings.ts` checks it against the engine.
import type { DataType } from "./data-type.ts";

/** Which settings differ from their start value where a value is computed. */
export interface ValueSettings {
  /** At the statement. */
  readonly now: Pick<ReadonlySet<string>, "has">;
  /**
   * Where a stored literal may have been read: PostgreSQL folds it when it stores the default,
   * and the model does not keep that moment.
   */
  readonly stored: Pick<ReadonlySet<string>, "has">;
}

const dates = ["DateStyle"];
const zonedDates = ["DateStyle", "TimeZone"];
const floats = ["extra_float_digits"];
const money = ["lc_monetary"];

/** The settings the text of a built-in type follows. */
const outputs: Readonly<Record<string, readonly string[]>> = {
  box: floats,
  bytea: ["bytea_output"],
  circle: floats,
  date: dates,
  datemultirange: dates,
  daterange: dates,
  "double precision": floats,
  interval: ["IntervalStyle"],
  line: floats,
  lseg: floats,
  money,
  path: floats,
  point: floats,
  polygon: floats,
  real: floats,
  "timestamp without time zone": dates,
  "timestamp with time zone": zonedDates,
  tsmultirange: dates,
  tsrange: dates,
  tstzmultirange: zonedDates,
  tstzrange: zonedDates,
};

/** The settings the input function of a built-in type follows, for some text. */
const inputs: Readonly<Record<string, readonly string[]>> = {
  date: zonedDates,
  datemultirange: zonedDates,
  daterange: zonedDates,
  interval: ["IntervalStyle"],
  money,
  "timestamp without time zone": zonedDates,
  "timestamp with time zone": zonedDates,
  "time without time zone": ["TimeZone"],
  "time with time zone": ["TimeZone"],
  tsmultirange: zonedDates,
  tsrange: zonedDates,
  tstzmultirange: zonedDates,
  tstzrange: zonedDates,
  xml: ["xmloption"],
};

/** A composite or extension type may hold a value of any type. */
const anyOutput = [...new Set(Object.values(outputs).flat())];
const anyInput = [...new Set([...Object.values(inputs).flat(), "array_nulls"])];

const stringTypes: ReadonlySet<string> = new Set([
  '"char"',
  "bpchar",
  "character",
  "character varying",
  "name",
  "text",
]);

const textual = (type: DataType) =>
  type.schema === undefined ? stringTypes.has(type.name) : type.name === "citext";

const isEnum = (type: DataType) => "kind" in type && type.kind === "enum";

const settingsOfType = (
  type: DataType,
  table: Readonly<Record<string, readonly string[]>>,
  any: readonly string[],
): readonly string[] => {
  if (isEnum(type) || textual(type)) {
    return [];
  }
  if (type.schema !== undefined) {
    return any;
  }
  return Object.hasOwn(table, type.name) ? table[type.name]! : [];
};

const date = /\d{4,}-\d{2}-\d{2}/u.source;
const clock = /\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?/u.source;
const offset = /(?:Z|[+-]\d{2}(?::?\d{2})?)/u.source;
const isoDate = new RegExp(`^${date}(?:[ T]${clock}${offset}?)?$`, "u");
const zonedDate = new RegExp(`^${date}[ T]${clock}${offset}$`, "u");
const plainTime = new RegExp(`^${clock}$`, "u");
const zonedTime = new RegExp(`^${clock}${offset}$`, "u");
const fixedInstants: ReadonlySet<string> = new Set(["-infinity", "epoch", "infinity"]);

/** Whether `text` is read as the same value of `type` under every value of `setting`. */
const readsAlike = (type: DataType, text: string, setting: string): boolean => {
  if (setting === "array_nulls") {
    return !/\bnull\b/iu.test(text);
  }
  if (type.dimensions !== undefined) {
    return false;
  }
  switch (setting) {
    case "DateStyle": {
      return fixedInstants.has(text) || isoDate.test(text);
    }
    case "TimeZone": {
      switch (type.name) {
        case "time without time zone": {
          return plainTime.test(text);
        }
        case "time with time zone": {
          return zonedTime.test(text);
        }
        case "timestamp with time zone": {
          return fixedInstants.has(text) || zonedDate.test(text);
        }
        default: {
          return fixedInstants.has(text) || isoDate.test(text);
        }
      }
    }
    // `sql_standard` gives a leading sign to every field.
    case "IntervalStyle": {
      return !text.trimStart().startsWith("-");
    }
    default: {
      return false;
    }
  }
};

/**
 * Whether the value a conversion of `from` to `to` gives depends on a setting that differs from its
 * start value. `literal` is the text of a constant operand. The conversions that read the session's
 * `TimeZone` at any value (ADR 0042) are not repeated here.
 */
export const dependsOnSettings = (
  from: DataType,
  to: DataType,
  literal: string | undefined,
  settings: ValueSettings,
): boolean => {
  // A string read as an array of strings goes through the array's input function.
  const reads =
    textual(from) &&
    (!textual(to) || (to.dimensions !== undefined && from.dimensions === undefined));
  if (reads) {
    const read = settingsOfType(to, inputs, anyInput);
    const names = to.dimensions === undefined ? read : [...read, "array_nulls"];
    // A literal is read when it is written, a stored one possibly long before.
    const changed = literal === undefined ? settings.now : settings.stored;
    return names.some(
      (name) => changed.has(name) && (literal === undefined || !readsAlike(to, literal, name)),
    );
  }
  if (textual(to)) {
    return (
      !textual(from) &&
      settingsOfType(from, outputs, anyOutput).some((name) => settings.now.has(name))
    );
  }
  return (from.name === "money") !== (to.name === "money") && settings.now.has("lc_monetary");
};
