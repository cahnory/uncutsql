import type { ColumnIdentity } from "@uncutsql/core";

declare const brand: unique symbol;

/** The string key of a `Brand` when the mapper's `branding.property` is `"string"` (the default). */
export const defaultBrandPropertyName = "~uncutsql/brand";

/**
 * Compile-time identity for a non-null value, carried by a `unique symbol`: the `Brand` of the
 * modules generated with `branding.property: "symbol"`. Represent nullable brands as
 * Brand<Base, Identity> | null.
 */
export type Brand<Base, Identity extends string> = Base & { readonly [brand]: Identity };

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
