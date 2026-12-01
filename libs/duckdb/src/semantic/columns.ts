import { Result } from "effect";

import type {
  Constraint,
  DatabaseTable,
  SemanticColumn,
  SemanticDiagnostic,
  SemanticFact,
  SemanticKey,
} from "@uncutsql/core";

import { fromDataType, toDataType } from "../model/data-type.ts";
import type { DuckdbDataType } from "../model/data-type.ts";
import { foldKey } from "../model/names.ts";
import { primitiveMappings, resolveColumnType } from "./column-type.ts";

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const conditional = (reason: string) => ({ reason, status: "conditional" }) as const;
const unknown = { status: "unknown" } as const;

type TemporalName = "date" | "time" | "timestamp" | "timestamptz";
type FunctionColumn = TemporalName | "uuid" | "varchar";

/**
 * The closed list of usable function defaults (ADR 0015 Decision 3): per column type, the keyword
 * functions and the unqualified zero-argument function calls that never return NULL and cast to
 * the column type. P39 checks each pair.
 */
export const usableDefaultFunctions = {
  date: { calls: [], keywords: ["CURRENT_DATE"] },
  time: { calls: [], keywords: ["CURRENT_TIME", "LOCALTIME"] },
  timestamp: {
    calls: ["now", "get_current_timestamp"],
    keywords: ["CURRENT_TIMESTAMP", "LOCALTIMESTAMP"],
  },
  timestamptz: { calls: ["now", "get_current_timestamp"], keywords: ["CURRENT_TIMESTAMP"] },
  uuid: { calls: ["uuid", "gen_random_uuid"], keywords: [] },
  varchar: { calls: ["uuid", "gen_random_uuid"], keywords: [] },
} as const satisfies Record<
  FunctionColumn,
  { readonly calls: readonly string[]; readonly keywords: readonly string[] }
>;

type Node = { readonly _tag: string; readonly [key: string]: unknown };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const node = (value: unknown): Node | undefined =>
  isRecord(value) && typeof value["_tag"] === "string" ? (value as Node) : undefined;

/** The canonical model value of a column's `dataType`, or undefined when it is invalid. */
const modelType = (value: unknown): DuckdbDataType | undefined => {
  const syntax = fromDataType(value);
  return Result.isSuccess(syntax) ? toDataType(syntax.success) : undefined;
};

// ---------------------------------------------------------------------------
// Numerals.

/**
 * A signed decimal `±digits × 10^-scale`. `exact` when DuckDB reads the literal exactly rather
 * than as a `DOUBLE`: no exponent, and either no point (an integer type or `BIGNUM`, P38) or at
 * most 38 digits (a `DECIMAL`).
 */
interface Numeral {
  readonly digits: bigint;
  readonly exact: boolean;
  readonly negative: boolean;
  readonly scale: number;
}

/** The value of a `NumericLiteral`, or a `-`/`+` `UnaryExpression` over one. */
const numeral = (expression: Node): Numeral | undefined => {
  const signed = expression._tag === "UnaryExpression";
  if (signed && expression["operator"] !== "-" && expression["operator"] !== "+") {
    return undefined;
  }
  const operand = signed ? node(expression["operand"]) : expression;
  const text = operand?._tag === "NumericLiteral" ? operand["value"] : undefined;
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
  const digits = BigInt(`${match[1]}${fraction}`);
  const exact =
    match[3] === undefined &&
    (match[2] === undefined || (match[1] ?? "").replace(/^0+/, "").length + fraction.length <= 38);
  return {
    digits,
    exact,
    negative: signed && expression["operator"] === "-",
    scale: fraction.length - exponent,
  };
};

const power = (exponent: number): bigint => 10n ** BigInt(exponent);

/** The integral value of a numeral, or undefined when it has a fractional part. */
const integral = ({ digits, negative, scale }: Numeral): bigint | undefined => {
  if (scale > 0 && digits % power(scale) !== 0n) {
    return undefined;
  }
  const magnitude = scale > 0 ? digits / power(scale) : digits * power(-scale);
  return negative ? -magnitude : magnitude;
};

