import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { assertIndependent, captureIsolation } from "@uncutsql/conformance";

import { grammar, mysqlGrammar, rejectingMember } from "../src/index.ts";
import type {
  CheckAttribute,
  ColumnAttribute,
  ColumnDefinition,
  Expression,
  KeyPart,
  MysqlCastTypes,
  MysqlColumnAttributeMembers,
  MysqlColumnCombination,
  MysqlColumnCombinations,
  MysqlGrammar,
  MysqlKeyPartMembers,
  MysqlLexicon,
  MysqlTypeNameMembers,
  TypeName,
} from "../src/index.ts";
import { mysqlLexicon } from "../src/tokens.ts";

// Neutral derivations (ADR 0012 Decision 4), one per hook: a lexicon with one more reserved
// word, type names without `json` and with a rejected made-up word, cast types without `json`
// and with a bare `FLOAT`, key parts that refuse expressions, and the column derivations below.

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
const externalMessage = "external tables are not supported";
const columnsOnly = (base: MysqlKeyPartMembers): MysqlKeyPartMembers => ({
  ...base,
  Expression: rejectingMember(base.Expression, functionalMessage),
});

// Column attributes: a `CONSTRAINT` prefix refused before a column CHECK, generated columns
// without NULL, NOT NULL or PRIMARY KEY, and at most one CHECK per column.
const constraintMessage = "CONSTRAINT before a column CHECK is not supported";
const unprefixedChecks = (base: MysqlColumnAttributeMembers): MysqlColumnAttributeMembers => ({
  ...base,
  ConstraintCheck: rejectingMember(base.ConstraintCheck, constraintMessage),
});

const generatedMessage = "NULL, NOT NULL or PRIMARY KEY on a generated column is not supported";
const plainGenerated: MysqlColumnCombination = (preceding, next) =>
  preceding.some(({ _tag }) => _tag === "Generated") &&
  (next._tag === "Null" || next._tag === "NotNull" || next._tag === "PrimaryKey")
    ? generatedMessage
    : undefined;
const withPlainGenerated = (base: MysqlColumnCombinations): MysqlColumnCombinations => [
  ...base,
  plainGenerated,
];

const checkMessage = "a column takes at most one CHECK";
const oneCheck: MysqlColumnCombination = (preceding, next) =>
  next._tag === "Check" && preceding.some(({ _tag }) => _tag === "Check")
    ? checkMessage
    : undefined;
const withOneCheck = (base: MysqlColumnCombinations): MysqlColumnCombinations => [
  ...base,
  oneCheck,
];

/** Sources a column derivation refuses, with the grammar field and the offending attribute. */
const columnCases = {
  columnAttributes: [
    ["createTable", "CREATE TABLE t (a INT CONSTRAINT c CHECK (a > 0))", "CONSTRAINT"],
    ["columnDefinition", "a INT NOT NULL CONSTRAINT CHECK (a)", "CONSTRAINT"],
    ["columnAttribute", "CONSTRAINT `c` CHECK (a)", "CONSTRAINT"],
    ["tableElement", "a INT CONSTRAINT c CHECK (a > 0)", "CONSTRAINT"],
    ["schema", "CREATE TABLE t (a INT /* c */ CONSTRAINT c CHECK (a > 0))", "CONSTRAINT"],
  ],
  columnChecks: [
    ["createTable", "CREATE TABLE t (a INT CHECK (a > 0) CHECK (a < 9))", "CHECK (a <"],
    ["columnDefinition", "a INT CHECK (a) NOT NULL check (a)", "check"],
    ["schema", "CREATE TABLE t (a INT CHECK (a > 0) DEFAULT 1 /* c */ check (a < 9))", "check"],
  ],
  generatedColumns: [
    ["createTable", "CREATE TABLE t (a INT, b INT AS (a) STORED NOT NULL)", "NOT NULL"],
    ["columnDefinition", "b INT GENERATED ALWAYS AS (a) VIRTUAL NULL", "NULL"],
    ["tableElement", "b INT AS (a) UNIQUE PRIMARY KEY", "PRIMARY"],
    ["schema", "CREATE TABLE t (a INT, b INT AS (a) /* c */ KEY)", "KEY"],
  ],
} as const satisfies Readonly<Record<string, readonly (readonly [Field, string, string])[]>>;

