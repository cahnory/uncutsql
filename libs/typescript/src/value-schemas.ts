import { Schema } from "effect";

export const primitive = Schema.Literals(["bigint", "boolean", "number", "string"]);
export const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));
/** An integer in its one decimal spelling: no exponent, leading zero or plus sign. */
export const exactInteger = /^-?(0|[1-9]\d*)$/;
export const nonFiniteOrder = ["NaN", "Infinity", "-Infinity"] as const;
/** The non-finite values a numeric domain keeps: non-empty, unique, in `nonFiniteOrder`. */
export const nonFiniteList = Schema.Array(Schema.Literals(nonFiniteOrder)).check(
  Schema.makeFilter((value) => value.length > 0, { expected: "at least one non-finite value" }),
  Schema.makeFilter((value) => new Set(value).size === value.length, {
    expected: "unique non-finite values",
  }),
  Schema.makeFilter(
    (value) => value.join() === nonFiniteOrder.filter((item) => value.includes(item)).join(),
    { expected: "non-finite values in the order NaN, Infinity, -Infinity" },
  ),
);
const importMetadata = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0 && !value.includes("\0"), {
    expected: "nonblank import metadata without NUL characters",
  }),
);
export const external = Schema.Struct({
  kind: Schema.Literal("external"),
  reference: Schema.Struct({
    exportName: importMetadata,
    moduleSpecifier: importMetadata,
  }),
});
export const literal = Schema.Struct({
  kind: Schema.Literal("literal"),
  value: Schema.Union([Schema.Finite, Schema.String, Schema.Boolean, Schema.BigInt]),
});
