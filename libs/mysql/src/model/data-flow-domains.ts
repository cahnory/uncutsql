// What MySQL column types hold, what a constant stores in them and what a conversion between them
// does, under the driver's strict sql_mode. A domain's `class` marks a column that does not keep
// every value of its kind (a byte bound, a narrower charset, stripped spaces, a time zone range), so
// only a value proven to carry the same label fits it.
import { Effect, Option, Result } from "effect";

import { schemaValueEqual } from "@uncutsql/core";
import type { DatabaseColumn, SchemaValue, SemanticValueDomain } from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { familyGrammar } from "../grammar.ts";
import { resolveColumnType } from "../semantic/column-type.ts";
import { fromDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";

export const typeOf = (column: DatabaseColumn) => column.dataType as unknown as DataType;

/** A type as SQL writes it; its model when it cannot be written. */
export const typeLabel = (type: DatabaseColumn["dataType"] | DataType): string =>
  Option.getOrElse(
    Option.flatMap(Result.getSuccess(fromDataType(type)), (name) =>
      Effect.runSync(Effect.option(familyGrammar.typeName.encode(name))),
    ),
    () => JSON.stringify(type),
  );

/** A type without what a change of leaves the values: the charset, and `BOOLEAN` as `TINYINT`. */
export const storedType = (type: DatabaseColumn["dataType"] | DataType): SchemaValue => {
  const {
    charset: _charset,
    collation: _collation,
    name,
    ...rest
  } = type as unknown as Readonly<Record<string, SchemaValue>>;
  return { ...rest, name: name === "boolean" ? "tinyint" : name! };
};

const integerRanks = ["tinyint", "smallint", "mediumint", "int", "bigint"];
const textRanks = ["tinytext", "text", "mediumtext", "longtext"];
export const textBytes: Readonly<Record<string, number>> = {
  mediumtext: 16_777_215,
  text: 65_535,
  tinytext: 255,
};
export const blobBytes: Readonly<Record<string, number>> = {
  blob: 65_535,
  longblob: 4_294_967_295,
  mediumblob: 16_777_215,
  tinyblob: 255,
};

const integerName = (type: DataType) => (type.name === "boolean" ? "tinyint" : type.name);
const isInteger = (type: DataType) => integerRanks.includes(integerName(type));
const unsigned = (type: DataType) => "unsigned" in type && type.unsigned === true;
/** The charset when it cannot hold every character; absent for `utf8mb4`, the server's default. */
const narrowCharset = (type: DataType) =>
  "charset" in type && type.charset !== "utf8mb4" ? type.charset : undefined;

/** The label of the values a column of `type` keeps; absent when it keeps every one of its kind. */
const classOf = (type: DataType): string | undefined => {
  const charset = narrowCharset(type);
  const own =
    type.name === "char" || type.name === "timestamp" || type.name === "year"
      ? type.name
      : type.name in textBytes || type.name === "set" || type.name === "time"
        ? typeLabel(type)
        : type.name in blobBytes || type.name === "binary" || type.name === "varbinary"
          ? typeLabel(type)
          : undefined;
  return own === undefined && charset === undefined
    ? undefined
    : [own, charset].filter((part) => part !== undefined).join(" ");
};

/** Whether a column of `type` keeps only values that carry its label. */
export const isLabelled = (type: DataType): boolean => classOf(type) !== undefined;

/** The domain of the values a column of `type` holds and keeps unchanged. */
export const domainOfType = (type: DataType): SemanticValueDomain | undefined => {
  const facts = resolveColumnType(type).type.possibleValues;
  const found = facts.status === "known" ? facts.value[0] : undefined;
  const label = classOf(type);
  if (type.name === "time") {
    return { class: label!, kind: "opaque" };
  }
  if (!found) {
    return undefined;
  }
  const fractional =
    type.name === "datetime" || type.name === "timestamp" ? { fractionalDigits: type.fsp } : {};
  // A DATETIME has the kind of a TIMESTAMP, which reads the session time_zone into it.
  const own = type.name === "datetime" ? "datetime" : label;
  return {
    ...found,
    ...fractional,
    ...(own === undefined ? {} : { class: own }),
  } as SemanticValueDomain;
};

/** The bytes a character takes at most in each charset. */
export const charWidths: Readonly<Record<string, number>> = {
  ascii: 1,
  latin1: 1,
  utf8mb3: 3,
  utf8mb4: 4,
};

export const textTypes: ReadonlySet<string> = new Set(["char", "varchar", ...textRanks]);

type TextType = Extract<DataType, { readonly name: "char" | "varchar" | keyof typeof textBytes }>;

const charsetOf = (type: DataType) => ("charset" in type ? type.charset : undefined);

/** Whether a column of charset `to` holds every character of one of charset `from`. */
const holdsCharset = (to: string | undefined, from: string | undefined): boolean =>
  to === undefined ||
  to === "utf8mb4" ||
  to === from ||
  from === "ascii" ||
  (to === "utf8mb3" && from === "latin1");

/**
 * How many times more bytes a value can take once converted. A column without a declared charset
 * may hold any character, in any charset.
 */
const byteGrowth = (from: string | undefined, to: string | undefined): number => {
  const same =
    from === to ||
    from === "ascii" ||
    to === "ascii" ||
    to === "latin1" ||
    (from === "utf8mb3" && to === "utf8mb4") ||
    (from === "utf8mb4" && (to === "utf8mb3" || to === undefined));
  return same ? 1 : 3;
};

export type MemberType = Extract<DataType, { readonly name: "enum" | "set" }>;

export const isMemberType = (type: DataType): type is MemberType =>
  type.name === "enum" || type.name === "set";

/**
 * The characters MySQL's latin1 holds beyond ASCII: it is cp1252 with the bytes cp1252 leaves
 * undefined read as the C1 controls of the same number.
 */
const latin1Characters = "\u0081\u008d\u008f\u0090\u009d\u00a0-\u00ff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
const latin1Beyond = new RegExp(`[${latin1Characters}]`, "u");

/** A character that each narrower charset does not hold, as a pattern of MySQL. */
export const unrepresentable: Readonly<Record<string, string>> = {
  ascii: "[^[:ascii:]]",
  latin1: `[^[:ascii:]${latin1Characters}]`,
  utf8mb3: "[\u{10000}-\u{10ffff}]",
};

const holdsCharacter = (charset: string, character: string): boolean => {
  const code = character.codePointAt(0)!;
  if (charset === "utf8mb3") {
    return code <= 0xff_ff;
  }
  return code <= 0x7f || (charset === "latin1" && latin1Beyond.test(character));
};

/** Whether the target of a change of charset is one whose characters and widths are not known. */
export const unknownCharset = (from: DataType, to: DataType): boolean => {
  const charset = charsetOf(to);
  return (
    charset !== undefined && charset !== charsetOf(from) && !Object.hasOwn(charWidths, charset)
  );
};

/** What a value of a text column must satisfy to be stored in another text column. */
export interface TextChecks {
  /** The bytes the target holds, when a source value can take more. */
  readonly bytes?: number;
  /** The characters the target holds, when a source value can hold more. */
  readonly characters?: number;
  /** The target charset, when it does not hold every character of the source. */
  readonly repertoire?: string;
  /**
   * What happens to trailing spaces that do not fit: `VARCHAR` to or from a `TEXT` type cuts them,
   * and a `CHAR` target drops every one. Absent when they count as part of the value (ADR 0065
   * Decision 6, Precision m) or the source has none.
   */
  readonly spaces?: "cut" | "stripped";
}

/**
 * The checks of a conversion between `CHAR`, `VARCHAR` and `TEXT` types; `undefined` for another
 * pair, and `"unsupported"` to a charset whose characters and widths are not known.
 */
export const textChecks = (
  from: DataType,
  to: DataType,
): TextChecks | "unsupported" | undefined => {
  if (!textTypes.has(from.name) || !textTypes.has(to.name)) {
    return undefined;
  }
  const source = from as TextType;
  const own = charsetOf(from);
  const charset = charsetOf(to);
  if (unknownCharset(from, to)) {
    return "unsupported";
  }
  const length = "length" in source ? source.length : undefined;
  const limit = textBytes[source.name] ?? Number.POSITIVE_INFINITY;
  const characters = "length" in to && (length ?? limit) > to.length ? to.length : undefined;
  const sourceBytes =
    length === undefined
      ? limit * byteGrowth(own, charset)
      : length * (charWidths[charset ?? ""] ?? 4);
  const targetBytes = textBytes[to.name];
  const bytes = targetBytes !== undefined && sourceBytes > targetBytes ? targetBytes : undefined;
  const spaces =
    from.name === "char"
      ? undefined
      : to.name === "char"
        ? "stripped"
        : (from.name === "varchar") === (to.name === "varchar")
          ? undefined
          : "cut";
  return {
    ...(characters === undefined ? {} : { characters }),
    ...(bytes === undefined ? {} : { bytes }),
    ...(holdsCharset(charset, own) ? {} : { repertoire: charset! }),
    ...(spaces === undefined ? {} : { spaces }),
  };
};

/** The checks of a text column that `value` fails: none when the column stores it unchanged. */
export const failedChecks = (to: DataType, value: string): TextChecks => {
  const charset = charsetOf(to);
  const characters = [...value];
  const bytes =
    charset === "ascii" || charset === "latin1"
      ? characters.length
      : new TextEncoder().encode(value).length;
  const limit = textBytes[to.name];
  return {
    ...("length" in to && characters.length > to.length ? { characters: to.length } : {}),
    ...(limit !== undefined && bytes > limit ? { bytes: limit } : {}),
    ...(charset !== undefined &&
    Object.hasOwn(unrepresentable, charset) &&
    !characters.every((character) => holdsCharacter(charset, character))
      ? { repertoire: charset }
      : {}),
  };
};

const fitsText = (to: DataType, value: string): boolean =>
  Object.keys(failedChecks(to, value)).length === 0;

/**
 * The labels of an `ENUM`, or the members of a `SET`, that a column of `to` does not store as the
 * same text. Labels match by exact text (ADR 0065 Decision 6, Precision n).
 */
export const droppedLabels = (from: MemberType, to: DataType): readonly string[] => {
  if (isMemberType(to)) {
    // The empty text of an ENUM is the empty SET.
    const empty = from.name === "enum" && to.name === "set";
    return from.values.filter((label) => !to.values.includes(label) && !(empty && label === ""));
  }
  return from.values.filter((label) => !fitsText(to, label));
};

/** Whether every stored value of an `ENUM` or `SET` column is stored as the same text in `to`. */
const keepsLabels = (from: MemberType, to: DataType): boolean => {
  if (textTypes.has(to.name)) {
    if (unknownCharset(from, to)) {
      return false;
    }
    // The longest value of a SET joins all its members.
    return from.name === "enum"
      ? droppedLabels(from, to).length === 0
      : fitsText(to, from.values.join(","));
  }
  // The whole text of a SET is rarely one label.
  return (
    isMemberType(to) &&
    !(from.name === "set" && to.name === "enum") &&
    droppedLabels(from, to).length === 0
  );
};

/**
 * Whether the two types hold the same values, so that no conversion happens between them. A column
 * without a declared charset may hold characters that take more bytes in `utf8mb4`.
 */
export const sameType = (from: DataType, to: DataType): boolean =>
  schemaValueEqual(storedType(from), storedType(to)) &&
  narrowCharset(from) === narrowCharset(to) &&
  !(to.name in textBytes && charsetOf(from) === undefined && charsetOf(to) === "utf8mb4");

const digitsOf = (type: DataType) =>
  ({ bigint: 20, int: 10, mediumint: 8, smallint: 5, tinyint: 3 })[integerName(type) as "int"];

/** The characters of the longest text MySQL writes for a `FLOAT` and a `DOUBLE`. */
export const floatingWidths = { double: 24, float: 12 } as const;

/** The characters of the longest text of a number type; `undefined` for another type. */
const numberWidth = (type: DataType): number | undefined => {
  if (isInteger(type)) {
    const signed = { bigint: 20, int: 11, mediumint: 8, smallint: 6, tinyint: 4 };
    return unsigned(type) ? digitsOf(type) : signed[integerName(type) as keyof typeof signed];
  }
  if (type.name === "decimal") {
    const fraction = type.scale === 0 ? 0 : type.scale + 1;
    return 1 + Math.max(type.precision - type.scale, 1) + fraction;
  }
  return type.name === "float" || type.name === "double" ? floatingWidths[type.name] : undefined;
};

/** The characters of the longest text of a `DATE`, `TIME`, `DATETIME` or `YEAR`. */
const temporalWidth = (type: DataType): number | undefined => {
  // A TIMESTAMP is written in the session time_zone.
  const widths: Readonly<Record<string, number>> = { date: 10, datetime: 19, time: 10, year: 4 };
  const width = widths[type.name];
  const fraction = "fsp" in type && type.fsp > 0 ? type.fsp + 1 : 0;
  return width === undefined ? undefined : width + fraction;
};

/**
 * What a number, date, time or year must satisfy to be stored as text; `undefined` for another
 * pair.
 */
export const writtenTextChecks = (
  from: DataType,
  to: DataType,
): { readonly characters?: number; readonly rounds: boolean } | undefined => {
  const width = textTypes.has(to.name) ? (numberWidth(from) ?? temporalWidth(from)) : undefined;
  if (width === undefined) {
    return undefined;
  }
  // Every TEXT type holds the longest of these texts, and every charset their characters.
  return {
    ...("length" in to && width > to.length ? { characters: to.length } : {}),
    rounds: from.name === "float" || from.name === "double",
  };
};

/** Whether every value of `from` is stored unchanged, and without error, in `to`. */
export const lossless = (from: DataType, to: DataType): boolean => {
  const written = writtenTextChecks(from, to);
  if (written !== undefined) {
    // A CHAR or VARCHAR column writes the year 0000 as 0.
    const zero = from.name === "year" && "length" in to;
    return written.characters === undefined && !written.rounds && !zero;
  }
  const checks = textChecks(from, to);
  if (checks !== undefined) {
    return (
      checks !== "unsupported" &&
      checks.characters === undefined &&
      checks.bytes === undefined &&
      checks.repertoire === undefined &&
      checks.spaces !== "stripped"
    );
  }
  // The labels of an ENUM or SET decide, charsets included.
  if (isMemberType(from)) {
    return keepsLabels(from, to);
  }
  const charset = narrowCharset(to);
  if (charset !== undefined && charset !== narrowCharset(from)) {
    return false;
  }
  // A character of a wider charset can take more bytes than a bounded TEXT type holds.
  const previous = narrowCharset(from);
  if (
    previous !== undefined &&
    previous !== "ascii" &&
    previous !== charset &&
    to.name in textBytes
  ) {
    return false;
  }
  if (isInteger(from) && isInteger(to)) {
    const rank = (type: DataType) => integerRanks.indexOf(integerName(type));
    return unsigned(from) === unsigned(to)
      ? rank(from) <= rank(to)
      : unsigned(from) && rank(from) < rank(to);
  }
  if (to.name === "decimal") {
    if (isInteger(from)) {
      return digitsOf(from) <= to.precision - to.scale;
    }
    return (
      from.name === "decimal" &&
      from.scale <= to.scale &&
      from.precision - from.scale <= to.precision - to.scale
    );
  }
  if (to.name === "double" && from.name === "float") {
    return true;
  }
  if (from.name === "date" && to.name === "datetime") {
    return true;
  }
  // A TIMESTAMP is read in the session time_zone into every other type.
  if (from.name === "datetime" && to.name === "datetime") {
    return from.fsp <= to.fsp;
  }
  return false;
};

/**
 * Whether an assigned SET value can list its members in another order: MySQL stores them in the
 * order the column declares.
 */
const reorders = (from: DataType, to: DataType): boolean => {
  if (from.name !== "set" || to.name !== "set") {
    return false;
  }
  const places = from.values.map((value) => to.values.indexOf(value)).filter((at) => at >= 0);
  return places.some((at, index) => at < (places[index - 1] ?? 0));
};

/** How MySQL converts a value of `from` to `to` when it assigns it. */
export const conversion = (
  from: DataType,
  to: DataType,
): { readonly failure: "error" | "garbage"; readonly mayError: boolean } => {
  if (reorders(from, to)) {
    return { failure: "garbage", mayError: false };
  }
  if (lossless(from, to)) {
    return { failure: "error", mayError: false };
  }
  // Strict mode refuses an integer out of range; every other conversion may round or cut.
  return {
    failure: isInteger(from) && (isInteger(to) || to.name === "decimal") ? "error" : "garbage",
    mayError: true,
  };
};

export type Constant =
  | { readonly kind: "null" }
  | { readonly kind: "number" | "string"; readonly text: string }
  | { readonly kind: "typed"; readonly text: string; readonly type: "DATE" | "TIME" | "TIMESTAMP" };

/** The constant `value` writes; `TRUE` and `FALSE` are the numbers 1 and 0. */
export const constantOf = (value: Expression): Constant | undefined => {
  switch (value._tag) {
    case "NullLiteral":
      return { kind: "null" };
    case "BooleanLiteral":
      return { kind: "number", text: value.value ? "1" : "0" };
    case "StringLiteral":
      return { kind: "string", text: value.value };
    case "NumericLiteral":
      return { kind: "number", text: value.value };
    case "TypedLiteral":
      return { kind: "typed", text: value.value, type: value.type };
    case "UnaryExpression": {
      if (value.operand._tag !== "NumericLiteral") {
        return undefined;
      }
      const sign = value.operator === "-" ? "-" : "";
      return { kind: "number", text: `${sign}${value.operand.value}` };
    }
    default:
      return undefined;
  }
};

const decimalSpelling = /^(-?)(\d*)(?:\.(\d*))?$/;

/** A decimal spelling rounded half away from zero to `scale` digits, as MySQL stores it. */
const rounded = (text: string, scale: number): { exact: boolean; value: string } | undefined => {
  const [, sign = "", whole = "", fraction = ""] = decimalSpelling.exec(text) ?? [];
  if (whole === "" && fraction === "") {
    return undefined;
  }
  const kept = fraction.slice(0, scale).padEnd(scale, "0");
  const rest = fraction.slice(scale);
  const units = BigInt(`${whole}${kept}` || "0") + (rest >= "5" ? 1n : 0n);
  const digits = units.toString().padStart(scale + 1, "0");
  const integral = digits.slice(0, digits.length - scale);
  const decimals = scale === 0 ? "" : digits.slice(-scale).replace(/0+$/, "");
  const signed = units === 0n ? "" : sign;
  return {
    exact: !/[1-9]/.test(rest),
    value: `${signed}${integral}${decimals === "" ? "" : `.${decimals}`}`,
  };
};

/** Whether the constant is stored as 0 in a number column. */
export const storesZero = (constant: Constant): boolean =>
  (constant.kind === "number" || constant.kind === "string") &&
  rounded(constant.text, 0)?.value === "0";

/** What a column does with a constant: the domain it is stored in unchanged, or what it becomes. */
export interface Stored {
  readonly altered?: { readonly stored: string; readonly written: string };
  /** Absent: no fit is proven. */
  readonly domain?: SemanticValueDomain;
}

const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;

const unproven: Stored = {};

const numberStored = (type: DataType, text: string, written: string): Stored => {
  const domain = domainOfType(type)!;
  const only = (value: string): Stored => ({
    domain: { ...domain, maximum: value, minimum: value } as SemanticValueDomain,
  });
  if (type.name === "float" || type.name === "double") {
    const value = Number(text);
    const digits = text.replace(/[-.]/g, "").replace(/^0+|0+$/g, "");
    const kept =
      type.name === "float"
        ? Math.fround(value) === value
        : Number.isFinite(value) && digits.length <= 15;
    return decimalSpelling.test(text) && kept ? only(text) : unproven;
  }
  const found = rounded(text, type.name === "decimal" ? type.scale : 0);
  if (!found) {
    return unproven;
  }
  return found.exact ? only(found.value) : { altered: { stored: found.value, written } };
};

const yearStored = (
  type: DataType,
  { kind, text }: Extract<Constant, { readonly text: string }>,
  written: string,
): Stored => {
  const year = Number(text);
  if (!/^\d+$/.test(text)) {
    return unproven;
  }
  // A string of zeros is the year 0000 only when written with four digits.
  if (year === 0 && kind === "string" && text.length !== 4) {
    return { altered: { stored: "2000", written } };
  }
  if (year === 0 || (year >= 1901 && year <= 2155)) {
    const domain = domainOfType(type)!;
    return { domain: { ...domain, maximum: text, minimum: text } as SemanticValueDomain };
  }
  return year >= 1 && year <= 99
    ? { altered: { stored: String(year + (year < 70 ? 2000 : 1900)), written } }
    : unproven;
};

/** A fraction of a second rounded to `fsp` digits, and whether it carries into the seconds. */
const roundedFraction = (digits: string, fsp: number) => {
  const [whole, decimals = ""] = rounded(`0.${digits}`, fsp)!.value.split(".");
  return { carried: whole === "1", decimals: decimals.padEnd(fsp, "0") };
};

const dateTime = /^(\d{4})-(\d\d)-(\d\d)(?: (\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?)?$/;

const temporalStored = (type: DataType, text: string, written: string): Stored => {
  const match = dateTime.exec(text);
  if (!match) {
    return unproven;
  }
  const [, year, month, day, hour = "00", minute = "00", second = "00", fraction = ""] = match;
  const at = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day), +hour, +minute, +second),
  );
  const valid =
    Number(year) >= 1000 &&
    at.toISOString().startsWith(`${year}-${month}-${day}T${hour}:${minute}:${second}`);
  // A TIMESTAMP outside its range is refused.
  if (!valid || (type.name === "timestamp" && (Number(year) < 1971 || Number(year) > 2037))) {
    return unproven;
  }
  const domain = domainOfType(type)!;
  const day0 = `${year}-${month}-${day}`;
  if (type.name === "date") {
    return match[4] === undefined ? { domain } : { altered: { stored: quoted(day0), written } };
  }
  const fsp = "fsp" in type ? type.fsp : 0;
  const digits = fraction.replace(/0+$/, "");
  if (digits.length <= fsp) {
    return { domain: { ...domain, fractionalDigits: digits.length } as SemanticValueDomain };
  }
  const { carried, decimals } = roundedFraction(digits, fsp);
  const stored = new Date(at.getTime() + (carried ? 1000 : 0))
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
  const rest = carried || fsp === 0 ? "" : `.${decimals}`;
  return { altered: { stored: quoted(`${stored}${rest}`), written } };
};

