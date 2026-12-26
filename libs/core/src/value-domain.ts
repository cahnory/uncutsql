/**
 * Value domains and fit outcomes (ADR 0048 Decision 7). The dialect states the domains of literals,
 * conversion targets and columns; core combines them and never reads SQL.
 */
import { versionClass } from "./data-flow.ts";
import type { ColumnRef, Condition, ValueExpression, VersionedColumnRef } from "./data-flow.ts";
import { schemaValueEqual } from "./model.ts";
import type { SchemaValue } from "./model.ts";
import type { SemanticValueDomain } from "./semantic.ts";

/** What a value may be. */
export interface ValueDomain {
  readonly null: "never" | "maybe" | "always";
  /** The possible non-null values; none matter when `null` is `always`. */
  readonly values: "anything" | readonly SemanticValueDomain[];
}

/** A column's valid values. */
export interface ColumnDomain {
  /**
   * Conditions every written value must satisfy, as a domain's `CHECK` constraints do (ADR 0057
   * Decision 7.3). The written value is the column `writtenValue`. A check passes when it is true
   * or NULL, as SQL has it. A condition that cannot be evaluated is `OpaqueCondition`.
   */
  readonly checks?: readonly Condition[];
  /** False under `NOT NULL` or a primary key. */
  readonly nullable: boolean;
  /**
   * The domains the column keeps intact, or `anything` when none is known. A list holding an
   * `opaque` domain without a `class` counts as `anything`.
   */
  readonly values: "anything" | readonly SemanticValueDomain[];
}

/** The value a `ColumnDomain.checks` condition reads: the one being written. */
export const writtenValue: ColumnRef = { column: "value", table: { name: "VALUE" } };

export type FitOutcome =
  | { readonly _tag: "Fits" }
  /** Neither proven to fit nor proven not to. */
  | { readonly _tag: "MayNotFit"; readonly reason: string }
  /** No possible value fits. */
  | { readonly _tag: "NeverFits"; readonly reason: string };

type Null = ValueDomain["null"];
type NumericDomain = Extract<SemanticValueDomain, { kind: "decimal" | "integer" | "real" }>;
type TextDomain = Extract<SemanticValueDomain, { kind: "text" }>;
type Call = Extract<ValueExpression, { _tag: "Call" }>;
type Lookup = (column: VersionedColumnRef) => ValueDomain | undefined;

const anything: ValueDomain = { null: "maybe", values: "anything" };

/** NULL when any input is NULL: `always` if any is, `never` if all are. */
const strictNull = (inputs: readonly ValueDomain[]): Null => {
  if (inputs.some((input) => input.null === "always")) {
    return "always";
  }
  return inputs.every((input) => input.null === "never") ? "never" : "maybe";
};

/** The values of any one of `inputs`; an input that is always NULL adds none. */
const unionValues = (inputs: readonly ValueDomain[]): ValueDomain["values"] => {
  const found: SemanticValueDomain[] = [];
  for (const input of inputs) {
    if (input.null === "always") {
      continue;
    }
    if (input.values === "anything") {
      return "anything";
    }
    found.push(...input.values);
  }
  return found;
};

const length = (text: string) => [...text].length;

/** The most characters a value of `input` may hold; `undefined` when unbounded or unknown. */
const maxLengthOf = ({ values }: ValueDomain): number | undefined => {
  if (values === "anything") {
    return undefined;
  }
  let most = 0;
  for (const domain of values) {
    if (domain.kind !== "text") {
      return undefined;
    }
    const bound = domain.values ? Math.max(0, ...domain.values.map(length)) : domain.maxLength;
    if (bound === undefined) {
      return undefined;
    }
    most = Math.max(most, bound);
  }
  return most;
};

/** A bound of zero characters is the empty text: `maxLength` is positive. */
const text = (maxLength: number | undefined): SemanticValueDomain =>
  maxLength === 0
    ? { kind: "text", values: [""] }
    : { kind: "text", ...(maxLength === undefined ? {} : { maxLength }) };

/** The value of `value` when it is a non-negative integer literal. */
const countLiteral = (value: ValueExpression | undefined): number | undefined => {
  const domain = value?._tag === "Literal" ? value.domain : undefined;
  if (domain?.kind !== "integer" || domain.minimum === undefined) {
    return undefined;
  }
  const count = Number(domain.minimum);
  return domain.minimum === domain.maximum && Number.isSafeInteger(count) && count >= 0
    ? count
    : undefined;
};

