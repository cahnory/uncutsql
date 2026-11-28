import { Effect, Schema } from "effect";

import { codegenDiagnosticSchema, CodegenError, relationIdentitySchema } from "@uncutsql/core";

import { typeScriptApplicationContract } from "./schema.ts";
import type { TypeScriptApplicationSchema, TypeScriptNonNullValueType } from "./schema.ts";
import { external, literal, primitive } from "./value-schemas.ts";

const union = <S extends Schema.Constraint>(atom: S) =>
  Schema.Struct({
    kind: Schema.Literal("union"),
    members: Schema.TupleWithRest(Schema.Tuple([atom, atom]), [atom]),
  });

const nonNullAtom = Schema.Union([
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
const value = Schema.Union([atom, union(atom)]);
const write = <S extends Schema.Constraint>(omission: S) =>
  Schema.Union([
    Schema.Struct({ allowed: Schema.Literal(false) }),
    Schema.Struct({ allowed: Schema.Literal(true), omission, value }),
  ]);
const column = Schema.Struct({
  identity: Schema.Struct({ key: Schema.String, table: relationIdentitySchema }),
  insert: write(Schema.Literals(["allowed", "required"])),
  propertyName: Schema.String,
  select: value,
  update: write(Schema.Literal("allowed")),
});
const relation = Schema.Union([
  Schema.Struct({
    columns: Schema.Array(column),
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
    version: Schema.Literal(typeScriptApplicationContract.version),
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
    Effect.mapError(
      (cause) =>
        new CodegenError({
          cause,
          code: "invalid-input",
          message: `Invalid TypeScript application schema: ${cause.message}`,
        }),
    ),
  );
