import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  alternatives,
  commit,
  exactToken,
  keywordToken,
  lexemeOf,
  literal,
  make,
  optional,
  parseError,
  repeat,
  transform,
  tuple,
} from "../src/index.ts";
import type { Codec, Cursor, TriviaStep } from "../src/index.ts";

const cursor = (source: string, offset = 0): Cursor => ({ offset, source });

/** `codec` without its refusal: what decoding does when nothing is skipped. */
const opaque = <A>(codec: Codec<A>): Codec<A> =>
  make<A>({ decode: codec.decode, encode: codec.encode });

const outcome = <A>(codec: Codec<A>, source: string) => {
  const result = Effect.runSync(Effect.result(codec.decode(cursor(source))));
  return Result.isSuccess(result)
    ? { next: result.success.next.offset, value: result.success.value }
    : { committed: result.failure.committed, error: result.failure.message };
};

const spaces: TriviaStep = ({ offset, source }) => {
  let next = offset;
  while (source[next] === " ") {
    next++;
  }
  return { offset: next, source };
};
const lexeme = lexemeOf(spaces, (source, offset) =>
  source[offset] === "$" ? "a supported token" : undefined,
);
const keyword = (word: string) => lexeme(keywordToken(word, (char) => /\w/.test(char ?? "")));

test("a leaf refuses exactly where its decode fails, with the same error", () => {
  const codec = keyword("SELECT");
  for (const source of ["select x", "  SELECT", "selected", "from", "", " $"]) {
    const refused = codec.refuse?.(cursor(source));
    const decoded = outcome(codec, source);
    if (refused === undefined) {
      assert.ok("value" in decoded, source);
    } else {
      assert.deepEqual({ committed: refused.committed, error: refused.message }, decoded, source);
    }
  }
});

test("a choice that skips refused members decodes and fails like one that tries them", () => {
  const members = [keyword("TABLE"), keyword("INDEX"), lexeme(exactToken("(")), keyword("VIEW")];
  const skipping = alternatives(members[0]!, ...members.slice(1));
  const trying = alternatives(opaque(members[0]!), ...members.slice(1).map(opaque));
  for (const source of ["view", " (", "trigger", "index", "", "$"]) {
    assert.deepEqual(outcome(skipping, source), outcome(trying, source), source);
  }
  assert.equal(
    outcome(skipping, "trigger").error,
    'Expected TABLE or INDEX or "(" or VIEW at 1:1, found "trigger"',
  );
});

test("a choice refuses only when every member refuses", () => {
  const choice = alternatives(keyword("ON"), opaque(keyword("OFF")));
  assert.equal(choice.refuse, undefined);
  const closed = alternatives(keyword("ON"), keyword("OFF"));
  assert.equal(closed.refuse?.(cursor("off")), undefined);
  assert.equal(closed.refuse?.(cursor("no"))?.message, 'Expected ON or OFF at 1:1, found "no"');
});

test("wrappers that keep the first failure forward the refusal", () => {
  const word = keyword("NOT");
  const wrapped = transform(tuple([word, keyword("NULL")]), {
    decode: () => "not null" as const,
    encode: () => [undefined, undefined] as const,
  });
  assert.equal(wrapped.refuse?.(cursor("null"))?.message, word.refuse?.(cursor("null"))?.message);
  assert.equal(commit(word).refuse?.(cursor("null"))?.committed, true);
});

test("optional and repeat stop at a refused item as they stop at a failed one", () => {
  const item = keyword("A");
  assert.deepEqual(outcome(optional(item), "b"), outcome(optional(opaque(item)), "b"));
  const list = repeat(item, { separator: lexeme(exactToken(",")) });
  const trying = repeat(opaque(item), { separator: opaque(lexeme(exactToken(","))) });
  for (const source of ["a, a b", "a,", "b"]) {
    assert.deepEqual(outcome(list, source), outcome(trying, source), source);
  }
});

test("literal keeps its error when it refuses", () => {
  assert.equal(literal("x").refuse?.(cursor("y"))?.message, parseError(cursor("y"), '"x"').message);
  assert.deepEqual(outcome(literal("x"), "x"), { next: 1, value: "x" });
});
