import type { ColumnIdentity } from "@uncutsql/core";

declare const brand: unique symbol;

/** The string key of a `Brand` when the mapper's `branding.property` is `"string"` (the default). */
export const defaultBrandPropertyName = "~uncutsql/brand";

/**
 * Compile-time identity for a non-null value, carried by a phantom property `Key`: by default the
 * `unique symbol` of this package, the `Brand` of the modules generated with
 * `branding.property: "symbol"`. With the string key of a mapper (`Brand<B, I, "~uncutsql/brand">`
 * for the default one), it is the `Brand` the generated modules declare. Represent nullable
 * brands as Brand<Base, Identity> | null.
 */
export type Brand<Base, Identity extends string, Key extends PropertyKey = typeof brand> = Base & {
  readonly [K in Key]: Identity;
};

export type TypeScriptBrandSource =
  | {
      readonly column: ColumnIdentity;
      readonly kind: "column";
      readonly namespace?: string;
    }
  | {
      readonly key: string;
      readonly kind: "explicit";
      readonly namespace?: string;
    };

/** Encode a normalized column or explicit key independently of any displayed alias. */
export const createTypeScriptBrandIdentity = (source: TypeScriptBrandSource): string => {
  const namespace = source.namespace ?? null;
  if (source.kind === "explicit") {
    return JSON.stringify([source.kind, namespace, source.key]);
  }
  const { key, table } = source.column;
  return JSON.stringify([
    source.kind,
    namespace,
    table.catalog ?? null,
    table.schema ?? null,
    table.name,
    key,
  ]);
};
