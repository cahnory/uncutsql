// The representations of a @uncutsql/typescript profile, applied to the graph schema: the profile
// says which JavaScript value each column is read and written as, the graph decodes and encodes it
// (it is the driver here, so it gives the kinds the mapper leaves without a default a default).
import { Effect } from "effect";

import type { SemanticDatabaseSchema } from "@uncutsql/core";
import type {
  TypeScriptMapperOptions,
  TypeScriptNamedType,
  TypeScriptValueType,
} from "@uncutsql/typescript";

import type { GraphRead, GraphSchema, GraphSchemaDiagnostic } from "./schema.ts";
import { GraphSchemaError } from "./schema.ts";

/**
 * What the graph decodes when the profile says nothing: the JSON value as it comes. A profile can
 * still choose another representation for each kind (a timestamp as `Date`, an integer as `bigint`).
 */
const graphDefaults = {
  boolean: { value: "boolean" },
  date: { value: "string" },
  decimal: { value: "string" },
  json: { value: "string" },
  opaque: { value: "string" },
  time: { value: "string" },
  timestamp: { value: "string" },
} as const;

type Atom = Exclude<TypeScriptValueType, { readonly kind: "union" }>;

/** The read representation of a mapped value, or why the graph cannot give it. */
const readOf = (
  value: TypeScriptValueType,
  named: ReadonlyMap<string, TypeScriptNamedType>,
): GraphRead | string | undefined => {
  const atoms: readonly Atom[] = value.kind === "union" ? value.members : [value];
  const present = atoms.filter((atom) => atom.kind !== "null");
  if (present.length === 0) {
    return undefined;
  }
  if (present.every((atom) => atom.kind === "literal")) {
    const values = present.map((atom) => (atom as { readonly value: unknown }).value);
    const as = typeof values[0];
    if ((as === "string" || as === "number") && values.every((item) => typeof item === as)) {
      return { as, literals: values as readonly (number | string)[] };
    }
    return "a union of literals of several types";
  }
  const atom = present[0]!;
  if (present.length > 1) {
    return "a union";
  }
  switch (atom.kind) {
    case "limited":
      return readOf(atom.value, named);
    case "named": {
      const definition = named.get(atom.id);
      return definition === undefined ? "an unknown named type" : readOf(definition.value, named);
    }
    case "brand": {
      const base = readOf(atom.base, named);
      return typeof base === "object" ? { ...base, brand: atom.identity } : base;
    }
    case "primitive":
      return { as: atom.name };
    case "date":
      return { as: "date" };
    case "binary":
      return { as: "binary" };
    default:
      return `a ${atom.kind} type`;
  }
};

/** The schema with each column's read representation from the profile. */
export const applyProfile = (
  schema: GraphSchema,
  semantic: SemanticDatabaseSchema,
  options: TypeScriptMapperOptions,
): Effect.Effect<
  { readonly diagnostics: readonly GraphSchemaDiagnostic[]; readonly schema: GraphSchema },
  GraphSchemaError
> =>
  Effect.gen(function* () {
    const { mapper } = yield* Effect.promise(() => import("@uncutsql/typescript"));
    const withDefaults: TypeScriptMapperOptions = {
      ...options,
      types: { ...options.types, byKind: { ...graphDefaults, ...options.types?.byKind } },
    };
    const mapped = yield* mapper
      .map(semantic, withDefaults)
      .pipe(
        Effect.mapError(
          (cause) => new GraphSchemaError({ message: `the TypeScript profile: ${cause.message}` }),
        ),
      );
    const named = new Map(mapped.schema.namedTypes.map((type) => [type.id, type]));
    const diagnostics: GraphSchemaDiagnostic[] = [];
    const tables = Object.fromEntries(
      Object.entries(schema.tables).map(([name, table]) => {
        const relation = mapped.schema.relations.find(
          (candidate) => candidate.status === "mapped" && candidate.propertyName === name,
        );
        const columns = Object.fromEntries(
          Object.entries(table.columns).map(([columnName, column]) => {
            const mappedColumn =
              relation?.status === "mapped"
                ? relation.columns.find((candidate) => candidate.propertyName === columnName)
                : undefined;
            // A json value is the parsed JSON: no representation applies to it.
            if (mappedColumn === undefined || column.type === "json") {
              return [columnName, column];
            }
            const read = readOf(mappedColumn.select, named);
            if (typeof read === "string") {
              diagnostics.push({
                message: `${name}.${columnName}: the profile gives ${read}, which the graph cannot decode; it reads the column as the JSON value`,
                severity: "warning",
              });
              return [columnName, column];
            }
            return [columnName, read === undefined ? column : { ...column, read }];
          }),
        );
        return [name, { ...table, columns }];
      }),
    );
    return { diagnostics, schema: { dialect: schema.dialect, tables } };
  });
