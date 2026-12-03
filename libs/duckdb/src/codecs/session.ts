import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, peek, reader, take } from "./create-table/clauses.ts";
import type { DdlSyntax } from "./create-table/clauses.ts";
import { encodeError } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import { notSupportedYet } from "./unsupported.ts";

/** The optional word after `BEGIN` or `COMMIT`, recorded for formatting. */
export type TransactionWord = "TRANSACTION" | "WORK";

/** `BEGIN [TRANSACTION | WORK]`. */
export interface Begin {
  readonly _tag: "Begin";
  readonly word?: TransactionWord;
}

/** `COMMIT [TRANSACTION | WORK]`. */
export interface Commit {
  readonly _tag: "Commit";
  readonly word?: TransactionWord;
}

const transactionWords: readonly TransactionWord[] = ["TRANSACTION", "WORK"];

const transactionRule = <A extends Begin | Commit>(
  syntax: DdlSyntax,
  tag: A["_tag"],
  verb: "BEGIN" | "COMMIT",
): Codec<A> => {
  const head = keyword(verb);
  const words = transactionWords.map((word) => [word, keyword(word)] as const);
  // `BEGIN TRANSACTION READ ONLY` and the like.
  const read = keyword("READ");
  return located(
    tag,
    make<A>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, head)) === undefined) {
            return yield* Effect.fail(parseError(cursor, verb));
          }
          let found: TransactionWord | undefined;
          for (const [word, codec] of words) {
            if ((yield* take(state, codec)) !== undefined) {
              found = word;
              break;
            }
          }
          if (yield* peek(state, read)) {
            const next = yield* syntax.tokenStart(state.cursor);
            return yield* Effect.fail(notSupportedYet(next, `${verb} … READ`));
          }
          return finish(state, {
            _tag: tag,
            ...(found === undefined ? {} : { word: found }),
          } as A);
        }),
      encode: (value) =>
        typeof value !== "object" ||
        value === null ||
        value._tag !== tag ||
        (value.word !== undefined && !transactionWords.includes(value.word))
          ? encodeError(`Expected a ${verb} statement`)
          : Effect.succeed(value.word === undefined ? verb : `${verb} ${value.word}`),
    }),
  );
};

/** Builds `BEGIN [TRANSACTION | WORK]`. */
export const beginRule = (syntax: DdlSyntax): Codec<Begin> =>
  transactionRule<Begin>(syntax, "Begin", "BEGIN");

/** Builds `COMMIT [TRANSACTION | WORK]`. */
export const commitRule = (syntax: DdlSyntax): Codec<Commit> =>
  transactionRule<Commit>(syntax, "Commit", "COMMIT");