const columnMessages = {
  columnAttributes: constraintMessage,
  columnChecks: checkMessage,
  generatedColumns: generatedMessage,
} as const;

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
  columnAttributes: {
    derived: () => mysqlGrammar({ columnAttributes: unprefixedChecks }),
    refused: columnCases.columnAttributes.map(([field, source]) => [field, source] as const),
  },
  columnChecks: {
    derived: () => mysqlGrammar({ columnCombinations: withOneCheck }),
    refused: columnCases.columnChecks.map(([field, source]) => [field, source] as const),
  },
  externalTable: {
    derived: () =>
      mysqlGrammar({
        externalTable: (base) => rejectingMember(base, externalMessage),
      }),
    refused: [
      ["declareExternalTable", "DECLARE EXTERNAL TABLE app.t (id INT)"],
      ["statement", "DECLARE EXTERNAL TABLE app.t (id INT)"],
      ["schema", "DECLARE EXTERNAL TABLE app.t (id INT);"],
    ],
  },
  generatedColumns: {
    derived: () => mysqlGrammar({ columnCombinations: withPlainGenerated }),
    refused: columnCases.generatedColumns.map(([field, source]) => [field, source] as const),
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
  test(`the ${hook} derivation propagates to every rule that reads its hook`, () => {
    const instance = derived();
    for (const [field, source] of cases) {
      refused(instance[field] as Codec<unknown>, source);
      accepted(grammar[field] as Codec<unknown>, source);
      accepted(mysqlGrammar()[field] as Codec<unknown>, source);
    }
  });
}

test("the externalTable derivation propagates to every writer", () => {
  const derived = mysqlGrammar({
    externalTable: (base) => rejectingMember(base, externalMessage),
  });
  const source = "DECLARE EXTERNAL TABLE app.t (id INT)";
  const value = accepted(grammar.declareExternalTable, source);
  assert.ok(Result.isFailure(encode(derived.declareExternalTable, value)));
  assert.ok(Result.isFailure(encode(derived.statement, value)));
  assert.ok(Result.isFailure(encode(derived.schema, [value])));
  assert.ok(Result.isSuccess(encode(grammar.declareExternalTable, value)));
  assert.ok(Result.isSuccess(encode(grammar.statement, value)));
  assert.ok(Result.isSuccess(encode(grammar.schema, [value])));
});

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

test("column attribute refusals are committed errors at the attribute", () => {
  for (const [derivation, cases] of Object.entries(columnCases)) {
    const instance = hooks[derivation]!.derived();
    const message = columnMessages[derivation as keyof typeof columnMessages];
    for (const [field, source, at] of cases) {
      refusedAt(instance[field] as Codec<unknown>, source, at, message);
    }
  }
  // MySQL's own rule still holds in a derivation that adds rules.
  refusedAt(
    mysqlGrammar({ columnCombinations: withOneCheck }).columnDefinition,
    "a INT NOT NULL AS (1)",
    "AS",
    "GENERATED ALWAYS AS directly after the type",
  );
  // What each derivation keeps: an unprefixed column CHECK, a table CHECK, UNIQUE after AS (…).
  const unprefixed = mysqlGrammar({ columnAttributes: unprefixedChecks });
  const checked = accepted(unprefixed.createTable, "CREATE TABLE t (a INT CHECK (a > 0))");
  assert.deepEqual(checked.elements[0], {
    _tag: "ColumnDefinition",
    attributes: [{ _tag: "Check", expression: accepted(grammar.expression, "a > 0") }],
    name: "a",
    type: { name: "int" },
  });
  const oneCheckEach = mysqlGrammar({ columnCombinations: withOneCheck });
  accepted(oneCheckEach.createTable, "CREATE TABLE t (a INT CHECK (a > 0), CHECK (a < 9))");
  accepted(oneCheckEach.createTable, "CREATE TABLE t (a INT CHECK (a > 0), b INT CHECK (b > 0))");
  const generated = mysqlGrammar({ columnCombinations: withPlainGenerated });
  accepted(generated.createTable, "CREATE TABLE t (a INT NOT NULL, b INT AS (a) UNIQUE CHECK (b))");
});

