import { Result } from "effect";

import type {
  Constraint,
  DatabaseTable,
  SemanticColumn,
  SemanticDiagnostic,
  SemanticFact,
  SemanticKey,
  SemanticValueDomain,
} from "@uncutsql/core";

import { fromDataType, toDataType } from "../model/data-type.ts";
import type { DataType } from "../model/data-type.ts";
import { resolveColumnType } from "./column-type.ts";

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const conditional = (reason: string) => ({ reason, status: "conditional" }) as const;
const unknown = { status: "unknown" } as const;

/**
 * The keyword functions that are usable expression defaults, per column type (ADR 0011,
 * Decision 2). They never return NULL and their results belong to the column type, whatever their
 * `fsp`. The lists are closed: any other keyword function is not a usable default.
 */
export const nonNullKeywordDefaults: Readonly<
  Partial<Record<DataType["name"], readonly string[]>>
> = Object.freeze({
  date: ["CURRENT_DATE", "UTC_DATE"],
  datetime: ["CURRENT_TIMESTAMP", "LOCALTIMESTAMP", "LOCALTIME", "UTC_TIMESTAMP"],
  time: ["CURRENT_TIME", "UTC_TIME"],
  timestamp: ["CURRENT_TIMESTAMP", "LOCALTIMESTAMP", "LOCALTIME", "UTC_TIMESTAMP"],
});

/**
 * The unqualified zero-argument functions that are usable expression defaults, per column type,
 * in lower case. `uuid` also needs a `char` or `varchar` length of at least 36.
 */
export const nonNullFunctionDefaults: Readonly<
  Partial<Record<DataType["name"], readonly string[]>>
> = Object.freeze({
  char: ["uuid"],
  date: ["curdate"],
  datetime: ["now", "sysdate"],
  json: ["json_array", "json_object"],
  time: ["curtime"],
  timestamp: ["now", "sysdate"],
  varchar: ["uuid"],
});

type Node = { readonly _tag: string; readonly [key: string]: unknown };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const node = (value: unknown): Node | undefined =>
  isRecord(value) && typeof value["_tag"] === "string" ? (value as Node) : undefined;

/** The canonical model value of a (possibly JSON-restored) `dataType`. */
const modelType = (value: unknown): DataType | undefined => {
  const syntax = fromDataType(value);
  if (Result.isFailure(syntax)) {
    return undefined;
  }
  try {
    const model = toDataType(syntax.success);
    return Result.isSuccess(model) ? model.success : undefined;
  } catch {
    return undefined;
  }
};

/** An exact decimal `digits × 10^-scale`, or undefined for a text that is not a numeric constant. */
const decimal = (text: unknown): { digits: bigint; scale: number } | undefined => {
  const match =
    typeof text === "string" ? /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text) : null;
  if (match === null || `${match[1]}${match[2] ?? ""}` === "") {
    return undefined;
  }
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1_000_000) {
    return undefined;
  }
  const fraction = match[2] ?? "";
  return { digits: BigInt(`${match[1]}${fraction}`), scale: fraction.length - exponent };
};

const power = (exponent: number): bigint => 10n ** BigInt(exponent);

/** The finite, normal magnitude range of each binary floating-point precision. */
const floatRange = (digits: number): readonly [number, number] =>
  digits <= 24
    ? [1.1754943508222875e-38, 3.4028234663852886e38]
    : [2.2250738585072014e-308, 1.7976931348623157e308];

/** Whether a signed numeral is stored as-is in the column domain, under strict mode. */
const numericFits = (
  domain: SemanticValueDomain,
  negative: boolean,
  { digits, scale }: { digits: bigint; scale: number },
): boolean => {
  switch (domain.kind) {
    case "integer": {
      if (scale > 0 && digits % power(scale) !== 0n) {
        return false;
      }
      const magnitude = scale > 0 ? digits / power(scale) : digits * power(-scale);
      const value = negative ? -magnitude : magnitude;
      return (
        (domain.minimum === undefined || value >= BigInt(domain.minimum)) &&
        (domain.maximum === undefined || value <= BigInt(domain.maximum))
      );
    }
    case "decimal": {
      if (domain.precision === undefined) {
        return true;
      }
      // Rounded to `s` places, |v| must stay below 10^(p-s): 2·|v|·10^s < 2·10^p − 1.
      const { digits: p, scale: s = 0 } = domain.precision;
      const limit = 2n * power(p) - 1n;
      return s >= scale
        ? 2n * digits * power(s - scale) < limit
        : 2n * digits < limit * power(scale - s);
    }
    case "real": {
      const value = Number(`${digits}e${-scale}`);
      const [minimum, maximum] = floatRange(domain.precision?.digits ?? 53);
      return value === 0 || (value >= minimum && value <= maximum);
    }
    default:
      return false;
  }
};

