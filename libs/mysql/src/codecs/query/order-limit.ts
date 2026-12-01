import { Effect } from "effect";

import { located, make } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, reader, take } from "../create-table/clauses.ts";
import { encodeError } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import type { MysqlSyntax } from "../syntax.ts";
import type { OrderTerm } from "./types.ts";

/** Builds one ORDER BY term: `expr [ASC | DESC]`. */
export const orderTermRule = (
  expression: Codec<Expression>,
  { keyword, rejectAt }: MysqlSyntax,
): Codec<OrderTerm> => {
  const words = {
    asc: keyword("ASC"),
    desc: keyword("DESC"),
  };
  return located(
    "OrderTerm",
    make<OrderTerm>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const value = yield* take(state, expression);
          if (value === undefined) {
            return yield* rejectAt(cursor, "an ORDER BY expression");
          }
          const order =
            (yield* take(state, words.asc)) !== undefined
              ? "ASC"
              : (yield* take(state, words.desc)) !== undefined
                ? "DESC"
                : undefined;
          return finish(state, {
            expression: value.value,
            ...(order === undefined ? {} : { order }),
          } as OrderTerm);
        }),
      encode: (term) =>
        Effect.gen(function* () {
          if (typeof term !== "object" || term === null || typeof term.expression !== "object") {
            return yield* encodeError("An ORDER BY term needs an expression");
          }
          const value = yield* expression.encode(term.expression);
          if (term.order === undefined) {
            return value;
          }
          if (term.order !== "ASC" && term.order !== "DESC") {
            return yield* encodeError(`Unknown ORDER BY order ${String(term.order)}`);
          }
          return `${value} ${term.order}`;
        }),
    }),
  );
};

/** Builds the unsigned integer constant of LIMIT and OFFSET, kept as its source text. */
export const rowCountRule = ({ numberValue, rejectAt }: MysqlSyntax): Codec<string> =>
  make<string>({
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
