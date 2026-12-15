// The representations of a @uncutsql/typescript profile, as the graph reads them: the mapper says
// which JavaScript value each column is read and written as, the graph decodes and encodes it.
import type { TypeScriptNamedType, TypeScriptValueType } from "@uncutsql/typescript";

import type { GraphRead } from "./schema.ts";

/**
 * What `graphSchemaFromSql` gives the kinds the mapper leaves without a default: the JSON value as it
 * comes (the graph is the driver there). A profile can still choose another representation for each
 * kind (a timestamp as `Date`, an integer as `bigint`). In codegen, the project's mapper decides.
 */
export const graphDefaults = {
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
export const readOf = (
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
