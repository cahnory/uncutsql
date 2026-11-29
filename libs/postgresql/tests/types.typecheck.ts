// Compile-only checks, run by `tsc` (pnpm check:types); not a test file.
import { Effect } from "effect";

import type { Codec } from "@uncutsql/codec";

import { expressionFamily } from "../src/codecs/expression/expression-family.ts";
import type { ExpressionMember, ExpressionMembers } from "../src/codecs/expression/members.ts";
import type { expression, grammar } from "../src/index.ts";
import type { Expression } from "../src/index.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T => true as T;

// The published expression codecs have the documented AST type.
assertType<Equal<typeof expression, Codec<Expression>>>();
assertType<Equal<typeof grammar.defaultExpression, Codec<Expression>>>();

interface Leaf {
  readonly _tag: "Leaf";
}

const leaf: ExpressionMember<Leaf> = {
  bExpr: true,
  decode: undefined,
  encode: () => Effect.succeed("leaf"),
  precedence: 17,
};

// @ts-expect-error A member without precedence data does not compile.
const withoutPrecedence: ExpressionMember<Leaf> = {
  bExpr: true,
  decode: undefined,
  encode: () => Effect.succeed("leaf"),
};

// @ts-expect-error A member record needs precedence data on every member.
const record: ExpressionMembers<Leaf> = { Leaf: { ...leaf, precedence: undefined } };

// @ts-expect-error A member record needs a member for every node kind.
const missing: ExpressionMembers<Leaf | { readonly _tag: "Other" }> = { Leaf: leaf };

export const checks = [
  withoutPrecedence,
  record,
  missing,
  (expression: Codec<Leaf>) =>
    expressionFamily<Leaf>({ expression, members: () => ({ Leaf: leaf }) }),
];
