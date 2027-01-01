/**
 * The fit guard hook (ADR 0049 Decision 2, option (b)), under the driver's strict sql_mode (ADR
 * 0065 Decision 7). The server keeps a value, refuses it, or alters it without a trace, so no
 * answer is a `Guard`. The table of reasons is in `DEVELOPMENT.md`.
 */
import { schemaValueEqual } from "@uncutsql/core";
import type {
  Dialect,
  FitGuardRequest,
  SchemaValue,
  SemanticValueDomain,
  ValueDomain,
} from "@uncutsql/core";

import {
  blobBytes,
  domainOfType,
  floatingWidths,
  textBytes,
  typeOf,
} from "./model/data-flow-domains.ts";
import type { DataType } from "./model/data-type.ts";

/** The table option under which the flow states that the statement has `IGNORE`. */
export const statementIgnoreOption = "mysql:statement IGNORE";

const ignored = "IGNORE stores a clipped value instead of failing";
const whole = "a fraction is rounded to a whole number";
const digits = "a date or time is stored as the number its digits spell";
const spelled = "a number is read as a date or time through its digits";
const zone = "the value is read in the session's time_zone";
const writtenZone = `${zone} (write a literal with its offset, as '2026-01-01 00:00:00+00:00')`;
const today = "the current date is added to a TIME";
const nearest = (name: string) => `${name.toUpperCase()} rounds to the nearest value it holds`;
const seconds = (fsp: number) => `fractional seconds are rounded to ${fsp} digits`;
const respelled = "another spelling of a date or time is rewritten";
const spelledNumber =
  "a text that spells a number is stored as that number, and an ENUM or SET as its index or bitmask";
const byteNumber = "bytes that spell a number are stored as that number";
const yearWindow = "1 to 99 is stored as a year from 1970 to 2069";

type Numeric = Extract<SemanticValueDomain, { kind: "decimal" | "integer" | "real" }>;
type Text = Extract<SemanticValueDomain, { kind: "text" }>;
type Temporal = "date" | "datetime" | "time" | "timestamp";

/** What the values of a domain are, told from its kind and label. */
type Source =
  | { readonly family: "binary" | "float" | "double" | "json" | "text" | "year" }
  | { readonly family: "integer"; readonly high: bigint; readonly low: bigint }
  | { readonly family: "decimal"; readonly scale: number; readonly whole: number }
  | { readonly family: Temporal; readonly fsp: number };

const labelOf = (domain: SemanticValueDomain): string =>
  "class" in domain ? (domain.class ?? "") : "";

const fspOf = (domain: SemanticValueDomain): number =>
  "fractionalDigits" in domain ? (domain.fractionalDigits ?? 0) : 0;

/** The source of `domain`; `undefined` when its type cannot be told. */
const sourceOf = (domain: SemanticValueDomain): Source | undefined => {
  const label = labelOf(domain);
  switch (domain.kind) {
    case "integer": {
      const { maximum, minimum } = domain as Numeric;
      if (label.startsWith("year")) {
        return { family: "year" };
      }
      return maximum === undefined || minimum === undefined
        ? undefined
        : { family: "integer", high: BigInt(maximum), low: BigInt(minimum) };
    }
    case "decimal": {
      const precision = (domain as Numeric).precision;
      const scale = precision?.scale ?? 0;
      return precision && { family: "decimal", scale, whole: precision.digits - scale };
    }
    case "real": {
      return { family: (domain as Numeric).precision?.digits === 24 ? "float" : "double" };
    }
    case "text": {
      return { family: "text" };
    }
    case "binary":
    case "json": {
      return { family: domain.kind };
    }
    case "date": {
      return { family: "date", fsp: 0 };
    }
    case "timestamp": {
      return {
        family: label.startsWith("timestamp") ? "timestamp" : "datetime",
        fsp: fspOf(domain),
      };
    }
    case "opaque": {
      const time = /^time(?:\((\d)\))?$/i.exec(label);
      return time ? { family: "time", fsp: Number(time[1] ?? 0) } : undefined;
    }
    default: {
      return undefined;
    }
  }
};

const isTemporal = (source: Source): source is Extract<Source, { family: Temporal }> =>
  ["date", "datetime", "time", "timestamp"].includes(source.family);

/** The largest magnitude of an integer source. */
const magnitude = ({ high, low }: Extract<Source, { family: "integer" }>): bigint =>
  high > -low ? high : -low;

