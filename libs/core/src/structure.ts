import { Effect } from "effect";

import type { Dialect } from "./dialect.ts";
import { diffDatabases } from "./diff.ts";
import type { DatabaseDiff, SchemaDiffError } from "./diff.ts";
import type { DatabaseSchema } from "./model.ts";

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
