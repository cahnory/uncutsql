import { Effect, Schema } from "effect";

import { CodegenError, relationIdentitySchema } from "@uncutsql/core";
import type { MapperPlugin, SemanticDatabaseSchema, SemanticValueDomain } from "@uncutsql/core";

import { applyTypeScriptBrands } from "./brand-mapping.ts";
import { decodeTypeScriptMapperOptions, resolveTypeScriptProfile } from "./profile.ts";
import type { TypeScriptMapperOptions } from "./profile.ts";
import { typeScriptApplicationContract } from "./schema.ts";
import type { TypeScriptApplicationSchema } from "./schema.ts";
import { mapTypeScriptValues } from "./value-mapping.ts";

const fact = <S extends Schema.Constraint>(value: S) =>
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

const domain: Schema.Codec<SemanticValueDomain> = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["decimal", "integer", "real"]),
    maximum: Schema.optionalKey(Schema.String),
    minimum: Schema.optionalKey(Schema.String),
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
  Schema.Struct({ kind: Schema.Literal("text"), values: Schema.optionalKey(allowedValues) }),
  Schema.Struct({
    element,
    kind: Schema.Literal("list"),
    length: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  Schema.Struct({ fields, kind: Schema.Literal("struct") }),
  Schema.Struct({ key: nestedDomain, kind: Schema.Literal("map"), value: element }),
]);

const comment = Schema.optionalKey(Schema.NonEmptyString);
const writePolicy = {
  allowed: fact(Schema.Boolean),
  explicitNull: fact(Schema.Literals(["accepted", "generates-value", "rejected"])),
};
const column = Schema.Struct({
  comment,
  computed: fact(
    Schema.NullOr(Schema.Struct({ storage: fact(Schema.Literals(["stored", "virtual"])) })),
  ),
  default: fact(Schema.Literals(["expression", "none", "null"])),
  identity: Schema.Struct({ key: Schema.String, table: relationIdentitySchema }),
  identityGeneration: fact(Schema.Literals(["always", "by-default", "none"])),
  insert: Schema.Struct({
    ...writePolicy,
    omission: fact(Schema.Literals(["allowed", "required"])),
  }),
  name: Schema.String,
  readNullable: fact(Schema.Boolean),
  type: Schema.Struct({
    declared: fact(Schema.NullOr(domain)),
    enforcement: fact(Schema.Literals(["advisory", "enforced", "unconstrained"])),
    possibleValues: fact(Schema.Array(domain)),
  }),
  update: Schema.Struct(writePolicy),
});
const columnKeys = Schema.Array(Schema.String);
const foreignKey = Schema.Struct({
  columns: columnKeys,
  target: Schema.Union([
    Schema.Struct({
      columns: columnKeys,
      status: Schema.Literal("resolved"),
      table: relationIdentitySchema,
    }),
    Schema.Struct({
      columnNames: Schema.optionalKey(columnKeys),
      name: Schema.String,
      status: Schema.Literal("unresolved"),
      table: relationIdentitySchema,
    }),
  ]),
});
const relation = {
  comment,
  identity: relationIdentitySchema,
  kind: Schema.Literals(["table", "view"]),
  name: Schema.String,
};
const semanticSchema = Schema.Struct({
  relations: Schema.Array(
    Schema.Union([
      Schema.Struct({
        ...relation,
        columns: Schema.Array(column),
        foreignKeys: Schema.Array(foreignKey),
        keys: Schema.Array(
          Schema.Struct({ columns: columnKeys, kind: Schema.Literals(["primary", "unique"]) }),
        ),
        status: Schema.Literal("resolved"),
      }),
      Schema.Struct({
        ...relation,
        columnNames: Schema.optionalKey(columnKeys),
        status: Schema.Literals(["unresolved", "unsupported"]),
      }),
    ]),
  ),
});
const decodeInput = Schema.decodeUnknownEffect(semanticSchema);

export const mapper: MapperPlugin<
  SemanticDatabaseSchema,
  TypeScriptApplicationSchema,
  TypeScriptMapperOptions,
  CodegenError
> = {
  decodeInput: (value) =>
    decodeInput(value).pipe(
      Effect.mapError(
        (cause) =>
          new CodegenError({
            cause,
            code: "invalid-input",
            message: `Invalid TypeScript mapper input: ${cause.message}`,
          }),
      ),
    ),
  decodeOptions: decodeTypeScriptMapperOptions,
  descriptor: { name: "typescript", output: typeScriptApplicationContract },
  map: (input, options) =>
    Effect.gen(function* () {
      const profile = yield* resolveTypeScriptProfile(input, options);
      const values = yield* mapTypeScriptValues(input, profile);
      const schema = yield* applyTypeScriptBrands(input, values, profile);
      return { diagnostics: schema.diagnostics, schema };
    }),
};
