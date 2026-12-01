import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError, tuple } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  columnNameKeywords,
  copyLexicon,
  duckdbLexicon,
  duckdbNames,
  freezeLexicon,
  functionName,
  identifier,
  keyword,
  label,
  numberValue,
  operator,
  operatorOf,
  punctuation,
  reservedKeywords,
  stringValue,
  typeFunctionKeywords,
  unreservedKeywords,
} from "../src/tokens.ts";
import type { DuckdbLexicon } from "../src/tokens.ts";

const decode = <A>(codec: Codec<A, unknown>, source: string) =>
  Effect.runSync(Effect.result(codec.decode({ offset: 0, source })));

const value = <A>(codec: Codec<A, unknown>, source: string): A => {
  const result = decode(codec, source);
  assert.ok(Result.isSuccess(result), `${source} should decode`);
  return result.success.value;
};

const encode = <A>(codec: Codec<A, unknown>, input: A): string =>
  Effect.runSync(codec.encode(input) as Effect.Effect<string, unknown>);

const encodeFails = <A>(codec: Codec<A, unknown>, input: A): void => {
  const result = Effect.runSync(
    Effect.result(codec.encode(input) as Effect.Effect<string, unknown>),
  );
  assert.ok(Result.isFailure(result), `${String(input)} should not encode`);
};

