import { externalObjects } from "@uncutsql/core";
import type { DatabaseFunction, DatabaseSchema, SchemaValue, TableIdentity } from "@uncutsql/core";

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

/** ADR 0024: every external of the models, which the PostgreSQL model cannot write yet. */
export const externalRefusals = (
  ...models: readonly DatabaseSchema[]
): readonly { readonly identity: TableIdentity; readonly message: string }[] =>
  externalObjects(...models).map((item) => ({
    identity: item.identity,
    message: `${item.function ? `External function ${functionText(item.function)}` : item.label} cannot be written: the PostgreSQL subset has no external objects yet`,
  }));
