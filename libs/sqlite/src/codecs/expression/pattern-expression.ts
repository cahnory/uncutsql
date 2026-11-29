import { Effect } from "effect";

import { commit, optional, prefixed, read } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keyword } from "../../operators/keyword.ts";
import type { InfixMember } from "./members.ts";
import type { ExpressionAt, PatternExpression } from "./types.ts";

export const patternPrecedence = 40;
const escapePrecedence = 55;
export const patternOperator = keywordChoice([
  "NOT LIKE",
  "LIKE",
  "NOT GLOB",
  "GLOB",
  "NOT REGEXP",
  "REGEXP",
  "NOT MATCH",
  "MATCH",
]);

export const patternExpression = <Self>(
  at: ExpressionAt<Self>,
): InfixMember<Self, PatternExpression<Self>, PatternExpression["operator"]> => {
  const leftCodec = at(patternPrecedence);
  const rightCodec = at(patternPrecedence + 1);
  const escapeCodec = at(escapePrecedence);
  const committedRight = commit(rightCodec);
  const maybeEscape = optional(prefixed(keyword("ESCAPE"), escapeCodec));
  return {
    binding: () => patternPrecedence,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operator = yield* patternOperator.encode(value.operator);
        const left = yield* leftCodec.encode(value.left);
        const right = yield* rightCodec.encode(value.right);
        const escape =
          value.escape === undefined ? "" : ` ESCAPE ${yield* escapeCodec.encode(value.escape)}`;
        return `${left} ${operator} ${right}${escape}`;
      }),
    operator: patternOperator,
    precedence: patternPrecedence,
    read: (start, left, operator) =>
      Effect.gen(function* () {
        const right = yield* committedRight.decode(operator.next);
        const escape = yield* maybeEscape.decode(right.next);
        const value: PatternExpression<Self> = {
          _tag: "PatternExpression",
          left: left.value,
          operator: operator.value,
          right: right.value,
          ...(escape.value === undefined ? {} : { escape: escape.value }),
        };
        return read(value, escape.next, [
          {
            children: [...left.nodes, ...operator.nodes, ...right.nodes, ...escape.nodes],
            end: escape.next.offset,
            kind: "PatternExpression",
            start: start.offset,
          },
        ]);
      }),
  };
};