/** How an integer column alters a value. */
const intoInteger = (source: Source): string | undefined => {
  switch (source.family) {
    case "decimal": {
      return source.scale > 0 ? whole : undefined;
    }
    case "float":
    case "double":
    case "json": {
      return whole;
    }
    case "text": {
      return spelledNumber;
    }
    case "binary": {
      return byteNumber;
    }
    default: {
      return isTemporal(source) ? digits : undefined;
    }
  }
};

const intoDecimal = (source: Source, scale: number): string | undefined => {
  const rounded = `DECIMAL rounds to the column's scale of ${scale}`;
  switch (source.family) {
    case "decimal": {
      return source.scale > scale ? rounded : undefined;
    }
    case "float":
    case "double":
    case "json": {
      return rounded;
    }
    case "text": {
      return spelledNumber;
    }
    case "binary": {
      return byteNumber;
    }
    default: {
      return isTemporal(source) ? digits : undefined;
    }
  }
};

const intoFloating = (source: Source, name: "double" | "float"): string | undefined => {
  // The integers each type holds exactly, and the decimal digits it keeps.
  const [exact, kept] = name === "float" ? [1n << 24n, 7] : [1n << 53n, 15];
  switch (source.family) {
    case "integer": {
      return magnitude(source) > exact ? nearest(name) : undefined;
    }
    case "decimal": {
      return source.scale > 0 || source.whole > kept ? nearest(name) : undefined;
    }
    case "double": {
      return name === "float" ? nearest(name) : undefined;
    }
    case "json": {
      return nearest(name);
    }
    case "text": {
      return spelledNumber;
    }
    case "binary": {
      return byteNumber;
    }
    default: {
      return isTemporal(source) ? digits : undefined;
    }
  }
};

const intoYear = (source: Source): string | undefined => {
  switch (source.family) {
    case "integer": {
      return source.low <= 99n && source.high >= 1n ? yearWindow : undefined;
    }
    case "decimal":
    case "float":
    case "double":
    case "json": {
      return `${whole}, and ${yearWindow}`;
    }
    case "text":
    case "binary": {
      return "another spelling of a year is rewritten";
    }
    case "time": {
      return "a TIME is read as a year through its digits";
    }
    // A date is out of the range of a YEAR.
    default: {
      return undefined;
    }
  }
};

interface TemporalTarget {
  readonly fsp?: number;
  readonly name: Temporal;
}

const intoTemporal = (source: Source, target: TemporalTarget): readonly (string | undefined)[] => {
  const fsp = target.fsp ?? 0;
  const rounded = "fsp" in source && source.fsp > fsp ? seconds(fsp) : undefined;
  switch (source.family) {
    case "timestamp": {
      return [rounded];
    }
    case "date":
    case "datetime": {
      if (target.name === "timestamp") {
        return [zone, rounded];
      }
      if (target.name === "time") {
        return ["the date is dropped", rounded];
      }
      return target.name === "date"
        ? [source.family === "datetime" ? "the time of day is dropped" : undefined]
        : [rounded];
    }
    case "time": {
      return target.name === "time"
        ? [rounded]
        : [today, target.name === "timestamp" ? zone : undefined];
    }
    case "integer":
    case "decimal":
    case "float":
    case "double": {
      return [target.name === "timestamp" ? writtenZone : spelled];
    }
    // A year alone is no date or time, and reads as a time through its digits.
    case "year": {
      return [target.name === "time" ? spelled : undefined];
    }
    default: {
      if (target.name === "timestamp") {
        return [writtenZone];
      }
      return [respelled, target.name === "date" ? "the time of day is dropped" : seconds(fsp)];
    }
  }
};

/** The most characters a value of a text domain holds. */
const charactersOf = (domain: Text): number => {
  if (domain.values) {
    return Math.max(0, ...domain.values.map((value) => [...value].length));
  }
  const own = /^(tinytext|text|mediumtext|longtext)\b/i.exec(labelOf(domain))?.[1]?.toLowerCase();
  return domain.maxLength ?? (own === undefined ? undefined : textBytes[own]) ?? Infinity;
};

/** A CHAR, VARCHAR or TEXT type; only the first two have a length. */
interface TextTarget {
  readonly length?: number;
  readonly name: string;
}

const spacesDropped = "trailing spaces are dropped";
const spacesCut = "excess trailing spaces are cut";

/**
 * What a `CHAR` or `VARCHAR` column does to the trailing spaces of a text. A `TEXT` column
 * refuses those it cannot hold.
 */