/** The largest magnitude of a TIME, 838:59:59, in seconds. */
const timeLimit = 838 * 3600 + 59 * 60 + 59;

const timeStored = (type: DataType, text: string, written: string): Stored => {
  const match = /^(-?)(\d{1,3}):([0-5]\d):([0-5]\d)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    return unproven;
  }
  const [, sign, hours, minutes, seconds, fraction = ""] = match;
  const digits = fraction.replace(/0+$/, "");
  const exact = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  // Past six digits the server may round in two steps.
  if (digits.length > 6 || exact > timeLimit || (exact === timeLimit && digits !== "")) {
    return unproven;
  }
  const fsp = "fsp" in type ? type.fsp : 0;
  if (digits.length <= fsp) {
    return { domain: domainOfType(type)! };
  }
  const { carried, decimals } = roundedFraction(digits, fsp);
  const total = exact + (carried ? 1 : 0);
  const two = (part: number) => String(part).padStart(2, "0");
  const clock = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map(two)
    .join(":");
  const negative = total === 0 && !/[1-9]/.test(decimals) ? "" : sign;
  const stored = `${negative}${clock}${fsp === 0 ? "" : `.${decimals}`}`;
  return { altered: { stored: quoted(stored), written } };
};

const textStored = (type: DataType, text: string, written: string): Stored => {
  const domain = domainOfType(type)!;
  const length = [...text].length;
  // Every charset holds ASCII.
  if (narrowCharset(type) !== undefined && /[^\x20-\x7e]/.test(text)) {
    return unproven;
  }
  const only = (): Stored => {
    const { maxLength: _, ...labelled } = domain as SemanticValueDomain & { maxLength?: number };
    return { domain: { ...labelled, values: [text] } as SemanticValueDomain };
  };
  const cut = (stored: string): Stored => ({ altered: { stored: quoted(stored), written } });
  if (type.name === "char") {
    const stored = text.replace(/ +$/, "");
    if ([...stored].length > type.length) {
      return { domain: { class: "char", kind: "text", values: [text] } };
    }
    return stored === text ? only() : cut(stored);
  }
  if (type.name === "varchar") {
    return length > type.length && [...text.replace(/ +$/, "")].length <= type.length
      ? cut([...text].slice(0, type.length).join(""))
      : only();
  }
  const limit = textBytes[type.name];
  return limit !== undefined && new TextEncoder().encode(text).length > limit ? unproven : only();
};

