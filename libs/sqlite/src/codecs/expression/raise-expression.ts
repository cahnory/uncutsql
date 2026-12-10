import { Effect } from "effect";

import {
  EncodeError,
  located,
  make,
  optional,
  parseError,
  prefixed,
  read,
  refusalOf,
  struct,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { RaiseExpression } from "./types.ts";

export const raiseExpression = <Self>(expression: Codec<Self>): Codec<RaiseExpression<Self>> => {
  const syntax = prefixed(
    keyword("RAISE"),
    parenthesized(
      struct({
        action: keywordChoice(["IGNORE", "ROLLBACK", "ABORT", "FAIL"]),
        message: optional(prefixed(punctuation(",", ", "), expression)),
      }),
    ),
  );
  return located(
    "RaiseExpression",
    make<RaiseExpression<Self>>({
      ...refusalOf(syntax),
      decode: (cursor) =>
        Effect.gen(function* () {
          const result = yield* syntax.decode(cursor);
          const { action, message } = result.value;
          const value: RaiseExpression<Self> | undefined =
            action === "IGNORE"
              ? message === undefined
                ? { _tag: "RaiseExpression", action }
                : undefined
              : message === undefined
                ? undefined
                : { _tag: "RaiseExpression", action, message };
          if (value === undefined) {
            return yield* Effect.fail(
              parseError(
                cursor,
                "IGNORE without a message, or ROLLBACK/ABORT/FAIL with a message",
                true,
              ),
            );
          }
          return read(value, result.next, result.nodes);
        }),
      encode: (value) =>
        (value.action === "IGNORE") !== (value.message === undefined)
          ? Effect.fail(
              new EncodeError({
                message: "RAISE requires no message for IGNORE and a message for other actions",
              }),
            )
          : syntax.encode({ action: value.action, message: value.message }),
    }),
  );
};
