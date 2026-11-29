import { Effect, Result } from "effect";

import { document, EncodeError, make, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { frozen } from "../lexer/frozen.ts";
import { copyLexicon } from "../lexer/lexicon.ts";
import type { SqliteLexicon } from "../lexer/lexicon.ts";
import { lexeme } from "../operators/lexeme.ts";
import { nameAllowing, without } from "./identifier.ts";

/** SQLite compares window-name tokens without removing identifier quotes. */
const rawName = (identifier: Codec<string>): Codec<string> =>
  lexeme(
    make<string>({
      decode: (cursor) =>
        Effect.map(identifier.decode(cursor), (result) =>
          read(cursor.source.slice(cursor.offset, result.next.offset), result.next, result.nodes),
        ),
      encode: (value: string) =>
        Effect.gen(function* () {
          const result = yield* Effect.result(document(identifier).decode(value));
          if (Result.isFailure(result) || value.trim() !== value || /^(?:--|\/\*)/.test(value)) {
            return yield* Effect.fail(new EncodeError({ message: "Expected a window-name token" }));
          }
          return value;
        }),
    }),
  );

export interface SqliteWindowNames {
  readonly baseWindowName: Codec<string>;
  /** The name that SQLite looks ahead for after FILTER, OVER and WINDOW. */
  readonly windowLookaheadName: Codec<string>;
  readonly windowName: Codec<string>;
  readonly windowNameAfterKeyword: Codec<string>;
}

/** The window names of one lexicon. Later changes to the lexicon's Sets have no effect. */
export const sqliteWindowNames = (lexicon: SqliteLexicon): SqliteWindowNames => {
  const { contextualNames, reservedWords } = copyLexicon(lexicon);
  // SQLite's tokenizer counts string tokens, join modifiers and fallback names in
  // this lookahead. FILTER and INDEXED can be aliases but do not count as names here.
  const windowLookaheadName = nameAllowing(
    reservedWords,
    without(contextualNames, ["FILTER", "INDEXED"]),
  );
  return frozen({
    // At the start of a definition these tokens introduce clauses.
    baseWindowName: rawName(
      nameAllowing(
        reservedWords,
        without(contextualNames, ["PARTITION", "RANGE", "ROWS", "GROUPS"]),
      ),
    ),
    windowLookaheadName,
    windowName: rawName(nameAllowing(reservedWords, contextualNames)),
    windowNameAfterKeyword: rawName(windowLookaheadName),
  });
};
