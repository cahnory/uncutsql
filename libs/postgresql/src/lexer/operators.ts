import { Effect } from "effect";

import { EncodeError, guarded, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

const operatorCharacters = new Set("+-*/<>=~!@#%^&|`?");
/** A run containing one of these keeps a trailing `+` or `-`. */
const keepsTrailingSign = /[~!@#%^&|`?]/;

export const isOperatorCharacter = (char: string | undefined): boolean =>
  char !== undefined && operatorCharacters.has(char);

/**
 * The offset after the operator token at `offset`, following PostgreSQL's scanner: the longest
 * run of operator characters, stopping before `--` or `/*`, then without trailing `+` or `-`
 * unless the run contains one of `~ ! @ # % ^ & | \` ?`. Returns `offset` when there is none.
 */
export const scanOperator = (source: string, offset: number): number => {
  let end = offset;
  while (
    isOperatorCharacter(source[end]) &&
    !source.startsWith("--", end) &&
    !source.startsWith("/*", end)
  ) {
    end++;
  }
  if (!keepsTrailingSign.test(source.slice(offset, end))) {
    while (end - offset > 1 && (source[end - 1] === "+" || source[end - 1] === "-")) {
      end--;
    }
  }
  return end;
};

/**
 * One operator token from `table`, returned as its text. A token outside the table is a
 * committed error naming it, so an unknown operator such as `@>` is never split into known ones.
 */
export const operatorToken = (table: readonly string[]): Codec<string> => {
  const known = new Set(table);
  const expected = table.map((text) => JSON.stringify(text));
  return make({
    decode: (cursor) => {
      const end = scanOperator(cursor.source, cursor.offset);
      if (end === cursor.offset) {
        return Effect.fail(parseError(cursor, expected));
      }
      const token = cursor.source.slice(cursor.offset, end);
      return known.has(token)
        ? Effect.succeed(read(token, { ...cursor, offset: end }))
        : Effect.fail(
            parseError(
              cursor,
              `${expected.join(" or ")} (operator ${token} is not supported)`,
              true,
            ),
          );
    },
    encode: (value) =>
      known.has(value)
        ? Effect.succeed(value)
        : Effect.fail(new EncodeError({ message: `Unsupported operator: ${String(value)}` })),
  });
};

/**
 * Any one operator token, for the places that take an operator by name. `!=` reads as `<>`, as in
 * PostgreSQL's scanner, and `=>` is not an operator.
 */
export const anyOperatorToken: Codec<string> = make<string>({
  decode: (cursor) => {
    const end = scanOperator(cursor.source, cursor.offset);
    const token = cursor.source.slice(cursor.offset, end);
    return token === "" || token === "=>"
      ? Effect.fail(parseError(cursor, "an operator"))
      : Effect.succeed(read(token === "!=" ? "<>" : token, { ...cursor, offset: end }));
  },
  encode: (value) =>
    typeof value === "string" &&
    value !== "" &&
    value !== "=>" &&
    scanOperator(value, 0) === value.length
      ? Effect.succeed(value)
      : Effect.fail(new EncodeError({ message: `Unsupported operator: ${String(value)}` })),
});

/**
 * Exactly the operator token `text`. Unlike `operatorToken`, another token fails uncommitted,
 * so alternatives can try other operators at the same position.
 */
export const exactOperator = (text: string): Codec<void> => {
  if (text === "" || scanOperator(text, 0) !== text.length) {
    // oxlint-disable-next-line workspace/no-throw -- grammar construction from code-authored tokens; a bad token is a bug in our grammar
    throw new TypeError(`${JSON.stringify(text)} is not one operator token`);
  }
  return guarded(
    (cursor) =>
      cursor.source.slice(cursor.offset, scanOperator(cursor.source, cursor.offset)) === text
        ? undefined
        : parseError(cursor, JSON.stringify(text)),
    make<void>({
      decode: (cursor) =>
        Effect.succeed(read(undefined, { ...cursor, offset: cursor.offset + text.length })),
      encode: () => Effect.succeed(text),
    }),
  );
};
