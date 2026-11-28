import { Schema } from "effect";

export const primitive = Schema.Literals(["bigint", "boolean", "number", "string"]);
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