/** Asserts a committed ParseError at `offset` whose expected text contains `message`. */
const committed = <A>(
  codec: Codec<A, unknown>,
  source: string,
  message: string,
  offset?: number,
): void => {
  const result = decode(codec, source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error = result.failure;
  assert.ok(error instanceof ParseError, `${source} should fail with a ParseError`);
  assert.equal(error.committed, true, `${source} should fail committed`);
  assert.ok(
    error.expected.some((text) => text.includes(message)),
    `${source}: ${JSON.stringify(error.expected)} should name ${message}`,
  );
  if (offset !== undefined) {
    assert.equal(error.offset, offset, `${source} offset`);
  }
};

const uncommitted = <A>(codec: Codec<A, unknown>, source: string): void => {
  const result = decode(codec, source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  assert.ok(result.failure instanceof ParseError);
  assert.equal(result.failure.committed, false, `${source} should fail uncommitted`);
};

// ---------------------------------------------------------------------------
// Names.

test("bare names keep their source spelling", () => {
  assert.equal(value(identifier, "MyTable"), "MyTable");
  assert.equal(value(identifier, "  _x1 rest"), "_x1");
  assert.equal(value(identifier, "UPPER"), "UPPER");
});

test("double-quoted and backtick names decode to the same name", () => {
  assert.equal(value(identifier, '"My Tab"'), "My Tab");
  assert.equal(value(identifier, "`My Tab`"), "My Tab");
  assert.equal(value(identifier, '"a""b"'), 'a"b');
  assert.equal(value(identifier, "`a``b`"), "a`b");
  assert.equal(value(identifier, '"a`b"'), "a`b");
  assert.equal(value(identifier, '`a"b`'), 'a"b');
  assert.equal(value(identifier, '"select"'), "select");
  assert.equal(value(identifier, '"café"'), "café");
});

test("empty quoted names, NUL and unclosed quotes are committed errors", () => {
  committed(identifier, '""', "non-empty quoted name", 0);
  committed(identifier, "``", "non-empty quoted name", 0);
  committed(identifier, '"a\0b"', "text without NUL", 2);
  committed(identifier, "`a\0b`", "text without NUL", 2);
  committed(identifier, '"open', 'closing "');
  committed(identifier, "`open", "closing `");
});

test("non-ASCII characters outside quotes are committed errors", () => {
  committed(identifier, "café", "quote names with non-ASCII characters", 3);
  committed(identifier, "é", "quote names with non-ASCII characters", 0);
  committed(identifier, "  名前", "quote names with non-ASCII characters", 2);
});

test("a $ outside quotes is a committed error", () => {
  committed(identifier, "a$b", "quote names containing $", 1);
  committed(identifier, "$a", "quote names containing $", 0);
  committed(identifier, "$", "quote names containing $", 0);
});

test("reserved keywords are not bare object names; unreserved and column_name ones are", () => {
  uncommitted(identifier, "select");
  uncommitted(identifier, "SELECT");
  uncommitted(identifier, "join");
  assert.equal(value(identifier, "Schema"), "Schema");
  assert.equal(value(identifier, "integer"), "integer");
  assert.equal(value(identifier, "struct"), "struct");
});

test("function names take type_function keywords bare, not column_name ones", () => {
  assert.equal(value(functionName, "left"), "left");
  assert.equal(value(functionName, "map"), "map");
  uncommitted(functionName, "coalesce");
  uncommitted(functionName, "select");
});

test("labels take every keyword bare", () => {
  for (const word of ["select", "join", "integer", "abort"]) {
    assert.equal(value(label, word), word);
  }
});

test("keywords after a dot read as names", () => {
  const qualified = tuple([identifier, punctuation("."), label]);
  assert.deepEqual(value(qualified, "s.select"), ["s", undefined, "select"]);
  assert.deepEqual(value(qualified, "s . Table"), ["s", undefined, "Table"]);
});

test("encoding writes safe names bare and keeps case", () => {
  assert.equal(encode(identifier, "MyTable"), "MyTable");
  assert.equal(encode(identifier, "_x1"), "_x1");
  assert.equal(encode(identifier, "abort"), "abort");
  assert.equal(encode(identifier, "Schema"), "Schema");
});

test("encoding quotes reserved, column_name and type_function keywords in any case", () => {
  for (const word of ["select", "Select", "integer", "INTEGER", "join", "Left", "struct"]) {
    assert.equal(encode(identifier, word), `"${word}"`, word);
    assert.equal(encode(label, word), `"${word}"`, word);
    assert.equal(encode(functionName, word), `"${word}"`, word);
  }
});

test("encoding quotes names outside the bare pattern with double quotes, never backticks", () => {
  assert.equal(encode(identifier, "My Tab"), '"My Tab"');
  assert.equal(encode(identifier, 'a"b'), '"a""b"');
  assert.equal(encode(identifier, "a`b"), '"a`b"');
  assert.equal(encode(identifier, "café"), '"café"');
  assert.equal(encode(identifier, "a$b"), '"a$b"');
  assert.equal(encode(identifier, "1a"), '"1a"');
  encodeFails(identifier, "");
  encodeFails(identifier, "a\0b");
});

test("every name round-trips through each name class", () => {
  const names = [
    "x",
    "MyTable",
    "select",
    "Integer",
    "join",
    "abort",
    "My Tab",
    'a"b',
    "a`b",
    "café",
    "a$b",
    "1a",
    "_",
    ...reservedKeywords,
    ...columnNameKeywords,
    ...typeFunctionKeywords,
    ...unreservedKeywords.slice(0, 20),
  ];
  for (const codec of [identifier, label, functionName]) {
    for (const name of names) {
      assert.equal(value(codec, encode(codec, name)), name, name);
    }
  }
});

test("lexicon copies are isolated from the source lexicon", () => {
  const source: DuckdbLexicon = {
    columnName: new Set(),
    reserved: new Set(["Foo"]),
    typeFunction: new Set(),
    unreserved: new Set(),
  };
  const names = duckdbNames(source);
  (source.reserved as Set<string>).add("bar");
  (source.reserved as Set<string>).delete("Foo");
  uncommitted(names.columnId, "foo");
  assert.equal(value(names.columnId, "bar"), "bar");
  assert.equal(encode(names.columnId, "FOO"), '"FOO"');
  assert.equal(encode(names.columnId, "select"), "select");

  const copy = copyLexicon(duckdbLexicon);
  (copy.reserved as Set<string>).add("zzz");
  assert.equal(duckdbLexicon.reserved.has("zzz"), false);
  assert.equal(copyLexicon(source).reserved.has("bar"), true);
});

test("frozen lexicons reject mutation", () => {
  const frozen = freezeLexicon({
    columnName: new Set(),
    reserved: new Set(["A"]),
    typeFunction: new Set(),
    unreserved: new Set(),
  });
  assert.equal(frozen.reserved.has("a"), true);
  assert.throws(() => (frozen.reserved as Set<string>).add("b"), TypeError);
  assert.throws(() => (duckdbLexicon.reserved as Set<string>).delete("select"), TypeError);
  assert.throws(() => (duckdbLexicon.unreserved as Set<string>).clear(), TypeError);
  assert.ok(Object.isFrozen(duckdbLexicon));
});

// ---------------------------------------------------------------------------
// Keywords and punctuation.

test("keywords match case-insensitively, are written in upper case and need a word end", () => {
  const create = keyword("create");
  assert.equal(value(create, " Create"), undefined);
  assert.equal(encode(create, undefined), "CREATE");
  uncommitted(create, "created");
  uncommitted(create, "create_x");
  uncommitted(keyword("a"), "a$");
  assert.throws(() => keyword("two words"), TypeError);
});

test("punctuation refuses operator characters", () => {
  assert.equal(value(punctuation("("), " ("), undefined);
  assert.throws(() => punctuation("::"), TypeError);
  assert.throws(() => punctuation("+"), TypeError);
});

// ---------------------------------------------------------------------------
// Strings.

test("strings use '' as the only escape and keep backslashes", () => {
  assert.equal(value(stringValue, "'it''s'"), "it's");
  assert.equal(value(stringValue, "'a\\b'"), "a\\b");
  assert.equal(value(stringValue, "'a\\'"), "a\\");
  assert.equal(value(stringValue, "''"), "");
  assert.equal(encode(stringValue, "it's"), "'it''s'");
  assert.equal(encode(stringValue, "a\\b"), "'a\\b'");
  encodeFails(stringValue, "a\0b");
  committed(stringValue, "'a\0b'", "text without NUL", 2);
  committed(stringValue, "'open", "closing '");
});

test("rejected string forms are committed errors naming them", () => {
  committed(stringValue, "e'x'", "escape strings are not supported", 0);
  committed(stringValue, "E'x'", "escape strings are not supported", 0);
  committed(stringValue, "$$x$$", "dollar-quoted strings are not supported", 0);
  committed(stringValue, "$tag$x$tag$", "dollar-quoted strings are not supported", 0);
  committed(stringValue, "B'101'", "bit-string literals", 0);
  committed(stringValue, "b'101'", "bit-string literals", 0);
  committed(stringValue, "X'ff'", "hexadecimal string literals", 0);
  committed(stringValue, "x'ff'", "hexadecimal string literals", 0);
  committed(identifier, "E'x'", "escape strings are not supported", 0);
});

test("adjacent string literals are committed errors, with or without a line break", () => {
  const message = "implicit string concatenation is not supported";
  committed(stringValue, "'a' 'b'", message, 4);
  committed(stringValue, "'a'\n'b'", message, 4);
  committed(stringValue, "'a' -- c\n'b'", message, 9);
  committed(stringValue, "'a'/* c */'b'", message, 10);
});

// ---------------------------------------------------------------------------
// Numbers.

test("numbers are kept as source text without a sign", () => {
  for (const text of ["0", "42", "1.", ".5", "1.5", "1e10", "1E-3", "2.5e+7", ".5e2"]) {
    assert.equal(value(numberValue, text), text);
    assert.equal(encode(numberValue, text), text);
  }
  uncommitted(numberValue, "-1");
  uncommitted(numberValue, ".");
  encodeFails(numberValue, "-1");
});

test("rejected number forms are committed errors naming them", () => {
  committed(numberValue, "1_000", "digit separators (1_000) are not supported", 1);
  committed(numberValue, "0x1F", "hexadecimal and binary integers", 1);
  committed(numberValue, "0b101", "hexadecimal and binary integers", 1);
  committed(numberValue, "0X1F", "hexadecimal and binary integers", 1);
  committed(numberValue, "12abc", "a separator after the number", 2);
  committed(numberValue, "1.5x", "a separator after the number", 3);
  committed(numberValue, "1$", "a separator after the number", 1);
  committed(numberValue, "1é", "a separator after the number", 1);
  committed(numberValue, "1e", "exponent digits", 1);
});

// ---------------------------------------------------------------------------
// Operators.

test("operators are matched longest first", () => {
  const comparison = operatorOf(["<", "<=", "<>", "=", "==", "!=", ">", ">="]);
  for (const text of ["<", "<=", "<>", "=", "==", "!=", ">", ">="]) {
    assert.equal(value(comparison, ` ${text} 1`), text);
  }
  assert.equal(value(operator("::"), "::int"), undefined);
  assert.equal(value(operator("//"), "// 2"), undefined);
  assert.equal(value(operator("||"), "||'a'"), undefined);
  uncommitted(operator("<"), "<=");
  uncommitted(operator("/"), "//");
  uncommitted(operator("="), "==");
  assert.equal(encode(operator("//"), undefined), "//");
  assert.throws(() => operator("**"), TypeError);
});

test("every rejected operator is a committed error naming it", () => {
  const rejected = [
    "**",
    "^",
    "!",
    "~",
    "!~",
    "~~",
    "!~~",
    "~~*",
    "^@",
    "@",
    "&",
    "|",
    "#",
    "<<",
    ">>",
    "&&",
    "<@",
    "@>",
    "->",
    "->>",
    ":=",
    "=>",
    "?",
  ];
  const any = operatorOf(["+", "-", "*", "/", "%", "<", ">", "="]);
  for (const text of rejected) {
    const expected = `operator ${text} is not supported`;
    committed(any, ` ${text} 1`, expected, 1);
    committed(identifier, `${text}x`, expected, 0);
  }
});

test("positional parameters are committed errors", () => {
  committed(identifier, "$1", "positional parameters ($n) are not supported", 0);
  committed(numberValue, " $12", "positional parameters ($n) are not supported", 1);
});
