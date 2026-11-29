import { Effect, Result } from "effect";

import {
  EncodeError,
  located,
  make,
  optional,
  parseError,
  prefixed,
  read,
  repeat,
  struct,
  tuple,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { frozen } from "../lexer/frozen.ts";
import { keywordSequence } from "../operators/keyword-sequence.ts";
import { lexeme } from "../operators/lexeme.ts";
import { parenthesized } from "../operators/parenthesized.ts";
import { punctuation } from "../operators/punctuation.ts";
import type { SqliteNames } from "./identifier.ts";
import { typeParameter } from "./type-parameter.ts";

/** Common spellings, not a whitelist: ordinary SQLite tables allow custom types. */
export const columnTypes = ["INT", "INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC", "ANY"] as const;
/** Validated SQL declaration spelling. Quotes and internal trivia can affect affinity. */
export type ColumnType = string;

const generatedPrefix = keywordSequence(["GENERATED", "ALWAYS", "AS"]);

/** A type word, whose syntax nodes are labelled `TypeWord`. */
const typeWordRule = (typeWordName: Codec<string>): Codec<string> =>
  make<string>({
    decode: (cursor) =>
      Effect.map(typeWordName.decode(cursor), (result) => ({
        ...result,
        nodes: result.nodes.map((node) => ({ ...node, kind: "TypeWord" })),
      })),
    encode: typeWordName.encode,
  });

/** A type word that does not start `GENERATED ALWAYS AS`. */
const declarationWord = (typeWord: Codec<string>): Codec<string> =>
  make<string>({
    decode: (cursor) =>
      Effect.gen(function* () {
        // GENERATED can be a type word or the start of a column constraint.
        if (Result.isSuccess(yield* Effect.result(generatedPrefix.decode(cursor)))) {
          return yield* Effect.fail(parseError(cursor, "type word"));
        }
        return yield* typeWord.decode(cursor);
      }),
    encode: typeWord.encode,
  });

const typeName = (typeWord: Codec<string>): Codec<ColumnType> => {
  const syntax = struct({
    words: repeat(typeWord, { join: " ", min: 1 }),
    parameters: optional(
      parenthesized(tuple([typeParameter, optional(prefixed(punctuation(","), typeParameter))])),
    ),
  });

  const codec: Codec<ColumnType> = lexeme(
    located(
      "TypeName",
      make<ColumnType>({
        decode: (cursor) =>
          Effect.map(syntax.decode(cursor), (result) =>
            read(cursor.source.slice(cursor.offset, result.next.offset), result.next, result.nodes),
          ),
        encode: (value) =>
          Effect.gen(function* () {
            if (typeof value !== "string") {
              return yield* Effect.fail(
                new EncodeError({ message: "Expected a SQLite type declaration" }),
              );
            }
            // Validate the complete grammar before emitting the retained spelling. This
            // prevents a constructed type from injecting a constraint or statement.
            const parsed = yield* Effect.result(codec.decode({ offset: 0, source: value }));
            if (
              Result.isFailure(parsed) ||
              parsed.success.next.offset !== value.length ||
              parsed.success.value !== value
            ) {
              return yield* Effect.fail(
                new EncodeError({ message: `Invalid SQLite type declaration: ${value}` }),
              );
            }
            return value;
          }),
      }),
    ),
  );
  return codec;
};

/** The type names of one lexicon: in CAST, and in a column declaration. */
export interface TypeNameRules {
  readonly cast: Codec<ColumnType>;
  /** Stops before `GENERATED ALWAYS AS`, which starts a column constraint. */
  readonly columnDeclaration: Codec<ColumnType>;
}

/** Both type names share one type-word rule over the names of one lexicon. */
export const typeNameRules = ({ typeWordName }: SqliteNames): TypeNameRules => {
  const typeWord = typeWordRule(typeWordName);
  return frozen({
    cast: typeName(typeWord),
    columnDeclaration: typeName(declarationWord(typeWord)),
  });
};
