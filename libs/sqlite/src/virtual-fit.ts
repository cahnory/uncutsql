// What an R*Tree column holds without converting it (ADR 0077 Decision 9.3): SQLite silently
// converts any other value, NULL included.
import type { SemanticValueDomain, ValueExpression } from "@uncutsql/core";

/** `integer` is the `id`, `int32` a coordinate of `rtree_i32`, `float32` one of `rtree`. */
export type ExactType = "float32" | "int32" | "integer";

export const int32: SemanticValueDomain = {
  kind: "integer",
  maximum: "2147483647",
  minimum: "-2147483648",
};
const precision = { digits: 24, radix: 2 } as const;
export const float32: SemanticValueDomain = { kind: "real", precision };

export const exactDomains: Readonly<Record<ExactType, readonly SemanticValueDomain[]>> = {
  float32: [
    { kind: "real", nonFinite: ["Infinity", "-Infinity"], precision },
    // Every integer up to 2^24 is a 32-bit float; a larger literal that is one says so.
    { kind: "integer", maximum: "16777216", minimum: "-16777216" },
    { kind: "integer", precision },
  ],
  int32: [int32],
  integer: [{ kind: "integer" }],
};

/**
 * The exact type of the visible column at `index` of a table of `module`; `undefined` for a column
 * that SQLite converts nothing into. Auxiliary columns, which follow the coordinates, have no type.
 */
export const rtreeColumnType = (
  module: string,
  { type }: { readonly type: string },
  index: number,
): ExactType | undefined => {
  if (module !== "rtree" && module !== "rtree_i32") {
    return undefined;
  }
  if (index === 0) {
    return "integer";
  }
  return type ? (module === "rtree_i32" ? "int32" : "float32") : undefined;
};

const int64 = 2n ** 63n;

/** The domain of one number restated as `type` reads it; unchanged when `type` would convert it. */
const exactDomain = (domain: SemanticValueDomain, type: ExactType): SemanticValueDomain => {
  if (
    (domain.kind !== "integer" && domain.kind !== "real") ||
    domain.minimum === undefined ||
    domain.minimum !== domain.maximum
  ) {
    return domain;
  }
  const number = Number(domain.minimum);
  if (type === "float32") {
    const held =
      Math.fround(number) === number &&
      (domain.kind === "real" || BigInt(domain.minimum) === BigInt(number));
    return held ? { ...domain, precision } : domain;
  }
  // An integral REAL is the same integer.
  if (domain.kind !== "real" || !Number.isInteger(number)) {
    return domain;
  }
  const integer = BigInt(number);
  return integer >= -int64 && integer < int64
    ? { kind: "integer", maximum: String(integer), minimum: String(integer) }
    : domain;
};

const exactLiterals = (value: ValueExpression, type: ExactType): ValueExpression => {
  switch (value._tag) {
    case "Literal": {
      return value.domain ? { ...value, domain: exactDomain(value.domain, type) } : value;
    }
    case "Case": {
      return {
        ...value,
        branches: value.branches.map((branch) => ({
          ...branch,
          // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
          then: exactLiterals(branch.then, type),
        })),
        else: exactLiterals(value.else, type),
      };
    }
    default: {
      return value;
    }
  }
};

/**
 * The value written into a column of `type` as the fit checks judge it. `stored` says what SQLite
 * stores for a NULL.
 */
export const exactValue = (
  value: ValueExpression,
  type: ExactType,
  always: "NULL" | "other",
  stored: string,
): ValueExpression => {
  // Core takes a NULL that a column refuses to fail when written; this one is stored.
  if (always === "NULL") {
    return { _tag: "Literal", altered: { stored, written: "NULL" }, value: null };
  }
  // SQLite converts what an explicit CAST gives, so its author has not converted it for this column.
  return value._tag === "Convert" && value.kind === "explicit"
    ? {
        _tag: "Convert",
        ...(value.domain ? { domain: value.domain } : {}),
        failure: "garbage",
        from: value.to,
        kind: "implicit",
        mayError: false,
        to: type,
        value,
      }
    : exactLiterals(value, type);
};
