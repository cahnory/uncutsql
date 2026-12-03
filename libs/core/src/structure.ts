import { Effect } from "effect";

import type { Dialect } from "./dialect.ts";
import { diffDatabases } from "./diff.ts";
import type { DatabaseDiff, SchemaDiffError } from "./diff.ts";
import { functionKey, schemaValueEqual, tableKey } from "./model.ts";
import type {
  DatabaseEnum,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseFunction,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
} from "./model.ts";

/** An external of `after` that `before` lacks (`new`) or declares differently (`changed`). */
export type ExternalChange = {
  readonly change: "changed" | "new";
  /** The key the model identifies the external by: its name for an extension. */
  readonly key: string;
} & (
  | { readonly external: DatabaseEnum; readonly kind: "enum" }
  | { readonly external: DatabaseExtension; readonly kind: "extension" }
  | { readonly external: DatabaseFunction; readonly kind: "function" }
  | { readonly external: DatabaseTable; readonly kind: "table" }
);

const changesOf = <T>(
  before: readonly T[] | undefined,
  after: readonly T[] | undefined,
  keyOf: (item: T) => string,
) => {
  const known = new Map((before ?? []).map((item) => [keyOf(item), item]));
  return (after ?? []).flatMap((external) => {
    const key = keyOf(external);
    const old = known.get(key);
    if (old !== undefined && schemaValueEqual(old as SchemaValue, external as SchemaValue)) {
      return [];
    }
    const change: ExternalChange["change"] = old === undefined ? "new" : "changed";
    return [{ change, external, key }];
  });
};

/**
 * The externals that are new or changed from `before` to `after`: enums, extensions, functions,
 * then tables, each in the order of `after`. An external is changed when its declaration is not
 * structurally equal. Removed externals are not listed.
 */
export const changedExternals = (
  before: DatabaseExternals | undefined,
  after: DatabaseExternals | undefined,
): readonly ExternalChange[] => [
  ...changesOf(before?.enums, after?.enums, (item) => tableKey(item.identity)).map((item) => ({
    ...item,
    kind: "enum" as const,
  })),
  ...changesOf(before?.extensions, after?.extensions, (item) => item.name).map((item) => ({
    ...item,
    kind: "extension" as const,
  })),
  ...changesOf(before?.functions, after?.functions, functionKey).map((item) => ({
    ...item,
    kind: "function" as const,
  })),
  ...changesOf(before?.tables, after?.tables, (item) => tableKey(item.identity)).map((item) => ({
    ...item,
    kind: "table" as const,
  })),
];

/**
 * Structural comparison of two models (ADR 0036 Decision 5): `diffDatabases` after the
 * dialect's `normalizeSchema`, applied to both sides, or the identity when absent. The two
 * structures are equal when the result has no change.
 */
export const diffStructures = <E extends Error, R>(
  dialect: Pick<Dialect<unknown, unknown, E, R>, "normalizeSchema">,
  a: DatabaseSchema,
  b: DatabaseSchema,
): Effect.Effect<DatabaseDiff, E | SchemaDiffError, R> => {
  const normal = (schema: DatabaseSchema): Effect.Effect<DatabaseSchema, E, R> =>
    dialect.normalizeSchema?.(schema) ?? Effect.succeed(schema);
  return Effect.flatMap(Effect.all([normal(a), normal(b)]), ([before, after]) =>
    diffDatabases(before, after),
  );
};