/** The core function table. */
const callDomain = (call: Call, args: readonly ValueDomain[]): ValueDomain => {
  const [first = anything] = args;
  const strict = (domain: SemanticValueDomain): ValueDomain => ({
    null: strictNull(args),
    values: [domain],
  });
  switch (call.function) {
    case "lower":
    case "upper":
    case "trim":
    case "ltrim":
    case "rtrim": {
      return strict(text(maxLengthOf(first)));
    }
    case "substr": {
      const bounds = [maxLengthOf(first), countLiteral(call.args[2])].filter(
        (bound) => bound !== undefined,
      );
      return strict(text(bounds.length > 0 ? Math.min(...bounds) : undefined));
    }
    case "length": {
      return strict({ kind: "integer", minimum: "0" });
    }
    case "concat": {
      let sum: number | undefined = 0;
      for (const arg of args) {
        const bound = maxLengthOf(arg);
        sum = sum === undefined || bound === undefined ? undefined : sum + bound;
      }
      return strict(text(sum));
    }
    case "coalesce": {
      return {
        null: args.some((arg) => arg.null === "never")
          ? "never"
          : args.every((arg) => arg.null === "always")
            ? "always"
            : "maybe",
        values: unionValues(args),
      };
    }
    case "nullif": {
      return { null: "maybe", values: first.values };
    }
    case "identity": {
      return { null: "never", values: "anything" };
    }
    default: {
      return anything;
    }
  }
};

/** What `value` may be; `lookup` says what the columns it reads hold. */
export const domainOf = (value: ValueExpression, lookup: Lookup): ValueDomain => {
  const of = (item: ValueExpression) => domainOf(item, lookup);
  switch (value._tag) {
    case "Column": {
      // The canonical ref is forwarded: absent and 0 share the input key, a positive version keeps
      // its ordinal, and a malformed version is anything without a lookup (ADR 0065 Decision 3.5).
      switch (versionClass(value)) {
        case "input": {
          return lookup({ column: value.column, table: value.table }) ?? anything;
        }
        case "malformed": {
          return anything;
        }
        case "positive": {
          const { column, table, version } = value;
          return (
            lookup({ column, table, ...(version === undefined ? {} : { version }) }) ?? anything
          );
        }
      }
    }
    case "Null": {
      return { null: "always", values: [] };
    }
    case "Literal": {
      return { null: "never", values: value.domain ? [value.domain] : "anything" };
    }
    case "Convert": {
      const input = of(value.value);
      const converted: ValueDomain["values"] = value.domain ? [value.domain] : "anything";
      // A silently altered or unconverted value may be what went in.
      const kept = value.failure === "garbage" && input.null !== "always" ? input.values : [];
      return {
        null: value.failure === "null" && input.null === "never" ? "maybe" : input.null,
        values:
          converted === "anything" || kept === "anything" ? "anything" : [...converted, ...kept],
      };
    }
    case "Call": {
      return callDomain(value, value.args.map(of));
    }
    case "Case": {
      const results = [...value.branches.map((branch) => of(branch.then)), of(value.else)];
      const [{ null: first }] = results as [ValueDomain];
      return {
        null: results.every((result) => result.null === first) ? first : "maybe",
        values: unionValues(results),
      };
    }
    case "Opaque": {
      return anything;
    }
  }
};

/** An exact decimal string as a sign, its significant digits and the power of ten above them. */
const parseDecimal = (value: string) => {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value);
  const [, sign, whole = "", fraction = "", exponent = "0"] = match ?? [];
  const all = whole + fraction;
  if (!match || all === "") {
    return undefined;
  }
  const digits = all.replace(/^0+/, "");
  return {
    digits: digits.replace(/0+$/, ""),
    magnitude: whole.length + Number(exponent) - (all.length - digits.length),
    sign: digits === "" ? 0 : sign === "-" ? -1 : 1,
  };
};

/** The exact order of two decimal strings; `undefined` when either is not one. */
const compareDecimals = (left: string, right: string): number | undefined => {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  if (!a || !b) {
    return undefined;
  }
  if (a.sign !== b.sign || a.sign === 0) {
    return a.sign - b.sign;
  }
  if (a.magnitude !== b.magnitude) {
    return a.sign * (a.magnitude - b.magnitude);
  }
  return a.digits === b.digits ? 0 : a.sign * (a.digits < b.digits ? -1 : 1);
};

const isNumeric = (domain: SemanticValueDomain): domain is NumericDomain =>
  domain.kind === "decimal" || domain.kind === "integer" || domain.kind === "real";

