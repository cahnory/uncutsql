import { Effect, Result } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual } from "@uncutsql/core";
import type { DatabaseColumn, DatabaseTable } from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { fromDataType } from "../model/data-type.ts";

/*
 * The copy statements of a rebuild (ADR 0014 Decision 1, "Rebuild procedure"). The copy holds the
 * before columns that survive, under their before names; the refill writes them under their after
 * names, cast to the after type when it changed. Added columns and generated after columns are
 * omitted: they take their defaults, or DuckDB computes them.
 */

/** The prefix of the rebuild copies in `temp`, which the driver's allowlist expects. */
export const copyPrefix = "__uncutsql_copy_";

const generated = (column: DatabaseColumn) =>
  column.constraints.some((item) => item.kind === "Generated");

export interface RebuildCopy {
  /** `CopyIn` columns: after names, in after order. */
  readonly columns: readonly string[];
  /** `CopyOut` columns: before names, in before order. */
  readonly copied: readonly string[];
  /** `CopyIn` values, one per column. */
  readonly values: readonly Expression[];
}

export const rebuildCopy = (
  before: DatabaseTable,
  after: DatabaseTable,
  renames: ReadonlyMap<string, string>,
  removed: ReadonlySet<string>,
): Effect.Effect<RebuildCopy, EncodeError> =>
  Effect.gen(function* () {
    const sources = new Map<string, DatabaseColumn>();
    for (const column of before.columns) {
      if (!removed.has(column.key)) {
        sources.set(renames.get(column.key) ?? column.key, column);
      }
    }
    const pairs = after.columns.flatMap((column) => {
      const source = sources.get(column.key);
      return source === undefined || generated(column) ? [] : [{ column, source }];
    });
    const values: Expression[] = [];
    for (const { column, source } of pairs) {
      const reference: Expression = { _tag: "ColumnReference", path: [source.name] };
      if (schemaValueEqual(source.dataType, column.dataType)) {
        values.push(reference);
        continue;
      }
      const type = fromDataType(column.dataType);
      if (Result.isFailure(type)) {
        return yield* Effect.fail(type.failure);
      }
      values.push({
        _tag: "CastExpression",
        expression: reference,
        syntax: "CAST",
        type: type.success,
      });
    }
    const kept = new Set(pairs.map(({ source }) => source.key));
    return {
      columns: pairs.map(({ column }) => column.name),
      copied: before.columns.filter((column) => kept.has(column.key)).map((column) => column.name),
      values,
    };
  });
