import { Effect } from "effect";

import { located, make } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, peek, phrase, reader, take, unsupported } from "../create-table/clauses.ts";
import { encodeError, rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword, numberValue } from "../lexical.ts";
import type { OrderTerm } from "./types.ts";

const words = {
  asc: keyword("ASC"),
  desc: keyword("DESC"),
  nullsFirst: phrase("NULLS FIRST"),
  nullsLast: phrase("NULLS LAST"),
  using: keyword("USING"),
};

/** Builds one ORDER BY term: `expr [ASC | DESC] [NULLS FIRST | LAST]`. `USING op` is rejected. */
export const orderTermRule = (expression: Codec<Expression>): Codec<OrderTerm> =>
  located(
    "OrderTerm",
    make<OrderTerm>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const value = yield* take(state, expression);
          if (value === undefined) {
            return yield* rejectAt(cursor, "an ORDER BY expression");
          }
          if (yield* peek(state, words.using)) {
            return yield* rejectAt(state.cursor, unsupported("ORDER BY … USING"));
          }
          const order =
            (yield* take(state, words.asc)) !== undefined
              ? "ASC"
              : (yield* take(state, words.desc)) !== undefined
                ? "DESC"
                : undefined;
          const nulls =
            (yield* take(state, words.nullsFirst)) !== undefined
              ? "FIRST"
              : (yield* take(state, words.nullsLast)) !== undefined
                ? "LAST"
                : undefined;
          return finish(state, {
            expression: value.value,
            ...(nulls === undefined ? {} : { nulls }),
            ...(order === undefined ? {} : { order }),
          } as OrderTerm);
        }),
      encode: (term) =>
        Effect.gen(function* () {
          if (typeof term !== "object" || term === null || typeof term.expression !== "object") {
            return yield* encodeError("An ORDER BY term needs an expression");
          }
          const parts = [yield* expression.encode(term.expression)];
          if (term.order !== undefined) {
            if (term.order !== "ASC" && term.order !== "DESC") {
              return yield* encodeError(`Unknown ORDER BY order ${String(term.order)}`);
            }
            parts.push(term.order);
          }
          if (term.nulls !== undefined) {
            if (term.nulls !== "FIRST" && term.nulls !== "LAST") {
              return yield* encodeError(`Unknown ORDER BY nulls ${String(term.nulls)}`);
            }
            parts.push(`NULLS ${term.nulls}`);
          }
          return parts.join(" ");
        }),
    }),
  );

/** An unsigned integer constant for LIMIT and OFFSET, kept as its source text. */
export const rowCount: Codec<string> = make<string>({
  decode: (cursor) =>
    Effect.gen(function* () {
      const state = reader(cursor);
      const digits = yield* take(state, numberValue);
      if (digits === undefined || !/^[0-9]+$/.test(digits.value)) {
        return yield* rejectAt(cursor, "an integer");
      }
      return finish(state, digits.value);
    }),
  encode: (value) =>
    typeof value === "string" && /^[0-9]+$/.test(value)
      ? Effect.succeed(value)
      : encodeError(`${String(value)} is not an unsigned integer`),
});
