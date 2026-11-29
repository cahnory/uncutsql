import { Effect } from "effect";

import { alternatives, make, parseError, prefixed } from "@uncutsql/codec";
import type { Codec, Read } from "@uncutsql/codec";

import { uppercaseAscii } from "../../lexer/characters.ts";
import { frozen } from "../../lexer/frozen.ts";
import { copyLexicon } from "../../lexer/lexicon.ts";
import type { SqliteLexicon } from "../../lexer/lexicon.ts";
import { keyword } from "../../operators/keyword.ts";
import { skipSqliteTrivia } from "../../operators/trivia.ts";
import type { WindowSyntax } from "../../operators/window-keyword.ts";
import { nameAllowing, without } from "../identifier.ts";

export interface SqliteAliases {
  readonly resultAlias: Codec<string>;
  /** The result alias that may follow an expression. */
  readonly resultAliasAfter: (expression: Read<unknown>) => Codec<string>;
  readonly sourceAlias: Codec<string>;
}

/** The aliases of one lexicon. Later changes to the lexicon's Sets have no effect. */
export const sqliteAliases = (
  lexicon: SqliteLexicon,
  name: Codec<string>,
  { startsWindowSyntax }: WindowSyntax,
): SqliteAliases => {
  const { contextualNames, reservedWords } = copyLexicon(lexicon);
  const explicit = prefixed(keyword("AS"), name, " ");

  // Leave join modifiers and index hints for their clause codecs.
  const sourceNames = without(
    contextualNames,
    "CROSS FULL INDEXED INNER LEFT NATURAL OUTER RIGHT".split(" "),
  );
  // After a result expression, these words start pattern comparisons.
  const resultNames = without(sourceNames, ["GLOB", "LIKE", "MATCH", "REGEXP"]);

  const implicit = (names: ReadonlySet<string>, afterParameter = false) => {
    const bare = nameAllowing(reservedWords, names);
    return make<string>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const result = yield* bare.decode(cursor);
          const start = skipSqliteTrivia(cursor.source, cursor.offset);
          const word = uppercaseAscii(cursor.source.slice(start, result.next.offset));
          if (
            (word === "WINDOW" || (!afterParameter && (word === "OVER" || word === "FILTER"))) &&
            (yield* startsWindowSyntax(word, cursor, result.next))
          ) {
            return yield* Effect.fail(parseError(cursor, "implicit alias"));
          }
          return result;
        }),
      encode: bare.encode,
    });
  };

  const resultAlias = alternatives(explicit, implicit(resultNames));
  const parameterAlias = alternatives(explicit, implicit(resultNames, true));

  return frozen({
    resultAlias,
    // The closing character of $name(suffix) belongs to the parameter token, even
    // when the parameter is the right operand of a larger expression.
    resultAliasAfter: (expression: Read<unknown>) => {
      const { offset, source } = expression.next;
      if (source[offset - 1] === ")") {
        let node = expression.nodes.at(-1);
        while (node?.end === offset) {
          if (node.kind === "BindParameter") {
            return parameterAlias;
          }
          node = node.children.at(-1);
        }
      }
      return resultAlias;
    },
    sourceAlias: alternatives(explicit, implicit(sourceNames)),
  });
};
