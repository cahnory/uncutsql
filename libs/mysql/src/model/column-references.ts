// The column references of an expression, rewritten in place of the tree.
import { isRecord } from "@uncutsql/core/utils";

import type { ColumnReference } from "../codecs/expression/types.ts";

/** `value` with every column reference in it replaced by `map`'s result. */
export const mapColumnReferences = <A>(
  value: A,
  map: (reference: ColumnReference) => ColumnReference,
): A => {
  if (Array.isArray(value)) {
    return value.map((item) => mapColumnReferences(item, map)) as A;
  }
  if (!isRecord(value)) {
    return value;
  }
  const result = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, mapColumnReferences(item, map)]),
  );
  return (
    result["_tag"] === "ColumnReference" && typeof result["column"] === "string"
      ? map(result as unknown as ColumnReference)
      : result
  ) as A;
};
