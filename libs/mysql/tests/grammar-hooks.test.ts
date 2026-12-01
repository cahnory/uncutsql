import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { assertIndependent, captureIsolation } from "@uncutsql/conformance";

import { grammar, mysqlGrammar, rejectingMember } from "../src/index.ts";
import type {
  KeyPart,
  MysqlCastTypes,
  MysqlGrammar,
  MysqlKeyPartMembers,
  MysqlLexicon,
  MysqlTypeNameMembers,
  TypeName,
} from "../src/index.ts";
import { mysqlLexicon } from "../src/tokens.ts";

// Neutral derivations (ADR 0012 Decision 4), one per hook: a lexicon with one more reserved
// word, type names without `json` and with a rejected made-up word, cast types without `json`
// and with a bare `FLOAT`, and key parts that refuse expressions.

const reservedWord = "WIDGET";
const withReservedWord = (base: MysqlLexicon): MysqlLexicon => ({
  keywords: new Set([...base.keywords, reservedWord]),
  reserved: new Set([...base.reserved, reservedWord]),
});

const gadgetMessage = "the GADGET type is not supported";
const withoutJsonType = ({ json, ...rest }: MysqlTypeNameMembers): MysqlTypeNameMembers => {
  void json;
  return { ...rest, gadget: { _tag: "Rejected", message: gadgetMessage } };
};

const withoutJsonCast = ({ json, ...rest }: MysqlCastTypes): MysqlCastTypes => {
  void json;
  return { ...rest, float: "none" };
};

const functionalMessage = "functional key parts are not supported";
const columnsOnly = (base: MysqlKeyPartMembers): MysqlKeyPartMembers => ({
  ...base,
  Expression: rejectingMember(base.Expression, functionalMessage),
});

const decode = <A>(codec: Codec<A>, source: string) =>
  Effect.runSync(Effect.result(document(codec).decode(source)));

const encode = <A>(codec: Codec<A>, value: A) =>
  Effect.runSync(Effect.result(document(codec).encode(value)));

const accepted = <A>(codec: Codec<A>, source: string): A => {
  const result = decode(codec, source);
  assert.ok(Result.isSuccess(result), source);
  return result.success;
};

const refused = <A>(codec: Codec<A>, source: string): ParseError => {
  const result = decode(codec, source);
  assert.ok(Result.isFailure(result), source);
  assert.ok(result.failure instanceof ParseError, source);
  return result.failure;
};

/** Asserts a committed error with `message` at the first `at` in `source`. */
const refusedAt = <A>(codec: Codec<A>, source: string, at: string, message: string) => {
  const error = refused(codec, source);
  assert.equal(error.committed, true, source);
  assert.equal(error.offset, source.indexOf(at), source);
  assert.deepEqual(error.expected, [message], source);
};

type Field = keyof MysqlGrammar;
type Case = readonly [Field, string];

interface HookCase {
  readonly derived: () => MysqlGrammar;
  /** Sources the derivation refuses and MySQL's grammar reads, with the grammar field. */
  readonly refused: readonly Case[];
}