const precisionContained = (value: NumericDomain, column: NumericDomain): boolean => {
  const mine = value.precision;
  const theirs = column.precision;
  if (!theirs) {
    return true;
  }
  if (!mine || mine.radix !== theirs.radix) {
    return false;
  }
  if (column.kind === "real") {
    return mine.digits <= theirs.digits;
  }
  const scale = mine.scale ?? (value.kind === "integer" ? 0 : undefined);
  const limit = theirs.scale ?? (column.kind === "integer" ? 0 : undefined);
  // Neither the fractional nor the integral digits may exceed the column's.
  return (
    scale !== undefined &&
    limit !== undefined &&
    scale <= limit &&
    mine.digits - scale <= theirs.digits - limit
  );
};

/** Whether `bound` is proven at or inside the column's `limit`, `direction` pointing outwards. */
const within = (bound: string | undefined, limit: string | undefined, direction: 1 | -1) => {
  if (limit === undefined) {
    return true;
  }
  const order = bound === undefined ? undefined : compareDecimals(bound, limit);
  return order !== undefined && order * direction <= 0;
};

const accepted = (value: string, column: TextDomain) =>
  (column.values?.includes(value) ?? true) &&
  length(value) <= (column.maxLength ?? Number.POSITIVE_INFINITY);

const classOf = (domain: SemanticValueDomain) => ("class" in domain ? domain.class : undefined);

const fractionalDigitsOf = (domain: SemanticValueDomain) =>
  "fractionalDigits" in domain ? domain.fractionalDigits : undefined;

/** Whether the value's label and fractional digits are ones the column keeps. */
const keptBy = (value: SemanticValueDomain, column: SemanticValueDomain) => {
  const label = classOf(column);
  const limit = fractionalDigitsOf(column);
  const digits = fractionalDigitsOf(value);
  return (
    (label === undefined || classOf(value) === label) &&
    (limit === undefined || (digits !== undefined && digits <= limit))
  );
};

/** The non-finite values a numeric domain keeps; none when absent. */
const nonFiniteOf = (domain: NumericDomain): readonly string[] => domain.nonFinite ?? [];

/** Whether every value of `value` is one of `column`'s. */
const contained = (value: SemanticValueDomain, column: SemanticValueDomain): boolean => {
  if (schemaValueEqual(value as unknown as SchemaValue, column as unknown as SchemaValue)) {
    return true;
  }
  if (!keptBy(value, column)) {
    return false;
  }
  if (isNumeric(value) && isNumeric(column)) {
    return (
      (value.kind === column.kind || (value.kind === "integer" && column.kind === "decimal")) &&
      within(value.minimum, column.minimum, -1) &&
      within(value.maximum, column.maximum, 1) &&
      precisionContained(value, column) &&
      nonFiniteOf(value).every((item) => nonFiniteOf(column).includes(item))
    );
  }
  if (value.kind === "text" && column.kind === "text") {
    if (value.values) {
      return value.values.every((item) => accepted(item, column));
    }
    return (
      !column.values &&
      (column.maxLength === undefined ||
        (value.maxLength !== undefined && value.maxLength <= column.maxLength))
    );
  }
  // `list`, `struct`, `map` and unlabelled `opaque` are contained only by an equal domain.
  return (
    value.kind === column.kind &&
    value.kind !== "list" &&
    value.kind !== "struct" &&
    value.kind !== "map" &&
    (value.kind !== "opaque" || classOf(column) !== undefined)
  );
};

const below = (maximum: string | undefined, minimum: string | undefined) =>
  maximum !== undefined && minimum !== undefined && (compareDecimals(maximum, minimum) ?? 0) < 0;

/** Whether no value of `value` is one of `column`'s. */
const disjoint = (value: SemanticValueDomain, column: SemanticValueDomain): boolean => {
  if (isNumeric(value) && isNumeric(column)) {
    return below(value.maximum, column.minimum) || below(column.maximum, value.minimum);
  }
  if (value.kind === "text" && column.kind === "text") {
    return value.values?.every((item) => !accepted(item, column)) ?? false;
  }
  // An unclassified type proves nothing about its values.
  return value.kind !== column.kind && value.kind !== "opaque";
};

const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;

const describe = (domain: SemanticValueDomain): string => {
  const digits = fractionalDigitsOf(domain);
  const label = classOf(domain);
  return [
    describeValues(domain),
    ...(digits === undefined ? [] : [`with at most ${digits} fractional digits`]),
    ...(label === undefined ? [] : [`(${label})`]),
  ].join(" ");
};

