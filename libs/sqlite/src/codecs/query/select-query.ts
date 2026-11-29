import { Effect } from "effect";

import { located, make, optional, prefixed, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { keyword } from "../../operators/keyword.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { SqliteLexical } from "../lexical.ts";
import { windowDefinition } from "../over-clause.ts";
import { resultColumn } from "./result-column.ts";
import type { ResultColumnContext } from "./result-column.ts";
import type { FromClause, SelectCore } from "./types.ts";

/**
 * Builds a SELECT core. `from` is the FROM clause of the assembly. Result
 * aliases, the WINDOW keyword and window names are read from `lexical`.
 */
export const selectCore = <Self>(
  expression: Codec<Self>,
  context: ResultColumnContext,
  from: Codec<FromClause<Self>>,
  lexical: SqliteLexical,
): Codec<SelectCore<Self>> => {
  const { windowName, windowNameAfterKeyword } = lexical.windowNames;
  const { windowKeyword } = lexical.windowSyntax;
  const list = <A>(codec: Codec<A>) => repeat(codec, { min: 1, separator: punctuation(",", ", ") });
  const clause = <A>(words: readonly string[], codec: Codec<A>) =>
    optional(prefixed(keywordSequence(words), codec, " "));
  const declarations = list(
    struct(
      {
        name: windowName,
        definition: prefixed(keyword("AS"), windowDefinition(expression, lexical), " "),
      },
      " ",
    ),
  );
  const windows = make<NonNullable<SelectCore<Self>["windows"]>>({
    decode: declarations.decode,
    encode: (values) =>
      Effect.gen(function* () {
        if (values[0]) {
          yield* windowNameAfterKeyword.encode(values[0].name);
        }
        return yield* declarations.encode(values);
      }),
  });
  return located(
    "SelectCore",
    transform(
      prefixed(
        keyword("SELECT"),
        struct(
          {
            modifier: optional(keywordChoice(["DISTINCT", "ALL"])),
            columns: list(resultColumn(expression, context, lexical)),
            from: clause(["FROM"], from),
            where: clause(["WHERE"], expression),
            groupBy: clause(["GROUP", "BY"], list(expression)),
            having: clause(["HAVING"], expression),
            windows: optional(prefixed(windowKeyword("WINDOW"), windows, " ")),
          },
          " ",
        ),
        " ",
      ),
      {
        decode: ({
          columns,
          from,
          groupBy,
          having,
          modifier,
          where,
          windows,
        }): SelectCore<Self> => ({
          _tag: "SelectQuery",
          columns,
          ...(modifier === undefined ? {} : { modifier }),
          ...(from === undefined ? {} : { from }),
          ...(where === undefined ? {} : { where }),
          ...(groupBy === undefined ? {} : { groupBy }),
          ...(having === undefined ? {} : { having }),
          ...(windows === undefined ? {} : { windows }),
        }),
        encode: (value: SelectCore<Self>) => ({
          columns: value.columns,
          from: value.from,
          groupBy: value.groupBy,
          having: value.having,
          modifier: value.modifier,
          where: value.where,
          windows: value.windows,
        }),
      },
    ),
  );
};
