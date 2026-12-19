// Casts in a migration (ADR 0073 Decision 2.5). PostgreSQL has no `ALTER CAST`: a cast that is added is
// created, one that is removed is dropped, and one whose method, function or context changes is dropped
// and created. A cast is created after its function and types and before the column work that may use
// it, and dropped before them. Stored expressions depend on the function, not on the cast, so no
// dependent is rebuilt.

import type { DatabaseCast } from "@uncutsql/core";

import type { Statement } from "../codecs/schema.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { castKey, castStatements, castText, orderCasts } from "../model/declared-casts.ts";
import { typeSyntax } from "../model/functions.ts";
import type { MigrationOperation } from "./plan.ts";

/** What a migration does to the casts. */
export interface CastOperations {
  /** The casts the after model adds or changes, in model order. */
  readonly created: readonly DatabaseCast[];
  readonly creates: readonly MigrationOperation[];
  /** The casts the before model removes or changes: dropped before their functions and types. */
  readonly drops: readonly MigrationOperation[];
  /** The casts of the after model that the migration neither drops nor creates. */
  readonly kept: readonly DatabaseCast[];
}

/** `cast from type s to type t` for messages. */
export const castName = (cast: DatabaseCast): string => castText(cast.source, cast.target);

/** The operations of the casts of `before` and `after`. */
export const castOperations = ({
  after,
  before,
}: {
  readonly after: readonly DatabaseCast[];
  readonly before: readonly DatabaseCast[];
}): CastOperations => {
  const beforeMap = new Map(before.map((item) => [castKey(item), item]));
  const afterMap = new Map(after.map((item) => [castKey(item), item]));
  const written = castStatements(after);
  const ordered = orderCasts(after);
  const statements = new Map<string, Statement>(
    "error" in written
      ? []
      : written.statements.map((statement, at) => [castKey(ordered[at]!), statement] as const),
  );
  const changed = (key: string) => {
    const old = beforeMap.get(key);
    const now = afterMap.get(key);
    return (
      old !== undefined &&
      now !== undefined &&
      JSON.stringify(old.definition) !== JSON.stringify(now.definition)
    );
  };
  const gone = new Set([...beforeMap.keys()].filter((key) => !afterMap.has(key) || changed(key)));
  const created = ordered.filter((item) => {
    const key = castKey(item);
    return !beforeMap.has(key) || changed(key);
  });
  return {
    created,
    creates: created.flatMap((item): MigrationOperation[] => {
      const statement = statements.get(castKey(item));
      return statement?._tag === "CreateCast"
        ? [{ _tag: "CreateCast", definition: statement }]
        : [];
    }),
    drops: orderCasts(before)
      .filter((item) => gone.has(castKey(item)))
      .toReversed()
      .map((item): MigrationOperation => ({
        _tag: "DropCast",
        source: typeSyntax(item.source) as TypeName,
        target: typeSyntax(item.target) as TypeName,
      })),
    kept: ordered.filter((item) => beforeMap.has(castKey(item)) && !changed(castKey(item))),
  };
};
