import { Effect, Result } from "effect";

import { make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { frozen } from "../lexer/frozen.ts";
import { keyword } from "./keyword.ts";
import { skipSqliteTrivia } from "./trivia.ts";

type WindowWord = "FILTER" | "OVER" | "WINDOW";

export interface WindowSyntax {
  /** Whether FILTER, OVER or WINDOW between `before` and `after` starts window syntax. */
  readonly startsWindowSyntax: (
    word: string,
    before: Cursor,
    after: Cursor,
  ) => Effect.Effect<boolean>;
  /** The keyword, only where it starts window syntax. */
  readonly windowKeyword: (word: WindowWord) => Codec<void>;
}

/** Window-keyword syntax over the name that SQLite looks ahead for after the keyword. */
export const windowSyntax = (followingName: Codec<string>): WindowSyntax => {
  const as = keyword("AS");

  const startsWindowSyntax = (word: string, before: Cursor, after: Cursor) =>
    Effect.gen(function* () {
      if (word !== "WINDOW") {
        // Codecs consume leading trivia, leaving before just after the previous token.
        if (before.source[before.offset - 1] !== ")") {
          return false;
        }
        if (after.source[skipSqliteTrivia(after.source, after.offset)] === "(") {
          return true;
        }
        if (word === "FILTER") {
          return false;
        }
      }
      const name = yield* Effect.result(followingName.decode(after));
      if (Result.isFailure(name)) {
        return false;
      }
      return (
        word === "OVER" || Result.isSuccess(yield* Effect.result(as.decode(name.success.next)))
      );
    });

  const windowKeyword = (word: WindowWord): Codec<void> => {
    const token = keyword(word);
    return make<void>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const result = yield* token.decode(cursor);
          if (yield* startsWindowSyntax(word, cursor, result.next)) {
            return result;
          }
          return yield* Effect.fail(parseError(cursor, word + " clause"));
        }),
      encode: token.encode,
    });
  };

  return frozen({ startsWindowSyntax, windowKeyword });
};