const memberStored = (
  type: Extract<DataType, { readonly name: "enum" | "set" }>,
  constant: Extract<Constant, { readonly kind: "number" | "string" }>,
  written: string,
): Stored => {
  const domain = domainOfType(type)!;
  const exact: Stored = {
    domain: { ...domain, values: [constant.text] } as SemanticValueDomain,
  };
  if (constant.kind === "number") {
    const member = type.name === "enum" ? type.values[Number(constant.text) - 1] : undefined;
    return member === undefined ? unproven : { altered: { stored: quoted(member), written } };
  }
  const binary = type.collation === "binary" || type.collation?.endsWith("_bin") === true;
  const member = (text: string) => {
    const trimmed = text.replace(/ +$/, "");
    return type.values.find((value) =>
      binary ? value === trimmed : value.toLowerCase() === trimmed.toLowerCase(),
    );
  };
  if (type.name === "enum") {
    const found = member(constant.text);
    if (found === undefined) {
      return exact;
    }
    return found === constant.text ? exact : { altered: { stored: quoted(found), written } };
  }
  const parts = constant.text === "" ? [] : constant.text.split(",");
  const found = parts.map(member);
  if (found.includes(undefined)) {
    return unproven;
  }
  const stored = type.values.filter((value) => found.includes(value)).join(",");
  return stored === constant.text ? exact : { altered: { stored: quoted(stored), written } };
};

