import { Effect } from "effect";

import { make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  finish,
  need,
  outOfScope,
  peek,
  reader,
  take,
  unsupported,
} from "../create-table/clauses.ts";
import type { Reader, RejectedForm } from "../create-table/clauses.ts";
import { encodeError } from "../expression/members.ts";
import type { MysqlSyntax } from "../syntax.ts";
import type { QueryBody, SelectCore, SetOperator } from "./types.ts";

/** The level of an operator in `levels`. */
const levelOf = (operator: SetOperator): number => (operator === "INTERSECT" ? 1 : 0);

const isOperator = (value: unknown): value is SetOperator =>
  value === "UNION" || value === "INTERSECT" || value === "EXCEPT";

/**
 * Builds the body of a query: SELECT cores joined by `UNION | INTERSECT | EXCEPT [ALL |
 * DISTINCT]`, with MySQL's precedence (INTERSECT tighter) and left associativity. Parenthesized
 * operands and the query starts `WITH`, `VALUES` and `TABLE` are committed errors; a text that
 * starts with nothing of a query fails uncommitted.
 */
export const queryBodyRule = (
  core: Codec<SelectCore>,
  { keyword, openParen, rejectAt, rejectForms }: MysqlSyntax,
): Codec<QueryBody> => {
  const all = keyword("ALL");
  const distinct = keyword("DISTINCT");
  /** Query starts outside the subset, rejected wherever a core can start. */
  const rejectedOperands: readonly RejectedForm[] = [
    outOfScope(keyword("WITH"), "WITH"),
    outOfScope(keyword("VALUES"), "a VALUES statement"),
    outOfScope(keyword("TABLE"), "a TABLE statement"),
  ];
  /** The operators of each level, loosest first. INTERSECT binds tighter than UNION and EXCEPT. */
  const levels: readonly (readonly (readonly [Codec<void>, SetOperator])[])[] = [
    [
      [keyword("UNION"), "UNION"],
      [keyword("EXCEPT"), "EXCEPT"],
    ],
    [[keyword("INTERSECT"), "INTERSECT"]],
  ];
  /** One core; `first` says whether a missing core fails uncommitted. */
  const decodeOperand = (
    state: Reader,
    first: boolean,
  ): Effect.Effect<QueryBody | undefined, ParseError> =>
    Effect.gen(function* () {
      yield* rejectForms(state, rejectedOperands);
      if (yield* peek(state, openParen)) {
        return yield* rejectAt(state.cursor, unsupported("a parenthesized query operand"));
      }
      return first ? (yield* take(state, core))?.value : yield* need(state, core);
    });

  const decodeLevel = (
    state: Reader,
    level: number,
    first: boolean,
  ): Effect.Effect<QueryBody | undefined, ParseError> =>
    Effect.gen(function* () {
      const operators = levels[level];
      if (operators === undefined) {
        return yield* decodeOperand(state, first);
      }
      let left = yield* decodeLevel(state, level + 1, first);
      if (left === undefined) {
        return undefined;
      }
      while (true) {
        let operator: SetOperator | undefined;
        for (const [codec, value] of operators) {
          if ((yield* take(state, codec)) !== undefined) {
            operator = value;
            break;
          }
        }
        if (operator === undefined) {
          return left;
        }
        const isAll = (yield* take(state, all)) !== undefined;
        if (!isAll) {
          yield* take(state, distinct);
        }
        const right = yield* decodeLevel(state, level + 1, false);
        if (right === undefined) {
          return yield* rejectAt(state.cursor, "SELECT");
        }
        left = { _tag: "CompoundSelect", all: isAll, left, operator, right };
      }
    });

  /** Writes `body` at `level`: a compound looser than its position cannot be written. */
  const encodeAt = (body: QueryBody, level: number): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (typeof body !== "object" || body === null) {
        return yield* encodeError("A query body must be an object");
      }
      if (body._tag !== "CompoundSelect") {
        return yield* core.encode(body);
      }
      if (!isOperator(body.operator)) {
        return yield* encodeError(`Unknown set operator ${String(body.operator)}`);
      }
      const own = levelOf(body.operator);
      if (own < level) {
        return yield* encodeError(
          `${body.operator} as an operand of a tighter operator needs parentheses, which the subset does not support`,
        );
      }
      // Left associative: the left operand stays at this level, the right one must bind tighter.
      const left = yield* encodeAt(body.left, own);
      const right = yield* encodeAt(body.right, own + 1);
      return `${left} ${body.operator}${body.all === true ? " ALL" : ""} ${right}`;
    });

  return make<QueryBody>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const body = yield* decodeLevel(state, 0, true);
        return body === undefined
          ? yield* Effect.fail(parseError(cursor, "SELECT"))
          : finish(state, body);
      }),
    encode: (body) => encodeAt(body, 0),
  });
};