const hooks: Readonly<Record<string, HookCase>> = {
  castTypes: {
    derived: () => mysqlGrammar({ castTypes: withoutJsonCast }),
    refused: [
      ["expression", "CAST(a AS JSON)"],
      ["expression", "CAST(a AS FLOAT(10))"],
      ["castType", "JSON"],
      ["createTable", "CREATE TABLE t (a INT, CHECK (CAST(a AS JSON) IS NOT NULL))"],
      ["createTable", "CREATE TABLE t (a INT, b JSON AS (CAST(a AS JSON)))"],
      ["createTable", "CREATE TABLE t (a INT DEFAULT (CAST(1 AS JSON)))"],
      ["createIndex", "CREATE INDEX i ON t ((CAST(a AS JSON)))"],
      ["createView", "CREATE VIEW v AS SELECT CAST(a AS JSON) AS j FROM t"],
      ["schema", "CREATE TABLE t (a INT, INDEX i ((CAST(a AS JSON))))"],
    ],
  },
  keyParts: {
    derived: () => mysqlGrammar({ keyParts: columnsOnly }),
    refused: [
      ["createIndex", "CREATE INDEX i ON t ((a + 1))"],
      ["createIndex", "CREATE UNIQUE INDEX i ON t (a, (a + 1) DESC)"],
      ["createTable", "CREATE TABLE t (a INT, INDEX i ((a + 1)))"],
      ["createTable", "CREATE TABLE t (a INT, UNIQUE KEY ( /* c */ (a + 1)))"],
      ["createTable", "CREATE TABLE t (a INT, PRIMARY KEY ((a + 1)))"],
      ["tableElement", "INDEX i (a, (a + 2))"],
      ["schema", "CREATE TABLE t (b INT); CREATE INDEX i ON t ((a + 1))"],
    ],
  },
  lexicon: {
    derived: () => mysqlGrammar({ lexicon: withReservedWord }),
    refused: [
      ["createTable", "CREATE TABLE widget (a INT)"],
      ["createTable", "CREATE TABLE t (widget INT)"],
      ["createIndex", "CREATE INDEX widget ON t (a)"],
      ["createIndex", "CREATE INDEX i ON t (widget)"],
      ["expression", "CAST(widget AS SIGNED)"],
      ["createView", "CREATE VIEW v AS SELECT widget FROM t"],
      ["identifier", "widget"],
    ],
  },
  typeNames: {
    derived: () => mysqlGrammar({ typeNames: withoutJsonType }),
    refused: [
      ["typeName", "JSON"],
      ["columnDefinition", "a JSON"],
      ["createTable", "CREATE TABLE t (a INT, b JSON)"],
      ["tableElement", "b JSON NOT NULL"],
      ["schema", "CREATE DATABASE d; CREATE TABLE t (a JSON)"],
    ],
  },
};

for (const [hook, { derived, refused: cases }] of Object.entries(hooks)) {
  test(`the ${hook} hook propagates to every rule that reads it`, () => {
    const instance = derived();
    for (const [field, source] of cases) {
      refused(instance[field] as Codec<unknown>, source);
      accepted(grammar[field] as Codec<unknown>, source);
      accepted(mysqlGrammar()[field] as Codec<unknown>, source);
    }
  });
}

test("a rejected type name and a refused key part are committed errors with their message", () => {
  const types = mysqlGrammar({ typeNames: withoutJsonType });
  refusedAt(types.createTable, "CREATE TABLE t (a INT, b GADGET)", "GADGET", gadgetMessage);
  // A word left out of the record is not a type name: an uncommitted error.
  assert.equal(refused(types.typeName, "JSON").committed, false);
  const keys = mysqlGrammar({ keyParts: columnsOnly });
  for (const [field, source] of hooks["keyParts"]!.refused) {
    refusedAt(keys[field] as Codec<unknown>, source, "(a +", functionalMessage);
  }
  // Column key parts, with a prefix and an order, are still read and written.
  const index = accepted(keys.createIndex, "CREATE INDEX i ON t (a(10) DESC, b)");
  assert.deepEqual(index.keyParts, [{ column: "a", length: 10, order: "DESC" }, { column: "b" }]);
  const written = encode(keys.createIndex, index);
  assert.ok(Result.isSuccess(written));
  assert.equal(written.success, "CREATE INDEX i ON t (a(10) DESC, b)");
});

test("a derived grammar refuses to write what it refuses to read", () => {
  const functional: KeyPart = { expression: { _tag: "NullLiteral" } };
  const keys = mysqlGrammar({ keyParts: columnsOnly });
  const element = { _tag: "Index" as const, keyParts: [functional], name: "i" };
  assert.ok(Result.isFailure(encode(keys.tableElement, element)));
  assert.ok(Result.isSuccess(encode(grammar.tableElement, element)));

  const json: TypeName = { name: "json" };
  const types = mysqlGrammar({ typeNames: withoutJsonType });
  assert.ok(Result.isFailure(encode(types.typeName, json)));
  assert.ok(Result.isSuccess(encode(grammar.typeName, json)));

  const casts = mysqlGrammar({ castTypes: withoutJsonCast });
  assert.ok(Result.isFailure(encode(casts.castType, { name: "json" })));
  assert.ok(Result.isFailure(encode(casts.castType, { name: "float", precision: 10 })));
  assert.ok(Result.isSuccess(encode(grammar.castType, { name: "float", precision: 10 })));

  const words = mysqlGrammar({ lexicon: withReservedWord });
  for (const [codec, text] of [
    [words.identifier, "`widget`"],
    [grammar.identifier, "widget"],
  ] as const) {
    const written = encode(codec, "widget");
    assert.ok(Result.isSuccess(written));
    assert.equal(written.success, text);
  }
  assert.ok(words.lexicon.reserved.has(reservedWord));
  assert.ok(!grammar.lexicon.reserved.has(reservedWord));
});

