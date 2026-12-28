import { Effect, Schema } from "effect";

import { codegenDiagnosticSchema, CodegenError, relationIdentitySchema } from "@uncutsql/core";

import { typeScriptApplicationContract } from "./schema.ts";
import type {
  TypeScriptApplicationSchema,
  TypeScriptLimits,
  TypeScriptNonNullValueType,
  TypeScriptValueType,
} from "./schema.ts";
import { domain, fact } from "./semantic-schemas.ts";
import {
  exactInteger,
  external,
  literal,
  nonFiniteList,
  positiveInteger,
} from "./value-schemas.ts";
import { mapChildValues } from "./value-walk.ts";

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

const brand = Schema.Struct({
  base: Schema.suspend((): Schema.Codec<TypeScriptNonNullValueType> => nonNull),
  identity: Schema.String,
  kind: Schema.Literal("brand"),
});
const named = Schema.Struct({ id: Schema.String, kind: Schema.Literal("named") });
// Neither struct accepts the other's names, so an invalid `nonFinite` is never stripped.
const primitives = [
  Schema.Struct({
    kind: Schema.Literal("primitive"),
    name: Schema.Literal("number"),
    nonFinite: Schema.optionalKey(nonFiniteList),
  }),
  Schema.Struct({
    kind: Schema.Literal("primitive"),
    name: Schema.Literals(["bigint", "boolean", "string"]),
  }),
] as const;

type PrimitiveName = "bigint" | "boolean" | "number" | "string";
const limitBases: Record<keyof TypeScriptLimits, readonly PrimitiveName[]> = {
  decimal: ["number", "string"],
  integer: ["number"],
  maximum: ["number", "bigint"],
  maxLength: ["string"],
  minimum: ["number", "bigint"],
};

/** Why `limits` cannot apply to a primitive, if they cannot. */
const limitsIssue = (limits: TypeScriptLimits, base: PrimitiveName): string | undefined => {
  for (const field of Object.keys(limits) as (keyof TypeScriptLimits)[]) {
    if (!limitBases[field].includes(base)) {
      return `no ${field} limit on a ${base}`;
    }
  }
  const bounds = [limits.minimum, limits.maximum].filter((bound) => bound !== undefined);
  return base === "number" && !bounds.every((bound) => Number.isSafeInteger(Number(bound)))
    ? "safe integer bounds on a number"
    : undefined;
};

/** Why `limits` cannot apply to a brand, whose base must be one primitive. */
const brandLimitsIssue = (
  limits: TypeScriptLimits,
  { base }: { readonly base: TypeScriptNonNullValueType },
): string | undefined =>
  base.kind === "primitive"
    ? limitsIssue(limits, base.name)
    : "a limited brand with a primitive base";