const describeValues = (domain: SemanticValueDomain): string => {
  if (domain.kind === "text") {
    if (domain.values) {
      return domain.values.length > 0
        ? `text ${domain.values.map(quoted).join(" or ")}`
        : "text with no value";
    }
    return domain.maxLength === undefined
      ? "text"
      : `text of at most ${domain.maxLength} characters`;
  }
  if (!isNumeric(domain)) {
    return domain.kind;
  }
  const { kind, maximum, minimum, precision } = domain;
  const digits =
    precision &&
    `(${precision.digits}${precision.scale === undefined ? "" : `,${precision.scale}`})`;
  const range =
    minimum !== undefined && minimum === maximum
      ? ` ${minimum}`
      : `${minimum === undefined ? "" : ` from ${minimum}`}${maximum === undefined ? "" : ` up to ${maximum}`}`;
  const nonFinite = nonFiniteOf(domain);
  const including = nonFinite.length === 0 ? "" : ` including ${listed(nonFinite)}`;
  return `${kind}${digits ?? ""}${range}${including}`;
};

/** Items joined as `A`, `A and B` or `A, B and C`. */
const listed = (items: readonly string[]): string =>
  items.length < 2
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

const fits: FitOutcome = { _tag: "Fits" };

const fitsValues = (value: ValueDomain, column: ColumnDomain): FitOutcome => {
  const rejectsNull = !column.nullable && value.null !== "never";
  if (value.null === "always") {
    return column.nullable
      ? fits
      : { _tag: "NeverFits", reason: "it is always NULL, and the column does not accept NULL" };
  }
  const target =
    column.values === "anything" ||
    column.values.some((domain) => domain.kind === "opaque" && domain.class === undefined)
      ? undefined
      : column.values;
  const { values } = value;
  const outside =
    target === undefined
      ? []
      : values === "anything"
        ? values
        : values.filter((domain) => !target.some((into) => contained(domain, into)));
  if (outside.length === 0 && !rejectsNull) {
    return fits;
  }
  const holds = target && `the column holds ${target.map(describe).join(" or ")}`;
  if (
    (value.null === "never" || !column.nullable) &&
    values !== "anything" &&
    values.every((domain) => target?.every((into) => disjoint(domain, into)) ?? false)
  ) {
    return {
      _tag: "NeverFits",
      reason:
        values.length > 0
          ? `it is ${values.map(describe).join(" or ")}, and ${holds}`
          : "it is always NULL, and the column does not accept NULL",
    };
  }
  if (outside.length === 0) {
    return { _tag: "MayNotFit", reason: "it may be NULL, and the column does not accept NULL" };
  }
  const possible = outside === "anything" ? "any value" : outside.map(describe).join(" or ");
  return { _tag: "MayNotFit", reason: `it may be ${possible}, and ${holds}` };
};

/**
 * The three-valued result of a condition over the written value: `t`rue, `f`alse, SQL `n`ull, or
 * `?` when it is not known.
 */
type Truth = "?" | "f" | "n" | "t";

/**
 * Whether `value` is the written-value column of a domain CHECK. Input-only proof: a positive or
 * malformed version reads statement-local content, never the value being checked.
 */
const isWritten = (value: ValueExpression) =>
  value._tag === "Column" &&
  versionClass(value) === "input" &&
  value.column === writtenValue.column &&
  value.table.name === writtenValue.table.name &&
  value.table.schema === undefined;

/** Every value of `domain` against the literal `literal`: `op` of the value over the literal. */
const compareValues = (
  domain: SemanticValueDomain,
  op: Extract<Condition, { _tag: "Compare" }>["op"],
  literal: SchemaValue,
): Truth => {
  if (domain.kind === "text") {
    // Only equality is the same under every deterministic collation.
    if ((op !== "=" && op !== "!=") || typeof literal !== "string") {
      return "?";
    }
    const same = domain.values?.map((item) => item === literal) ?? [];
    const equal =
      same.length === 0 ? "?" : same.every(Boolean) ? "t" : same.some(Boolean) ? "?" : "f";
    return op === "=" || equal === "?" ? equal : equal === "t" ? "f" : "t";
  }
  if (!isNumeric(domain) || nonFiniteOf(domain).length > 0) {
    return "?";
  }
  if (typeof literal !== "number" && typeof literal !== "string") {
    return "?";
  }
  const at = String(literal);
  const lower = domain.minimum === undefined ? undefined : compareDecimals(domain.minimum, at);
  const upper = domain.maximum === undefined ? undefined : compareDecimals(domain.maximum, at);
  if (
    (domain.minimum !== undefined && lower === undefined) ||
    (domain.maximum !== undefined && upper === undefined)
  ) {
    return "?";
  }
  // `lower` and `upper` order the smallest and the largest value against the literal.
  switch (op) {
    case "=": {
      return lower === 0 && upper === 0
        ? "t"
        : (lower !== undefined && lower > 0) || (upper !== undefined && upper < 0)
          ? "f"
          : "?";
    }
    case "!=": {
      return lower === 0 && upper === 0
        ? "f"
        : (lower !== undefined && lower > 0) || (upper !== undefined && upper < 0)
          ? "t"
          : "?";
    }
    case "<": {
      return upper !== undefined && upper < 0 ? "t" : lower !== undefined && lower >= 0 ? "f" : "?";
    }
    case "<=": {
      return upper !== undefined && upper <= 0 ? "t" : lower !== undefined && lower > 0 ? "f" : "?";
    }
    case ">": {
      return lower !== undefined && lower > 0 ? "t" : upper !== undefined && upper <= 0 ? "f" : "?";
    }
    case ">=": {
      return lower !== undefined && lower >= 0 ? "t" : upper !== undefined && upper < 0 ? "f" : "?";
    }
  }
};