const textSpaces = (domain: Text, target: TextTarget): string | undefined => {
  // Neither the members of a SET nor the values of a CHAR column end with a space.
  if (target.length === undefined || /^(set|char)\b/i.test(labelOf(domain))) {
    return undefined;
  }
  const dropped = target.name === "char";
  const longer = domain.values
    ? domain.values.some(
        (value) => value.endsWith(" ") && (dropped || [...value].length > target.length!),
      )
    : dropped || charactersOf(domain) > target.length;
  return longer ? (dropped ? spacesDropped : spacesCut) : undefined;
};

/** The longest text of a number type, within which a FLOAT or DOUBLE keeps every digit. */
const floatingWidth = floatingWidths.double;

/** Whether a FLOAT or DOUBLE loses digits in a text or binary column. */
const losesDigits = (source: Source, target: TextTarget): string | undefined => {
  if (source.family !== "float" && source.family !== "double") {
    return undefined;
  }
  const narrow = "length" in target && target.length < floatingWidth;
  // A TEXT or BLOB column takes the 6 digits of a FLOAT.
  const short = source.family === "float" && (target.name in textBytes || target.name in blobBytes);
  return narrow || short ? "a FLOAT or DOUBLE is written with fewer digits" : undefined;
};

const zeroYear = "the year 0000 is written as 0";

const intoText = (
  source: Source,
  domain: SemanticValueDomain,
  target: TextTarget,
): readonly (string | undefined)[] => {
  switch (source.family) {
    case "text": {
      return [textSpaces(domain as Text, target)];
    }
    case "binary": {
      const label = labelOf(domain).toLowerCase();
      const own = /^(?:var)?binary\((\d+)\)/.exec(label)?.[1] ?? blobBytes[label];
      return target.name === "char"
        ? [spacesDropped]
        : [
            Number(own ?? Infinity) > (target.length ?? textBytes[target.name]!)
              ? spacesCut
              : undefined,
          ];
    }
    case "year": {
      return [target.length === undefined ? undefined : zeroYear];
    }
    default: {
      return [losesDigits(source, target)];
    }
  }
};

type MemberTarget = Extract<DataType, { readonly name: "enum" | "set" }>;

/** The collations tailored to no language, which equate ASCII text by letter case at most. */
const untailored = /^(?:ascii_|latin1_|utf8(?:mb3|mb4)_(?:general|unicode|0900|tolower)_)/;

const printableAscii = (value: string): boolean => !/[^\x20-\x7e]/.test(value);

const intoMember = (
  source: Source,
  domain: SemanticValueDomain,
  target: MemberTarget,
): string | undefined => {
  const index = target.name === "enum" ? "an index" : "a bitmask";
  // A date or time is no index: it is refused, or is one of the labels.
  if (isTemporal(source)) {
    return undefined;
  }
  // A JSON number is no index: its text is a label, or is refused.
  if (source.family === "json") {
    return "a JSON value is matched with a label as text, under the column's collation";
  }
  if (source.family === "binary") {
    return `a text is matched under the column's collation, or read as ${index}`;
  }
  if (source.family !== "text") {
    return `a number is read as ${index}`;
  }
  const matched = `a text is matched under the column's collation, or read as ${index}`;
  const { values } = domain as Text;
  if (!values) {
    return matched;
  }
  const binary = target.collation === "binary" || target.collation?.endsWith("_bin") === true;
  const fold = (value: string) => {
    const trimmed = value.replace(/ +$/, "");
    return binary ? trimmed : trimmed.toLowerCase();
  };
  const labels = new Set(target.values.map(fold));
  // Whether case and trailing spaces are all that the collation may ignore in an ASCII text. An
  // undeclared collation is assumed not to be tailored to a language.
  const folded = target.collation === undefined || untailored.test(target.collation);
  const asciiLabels = target.values.every(printableAscii);
  const altered = (value: string) => {
    // The empty string is the empty SET.
    if (target.values.includes(value) || (target.name === "set" && value === "")) {
      return false;
    }
    if (/^\d+$/.test(value) || (!binary && !(folded && asciiLabels && printableAscii(value)))) {
      return true;
    }
    const parts = target.name === "set" ? value.split(",") : [value];
    return parts.every((part) => labels.has(fold(part)));
  };
  return values.some(altered) ? matched : undefined;
};

/** The fewest bytes a value written from a source of a date, a time or a year takes. */
const shortest: Readonly<Partial<Record<Source["family"], number>>> = {
  date: 10,
  datetime: 19,
  time: 8,
  year: 1,
};

