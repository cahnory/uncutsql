import { Effect } from "effect";

import {
  EncodeError,
  make,
  optional,
  parseError,
  struct,
  taggedUnion,
  transform,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { parenthesized } from "../../operators/parenthesized.ts";
import { inTableTarget } from "../expression/in-table-target.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { FromClause, Query, TableSource } from "./types.ts";

/** What a parenthesized source contains. Both close a recursion knot. */
export interface NestedSources<Self> {
  /** The FROM clause of a grouped source. */
  readonly from: Codec<FromClause<Self>>;
  /** The query of a derived table, in the `"from-subquery"` context. */
  readonly query: Codec<Query<Self>>;
}

/**
 * Builds a table source. The nested query and FROM clause are parameters: the
 * assembly passes its own instances, so reading or writing builds nothing.
 * Table names, aliases and index hints are read from `lexical`.
 */
export const tableSource = <Self>(
  expression: Codec<Self>,
  { from: nestedSources, query: nestedQuery }: NestedSources<Self>,
  lexical: SqliteLexical,
): Codec<TableSource<Self>> => {
  const { sourceAlias } = lexical.aliases;
  const { indexHint } = lexical;
  const target = taggedUnion({
    Table: transform(inTableTarget(expression, lexical), {
      decode: (target) => ({ _tag: "Table" as const, target }),
      encode: (value) => value.target,
    }),
    Parenthesized: transform(
      parenthesized(
        taggedUnion({
          SubquerySource: transform(nestedQuery, {
            decode: (query) => ({ _tag: "SubquerySource" as const, query }),
            encode: (value) => value.query,
          }),
          GroupedSource: transform(nestedSources, {
            decode: (from) => ({ _tag: "GroupedSource" as const, from }),
            encode: (value) => value.from,
          }),
        }),
      ),
      {
        decode: (source) => ({ _tag: "Parenthesized" as const, source }),
        encode: (value) => value.source,
      },
    ),
  });
  const syntax = transform(
    struct({ target, alias: optional(sourceAlias), indexHint: optional(indexHint) }, " "),
    {
      decode: ({ alias, indexHint, target }): TableSource<Self> => ({
        ...(target._tag === "Table" ? target.target : target.source),
        ...(alias === undefined ? {} : { alias }),
        ...(indexHint === undefined ? {} : { indexHint }),
      }),
      encode: (value: TableSource<Self>) => ({
        alias: value.alias,
        indexHint: "indexHint" in value ? value.indexHint : undefined,
        target:
          "_tag" in value
            ? { _tag: "Parenthesized" as const, source: value }
            : { _tag: "Table" as const, target: value },
      }),
    },
  );
  const valid = (value: TableSource<Self>) =>
    !(
      "indexHint" in value &&
      value.indexHint !== undefined &&
      ("_tag" in value || value.arguments !== undefined)
    );
  return make<TableSource<Self>>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const result = yield* syntax.decode(cursor);
        if (!valid(result.value)) {
          return yield* Effect.fail(parseError(cursor, "index hints only on named tables", true));
        }
        return result;
      }),
    encode: (value) =>
      valid(value)
        ? syntax.encode(value)
        : Effect.fail(
            new EncodeError({
              message: "Index hints require a named table, not a function or subquery",
            }),
          ),
  });
};
