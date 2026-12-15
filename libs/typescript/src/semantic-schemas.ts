// Effect schemas of the semantic model's facts: the mapper decodes its input with them, and the
// contract's decoder the facts the contract passes through (ADR 0059).
import { Schema } from "effect";

import type { SemanticValueDomain } from "@uncutsql/core";

import { nonFiniteList, positiveInteger } from "./value-schemas.ts";

export const fact = <S extends Schema.Constraint>(value: S) =>
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("known"), value }),
    Schema.Struct({ status: Schema.Literal("unknown") }),
    Schema.Struct({ reason: Schema.String, status: Schema.Literal("conditional") }),
  ]);

const nestedDomain = Schema.suspend((): Schema.Codec<SemanticValueDomain> => domain);
const element = Schema.Struct({ domain: nestedDomain, nullable: Schema.Boolean });
const fields = Schema.Array(
  Schema.Struct({ domain: nestedDomain, name: Schema.String, nullable: Schema.Boolean }),
).check(
  Schema.makeFilter((value) => value.length > 0, { expected: "at least one struct field" }),
  Schema.makeFilter((value) => new Set(value.map(({ name }) => name)).size === value.length, {
    expected: "unique struct field names",
  }),
);

const allowedValues = Schema.Array(Schema.String).check(
  Schema.makeFilter((value) => new Set(value).size === value.length, {
    expected: "unique text values",
  }),
);

export const domain: Schema.Codec<SemanticValueDomain> = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["decimal", "integer", "real"]),
    maximum: Schema.optionalKey(Schema.String),
    minimum: Schema.optionalKey(Schema.String),
    nonFinite: Schema.optionalKey(nonFiniteList),
    precision: Schema.optionalKey(
      Schema.Struct({
        digits: Schema.Number,
        radix: Schema.Literals([2, 10]),
        scale: Schema.optionalKey(Schema.Number),
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literals(["binary", "boolean", "date", "json", "opaque", "time", "timestamp"]),
  }),
  Schema.Struct({
    class: Schema.optionalKey(Schema.String),
    kind: Schema.Literal("text"),
    maxLength: Schema.optionalKey(positiveInteger),
    values: Schema.optionalKey(allowedValues),
  }),
  Schema.Struct({
    element,
    kind: Schema.Literal("list"),
    length: Schema.optionalKey(positiveInteger),
  }),
  Schema.Struct({ fields, kind: Schema.Literal("struct") }),
  Schema.Struct({ key: nestedDomain, kind: Schema.Literal("map"), value: element }),
]);