const flipped = { "!=": "!=", "<": ">", "<=": ">=", "=": "=", ">": "<", ">=": "<=" } as const;

/** One scenario: the NULL, or the non-null `values`. */
type Scenario = "null" | readonly SemanticValueDomain[];

const truth = (condition: Condition, scenario: Scenario): Truth => {
  switch (condition._tag) {
    case "IsNull": {
      if (!isWritten(condition.value)) {
        return "?";
      }
      return (scenario === "null") !== condition.negated ? "t" : "f";
    }
    case "Compare": {
      const { left, op, right } = condition;
      const [value, other, direction] = isWritten(left)
        ? [left, right, op]
        : [right, left, flipped[op]];
      if (!isWritten(value)) {
        return "?";
      }
      if (other._tag === "Null" || (scenario === "null" && other._tag === "Literal")) {
        return "n";
      }
      if (other._tag !== "Literal" || scenario === "null") {
        return "?";
      }
      const results = scenario.map((domain) => compareValues(domain, direction, other.value));
      return results.length > 0 && results.every((item) => item === results[0])
        ? (results[0] ?? "?")
        : "?";
    }
    case "And": {
      const results = condition.conditions.map((item) => truth(item, scenario));
      return results.includes("f")
        ? "f"
        : results.includes("?")
          ? "?"
          : results.includes("n")
            ? "n"
            : "t";
    }
    case "Or": {
      const results = condition.conditions.map((item) => truth(item, scenario));
      return results.includes("t")
        ? "t"
        : results.includes("?")
          ? "?"
          : results.includes("n")
            ? "n"
            : "f";
    }
    case "Not": {
      const result = truth(condition.condition, scenario);
      return result === "t" ? "f" : result === "f" ? "t" : result;
    }
    case "OpaqueCondition": {
      return "?";
    }
  }
};

/** What the checks make of one scenario: `pass` (true or NULL), `fail`, or `unknown`. */
const checked = (checks: readonly Condition[], scenario: Scenario) => {
  const results = checks.map((item) => truth(item, scenario));
  return results.includes("f") ? "fail" : results.includes("?") ? "unknown" : "pass";
};

/** Whether what `value` may be is valid in `column`. */
export const fitsInto = (value: ValueDomain, column: ColumnDomain): FitOutcome => {
  const base = fitsValues(value, column);
  const { checks = [] } = column;
  if (checks.length === 0 || base._tag === "NeverFits") {
    return base;
  }
  const scenarios: Scenario[] = [
    ...(value.null !== "never" && column.nullable ? ["null" as const] : []),
    ...(value.null !== "always" && value.values !== "anything" ? [value.values] : []),
  ];
  if (value.null !== "always" && value.values === "anything") {
    return base._tag === "Fits"
      ? { _tag: "MayNotFit", reason: "it may be any value, and the domain has a CHECK constraint" }
      : base;
  }
  const outcomes = scenarios.map((scenario) => checked(checks, scenario));
  if (outcomes.length > 0 && outcomes.every((item) => item === "fail")) {
    return { _tag: "NeverFits", reason: "it fails a CHECK constraint of the column's domain" };
  }
  if (outcomes.every((item) => item === "pass")) {
    return base;
  }
  return base._tag === "Fits"
    ? { _tag: "MayNotFit", reason: "it may fail a CHECK constraint of the column's domain" }
    : base;
};