test("column attribute derivations refuse to write what they refuse to read", () => {
  const expression: Expression = { _tag: "NullLiteral" };
  const named: CheckAttribute = { _tag: "Check", constraint: "c", expression };
  const unprefixed = mysqlGrammar({ columnAttributes: unprefixedChecks });
  assert.ok(Result.isFailure(encode(unprefixed.columnAttribute, named)));
  assert.ok(Result.isSuccess(encode(grammar.columnAttribute, named)));
  const plain = encode(unprefixed.columnAttribute, { _tag: "Check", expression });
  assert.ok(Result.isSuccess(plain));
  assert.equal(plain.success, "CHECK (NULL)");

  const column = (...attributes: ColumnAttribute[]): ColumnDefinition => ({
    _tag: "ColumnDefinition",
    attributes,
    name: "b",
    type: { name: "int" },
  });
  const stored: ColumnAttribute = { _tag: "Generated", expression, storage: "STORED" };
  const check: ColumnAttribute = { _tag: "Check", expression };
  for (const [codec, value, message] of [
    [unprefixed.columnDefinition, column(named), constraintMessage],
    [
      mysqlGrammar({ columnCombinations: withPlainGenerated }).columnDefinition,
      column(stored, { _tag: "NotNull" }),
      `Expected ${generatedMessage}`,
    ],
    [
      mysqlGrammar({ columnCombinations: withOneCheck }).columnDefinition,
      column(check, { _tag: "Unique" }, named),
      `Expected ${checkMessage}`,
    ],
  ] as const) {
    const written = encode(codec, value);
    assert.ok(Result.isFailure(written));
    assert.equal(written.failure.message, message);
    assert.ok(Result.isSuccess(encode(grammar.columnDefinition, value)));
  }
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

test("the column hooks receive frozen base data, and later changes to their result have no effect", () => {
  let base: { attributes?: MysqlColumnAttributeMembers; combinations?: MysqlColumnCombinations } =
    {};
  const attributes: {
    -readonly [Tag in keyof MysqlColumnAttributeMembers]?: MysqlColumnAttributeMembers[Tag];
  } = {};
  const combinations: MysqlColumnCombination[] = [];
  const derived = mysqlGrammar({
    columnAttributes: (members) => {
      base = { ...base, attributes: members };
      return Object.assign(attributes, unprefixedChecks(members)) as MysqlColumnAttributeMembers;
    },
    columnCombinations: (rules) => {
      base = { ...base, combinations: rules };
      combinations.push(...withPlainGenerated(withOneCheck(rules)));
      return combinations;
    },
  });
  assert.ok(Object.isFrozen(base.attributes) && Object.isFrozen(base.combinations));
  assert.equal(base.combinations?.length, 1);
  assert.notEqual(derived.columnAttributes, attributes);
  assert.ok(Object.isFrozen(derived.columnAttributes));
  attributes.ConstraintCheck = base.attributes!.ConstraintCheck;
  combinations.length = 0;
  for (const [derivation, cases] of Object.entries(columnCases)) {
    const message = columnMessages[derivation as keyof typeof columnMessages];
    for (const [field, source, at] of cases) {
      refusedAt(derived[field] as Codec<unknown>, source, at, message);
    }
  }
  refused(derived.columnDefinition, "a INT NOT NULL AS (1)");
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
    columnAttributes: unprefixedChecks,
    columnCombinations: (base) => withPlainGenerated(withOneCheck(base)),
    externalTable: (base) => rejectingMember(base, externalMessage),
    keyParts: columnsOnly,
    lexicon: withReservedWord,
    typeNames: withoutJsonType,
  });
  assertIndependent({ ...instances, all, default: grammar, plain: mysqlGrammar() }, [
    "schema",
    "createTable",
    "columnDefinition",
    "columnAttribute",
    "columnAttributes",
    "createIndex",
    "createView",
    "declareExternalTable",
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
