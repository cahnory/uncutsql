// Self-tests of the conformance suite on a synthetic assembly built from codec combinators.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, literal, make, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  assertIndependent,
  captureIsolation,
  coverage,
  grammarConformance,
  rulesOf,
} from "../src/index.ts";
import type { Enumeration, RuleCorpus } from "../src/index.ts";

/** Skips spaces and writes nothing. */
const spaces: Codec<void> = make<void>({
  decode: (cursor) => {
    let offset = cursor.offset;
    while (cursor.source[offset] === " ") {
      offset += 1;
    }
    return Effect.succeed(read(undefined, { offset, source: cursor.source }));
  },
  encode: () => Effect.succeed(""),
});

/** One frozen assembly with every kind of field the enumeration reads. */
const assemble = () =>
  Object.freeze({
    classify: (text: string) => text.length,
    lexical: Object.freeze({
      keyword: (text: string) => literal(text),
      names: Object.freeze({ identifier: literal("n") }),
    }),
    lexicon: Object.freeze({ words: Object.freeze(["a"]) }),
    members: Object.freeze({ X: literal("x"), Y: literal("y") }),
    schema: document(literal("s")),
    statements: Object.freeze({ T: Object.freeze({ codec: literal("t"), kind: "T" }) }),
    word: literal("a"),
  });
const assembly = assemble();
const enumeration: Enumeration = { data: ["lexicon"], nested: ["lexical"] };

const fixture = (text: string) => ({ accepted: [text], rejected: ["z", `${text}${text}`] });
const corpus: RuleCorpus = {
  "lexical.names.identifier": fixture("n"),
  "members.X": fixture("x"),
  "members.Y": fixture("y"),
  schema: fixture("s"),
  "statements.T.codec": fixture("t"),
  word: fixture("a"),
};

grammarConformance("synthetic", assembly, corpus, enumeration);

test("rulesOf enumerates codecs, records, statements and nested records", () => {
  assert.deepEqual([...rulesOf(assembly, enumeration).keys()].toSorted(), Object.keys(corpus));
  // A document field is used as is.
  assert.equal(rulesOf(assembly, enumeration).get("schema"), assembly.schema);
});

test("a nested factory is skipped, and fails outside a nested record", () => {
  const rules = rulesOf(assembly, enumeration);
  assert.ok(![...rules.keys()].some((rule) => rule.includes("keyword")));
  assert.throws(() => rulesOf(assembly, { data: ["lexicon"] }), /lexical\.keyword is not a codec/);
});

test("coverage reports a missing rule and an unknown rule", () => {
  const { word: _word, ...partial } = corpus;
  assert.deepEqual(coverage(assembly, partial, enumeration), { missing: ["word"], unknown: [] });
  const extra = { ...corpus, "members.Z": fixture("z") };
  assert.deepEqual(coverage(assembly, extra, enumeration), { missing: [], unknown: ["members.Z"] });
  // A member added to a record is a rule that needs its own fixture.
  const widened = { ...assembly, members: Object.freeze({ ...assembly.members, Z: literal("z") }) };
  assert.deepEqual(coverage(widened, corpus, enumeration), { missing: ["members.Z"], unknown: [] });
});

test("an unfrozen record, data field or nested record fails the enumeration", () => {
  for (const unfrozen of [
    { ...assembly, members: { ...assembly.members } },
    { ...assembly, statements: { ...assembly.statements } },
    { ...assembly, lexicon: { words: ["a"] } },
    { ...assembly, lexical: { ...assembly.lexical } },
    { ...assembly, lexical: Object.freeze({ names: { identifier: literal("n") } }) },
  ]) {
    assert.throws(() => rulesOf(unfrozen, enumeration), /frozen/);
  }
});

test("a field that is neither a rule, a record of rules nor a classifier fails", () => {
  assert.throws(() => rulesOf({ ...assembly, version: 18 }, enumeration), /version is neither/);
  assert.throws(
    () => rulesOf({ ...assembly, statements: Object.freeze({ T: { kind: "T" } }) }, enumeration),
    /statements\.T has a codec/,
  );
});

test("the enumeration trivia surrounds each wrapped rule", () => {
  const rule = rulesOf(assembly, { ...enumeration, trivia: spaces }).get("word");
  assert.ok(rule);
  assert.equal(Effect.runSync(rule.decode("  a ")), "a");
  const bare = rulesOf(assembly, enumeration).get("word");
  assert.ok(bare);
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(bare.decode(" a")))));
});

test("captureIsolation detects a changed output and changed shared state", () => {
  const state = { words: ["a"] };
  const outputs = new Map([["one.sql", "a"]]);
  const isolation = captureIsolation({
    corpus: () => new Map(outputs),
    sharedState: () => ({ words: [...state.words] }),
  });
  assert.deepEqual([...isolation.corpus], [["one.sql", "a"]]);
  isolation.assertUnchanged();
  outputs.set("one.sql", "b");
  assert.throws(() => isolation.assertUnchanged(), /one\.sql/);
  outputs.set("one.sql", "a");
  state.words.push("b");
  assert.throws(() => isolation.assertUnchanged(), /shared state/);
});

test("assertIndependent accepts separate instances and rejects shared or unfrozen ones", () => {
  const fields = ["word", "members"];
  assertIndependent({ first: assemble(), second: assemble() }, fields);
  assert.throws(() => assertIndependent({ first: assembly, second: assembly }, fields), /word/);
  assert.throws(() => assertIndependent({ first: { ...assembly } }, fields), /first is frozen/);
  assert.throws(
    () => assertIndependent({ first: Object.freeze({ ...assembly, members: {} }) }, fields),
    /first\.members is frozen/,
  );
});
