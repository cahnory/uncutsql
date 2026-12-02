import type { DatabaseFunction, SchemaValue } from "@uncutsql/core";

import { defaultNamespace } from "./identity.ts";

/* Names of model objects in diagnostics. */

const functionTypeLabel = (type: SchemaValue): string => {
  if (typeof type === "object" && type !== null && !Array.isArray(type)) {
    const { dimensions, name } = type as { readonly [key: string]: SchemaValue };
    if (typeof name === "string") {
      return `${name}${dimensions === undefined ? "" : "[]"}`;
    }
  }
  return JSON.stringify(type);
};

/** `schema.name(type, …)`, with the type names of the model. */
export const functionText = (fn: DatabaseFunction): string =>
  `${fn.identity.schema ?? defaultNamespace}.${fn.name}(${fn.signature.map(functionTypeLabel).join(", ")})`;
