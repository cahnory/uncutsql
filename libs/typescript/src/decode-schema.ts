import { Effect, Schema } from "effect";

import { codegenDiagnosticSchema, CodegenError, relationIdentitySchema } from "@uncutsql/core";

import { typeScriptApplicationContract } from "./schema.ts";
import type {
  TypeScriptApplicationSchema,
  TypeScriptNonNullValueType,
  TypeScriptValueType,
} from "./schema.ts";
import { external, literal, primitive } from "./value-schemas.ts";

const union = <S extends Schema.Constraint>(atom: S) =>
  Schema.Struct({
    kind: Schema.Literal("union"),
    members: Schema.TupleWithRest(Schema.Tuple([atom, atom]), [atom]),
  });

const nestedValue = Schema.suspend((): Schema.Codec<TypeScriptValueType> => value);
// Kysely would print an invalid type and Effect would keep only the last key.
const properties = Schema.Array(Schema.Struct({ name: Schema.String, value: nestedValue })).check(
  Schema.makeFilter((value) => new Set(value.map(({ name }) => name)).size === value.length, {
    expected: "unique object property names",
  }),
);

const nonNullAtom = Schema.Union([
  Schema.Struct({ element: nestedValue, kind: Schema.Literal("array") }),
  Schema.Struct({ kind: Schema.Literal("object"), properties }),
  Schema.Struct({
    base: Schema.suspend((): Schema.Codec<TypeScriptNonNullValueType> => nonNull),
    identity: Schema.String,
    kind: Schema.Literal("brand"),
  }),
  Schema.Struct({ kind: Schema.Literal("binary"), name: Schema.Literal("Uint8Array") }),
  Schema.Struct({ kind: Schema.Literal("date"), name: Schema.Literal("Date") }),
  external,
  literal,
  Schema.Struct({ id: Schema.String, kind: Schema.Literal("named") }),
  Schema.Struct({ kind: Schema.Literal("primitive"), name: primitive }),
]);
const nonNull = Schema.Union([nonNullAtom, union(nonNullAtom)]);
const atom = Schema.Union([nonNullAtom, Schema.Struct({ kind: Schema.Literal("null") })]);
const value: Schema.Codec<TypeScriptValueType> = Schema.Union([atom, union(atom)]);
const write = <S extends Schema.Constraint>(omission: S) =>
  Schema.Union([
    Schema.Struct({ allowed: Schema.Literal(false) }),
    Schema.Struct({ allowed: Schema.Literal(true), omission, value }),
  ]);
const comment = Schema.optionalKey(Schema.NonEmptyString);
const column = Schema.Struct({
  comment,
  identity: Schema.Struct({ key: Schema.String, table: relationIdentitySchema }),
  insert: write(Schema.Literals(["allowed", "required"])),
  notes: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  propertyName: Schema.String,
  select: value,
  update: write(Schema.Literal("allowed")),
});
const relation = Schema.Union([
  Schema.Struct({
    columns: Schema.Array(column),
    comment,
    identity: relationIdentitySchema,
    kind: Schema.Literal("table"),
    propertyName: Schema.String,
    status: Schema.Literal("mapped"),
  }),
  Schema.Struct({
    columnNames: Schema.optionalKey(Schema.Array(Schema.String)),
    identity: relationIdentitySchema,
    kind: Schema.Literals(["table", "view"]),
    name: Schema.String,
    status: Schema.Literals(["unresolved", "unsupported"]),
  }),
]);

const applicationSchema = Schema.Struct({
  contract: Schema.Struct({
    id: Schema.Literal(typeScriptApplicationContract.id),
    // Every version-1 document is a valid version-2 document.
    version: Schema.Literals([1, typeScriptApplicationContract.version]),
  }),
  diagnostics: Schema.Array(codegenDiagnosticSchema),
  namedTypes: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, value: nonNull }),
  ),
  relations: Schema.Array(relation),
});

export const decodeTypeScriptApplicationSchema = (
  input: unknown,
): Effect.Effect<TypeScriptApplicationSchema, CodegenError> =>
  Schema.decodeUnknownEffect(applicationSchema)(input).pipe(
    Effect.map((schema) => ({ ...schema, contract: typeScriptApplicationContract })),
    Effect.mapError(
      (cause) =>
        new CodegenError({
          cause,
          code: "invalid-input",
          message: `Invalid TypeScript application schema: ${cause.message}`,
        }),
    ),
  );
