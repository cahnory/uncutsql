import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError, tuple } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  callee,
  copyLexicon,
  freezeLexicon,
  identifier,
  keyword,
  mysqlLexicon,
  mysqlNames,
  nonReservedKeywords,
  numberValue,
  operator,
  punctuation,
  qualifiedName,
  quotedName,
  reservedKeywords,
  stringValue,
} from "../src/tokens.ts";

const decode = <A>(codec: Codec<A, unknown>, source: string) =>
  Effect.runSync(Effect.result(codec.decode({ offset: 0, source })));

const value = <A>(codec: Codec<A, unknown>, source: string): A => {
  const result = decode(codec, source);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  return result.success.value;
};

const encode = <A>(codec: Codec<A, unknown>, input: A): string =>
  Effect.runSync(codec.encode(input) as Effect.Effect<string>);

const encodeFails = <A>(codec: Codec<A, unknown>, input: A): boolean =>
  Result.isFailure(Effect.runSync(Effect.result(codec.encode(input))));

/** Asserts a failure; returns it. */
const failure = <A>(codec: Codec<A, unknown>, source: string): ParseError => {
  const result = decode(codec, source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  assert.ok(result.failure instanceof ParseError);
  return result.failure;
};

/** Asserts a committed failure whose expected text contains `message`. */
const rejects = <A>(codec: Codec<A, unknown>, source: string, message: string, offset?: number) => {
  const error = failure(codec, source);
  assert.equal(error.committed, true, `${source} should be committed`);
  assert.ok(
    error.expected.some((text) => text.includes(message)),
    `${source}: ${error.expected.join(" | ")}`,
  );
  if (offset !== undefined) {
    assert.equal(error.offset, offset, source);
  }
};

const ansiQuotes =
  "double-quoted text is a string or an identifier depending on the server's sql_mode (ANSI_QUOTES); write '…' or `…`";
const digitLeading = "quote identifiers that start with a digit";
const nonBmp = "characters outside the Basic Multilingual Plane";

// Keywords and lexicon

test("the keyword arrays are frozen, upper case and disjoint", () => {
  for (const list of [reservedKeywords, nonReservedKeywords]) {
    assert.ok(Object.isFrozen(list));
    for (const word of list) {
      assert.match(word, /^[A-Z][A-Z0-9_]*$/);
    }
  }
  const reserved = new Set(reservedKeywords);
  assert.equal(reserved.size, reservedKeywords.length);
  assert.equal(new Set(nonReservedKeywords).size, nonReservedKeywords.length);
  assert.deepEqual(
    nonReservedKeywords.filter((word) => reserved.has(word)),
    [],
  );
});

test("MySQL 8.4 additions are present and removed MASTER_ options are absent", () => {
  for (const word of ["QUALIFY", "TABLESAMPLE", "SELECT", "KEY", "INTERSECT"]) {
    assert.ok(mysqlLexicon.reserved.has(word), word);
  }
  for (const word of ["BERNOULLI", "PARALLEL", "S3", "AUTO", "ENGINE", "COMMENT"]) {
    assert.ok(mysqlLexicon.keywords.has(word) && !mysqlLexicon.reserved.has(word), word);
  }
  assert.equal(mysqlLexicon.keywords.has("MASTER_HOST"), false);
  assert.equal(mysqlLexicon.keywords.has("ANALYSE"), false);
});

test("the default lexicon is frozen and rejects mutation", () => {
  assert.ok(Object.isFrozen(mysqlLexicon));
  assert.throws(() => (mysqlLexicon.reserved as Set<string>).add("X"), TypeError);
  assert.throws(() => (mysqlLexicon.keywords as Set<string>).delete("SELECT"), TypeError);
  assert.throws(() => (mysqlLexicon.keywords as Set<string>).clear(), TypeError);
});

test("a lexicon copy ignores later mutation of its source and folds to upper case", () => {
  const source = { keywords: new Set(["select", "Foo"]), reserved: new Set(["select"]) };
  const copy = copyLexicon(source);
  source.reserved.add("FOO");
  source.keywords.delete("select");
  assert.deepEqual([...copy.reserved], ["SELECT"]);
  assert.deepEqual([...copy.keywords].sort(), ["FOO", "SELECT"]);
  const frozen = freezeLexicon(source);
  source.reserved.clear();
  assert.deepEqual([...frozen.reserved].sort(), ["FOO", "SELECT"]);
});

test("name codecs ignore later mutation of the lexicon they were built from", () => {
  const lexicon = { keywords: new Set(["SELECT"]), reserved: new Set(["SELECT"]) };
  const names = mysqlNames(lexicon);
  lexicon.reserved.add("WIDGET");
  lexicon.keywords.add("WIDGET");
  assert.equal(value(names.identifier, "widget"), "widget");
  assert.equal(encode(names.identifier, "widget"), "widget");
  assert.equal(failure(names.identifier, "select").committed, false);
});

// Identifiers

test("bare names read letters, digits, $, _ and BMP characters, keeping their spelling", () => {
  assert.equal(value(identifier, "  Users_1$ x"), "Users_1$");
  assert.equal(value(identifier, "_a"), "_a");
  assert.equal(value(identifier, "café"), "café");
  assert.equal(value(identifier, "名前"), "名前");
  assert.equal(value(identifier, "MixedCase"), "MixedCase");
});

test("non-reserved keywords are bare names; reserved keywords are not", () => {
  assert.equal(value(identifier, "comment"), "comment");
  assert.equal(value(identifier, "Engine"), "Engine");
  const error = failure(identifier, "select");
  assert.equal(error.committed, false);
  assert.equal(failure(identifier, "Key").committed, false);
});

test("a digit-leading name is a committed error; a number fails uncommitted", () => {
  rejects(identifier, "1abc", digitLeading, 0);
  rejects(identifier, "  9_x", digitLeading, 2);
  rejects(identifier, "1e", digitLeading);
  assert.equal(failure(identifier, "12").committed, false);
  assert.equal(failure(identifier, "1e5").committed, false);
});

test("a $-leading name is a committed error", () => {
  rejects(identifier, "$abc", "names that start with $", 0);
  assert.equal(value(identifier, "a$b"), "a$b");
});

test("characters outside the BMP are committed errors in bare and quoted names", () => {
  rejects(identifier, "😀", nonBmp, 0);
  rejects(identifier, "ab😀", nonBmp, 2);
  rejects(identifier, "`a😀`", nonBmp, 2);
  assert.ok(encodeFails(identifier, "a😀"));
});

test("backtick names use doubled backticks and keep their spelling", () => {
  assert.equal(value(identifier, "`My Table`"), "My Table");
  assert.equal(value(identifier, "`a``b`"), "a`b");
  assert.equal(value(identifier, "`select`"), "select");
  assert.equal(value(identifier, '`a"b`'), 'a"b');
  assert.equal(value(quotedName, " `x`"), "x");
  assert.equal(failure(quotedName, "x").committed, false);
});

test("empty, NUL-containing and unterminated backtick names are committed errors", () => {
  rejects(identifier, "``", "non-empty quoted identifier", 0);
  rejects(identifier, "`a\0b`", "without NUL", 2);
  rejects(identifier, "`abc", "closing `");
});

test("names are written bare iff plain ASCII and not a keyword of any category", () => {
  assert.equal(encode(identifier, "users"), "users");
  assert.equal(encode(identifier, "Users_1$"), "Users_1$");
  assert.equal(encode(identifier, "comment"), "`comment`");
  assert.equal(encode(identifier, "Select"), "`Select`");
  assert.equal(encode(identifier, "1abc"), "`1abc`");
  assert.equal(encode(identifier, "$a"), "`$a`");
  assert.equal(encode(identifier, "café"), "`café`");
  assert.equal(encode(identifier, "a b"), "`a b`");
  assert.equal(encode(identifier, "a`b"), "`a``b`");
  assert.equal(encode(quotedName, "x"), "`x`");
  assert.ok(encodeFails(identifier, ""));
  assert.ok(encodeFails(identifier, "a\0"));
});

test("decode(encode(name)) === name", () => {
  for (const name of [
    "users",
    "Users",
    "comment",
    "SELECT",
    "key",
    "1abc",
    "123",
    "$x",
    "a`b",
    "``",
    "a b",
    "café",
    "名前",
    'quote"d',
    "a.b",
    "x'y",
  ]) {
    assert.equal(value(identifier, encode(identifier, name)), name, name);
    assert.deepEqual(value(qualifiedName, encode(qualifiedName, [name, name])), [name, name]);
  }
});

test("a reserved word after a dot is a name and is written quoted", () => {
  assert.deepEqual(value(qualifiedName, "db.select"), ["db", "select"]);
  assert.deepEqual(value(qualifiedName, "t . `c` . KEY"), ["t", "c", "KEY"]);
  assert.deepEqual(value(qualifiedName, "orders"), ["orders"]);
  assert.equal(encode(qualifiedName, ["db", "select"]), "db.`select`");
  assert.equal(encode(qualifiedName, ["db", "t", "c"]), "db.t.c");
  assert.equal(failure(qualifiedName, "select.x").committed, false);
  assert.equal(failure(qualifiedName, "db.").committed, true);
  assert.ok(encodeFails(qualifiedName, []));
});

test("double-quoted text is rejected everywhere with the ANSI_QUOTES message", () => {
  for (const codec of [identifier, stringValue, numberValue, keyword("check"), punctuation("(")]) {
    rejects(codec as Codec<unknown, unknown>, ' "a"', ansiQuotes, 1);
  }
});

// Strings

test("strings read '' and the default sql_mode backslash escapes", () => {
  assert.equal(value(stringValue, "'it''s'"), "it's");
  assert.equal(value(stringValue, String.raw`'\0\'\"\b\n\r\t\Z\\'`), "\0'\"\b\n\r\t\x1a\\");
  assert.equal(value(stringValue, String.raw`'\%\_'`), "\\%\\_");
  assert.equal(value(stringValue, String.raw`'\x\q\N'`), "xqN");
  assert.equal(value(stringValue, "''"), "");
  assert.equal(value(stringValue, "'😀'"), "😀");
});

test("strings are written with '' for quotes, \\\\ for backslashes and \\0 for NUL", () => {
  assert.equal(encode(stringValue, "it's"), "'it''s'");
  assert.equal(encode(stringValue, "a\\b"), String.raw`'a\\b'`);
  assert.equal(encode(stringValue, "a\0b"), String.raw`'a\0b'`);
  assert.equal(encode(stringValue, 'tab\t"\n'), "'tab\t\"\n'");
  for (const text of ["it's", "a\\b", "a\0b", "\\%", "\\_", 'x"y\n\x1a', ""]) {
    assert.equal(value(stringValue, encode(stringValue, text)), text, JSON.stringify(text));
  }
});

test("an unterminated string is a committed error", () => {
  rejects(stringValue, "'abc", "closing '");
  rejects(stringValue, String.raw`'abc\'`, "closing '");
});

test("adjacent string literals are a committed error at the second literal", () => {
  rejects(stringValue, "'a' 'b'", "adjacent string literals", 4);
  rejects(stringValue, "'a'\n-- c\n'b'", "adjacent string literals");
  assert.equal(value(stringValue, "'a', 'b'"), "a");
});

test("charset introducers and national strings are committed errors", () => {
  rejects(stringValue, "_utf8mb4'abc'", "charset introducers", 0);
  rejects(identifier, "_latin1'x'", "charset introducers");
  rejects(stringValue, "N'abc'", "national string literals", 0);
  rejects(stringValue, "n'abc'", "national string literals");
  assert.equal(value(identifier, "_utf8mb4"), "_utf8mb4");
  assert.equal(value(identifier, "N"), "N");
});

test("hexadecimal and bit literals are committed errors naming the form", () => {
  rejects(stringValue, "X'0F'", "hexadecimal literals", 0);
  rejects(stringValue, "x'0F'", "hexadecimal literals");
  rejects(numberValue, "0x0F", "hexadecimal literals", 0);
  rejects(identifier, "0x0F", "hexadecimal literals");
  rejects(stringValue, "B'01'", "bit literals");
  rejects(stringValue, "b'01'", "bit literals");
  rejects(numberValue, "0b01", "bit literals");
});

test("user and system variables are committed errors", () => {
  rejects(identifier, "@x", "variables are not supported", 0);
  rejects(numberValue, "@@sql_mode", "variables are not supported");
});

// Numbers

test("numbers read integers, decimals and exponents as source text without a sign", () => {
  for (const text of ["0", "42", "1.", ".5", "3.14", "1e5", "1E+5", "2.5e-3", ".5E10", "007"]) {
    assert.equal(value(numberValue, ` ${text} `), text);
    assert.equal(encode(numberValue, text), text);
  }
  assert.equal(failure(numberValue, "-1").committed, false);
  assert.equal(failure(numberValue, ".").committed, false);
  assert.equal(failure(numberValue, "abc").committed, false);
  assert.ok(encodeFails(numberValue, "-1"));
  assert.ok(encodeFails(numberValue, "0x1"));
});

test("a number directly followed by an identifier character is a committed error", () => {
  rejects(numberValue, "1abc", digitLeading, 0);
  rejects(numberValue, "1_000", digitLeading);
  rejects(numberValue, "1.5x", digitLeading);
  rejects(numberValue, "1e", digitLeading);
  rejects(numberValue, "1e5x", digitLeading);
  rejects(numberValue, "0X1", digitLeading);
  rejects(numberValue, "1é", digitLeading);
});

// Operators

test("operators read by longest match: <=> before <= before <", () => {
  const read = (text: string, source: string) => Result.isSuccess(decode(operator(text), source));
  assert.ok(read("<=>", "<=>"));
  assert.ok(read("<=", "<= 1"));
  assert.ok(!read("<", "<=>"));
  assert.ok(!read("<=", "<=>"));
  assert.ok(read("<", "< 1"));
  assert.ok(read("<>", "<>"));
  assert.ok(read("!=", "!="));
  assert.ok(read(">=", ">="));
  assert.ok(!read(">", ">="));
  for (const text of ["=", "+", "-", "*", "/", "%"]) {
    assert.ok(read(text, ` ${text}`), text);
    assert.equal(encode(operator(text), undefined), text);
  }
  assert.equal(failure(operator("<"), "<=").committed, false);
  assert.throws(() => operator("||"), TypeError);
});

test("5--1 reads minus twice, not a comment", () => {
  const minus = operator("-");
  const codec = tuple([numberValue, minus, minus, numberValue]);
  assert.deepEqual(value(codec, "5--1"), ["5", undefined, undefined, "1"]);
});

test("every rejected operator is a committed error naming it", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["||", "logical OR (||) is not supported: use OR, or CONCAT for strings"],
    ["&&", "(&&)"],
    ["!", "(!)"],
    [":=", "(:=)"],
    ["->", "->"],
    ["->>", "->>"],
    ["^", "(^)"],
    ["|", "(|)"],
    ["&", "(&)"],
    ["~", "(~)"],
    ["<<", "(<<)"],
    [">>", "(>>)"],
  ];
  for (const [text, message] of cases) {
    rejects(operator("="), ` ${text} 1`, message, 1);
    rejects(identifier, `${text}x`, message, 0);
  }
  rejects(operator("="), "->>'$.a'", "JSON operator ->>");
  rejects(operator("="), "!x", "logical NOT");
  assert.ok(Result.isSuccess(decode(operator("!="), "!=")));
});