const bound = Schema.String.check(
  Schema.isPattern(exactInteger, { expected: "an exact integer string" }),
);
const limits = Schema.Struct({
  decimal: Schema.optionalKey(
    Schema.Struct({
      digits: positiveInteger,
      scale: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  integer: Schema.optionalKey(Schema.Literal(true)),
  maximum: Schema.optionalKey(bound),
  maxLength: Schema.optionalKey(positiveInteger),
  minimum: Schema.optionalKey(bound),
}).check(Schema.makeFilter((value) => Object.keys(value).length > 0, { expected: "a limit" }));
// A named base is resolved against the whole document, below.
const limited = Schema.Struct({
  kind: Schema.Literal("limited"),
  limits,
  value: Schema.Union([...primitives, brand, named]),
}).check(
  Schema.makeFilter(({ limits, value }) => {
    if (value.kind === "named") {
      return undefined;
    }
    return value.kind === "brand"
      ? brandLimitsIssue(limits, value)
      : limitsIssue(limits, value.name);
  }),
);

const nonNullAtom = Schema.Union([
  Schema.Struct({ element: nestedValue, kind: Schema.Literal("array") }),
  Schema.Struct({ kind: Schema.Literal("object"), properties }),
  brand,
  Schema.Struct({ kind: Schema.Literal("binary"), name: Schema.Literal("Uint8Array") }),
  Schema.Struct({ kind: Schema.Literal("date"), name: Schema.Literal("Date") }),
  external,
  limited,
  literal,
  named,
  ...primitives,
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
const hiddenColumnFields = {
  database: Schema.Struct({ declared: fact(Schema.NullOr(domain)) }),
  identity: Schema.Struct({ key: Schema.String, table: relationIdentitySchema }),
  notes: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  propertyName: Schema.String,
  select: value,
};
const hiddenColumn = Schema.Struct({ ...hiddenColumnFields, select: Schema.optionalKey(value) });
const column = Schema.Struct({
  ...hiddenColumnFields,
  comment,
  insert: write(Schema.Literals(["allowed", "required"])),
  update: write(Schema.Literal("allowed")),
});
const relation = Schema.Union([
  Schema.Struct({
    columns: Schema.Array(column),
    comment,
    foreignKeys: Schema.Array(
      Schema.Struct({
        columns: Schema.Array(Schema.String),
        name: Schema.optionalKey(Schema.String),
        target: Schema.Struct({
          columns: Schema.Array(Schema.String),
          table: relationIdentitySchema,
        }),
      }),
    ),
    hiddenColumns: Schema.optionalKey(Schema.Array(hiddenColumn)),
    identity: relationIdentitySchema,
    keys: Schema.Array(
      Schema.Struct({
        columns: Schema.Array(Schema.String),
        kind: Schema.Literals(["primary", "unique"]),
      }),
    ),
    kind: Schema.Literals(["table", "virtualTable"]),
    propertyName: Schema.String,
    status: Schema.Literal("mapped"),
  }),
  Schema.Struct({
    columnNames: Schema.optionalKey(Schema.Array(Schema.String)),
    identity: relationIdentitySchema,
    kind: Schema.Literals(["table", "view", "virtualTable"]),
    name: Schema.String,
    status: Schema.Literals(["unresolved", "unsupported"]),
  }),
]);

/** The first limit on a named reference that its brand cannot carry. Unknown ids pass. */
const namedLimitsIssue = ({
  namedTypes,
  relations,
}: Pick<TypeScriptApplicationSchema, "namedTypes" | "relations">): string | undefined => {
  const definitions = new Map(namedTypes.map(({ id, value }) => [id, value]));
  let issue: string | undefined;
  const visit = <Value extends TypeScriptValueType>(value: Value): Value => {
    if (value.kind === "limited" && value.value.kind === "named") {
      const target = definitions.get(value.value.id);
      if (target !== undefined) {
        issue ??=
          target.kind === "brand"
            ? brandLimitsIssue(value.limits, target)
            : "a limited named type that is a brand";
      }
    }
    mapChildValues(value, visit);
    return value;
  };
  namedTypes.forEach(({ value }) => visit(value));
  for (const relation of relations) {
    if (relation.status !== "mapped") {
      continue;
    }
    relation.hiddenColumns?.forEach(({ select }) => select && visit(select));
    for (const { insert, select, update } of relation.columns) {
      visit(select);
      for (const write of [insert, update]) {
        if (write.allowed) {
          visit(write.value);
        }
      }
    }
  }
  return issue;
};

const applicationSchema = Schema.Struct({
  brand: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("string"), name: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("symbol") }),
  ]),
  contract: Schema.Struct({
    id: Schema.Literal(typeScriptApplicationContract.id),
    version: Schema.Literal(typeScriptApplicationContract.version),
  }),
  diagnostics: Schema.Array(codegenDiagnosticSchema),
  dialect: Schema.String,
  namedTypes: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, value: nonNull }),
  ),
  relations: Schema.Array(relation),
}).check(Schema.makeFilter(namedLimitsIssue));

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