/** A signed numeral: a number, `±` a number, a numeric string, or `TRUE`/`FALSE` as 1/0. */
const numeral = (
  value: Node,
):
  | { readonly negative: boolean; readonly value: { digits: bigint; scale: number } }
  | undefined => {
  const signed = (text: unknown) => {
    if (typeof text !== "string") {
      return undefined;
    }
    const negative = text.startsWith("-");
    const parsed = decimal(negative || text.startsWith("+") ? text.slice(1) : text);
    return parsed === undefined ? undefined : { negative, value: parsed };
  };
  switch (value._tag) {
    case "NumericLiteral":
      return signed(value["value"]);
    case "UnaryExpression": {
      const operand = node(value["operand"]);
      const operator = value["operator"];
      if (operand?._tag !== "NumericLiteral" || (operator !== "-" && operator !== "+")) {
        return undefined;
      }
      const unsigned = decimal(operand["value"]);
      return unsigned === undefined ? undefined : { negative: operator === "-", value: unsigned };
    }
    case "StringLiteral":
      return typeof value["value"] === "string" && /^-?\d+(\.\d+)?$/.test(value["value"])
        ? signed(value["value"])
        : undefined;
    case "BooleanLiteral":
      return typeof value["value"] === "boolean"
        ? { negative: false, value: { digits: value["value"] ? 1n : 0n, scale: 0 } }
        : undefined;
    default:
      return undefined;
  }
};

const yearDomain = {
  kind: "integer",
  maximum: "2155",
  minimum: "1901",
} as const satisfies SemanticValueDomain;

/** The highest code point each charset represents. An unknown (inherited) charset is ASCII-only. */
const charsetLimit = (charset: string | undefined): number =>
  charset === "utf8mb4" ? 0x10_ffff : charset === "utf8mb3" ? 0xff_ff : 0x7f;

const representable = (text: string, limit: number): boolean =>
  [...text].every((character) => character.codePointAt(0)! <= limit);

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