/** The numeral rounded half away from zero to `scale` places, as an integer of that scale. */
const rounded = ({ digits, negative, scale }: Numeral, places: number): bigint => {
  const magnitude =
    places >= scale
      ? digits * power(places - scale)
      : (digits * 2n + power(scale - places)) / (2n * power(scale - places));
  return negative ? -magnitude : magnitude;
};

/** The finite, normal magnitude range of `FLOAT` and `DOUBLE`. */
const realRange = (name: "double" | "float"): readonly [number, number] =>
  name === "float"
    ? [1.1754943508222875e-38, 3.4028234663852886e38]
    : [2.2250738585072014e-308, 1.7976931348623157e308];

const realValue = ({ digits, negative, scale }: Numeral, name: "double" | "float"): number => {
  const value = Number(`${negative ? "-" : ""}${digits}e${-scale}`);
  return name === "float" ? Math.fround(value) : value;
};

const integerNames = new Set([
  "tinyint",
  "smallint",
  "integer",
  "bigint",
  "hugeint",
  "utinyint",
  "usmallint",
  "uinteger",
  "ubigint",
  "uhugeint",
]);

type IntegerName = keyof typeof primitiveMappings &
  (
    | "bigint"
    | "hugeint"
    | "integer"
    | "smallint"
    | "tinyint"
    | "ubigint"
    | "uhugeint"
    | "uinteger"
    | "usmallint"
    | "utinyint"
  );

/**
 * Whether a numeral fits a numeric column (Decision 3's literal table). A `DOUBLE` literal is
 * usable only in a real column, since its binary rounding is not checked here.
 */
const numeralFits = (value: Numeral, type: DuckdbDataType): boolean => {
  if (integerNames.has(type.name)) {
    const { maximum, minimum } = primitiveMappings[type.name as IntegerName].domain;
    const exact = integral(value);
    return (
      value.exact && exact !== undefined && exact >= BigInt(minimum) && exact <= BigInt(maximum)
    );
  }
  switch (type.name) {
    case "decimal": {
      if (!value.exact) {
        return false;
      }
      // Rounded half away from zero to `s` places, |v| must stay below 10^(p−s).
      const stored = rounded(value, type.scale);
      return (stored < 0n ? -stored : stored) < power(type.precision);
    }
    case "double":
    case "float": {
      const magnitude = Math.abs(realValue(value, type.name));
      const [minimum, maximum] = realRange(type.name);
      return magnitude === 0 || (magnitude >= minimum && magnitude <= maximum);
    }
    default:
      return false;
  }
};

// ---------------------------------------------------------------------------
// Strings.

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const datePattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const timePattern = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;

