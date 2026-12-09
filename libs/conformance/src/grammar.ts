import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { coverage, rulesOf } from "./rules.ts";
import type { Enumeration, RuleCorpus } from "./rules.ts";

// oxlint-disable-next-line workspace/no-throw -- test support: a node:test case fails only by throwing, so the effect's error fails the calling test
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const accepts = <A, E>(effect: Effect.Effect<A, E>): boolean =>
  Result.isSuccess(Effect.runSync(Effect.result(effect)));

/**
 * Registers the grammar checks of an assembly. One test checks that every rule has a fixture
 * with accepted and rejected inputs, and that every fixture names a rule. Per rule, one test
 * checks decode → encode → decode equality, formatting stability and rejection, and a second
 * that each accepted AST survives JSON and encodes to the same text.
 */
export const grammarConformance = (
  name: string,
  assembly: object,
  corpus: RuleCorpus,
  enumeration: Enumeration,
): void => {
  const rules = rulesOf(assembly, enumeration);
  test(`${name}: every rule has a fixture with accepted and rejected inputs`, () => {
    assert.ok(rules.size > 0, "the assembly has rules");
    assert.deepEqual(coverage(assembly, corpus, enumeration), { missing: [], unknown: [] });
    for (const [rule, fixture] of Object.entries(corpus)) {
      assert.ok(fixture.accepted.length > 0, `${rule} has no accepted input`);
      assert.ok(fixture.rejected.length > 0, `${rule} has no rejected input`);
    }
  });
  for (const [rule, codec] of rules) {
    const fixture = corpus[rule];
    test(`${name}: ${rule} round-trips symmetrically and rejects invalid input`, () => {
      assert.ok(fixture, `${rule} has no fixture`);
      for (const source of fixture.accepted) {
        const decoded = run(codec.decode(source));
        const formatted = run(codec.encode(decoded));
        const reparsed = run(codec.decode(formatted));
        assert.deepEqual(reparsed, decoded, `${rule}: decode → encode → decode of ${source}`);
        assert.equal(run(codec.encode(reparsed)), formatted, `${rule}: formatting of ${source}`);
      }
      for (const source of fixture.rejected) {
        assert.ok(!accepts(codec.decode(source)), `${rule} accepts ${source}`);
      }
    });
    test(`${name}: ${rule} ASTs survive JSON and encode to the same text`, () => {
      assert.ok(fixture, `${rule} has no fixture`);
      for (const source of fixture.accepted) {
        const decoded = run(codec.decode(source));
        const restored: unknown = JSON.parse(JSON.stringify(decoded));
        assert.equal(run(codec.encode(restored)), run(codec.encode(decoded)), source);
      }
    });
  }
};