test("a removed type that another spelling reads as is refused there too", () => {
  const types = mysqlGrammar({
    typeNames: ({ double, real, varchar, ...rest }) => {
      void [double, real, varchar];
      return rest;
    },
  });
  refusedAt(types.typeName, "CHAR VARYING(10)", "CHAR", "VARCHAR is not supported");
  refusedAt(types.typeName, "FLOAT(30)", "FLOAT", "DOUBLE is not supported");
  accepted(types.typeName, "FLOAT(10)");
  accepted(types.typeName, "CHAR(10)");
});

test("each hook receives frozen base data, and later changes to its result have no effect", () => {
  let lexicon: MysqlLexicon | undefined;
  let typeNames: MysqlTypeNameMembers | undefined;
  let castTypes: MysqlCastTypes | undefined;
  let keyParts: MysqlKeyPartMembers | undefined;
  const words = { keywords: new Set([reservedWord]), reserved: new Set([reservedWord]) };
  const types: Record<string, MysqlTypeNameMembers[string]> = {
    int: { _tag: "Type", name: "int" },
  };
  const casts: { -readonly [Name in keyof MysqlCastTypes]: MysqlCastTypes[Name] } = {
    signed: "integer",
  };
  const derived = mysqlGrammar({
    castTypes: (base) => {
      castTypes = base;
      return casts;
    },
    keyParts: (base) => {
      keyParts = base;
      return columnsOnly(base);
    },
    lexicon: (base) => {
      lexicon = base;
      return words;
    },
    typeNames: (base) => {
      typeNames = base;
      return types;
    },
  });
  assert.equal(lexicon, mysqlLexicon);
  for (const base of [typeNames, castTypes, keyParts]) {
    assert.ok(base !== undefined && Object.isFrozen(base));
  }
  assert.deepEqual(typeNames?.["json"], { _tag: "Type", name: "json" });
  assert.equal(castTypes?.json, "none");
  words.reserved.delete(reservedWord);
  types["json"] = { _tag: "Type", name: "json" };
  casts.json = "none";
  refused(derived.identifier, "widget");
  refused(derived.typeName, "JSON");
  refused(derived.castType, "JSON");
  accepted(derived.castType, "SIGNED INTEGER");
  // The replacement drops MySQL's words and types: SELECT is a bare name there, TEXT no type.
  accepted(derived.identifier, "select");
  refused(derived.typeName, "TEXT");
});

test("derived grammars are independent of the default grammar and leave shared state untouched", () => {
  const sources = Object.values(hooks).flatMap(({ refused: cases }) => cases);
  const isolation = captureIsolation({
    corpus: () =>
      new Map(
        sources.map(([field, source]) => {
          const codec = grammar[field] as Codec<unknown>;
          const written = encode(codec, accepted(codec, source));
          assert.ok(Result.isSuccess(written), source);
          return [`${field}: ${source}`, written.success] as const;
        }),
      ),
    sharedState: () => ({
      keywords: [...mysqlLexicon.keywords].length,
      reserved: [...mysqlLexicon.reserved].sort(),
    }),
  });
  const instances = Object.fromEntries(
    Object.entries(hooks).map(([hook, { derived }]) => [hook, derived()] as const),
  );
  const all = mysqlGrammar({
    castTypes: withoutJsonCast,
    keyParts: columnsOnly,
    lexicon: withReservedWord,
    typeNames: withoutJsonType,
  });
  assertIndependent({ ...instances, all, default: grammar, plain: mysqlGrammar() }, [
    "schema",
    "createTable",
    "createIndex",
    "createView",
    "expression",
    "typeName",
    "castType",
    "tableElements",
    "statements",
  ]);
  // Interleave the derived and default grammars on the same sources.
  for (const [hook, { refused: cases }] of Object.entries(hooks)) {
    for (const [field, source] of cases) {
      refused(instances[hook]![field] as Codec<unknown>, source);
      refused(all[field] as Codec<unknown>, source);
      accepted(grammar[field] as Codec<unknown>, source);
    }
  }
  isolation.assertUnchanged();
});