const textCapacities: Readonly<Record<string, number>> = {
  blob: 65_535,
  longblob: 4_294_967_295,
  longtext: 4_294_967_295,
  mediumblob: 16_777_215,
  mediumtext: 16_777_215,
  text: 65_535,
  tinyblob: 255,
  tinytext: 255,
};

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** Whether `YYYY-MM-DD` is a valid calendar date from 1000-01-01 to 9999-12-31. */
const validDate = (year: string, month: string, day: string): boolean => {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const days = [31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return y >= 1000 && m >= 1 && m <= 12 && d >= 1 && d <= days[m - 1]!;
};

const dateText = /^(\d{4})-(\d{2})-(\d{2})$/;
const dateTimeText = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/;
const timeText = /^(-?)(\d{1,3}):(\d{2}):(\d{2})(?:\.(\d+))?$/;

/** Whether a `datetime` or `timestamp` text is stored without rounding, in range. */
const dateTimeFits = (text: string, fsp: number, timestamp: boolean): boolean => {
  const match = dateTimeText.exec(text);
  if (match === null) {
    return false;
  }
  const [, year, month, day, hour, minute, second, fraction = ""] = match;
  if (
    !validDate(year!, month!, day!) ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59 ||
    fraction.length > fsp
  ) {
    return false;
  }
  // Within these bounds the value stays in TIMESTAMP's range under every session time zone.
  const seconds = text.slice(0, 19);
  return !timestamp || (seconds >= "1970-01-02 00:00:00" && seconds <= "2038-01-18 23:59:59");
};

/** Whether a `time` text is stored without rounding, from -838:59:59 to 838:59:59. */
const timeFits = (text: string, fsp: number): boolean => {
  const match = timeText.exec(text);
  if (match === null) {
    return false;
  }
  const [, , hours, minutes, seconds, fraction = ""] = match;
  if (Number(minutes) > 59 || Number(seconds) > 59 || fraction.length > fsp) {
    return false;
  }
  const total = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  const limit = 838 * 3600 + 59 * 60 + 59;
  return total < limit || (total === limit && /^0*$/.test(fraction));
};

/** Whether a literal default stores itself in the column (ADR 0011, Decision 2, literal table). */
const literalFits = (
  value: Node,
  expression: boolean,
  column: DataType,
  domain: SemanticValueDomain | undefined,
): boolean => {
  const text = value._tag === "StringLiteral" ? value["value"] : undefined;
  const string = typeof text === "string" ? text : undefined;
  switch (column.name) {
    case "tinyint":
    case "smallint":
    case "mediumint":
    case "int":
    case "bigint":
    case "boolean":
    case "decimal":
    case "float":
    case "double":
    case "year": {
      const signed = numeral(value);
      const target = column.name === "year" ? yearDomain : domain;
      return (
        signed !== undefined &&
        target !== undefined &&
        numericFits(target, signed.negative, signed.value)
      );
    }
    case "char":
    case "varchar":
      return (
        string !== undefined &&
        [...string].length <= column.length &&
        representable(string, charsetLimit(column.charset))
      );
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
      return (
        expression &&
        string !== undefined &&
        utf8Length(string) <= textCapacities[column.name]! &&
        representable(string, charsetLimit(column.charset))
      );
    case "binary":
    case "varbinary":
      return string !== undefined && representable(string, 0x7f) && string.length <= column.length;
    case "tinyblob":
    case "blob":
    case "mediumblob":
    case "longblob":
      return (
        expression &&
        string !== undefined &&
        representable(string, 0x7f) &&
        string.length <= textCapacities[column.name]!
      );
    case "enum":
      return string !== undefined && column.values.includes(string);
    case "set":
      return (
        string !== undefined &&
        (string === "" || string.split(",").every((item) => column.values.includes(item)))
      );
    case "date": {
      const match = string === undefined ? null : dateText.exec(string);
      return match !== null && validDate(match[1]!, match[2]!, match[3]!);
    }
    case "datetime":
    case "timestamp":
      return string !== undefined && dateTimeFits(string, column.fsp, column.name === "timestamp");
    case "time":
      return string !== undefined && timeFits(string, column.fsp);
    case "json":
      return false;
  }
};

/** Whether an expression default is a function of the closed lists for the column type. */
const functionFits = (expression: Node, column: DataType): boolean => {
  if (expression._tag === "KeywordFunction") {
    const name = typeof expression["name"] === "string" ? expression["name"].toUpperCase() : "";
    return nonNullKeywordDefaults[column.name]?.includes(name) ?? false;
  }
  if (
    expression._tag !== "FunctionCall" ||
    expression["database"] !== undefined ||
    expression["distinct"] !== undefined ||
    !Array.isArray(expression["arguments"]) ||
    expression["arguments"].length !== 0 ||
    typeof expression["name"] !== "string"
  ) {
    return false;
  }
  const name = expression["name"].toLowerCase();
  if (name === "uuid" && "length" in column && column.length < 36) {
    return false;
  }
  return nonNullFunctionDefaults[column.name]?.includes(name) ?? false;
};

type DefaultResolution = { readonly kind: SemanticColumn["default"]; readonly usable: boolean };

const isNow = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 6;

/** The default kind and whether omission provably stores a permitted non-NULL value. */
const resolveDefault = (
  constraint: Constraint | undefined,
  column: DataType | undefined,
  domain: SemanticValueDomain | undefined,
): DefaultResolution => {
  if (constraint === undefined) {
    return { kind: known("none"), usable: false };
  }
  const properties = isRecord(constraint.properties) ? constraint.properties : {};
  const literal = node(properties["literal"]);
  const expression = node(properties["expression"]);
  const now = properties["now"];
  const value = literal ?? expression;
  if (value === undefined) {
    return isNow(now)
      ? {
          kind: known("expression"),
          usable:
            (column?.name === "datetime" || column?.name === "timestamp") && column.fsp === now,
        }
      : { kind: unknown, usable: false };
  }
  if (value._tag === "NullLiteral") {
    return { kind: known("null"), usable: false };
  }
  const usable =
    column !== undefined &&
    (literalFits(value, literal === undefined, column, domain) ||
      (literal === undefined && functionFits(value, column)));
  return { kind: known("expression"), usable };
};

const resolveComputed = (constraint: Constraint): SemanticColumn["computed"] => {
  const storage = isRecord(constraint.properties) ? constraint.properties["storage"] : undefined;
  return known({
    storage:
      storage === "STORED" ? known("stored") : storage === "VIRTUAL" ? known("virtual") : unknown,
  });
};

type WritePolicies = Pick<SemanticColumn, "insert" | "update">;

const generatedWrites: WritePolicies = {
  insert: { allowed: known(false), explicitNull: known("rejected"), omission: known("allowed") },
  update: { allowed: known(false), explicitNull: known("rejected") },
};
const unknownWrites: WritePolicies = {
  insert: { allowed: unknown, explicitNull: unknown, omission: unknown },
  update: { allowed: unknown, explicitNull: unknown },
};

/** The server stores an AUTO_INCREMENT column NOT NULL, so an update to NULL is rejected. */
const autoIncrementWrites: WritePolicies = {
  insert: {
    allowed: known(true),
    explicitNull: known("generates-value"),
    omission: known("allowed"),
  },
  update: { allowed: known(true), explicitNull: known("rejected") },
};

const ordinaryWrites = (notNull: boolean, { kind, usable }: DefaultResolution): WritePolicies => {
  const explicitNull = known(notNull ? ("rejected" as const) : ("accepted" as const));
  const omission: SemanticColumn["insert"]["omission"] =
    kind.status !== "known"
      ? unknown
      : !notNull || usable
        ? known("allowed")
        : kind.value === "expression"
          ? conditional(
              "Omission depends on the default expression evaluating to a permitted non-NULL value.",
            )
          : known("required");
  return {
    insert: { allowed: known(true), explicitNull, omission },
    update: { allowed: known(true), explicitNull },
  };
};

const lastOf = (constraints: readonly Constraint[], kind: string): Constraint | undefined =>
  constraints.findLast((item) => item?.kind === kind);

const quoted = (name: unknown): string => JSON.stringify(String(name));

export interface TableColumnsResolution {
  readonly columns: readonly SemanticColumn[];
  /** Column diagnostics with their column subject: type diagnostics and conflicting generation. */
  readonly diagnostics: readonly SemanticDiagnostic[];
}

/**
 * The column facts of a structural table (ADR 0011, Decision 2), under the insert-time rule: a
 * default is usable only when the model alone proves that omission stores a permitted non-NULL
 * value. Primary-key columns carry `NotNull` in the model, so the keys are not consulted.
 */
export const resolveTableColumns = (
  table: DatabaseTable,
  _keys: readonly SemanticKey[],
): TableColumnsResolution => {
  const diagnostics: SemanticDiagnostic[] = [];

  const columns = table.columns.map((column): SemanticColumn => {
    const constraints: readonly Constraint[] = Array.isArray(column.constraints)
      ? column.constraints
      : [];
    const subject = {
      identity: { key: column.key, table: table.identity },
      kind: "column",
    } as const;
    const resolution = resolveColumnType(column.dataType);
    for (const diagnostic of resolution.diagnostics) {
      diagnostics.push({ ...diagnostic, subjects: [subject] });
    }
    const { type } = resolution;
    // The possible values: `boolean` stores any `tinyint`.
    const domain =
      type.possibleValues.status === "known" ? type.possibleValues.value[0] : undefined;
    const dataType = modelType(column.dataType);

    const autoIncrement = lastOf(constraints, "AutoIncrement");
    const generated = lastOf(constraints, "Generated");
    const defaultConstraint = lastOf(constraints, "Default");
    const notNull = constraints.some((item) => item?.kind === "NotNull");

    const declared = [
      ["AutoIncrement", autoIncrement],
      ["Generated", generated],
      ["Default", defaultConstraint],
    ].flatMap(([kind, item]) => (item === undefined ? [] : [kind as string]));

    // AUTO_INCREMENT implies NOT NULL: the server stores the column NOT NULL (probe 10).
    const base = {
      identity: subject.identity,
      name: column.name,
      readNullable: known(!notNull && autoIncrement === undefined),
      type,
    };

    if (declared.length > 1) {
      const schema = table.identity.schema;
      const name = `${schema === undefined ? "" : `${quoted(schema)}.`}${quoted(table.name)}.${quoted(column.name)}`;
      diagnostics.push({
        code: "mysql.column.conflicting-generation",
        message: `Column ${name} combines ${declared.slice(0, -1).join(", ")} and ${declared.at(-1)}, which MySQL rejects. Keep at most one of an AUTO_INCREMENT, a generation expression and a default.`,
        severity: "error",
        subjects: [subject],
      });
      return {
        ...base,
        ...unknownWrites,
        computed: unknown,
        default: unknown,
        identityGeneration: unknown,
      };
    }

    if (autoIncrement !== undefined) {
      return {
        ...base,
        ...autoIncrementWrites,
        computed: known(null),
        default: known("none"),
        identityGeneration: known("by-default"),
      };
    }

    if (generated !== undefined) {
      return {
        ...base,
        ...generatedWrites,
        computed: resolveComputed(generated),
        default: known("none"),
        identityGeneration: known("none"),
      };
    }

    const defaultValue = resolveDefault(defaultConstraint, dataType, domain);
    return {
      ...base,
      ...ordinaryWrites(notNull, defaultValue),
      computed: known(null),
      default: defaultValue.kind,
      identityGeneration: known("none"),
    };
  });

  return { columns, diagnostics };
};