const binaryStored = (type: DataType, text: string, written: string): Stored => {
  const bytes = new TextEncoder().encode(text).length;
  const limit = "length" in type ? type.length : blobBytes[type.name]!;
  if (bytes > limit) {
    return unproven;
  }
  return type.name === "binary" && bytes < limit
    ? { altered: { stored: quoted(`${text}${"\\0".repeat(limit - bytes)}`), written } }
    : { domain: domainOfType(type)! };
};

/** What a column of `type` stores for a constant other than `NULL`. */
export const storedConstant = (
  type: DataType,
  constant: Exclude<Constant, { readonly kind: "null" }>,
): Stored => {
  const written = constant.kind === "number" ? constant.text : quoted(constant.text);
  if (constant.kind === "typed") {
    const temporal = {
      DATE: ["date"],
      TIME: ["time"],
      TIMESTAMP: ["datetime", "timestamp"],
    }[constant.type];
    if (!temporal.includes(type.name)) {
      return unproven;
    }
  }
  const { kind, text } = constant;
  switch (type.name) {
    case "bigint":
    case "boolean":
    case "decimal":
    case "double":
    case "float":
    case "int":
    case "mediumint":
    case "smallint":
    case "tinyint":
      return numberStored(type, text, written);
    case "year":
      return yearStored(type, constant, written);
    case "date":
    case "datetime":
    case "timestamp":
      return kind === "number" ? unproven : temporalStored(type, text, written);
    case "time":
      return kind === "number" ? unproven : timeStored(type, text, written);
    case "char":
    case "varchar":
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
      return kind === "string" ? textStored(type, text, written) : unproven;
    case "enum":
    case "set":
      return kind === "typed" ? unproven : memberStored(type, { kind, text }, written);
    case "binary":
    case "varbinary":
    case "tinyblob":
    case "blob":
    case "mediumblob":
    case "longblob":
      return kind === "string" ? binaryStored(type, text, written) : unproven;
    case "json":
      return unproven;
  }
};
