/**
 * The fit guard hook (ADR 0049 Decision 2, option (b)). PostgreSQL enforces every column domain, so
 * a value is stored as a valid one, altered or not, or the statement fails: no answer is a `Guard`.
 * The table of reasons is in `DEVELOPMENT.md`.
 */
import type { Dialect, FitGuardRequest, SemanticValueDomain } from "@uncutsql/core";

import { assignable, precisionOf, silentlyAlters } from "./migration/casts.ts";
import { isEnumDataType } from "./model/data-type.ts";
import type { DataType, DataTypeName } from "./model/data-type.ts";
import { columnTypeDomains } from "./semantic/column-type.ts";

const sessionText =
  "the text of a float, date, timestamp, interval or bytea value depends on session settings (extra_float_digits, DateStyle, IntervalStyle, TimeZone, bytea_output)";

/** The types whose output follows a session setting. */
const sessionDependent: ReadonlySet<string> = new Set<DataTypeName>([
  "bytea",
  "date",
  "double precision",
  "interval",
  "real",
  "timestamp with time zone",
  "timestamp without time zone",
]);

const readsZone =
  "the value is read in the session's TimeZone (write the conversion with AT TIME ZONE)";
const dropsDate = "the date is dropped";

/** What a conversion between two temporal types does, by `source→target`. */
const temporalChanges: Readonly<Record<string, string>> = {
  "date→timestamp with time zone": readsZone,
  "interval→time without time zone": "the days and months of the interval are dropped",
  "timestamp without time zone→date": "the time of day is dropped",
  "timestamp without time zone→timestamp with time zone": readsZone,
  "timestamp without time zone→time without time zone": dropsDate,
  "timestamp with time zone→date": "the time of day is dropped, in the session's TimeZone",
  "timestamp with time zone→timestamp without time zone":
    "the local time of the session's TimeZone is stored (write the conversion with AT TIME ZONE)",
  "timestamp with time zone→time without time zone": dropsDate,
  "timestamp with time zone→time with time zone": dropsDate,
  "time without time zone→time with time zone": readsZone,
  "time with time zone→time without time zone":
    "the time zone offset is dropped (write the conversion with AT TIME ZONE)",
};

/** How `numeric` rounds what it is assigned; `undefined` when it only keeps or overflows. */
const numericRounding = (source: DataType, target: DataType): string | undefined => {
  if (source.name !== "numeric") {
    return "a float converted to numeric keeps 6 or 15 significant digits";
  }
  const scale = target.modifiers?.[1];
  const held = source.modifiers?.[1];
  return scale !== undefined && (held === undefined || held > scale)
    ? `numeric rounds to the column's scale of ${scale}`
    : undefined;
};

/**
 * How assigning a `source` value to a `target` column may alter it; `undefined` when the engine
 * keeps it or fails. Both types are scalar.
 */
const conversion = (source: DataType, target: DataType): string | undefined => {
  if (isEnumDataType(target)) {
    return undefined;
  }
  // `citext` is a string type, which any type enters through its output function.
  if (["character", "character varying", "citext", "text"].includes(target.name)) {
    return sessionDependent.has(source.name) ? sessionText : undefined;
  }
  // Without an assignment cast the statement fails.
  if (!assignable(source, target) || !silentlyAlters(source, target, "implicit")) {
    return undefined;
  }
  switch (target.name) {
    case "bigint":
    case "integer":
    case "smallint": {
      return source.name === "numeric" && source.modifiers?.[1] === 0
        ? undefined
        : "a fraction is rounded to a whole number";
    }
    case "numeric": {
      return numericRounding(source, target);
    }
    case "double precision":
    case "real": {
      return `${target.name} rounds to the nearest value it holds`;
    }
    case "jsonb": {
      return "jsonb keeps the last of duplicate keys and reorders keys";
    }
    default: {
      if (
        source.name === target.name ||
        (source.name === "time without time zone" && target.name === "interval")
      ) {
        return precisionOf(source) > precisionOf(target)
          ? `fractional seconds are rounded to ${precisionOf(target)} digits`
          : undefined;
      }
      return temporalChanges[`${source.name}→${target.name}`];
    }
  }
};