const validDate = (text: string): boolean => {
  const match = datePattern.exec(text);
  if (match === null) {
    return false;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return year >= 1 && day >= 1 && day <= days;
};

const validTime = (text: string): boolean => {
  const match = timePattern.exec(text);
  return (
    match !== null && Number(match[1]) <= 23 && Number(match[2]) <= 59 && Number(match[3]) <= 59
  );
};

const validTimestamp = (text: string): boolean => {
  const parts = text.split(" ");
  return parts.length === 2 && validDate(parts[0] ?? "") && validTime(parts[1] ?? "");
};

/** Whether a string, from a `StringLiteral` or a `TypedLiteral` of the column's type, fits it. */
const stringFits = (text: string, type: DuckdbDataType): boolean => {
  switch (type.name) {
    case "varchar":
      return true;
    case "blob":
      // A backslash starts an escape when the string is cast to BLOB.
      return /^[\0-\x5b\x5d-\x7f]*$/.test(text);
    case "uuid":
      return uuidPattern.test(text);
    case "enum":
      return type.values.includes(text);
    case "date":
      return validDate(text);
    case "time":
      return validTime(text);
    case "timestamp":
    case "timestamptz":
      return validTimestamp(text);
    default:
      return false;
  }
};

/** The string of a `StringLiteral`, or of a `TypedLiteral` whose type is the column's. */
const stringOf = (expression: Node, type: DuckdbDataType): string | undefined => {
  if (expression._tag === "StringLiteral") {
    return typeof expression["value"] === "string" ? expression["value"] : undefined;
  }
  if (expression._tag === "TypedLiteral") {
    const literalType = expression["type"];
    return isRecord(literalType) &&
      literalType["name"] === type.name &&
      typeof expression["value"] === "string"
      ? expression["value"]
      : undefined;
  }
  return undefined;
};

/** `hh:mm:ss[.f]` with the fraction's trailing zeros dropped: equal times compare equal. */
const normalTime = (text: string): string => {
  const [whole = "", fraction = ""] = text.split(".");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed === "" ? whole : `${whole}.${trimmed}`;
};

// ---------------------------------------------------------------------------
// Literals.

/**
 * The stored value of a usable map key, as a comparable string, or undefined when the key is not
 * usable. Keys compare as stored values, so `1` and `1.0`, two UUID spellings or two decimals that
 * round alike are the same key and the map fails at insert ("Map keys must be unique.").
 */
const mapKey = (expression: Node, type: DuckdbDataType): string | undefined => {
  const value = numeral(expression);
  if (value !== undefined) {
    if (!numeralFits(value, type)) {
      return undefined;
    }
    if (type.name === "decimal") {
      return String(rounded(value, type.scale));
    }
    if (type.name === "double" || type.name === "float") {
      const real = realValue(value, type.name);
      return real === 0 ? "0" : String(real);
    }
    return String(integral(value));
  }
  const text = stringOf(expression, type);
  if (text === undefined || !stringFits(text, type)) {
    return undefined;
  }
  switch (type.name) {
    case "uuid":
      return text.toLowerCase();
    case "time":
      return normalTime(text);
    case "timestamp":
    case "timestamptz": {
      const [date, time] = text.split(" ");
      return `${date} ${normalTime(time ?? "")}`;
    }
    default:
      return text;
  }
};

/** Whether an item of a nested constructor is `NULL` or a literal that fits its type. */
const itemFits = (value: unknown, type: DuckdbDataType): boolean => {
  const item = node(value);
  return item !== undefined && (item._tag === "NullLiteral" || literalFits(item, type));
};

/** Whether an expression is a literal that fits the column (Decision 3's literal table). */
const literalFits = (expression: Node, type: DuckdbDataType): boolean => {
  switch (type.name) {
    case "boolean":
      return expression._tag === "BooleanLiteral";
    case "list":
    case "array": {
      const items = expression["items"];
      return (
        expression._tag === "ListConstructor" &&
        Array.isArray(items) &&
        (type.name === "list" || items.length === type.length) &&
        items.every((item) => itemFits(item, type.element))
      );
    }
    case "struct": {
      const entries = expression["entries"];
      if (expression._tag !== "StructConstructor" || !Array.isArray(entries)) {
        return false;
      }
      const seen = new Set<string>();
      return entries.every((entry: unknown) => {
        if (!isRecord(entry) || typeof entry["key"] !== "string") {
          return false;
        }
        const key = foldKey(entry["key"]);
        const field = type.fields.find((item) => foldKey(item.name) === key);
        if (field === undefined || seen.has(key)) {
          return false;
        }
        seen.add(key);
        return itemFits(entry["value"], field.type);
      });
    }
    case "map": {
      const entries = expression["entries"];
      if (expression._tag !== "MapConstructor" || !Array.isArray(entries)) {
        return false;
      }
      const seen = new Set<string>();
      return entries.every((entry: unknown) => {
        const key = isRecord(entry) ? node(entry["key"]) : undefined;
        const stored = key === undefined ? undefined : mapKey(key, type.key);
        if (stored === undefined || seen.has(stored)) {
          return false;
        }
        seen.add(stored);
        return itemFits((entry as Readonly<Record<string, unknown>>)["value"], type.value);
      });
    }
    case "interval":
    case "union":
      return false;
    default: {
      const value = numeral(expression);
      if (value !== undefined) {
        return numeralFits(value, type);
      }
      const text = stringOf(expression, type);
      return text !== undefined && stringFits(text, type);
    }
  }
};

/** Whether a function call is on the closed list for the column type. */
const functionFits = (expression: Node, type: DuckdbDataType): boolean => {
  if (!Object.hasOwn(usableDefaultFunctions, type.name)) {
    return false;
  }
  const { calls, keywords } = usableDefaultFunctions[type.name as FunctionColumn];
  const name = expression["name"];
  if (expression._tag === "KeywordFunction") {
    return (keywords as readonly unknown[]).includes(name);
  }
  return (
    expression._tag === "FunctionCall" &&
    expression["schema"] === undefined &&
    expression["distinct"] === undefined &&
    Array.isArray(expression["arguments"]) &&
    expression["arguments"].length === 0 &&
    (calls as readonly unknown[]).includes(name)
  );
};

// ---------------------------------------------------------------------------
// Defaults and policies.

type DefaultResolution = { readonly kind: SemanticColumn["default"]; readonly usable: boolean };

const resolveDefault = (
  constraint: Constraint | undefined,
  type: DuckdbDataType | undefined,
): DefaultResolution => {
  if (constraint === undefined) {
    return { kind: known("none"), usable: false };
  }
  const expression = node(constraint.properties["expression"]);
  if (expression === undefined) {
    return { kind: unknown, usable: false };
  }
  if (expression._tag === "NullLiteral") {
    return { kind: known("null"), usable: false };
  }
  return {
    kind: known("expression"),
    usable: type !== undefined && (literalFits(expression, type) || functionFits(expression, type)),
  };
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
 * The column facts of a structural table (ADR 0015 Decision 3). A column is NOT NULL with a
 * `NotNull` constraint, or as a member of the primary key of `keys` or of a `PrimaryKey`
 * constraint. A default is usable only when the model proves that omission stores a permitted
 * non-NULL value: a literal that fits the column, nested constructors included, or a function of
 * `usableDefaultFunctions`. DuckDB has no identity columns, and generated columns are virtual.
 */
export const resolveTableColumns = (
  table: DatabaseTable,
  keys: readonly SemanticKey[],
): TableColumnsResolution => {
  const primary = new Set<string>(keys.find(({ kind }) => kind === "primary")?.columns ?? []);
  for (const item of table.constraints ?? []) {
    const columns = item?.kind === "PrimaryKey" ? item.properties["columns"] : undefined;
    if (Array.isArray(columns)) {
      for (const name of columns) {
        if (typeof name === "string") {
          primary.add(name);
        }
      }
    }
  }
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

    const generated = lastOf(constraints, "Generated");
    const defaultConstraint = lastOf(constraints, "Default");
    const notNullConstraint = constraints.some((item) => item?.kind === "NotNull");
    const notNull = notNullConstraint || primary.has(column.key);

    const base = {
      identity: subject.identity,
      identityGeneration: known("none" as const),
      name: column.name,
      readNullable: known(!notNull),
      type: resolution.type,
    };

    if (generated !== undefined) {
      const conflicts = [
        ...(notNullConstraint ? ["NotNull"] : []),
        ...(defaultConstraint === undefined ? [] : ["Default"]),
      ];
      if (conflicts.length > 0) {
        const schema = table.identity.schema;
        const name = `${schema === undefined ? "" : `${quoted(schema)}.`}${quoted(table.name)}.${quoted(column.name)}`;
        diagnostics.push({
          code: "duckdb.column.conflicting-generation",
          message: `Column ${name} combines Generated and ${conflicts.join(" and ")}, which DuckDB rejects. Keep the generation expression without a NOT NULL constraint or a default.`,
          severity: "error",
          subjects: [subject],
        });
        return { ...base, ...unknownWrites, computed: unknown, default: unknown };
      }
      return {
        ...base,
        ...generatedWrites,
        computed: known({ storage: known("virtual" as const) }),
        default: known("none"),
      };
    }

    const defaultValue = resolveDefault(defaultConstraint, modelType(column.dataType));
    return {
      ...base,
      ...ordinaryWrites(notNull, defaultValue),
      computed: known(null),
      default: defaultValue.kind,
    };
  });

  return { columns, diagnostics };
};
