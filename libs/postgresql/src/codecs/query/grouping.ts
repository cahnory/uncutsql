// The grouping elements of `GROUP BY`.
import { Effect } from "effect";

import { attempt, encodeError, make } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  finish,
  need,
  nonEmpty,
  openParen,
  phrase,
  reader,
  sequence,
  take,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { GroupingElement, GroupingItem } from "./types.ts";

const words = {
  cube: sequence("CUBE (", [keyword("CUBE"), openParen]),
  empty: sequence("()", [openParen, closeParen]),
  rollup: sequence("ROLLUP (", [keyword("ROLLUP"), openParen]),
  sets: phrase("GROUPING SETS"),
};

/** An expression written like these would read back as the grouping form. */
const reservedStart = /^(cube|rollup)\s*\(/iu;

/**
 * Builds one grouping element: an expression, `()`, `(expr, expr [, …])`, `GROUPING SETS
 * (element [, …])`, or `ROLLUP` / `CUBE` of expressions and parenthesized lists. As in
 * PostgreSQL, `rollup (` and `cube (` always start the grouping form, never a function call.
 */
export const groupingElementRule = (expression: Codec<Expression>): Codec<GroupingElement> => {
  const commaList = <A>(
    state: Reader,
    item: (state: Reader) => Effect.Effect<A, ParseError>,
  ): Effect.Effect<A[], ParseError> =>
    Effect.gen(function* () {
      const items: A[] = [];
      do {
        items.push(yield* item(state));
      } while ((yield* take(state, comma)) !== undefined);
      return items;
    });

  const expressionItem = (state: Reader) => need(state, expression);

  /** An expression or a parenthesized list of two or more; `(expr)` is its expression. */
  const decodeItem = (state: Reader): Effect.Effect<GroupingItem, ParseError> =>
    Effect.gen(function* () {
      const open = yield* attempt(openParen, state.cursor);
      const first = open && (yield* attempt(expression, open.next));
      if (first === undefined || (yield* attempt(comma, first.next)) === undefined) {
        return yield* expressionItem(state);
      }
      yield* need(state, openParen);
      const expressions = yield* commaList(state, expressionItem);
      yield* need(state, closeParen);
      return { _tag: "GroupingList" as const, expressions };
    });

  const decodeElement = (state: Reader): Effect.Effect<GroupingElement, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.empty)) !== undefined) {
        return { _tag: "EmptyGroupingSet" as const };
      }
      if ((yield* take(state, words.sets)) !== undefined) {
        yield* need(state, openParen);
        const elements = yield* commaList(state, decodeElement);
        yield* need(state, closeParen);
        return { _tag: "GroupingSets" as const, elements };
      }
      const tag =
        (yield* take(state, words.rollup)) !== undefined
          ? ("Rollup" as const)
          : (yield* take(state, words.cube)) !== undefined
            ? ("Cube" as const)
            : undefined;
      if (tag === undefined) {
        return yield* decodeItem(state);
      }
      const items = yield* commaList(state, decodeItem);
      yield* need(state, closeParen);
      return { _tag: tag, items };
    });

  const encodeAll = <A>(
    values: readonly A[],
    what: string,
    encode: (value: A) => Effect.Effect<string, EncodeError>,
  ) =>
    Effect.gen(function* () {
      const items: string[] = [];
      for (const value of yield* nonEmpty(values, what)) {
        items.push(yield* encode(value));
      }
      return items.join(", ");
    });

  const encodeExpression = (value: Expression) =>
    Effect.map(expression.encode(value), (text) => (reservedStart.test(text) ? `(${text})` : text));

  const encodeItem = (item: GroupingItem): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (item?._tag !== "GroupingList") {
        return yield* encodeExpression(item);
      }
      if (!Array.isArray(item.expressions) || item.expressions.length < 2) {
        return yield* encodeError("A grouping list has at least two expressions");
      }
      return `(${yield* encodeAll(item.expressions, "expression", expression.encode)})`;
    });

  const encodeElement = (element: GroupingElement): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (element?._tag) {
        case "EmptyGroupingSet":
          return "()";
        case "GroupingSets":
          return `GROUPING SETS (${yield* encodeAll(element.elements, "grouping element", encodeElement)})`;
        case "Rollup":
        case "Cube":
          return `${element._tag.toUpperCase()} (${yield* encodeAll(element.items, "grouping item", encodeItem)})`;
        default:
          return yield* encodeItem(element);
      }
    });

  return make<GroupingElement>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        return finish(state, yield* decodeElement(state));
      }),
    encode: encodeElement,
  });
};