const intoBinary = (
  source: Source,
  domain: SemanticValueDomain,
  target: { readonly length: number },
): string | undefined => {
  const own = /^binary\((\d+)\)/i.exec(labelOf(domain))?.[1];
  const full =
    source.family === "binary"
      ? own !== undefined && Number(own) >= target.length
      : source.family === "text"
        ? (domain as Text).values?.every(
            (value) => new TextEncoder().encode(value).length >= target.length,
          ) === true
        : source.family === "decimal"
          ? source.scale > 0 && source.scale + 2 >= target.length
          : (shortest[source.family] ?? 0) >= target.length;
  return full ? undefined : `BINARY(${target.length}) pads a shorter value with zero bytes`;
};

const intoJson = (source: Source): string | undefined =>
  // A number, a date and a binary string are refused.
  source.family === "text" ? "JSON keeps the last of duplicate keys and reorders keys" : undefined;

/** How assigning a value of `domain` to a `target` column may alter it. */
const alterations = (
  source: Source,
  domain: SemanticValueDomain,
  target: DataType,
): readonly (string | undefined)[] => {
  // A TIMESTAMP is read in the session time_zone into every other type.
  if (source.family === "timestamp" && target.name !== "timestamp") {
    return [zone];
  }
  switch (target.name) {
    case "bigint":
    case "boolean":
    case "int":
    case "mediumint":
    case "smallint":
    case "tinyint": {
      return [intoInteger(source)];
    }
    case "decimal": {
      return [intoDecimal(source, target.scale)];
    }
    case "float":
    case "double": {
      return [intoFloating(source, target.name)];
    }
    case "year": {
      return [intoYear(source)];
    }
    case "date":
    case "datetime":
    case "time":
    case "timestamp": {
      return intoTemporal(source, target as TemporalTarget);
    }
    case "enum":
    case "set": {
      return [intoMember(source, domain, target)];
    }
    case "binary": {
      return [
        losesDigits(source, target),
        source.family === "year" ? zeroYear : undefined,
        intoBinary(source, domain, target),
      ];
    }
    case "json": {
      return [intoJson(source)];
    }
    case "varbinary":
    case "tinyblob":
    case "blob":
    case "mediumblob":
    case "longblob": {
      // The bytes are kept or refused.
      return [
        losesDigits(source, target),
        source.family === "year" && target.name === "varbinary" ? zeroYear : undefined,
      ];
    }
    default: {
      return intoText(source, domain, target as TextTarget);
    }
  }
};

/** A column of every modelled family, standing for a value of which nothing is known. */
const everyType: readonly DataType[] = [
  { name: "bigint" },
  { name: "bigint", unsigned: true },
  { name: "decimal", precision: 65, scale: 30 },
  { name: "float" },
  { name: "double" },
  { name: "year" },
  { name: "date" },
  { fsp: 6, name: "time" },
  { fsp: 6, name: "datetime" },
  { fsp: 6, name: "timestamp" },
  { name: "longtext" },
  { name: "longblob" },
  { name: "json" },
];

const everyValue = everyType.map((type) => domainOfType(type)!);

const coercionsOf = (
  values: ValueDomain["values"],
  target: DataType,
): readonly (string | undefined)[] => {
  // A converted value has the domain of its column, which the column keeps.
  const own = (domainOfType(target) ?? null) as SchemaValue;
  return (values === "anything" ? everyValue : values).flatMap((domain) => {
    if (schemaValueEqual(domain as unknown as SchemaValue, own)) {
      return [];
    }
    const source = sourceOf(domain);
    return source ? alterations(source, domain, target) : coercionsOf("anything", target);
  });
};

export const fitGuard: NonNullable<Dialect<unknown, unknown>["fitGuard"]> = ({
  column,
  model,
  source,
}: FitGuardRequest) => {
  if (model?.options[statementIgnoreOption]) {
    return { _tag: "NoGuardPossible", coercion: ignored };
  }
  const found = model?.columns.find((item) => item.key === column);
  if (!found) {
    return { _tag: "NoGuardPossible", coercion: "the column's declaration is not known" };
  }
  // A NULL the column refuses fails the statement, so only values are looked at.
  const coercions = new Set(coercionsOf(source.values, typeOf(found)));
  coercions.delete(undefined);
  // The reason with the remedy says all that the plain one does.
  if (coercions.has(writtenZone)) {
    coercions.delete(zone);
  }
  return coercions.size > 0
    ? { _tag: "NoGuardPossible", coercion: [...coercions].join("; ") }
    : { _tag: "NoGuardNeeded" };
};