/** The type whose values `domain` describes; `undefined` when it names none. */
const typeOf = (domain: SemanticValueDomain): DataType | undefined => {
  const label = "class" in domain ? domain.class?.replace("postgresql:", "") : undefined;
  const digits = "fractionalDigits" in domain ? domain.fractionalDigits : undefined;
  const modifiers = digits === undefined ? {} : { modifiers: [digits] };
  switch (domain.kind) {
    case "binary": {
      return { name: "bytea" };
    }
    case "boolean":
    case "date": {
      return { name: domain.kind };
    }
    case "decimal": {
      const { precision } = domain;
      return {
        name: "numeric",
        ...(precision ? { modifiers: [precision.digits, precision.scale ?? 0] } : {}),
      };
    }
    case "integer": {
      const bits = domain.precision?.digits;
      return { name: bits === 16 ? "smallint" : bits === 32 ? "integer" : "bigint" };
    }
    case "json": {
      return { name: label === "jsonb" ? "jsonb" : "json" };
    }
    case "real": {
      return { name: domain.precision?.digits === 24 ? "real" : "double precision" };
    }
    case "text": {
      return {
        name:
          label === "uuid" || (label !== undefined && Object.hasOwn(columnTypeDomains, label))
            ? (label as DataTypeName)
            : "text",
      };
    }
    case "time": {
      return {
        name: label === "timetz" ? "time with time zone" : "time without time zone",
        ...modifiers,
      };
    }
    case "timestamp": {
      return {
        name: label === "timestamptz" ? "timestamp with time zone" : "timestamp without time zone",
        ...modifiers,
      };
    }
    default: {
      return label === "interval" ? { name: "interval", ...modifiers } : undefined;
    }
  }
};

/** Whether a text of `domain` may exceed `length` by spaces alone, which are then cut. */
const exceedsBySpaces = (domain: SemanticValueDomain, length: number): boolean => {
  if (domain.kind !== "text" || domain.class !== undefined) {
    return false;
  }
  if (!domain.values) {
    return domain.maxLength === undefined || domain.maxLength > length;
  }
  return domain.values.some((value) => {
    const excess = [...value].slice(length);
    return excess.length > 0 && excess.every((character) => character === " ");
  });
};

/** How storing a value of `domain` in a `target` column may alter it. */
const alterations = (
  domain: SemanticValueDomain,
  target: DataType,
): readonly (string | undefined)[] => {
  const source = typeOf(domain);
  const bounded = target.name === "character" || target.name === "character varying";
  const length = bounded ? target.modifiers?.[0] : undefined;
  return [
    source && conversion(source, target),
    length !== undefined && exceedsBySpaces(domain, length)
      ? `trailing spaces beyond ${length} characters are cut`
      : undefined,
  ];
};

/** A value of every built-in type, standing for a value of which nothing is known. */
const everyValue = Object.entries(columnTypeDomains).map(([name, domainOf]) =>
  domainOf({ name: name as DataTypeName }),
);

/** The coercions of an unknown value; an array converts each element as a scalar does. */
const anyValue = ({ dimensions: _, ...element }: DataType): readonly (string | undefined)[] => {
  const type = element as DataType;
  if (isEnumDataType(type)) {
    return [];
  }
  return type.schema !== undefined && type.name !== "citext"
    ? [`the casts of extension type ${type.name} are not modeled`]
    : everyValue.flatMap((domain) => alterations(domain, type));
};

export const fitGuard: NonNullable<Dialect<unknown, unknown>["fitGuard"]> = ({
  column,
  model,
  source,
}: FitGuardRequest) => {
  const type = model?.columns.find((item) => item.name === column)?.dataType as unknown as
    | DataType
    | null
    | undefined;
  if (!type) {
    return { _tag: "NoGuardPossible", coercion: "the column's declaration is not known" };
  }
  // A NULL the column refuses fails the statement, so only values are looked at.
  const coercions = new Set(
    source.values === "anything"
      ? anyValue(type)
      : source.values.flatMap((domain) => {
          if (!typeOf(domain)) {
            return anyValue(type);
          }
          // A scalar of a known type enters no array column: the statement fails.
          return type.dimensions === undefined ? alterations(domain, type) : [];
        }),
  );
  coercions.delete(undefined);
  return coercions.size > 0
    ? { _tag: "NoGuardPossible", coercion: [...coercions].join("; ") }
    : { _tag: "NoGuardNeeded" };
};