// Keywords, punctuation and function calls

test("keywords match case-insensitively, whole words only, and are written in upper case", () => {
  const create = keyword("create");
  assert.ok(Result.isSuccess(decode(create, "  CrEaTe table")));
  assert.equal(failure(create, "created").committed, false);
  assert.equal(failure(create, "create$").committed, false);
  assert.equal(failure(create, "createé").committed, false);
  assert.equal(encode(create, undefined), "CREATE");
  assert.throws(() => keyword("two words"), TypeError);
});

test("punctuation reads its text after trivia", () => {
  assert.ok(Result.isSuccess(decode(punctuation(","), " # c\n,")));
  assert.equal(encode(punctuation("("), undefined), "(");
  assert.throws(() => punctuation("+"), TypeError);
});

test("a function name is read with ( directly after it and written with no space", () => {
  const call = callee(identifier);
  const result = decode(call, " now(1)");
  assert.ok(Result.isSuccess(result));
  assert.equal(result.success.value, "now");
  assert.equal(result.success.next.offset, 5);
  assert.equal(encode(call, "now"), "now(");
  assert.equal(encode(call, "select"), "`select`(");
  rejects(call, "now (1)", "( directly after the function name", 3);
  rejects(call, "now/* c */(1)", "( directly after the function name");
  assert.equal(failure(call, "now + 1").committed, false);
  assert.equal(failure(call, "now").committed, false);
});
