import { optional, prefixed, repeat, struct, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordSequence } from "../operators/keyword-sequence.ts";
import { parenthesized } from "../operators/parenthesized.ts";
import { punctuation } from "../operators/punctuation.ts";
import { windowKeyword } from "../operators/window-keyword.ts";
import type { WindowDefinition, WindowReference } from "./expression/types.ts";
import { orderingTerm } from "./ordering-term.ts";
import { windowFrame } from "./window-frame.ts";
import { baseWindowName, windowNameAfterKeyword } from "./window-name.ts";

export const windowDefinition = <Self>(expression: Codec<Self>): Codec<WindowDefinition<Self>> =>
  transform(
    parenthesized(
      struct(
        {
          base: optional(baseWindowName),
          partitionBy: optional(
            prefixed(
              keywordSequence(["PARTITION", "BY"]),
              repeat(expression, { min: 1, separator: punctuation(",", ", ") }),
              " ",
            ),
          ),
          orderBy: optional(
            prefixed(
              keywordSequence(["ORDER", "BY"]),
              repeat(orderingTerm(expression), { min: 1, separator: punctuation(",", ", ") }),
              " ",
            ),
          ),
          frame: optional(windowFrame(expression)),
        },
        " ",
      ),
    ),
    {
      decode: ({ base, frame, orderBy, partitionBy }): WindowDefinition<Self> => ({
        _tag: "WindowDefinition",
        ...(base === undefined ? {} : { base }),
        ...(partitionBy === undefined ? {} : { partitionBy }),
        ...(orderBy === undefined ? {} : { orderBy }),
        ...(frame === undefined ? {} : { frame }),
      }),
      encode: (value: WindowDefinition<Self>) => ({
        base: value.base,
        frame: value.frame,
        orderBy: value.orderBy,
        partitionBy: value.partitionBy,
      }),
    },
  );

export const overClause = <Self>(expression: Codec<Self>): Codec<WindowReference<Self>> =>
  prefixed(
    windowKeyword("OVER"),
    taggedUnion({
      WindowDefinition: windowDefinition(expression),
      NamedWindow: transform(windowNameAfterKeyword, {
        decode: (name) => ({ _tag: "NamedWindow" as const, name }),
        encode: (value) => value.name,
      }),
    }),
    " ",
  );
