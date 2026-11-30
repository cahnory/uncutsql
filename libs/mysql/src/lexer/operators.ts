import { Effect } from "effect";

import { make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

/** The operators of the subset (ADR 0009 Decision 4). */
export const operators: readonly string[] = Object.freeze([
  "<=>",
  "<=",
  ">=",
  "<>",
  "!=",
  "<",
  ">",
  "=",
  "+",
  "-",
  "*",
  "/",
  "%",
]);

/** Operators that MySQL reads but the subset rejects, each with the message of its committed error. */
export const rejectedOperators: ReadonlyMap<string, string> = new Map([
  ["||", "deprecated logical OR in MySQL: use OR, or CONCAT for strings"],
  ["&&", "deprecated logical AND (&&) in MySQL: use AND"],
  ["!", "logical NOT (!) is not supported: use NOT"],
  [":=", "assignment (:=) is not supported"],
  ["->>", "JSON operator ->> is not supported"],
  ["->", "JSON operator -> is not supported"],
  ["^", "bitwise XOR (^) is not supported"],
  ["|", "bitwise OR (|) is not supported"],
  ["&", "bitwise AND (&) is not supported"],
  ["~", "bitwise inversion (~) is not supported"],
  ["<<", "left shift (<<) is not supported"],
  [">>", "right shift (>>) is not supported"],
]);

/** Every operator token, longest first, so `<=>` is tried before `<=` before `<`. */
const tokens = [...operators, ...rejectedOperators.keys()].sort((a, b) => b.length - a.length);

/** The operator token at `offset`, in scope or rejected, by longest match; `undefined` if none. */
export const scanOperator = (source: string, offset: number): string | undefined =>
  tokens.find((token) => source.startsWith(token, offset));

/** The message of a rejected operator at `offset`, or `undefined`. */
export const rejectedOperatorAt = (source: string, offset: number): string | undefined => {
  const token = scanOperator(source, offset);
  return token === undefined ? undefined : rejectedOperators.get(token);
};

/**
 * Exactly the operator token `text`. Another in-scope token fails uncommitted, so alternatives
 * can try other operators at the same position; `<` does not match the start of `<=`.
 */
export const exactOperator = (text: string): Codec<void> => {
  if (!operators.includes(text)) {
    throw new TypeError(`${JSON.stringify(text)} is not an operator of the subset`);
  }
  return make<void>({
    decode: (cursor) => {
      const token = scanOperator(cursor.source, cursor.offset);
      return token === text
        ? Effect.succeed(read(undefined, { ...cursor, offset: cursor.offset + text.length }))
        : Effect.fail(parseError(cursor, JSON.stringify(text)));
    },
    encode: () => Effect.succeed(text),
  });
};
