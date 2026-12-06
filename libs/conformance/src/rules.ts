import assert from "node:assert/strict";

import type { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

/** A rule read from a whole source string. */
export interface TextRule {
  readonly decode: (source: string) => Effect.Effect<unknown, unknown>;
  readonly encode: (value: unknown) => Effect.Effect<string, unknown>;
}

/** Accepted and rejected inputs for one rule. */
export interface RuleFixture {
  readonly accepted: readonly string[];
  readonly rejected: readonly string[];
}
export type RuleCorpus = Readonly<Record<string, RuleFixture>>;

/** How an assembly's fields are read. */
export interface Enumeration {
  /** Frozen data fields that are not rules. */
  readonly data: readonly string[];
  /** Frozen records enumerated recursively, skipping factory functions. */
  readonly nested?: readonly string[];
  /** Trivia read around each wrapped rule. */
  readonly trivia?: Codec<void>;
}

type Fields = Readonly<Record<string, unknown>>;

/** Whether `value` is a non-null object; arrays included. */
export const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null;
/** Whether `value` has the `decode` and `encode` methods of a codec. */
export const hasCodecMethods = (value: Fields): boolean =>
  typeof value.decode === "function" && typeof value.encode === "function";
/** A whole-source codec, as built by `document`. */
const isDocument = (value: unknown): value is TextRule =>
  isRecord(value) && hasCodecMethods(value) && typeof value.decodeWithSourceMap === "function";
/** A codec read at a cursor. Every grammar codec fails with errors only and requires nothing. */
const isCodec = (value: unknown): value is Codec<unknown, unknown> =>
  isRecord(value) && hasCodecMethods(value) && !("decodeWithSourceMap" in value);

const assertFrozenRecord: (value: unknown, name: string) => asserts value is Fields = (
  value,
  name,
) => {
  assert.ok(isRecord(value) && Object.isFrozen(value), `${name} is a frozen record`);
};

/**
 * The rules of an assembly, by name: every codec field, every codec of a frozen record field
 * (`columnConstraints.Check`), the codec of every statement member (`statements.TABLE.codec`)
 * and every codec of a `nested` record, recursively. A document field is used as is; other
 * codecs are wrapped in a document with the enumeration's trivia. Top-level functions are
 * classifiers and functions of nested records are factories: both are skipped. `data` fields
 * and every record must be frozen. Any other field fails the enumeration.
 */
export const rulesOf = (
  assembly: object,
  enumeration: Enumeration,
): ReadonlyMap<string, TextRule> => {
  const rules = new Map<string, TextRule>();
  const textRule = (codec: Codec<unknown, unknown>): TextRule =>
    document(codec, enumeration.trivia);
  const addNested = (prefix: string, record: Fields): void => {
    for (const [member, value] of Object.entries(record)) {
      const name = `${prefix}.${member}`;
      if (typeof value === "function") {
        continue;
      }
      if (isCodec(value)) {
        rules.set(name, textRule(value));
      } else {
        assert.ok(isRecord(value), `${name} is neither a codec, a factory nor a record`);
        assertFrozenRecord(value, name);
        addNested(name, value);
      }
    }
  };
  for (const [name, value] of Object.entries(assembly)) {
    if (enumeration.data.includes(name)) {
      assertFrozenRecord(value, name);
    } else if (enumeration.nested?.includes(name)) {
      assertFrozenRecord(value, name);
      addNested(name, value);
    } else if (typeof value === "function") {
      continue;
    } else if (name === "statements") {
      assertFrozenRecord(value, name);
      for (const [key, member] of Object.entries(value)) {
        assert.ok(isRecord(member) && isCodec(member["codec"]), `${name}.${key} has a codec`);
        rules.set(`${name}.${key}.codec`, textRule(member["codec"]));
      }
    } else if (isDocument(value)) {
      rules.set(name, value);
    } else if (isCodec(value)) {
      rules.set(name, textRule(value));
    } else if (isRecord(value)) {
      assertFrozenRecord(value, name);
      for (const [member, codec] of Object.entries(value)) {
        assert.ok(isCodec(codec), `${name}.${member} is not a codec`);
        rules.set(`${name}.${member}`, textRule(codec));
      }
    } else {
      assert.fail(`${name} is neither a rule, a record of rules nor a classifier`);
    }
  }
  return rules;
};

/** The rules without a fixture, and the fixtures without a rule. */
export const coverage = (
  assembly: object,
  corpus: RuleCorpus,
  enumeration: Enumeration,
): { readonly missing: readonly string[]; readonly unknown: readonly string[] } => {
  const rules = [...rulesOf(assembly, enumeration).keys()];
  return {
    missing: rules.filter((rule) => !Object.hasOwn(corpus, rule)).toSorted(),
    unknown: Object.keys(corpus)
      .filter((rule) => !rules.includes(rule))
      .toSorted(),
  };
};
