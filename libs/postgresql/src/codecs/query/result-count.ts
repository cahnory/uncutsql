import type { CteBody, QueryOperand } from "./types.ts";

/**
 * The number of result columns of `query` when it is known without the catalog: the columns of
 * its leftmost SELECT core, unless one of them is `*` or `table.*`, or the length of its leftmost
 * `VALUES` rows. A `TABLE` body's count is not known.
 */
export const resultCount = (query: CteBody): number | undefined => {
  if (query._tag !== "Query") {
    const outputs = query.returning?.outputs;
    return outputs === undefined || outputs.some((column) => column?._tag === "AllColumns")
      ? undefined
      : outputs.length;
  }
  // Encoding meets asserted values: a malformed body is left to the query encoder.
  let body: QueryOperand | undefined = query.body;
  while (body?._tag === "CompoundSelect" || body?._tag === "Query") {
    body = body._tag === "Query" ? body.body : body.left;
  }
  if (body?._tag === "ValuesBody") {
    return body.rows?.[0]?.length;
  }
  return body?._tag !== "SelectCore" ||
    !Array.isArray(body.columns) ||
    body.columns.some((column) => column?._tag === "AllColumns")
    ? undefined
    : body.columns.length;
};
