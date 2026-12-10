import { Effect } from "effect";

import { EncodeError, guarded, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";
import { uppercaseAscii } from "@uncutsql/core/utils";

import { identifierPart } from "../lexer/characters.ts";
import { lexeme } from "../operators/lexeme.ts";

const values = ["CURRENT_TIME", "CURRENT_DATE", "CURRENT_TIMESTAMP", "TRUE", "FALSE"] as const;
export interface KeywordLiteral {
  readonly _tag: "KeywordLiteral";
  // TRUE/FALSE are contextual identifiers in SQLite. Preserve their spelling so
  // SQLite can resolve them against a schema; do not replace them with 1/0.
  readonly value: (typeof values)[number];
}

/** The literal word at the cursor and where it ends, or `undefined`. */
const literalAt = (
  cursor: Cursor,
): { readonly end: number; readonly value: KeywordLiteral["value"] } | undefined => {
  let end = cursor.offset;
  while (identifierPart.test(cursor.source[end] ?? "")) {
    end++;
  }
  const word = uppercaseAscii(cursor.source.slice(cursor.offset, end));
  const value = values.find((value) => value === word);
  return value === undefined ? undefined : { end, value };
};

export const keywordLiteral: Codec<KeywordLiteral> = lexeme(
  located(
    "KeywordLiteral",
    guarded(
      (cursor) => (literalAt(cursor) === undefined ? parseError(cursor, values) : undefined),
      make<KeywordLiteral>({
        decode: (cursor) => {
          const { end, value } = literalAt(cursor)!;
          return Effect.succeed(
            read({ _tag: "KeywordLiteral", value }, { ...cursor, offset: end }),
          );
        },
        encode: ({ value }) =>
          values.includes(value)
            ? Effect.succeed(value)
            : Effect.fail(new EncodeError({ message: `Unknown literal keyword: ${value}` })),
      }),
    ),
  ),
);
