import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  columnNameKeywords,
  reservedKeywords,
  typeFunctionNameKeywords,
  unreservedKeywords,
} from "../src/lexer/keywords.ts";
import {
  bitStringValue,
  copyLexicon,
  freezeLexicon,
  identifier,
  keyword,
  lexeme,
  numberValue,
  operator,
  operatorOf,
  parameterValue,
  postgresLexicon,
  postgresNames,
  punctuation,
  scanOperator,
  skipPostgresTrivia,
  stringValue,
  trivia,
} from "../src/tokens.ts";
import type { PostgresLexicon } from "../src/tokens.ts";

const decode = <A>(codec: Codec<A>, source: string, offset = 0) =>
  Effect.runSync(Effect.result(codec.decode({ offset, source })));

const value = <A>(codec: Codec<A>, source: string, offset = 0): A => {
  const result = decode(codec, source, offset);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  return result.success.value;
};

const end = <A>(codec: Codec<A>, source: string, offset = 0): number => {
  const result = decode(codec, source, offset);
  assert.ok(Result.isSuccess(result), source);
  return result.success.next.offset;
};

const failure = <A>(codec: Codec<A>, source: string, offset = 0): ParseError => {
  const result = decode(codec, source, offset);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  assert.ok(result.failure instanceof ParseError);
  return result.failure;
};

const encode = <A>(codec: Codec<A>, input: A): string => Effect.runSync(codec.encode(input));

const encodeFails = <A>(codec: Codec<A>, input: A): boolean =>
  Result.isFailure(Effect.runSync(Effect.result(codec.encode(input))));

const names = postgresNames(postgresLexicon);

// Keywords

test("the four keyword categories are frozen, lower case and disjoint", () => {
  const all = [reservedKeywords, typeFunctionNameKeywords, columnNameKeywords, unreservedKeywords];
  const seen = new Set<string>();
  for (const words of all) {
    assert.ok(Object.isFrozen(words));
    for (const word of words) {
      assert.match(word, /^[a-z_]+$/);
      assert.ok(!seen.has(word), word);
      seen.add(word);
    }
  }
  for (const word of ["select", "table", "user", "system_user", "current_catalog"]) {
    assert.ok(reservedKeywords.includes(word), word);
  }
  for (const word of ["authorization", "concurrently", "left", "verbose", "current_schema"]) {
    assert.ok(typeFunctionNameKeywords.includes(word), word);
  }
  for (const word of ["integer", "varchar", "values", "json_table", "merge_action"]) {
    assert.ok(columnNameKeywords.includes(word), word);
  }
  for (const word of ["schema", "index", "key", "enforced", "virtual", "period"]) {
    assert.ok(unreservedKeywords.includes(word), word);
  }
});

test("the default lexicon rejects mutation", () => {
  assert.ok(Object.isFrozen(postgresLexicon));
  assert.throws(() => (postgresLexicon.reserved as Set<string>).add("foo"), TypeError);
  assert.throws(() => (postgresLexicon.unreserved as Set<string>).delete("schema"), TypeError);
});

test("copying and freezing a lexicon fold its words and ignore later mutation", () => {
  const reserved = new Set(["SELECT"]);
  const input: PostgresLexicon = {
    columnName: new Set(),
    reserved,
    typeFunctionName: new Set(),
    unreserved: new Set(),
  };
  const copy = copyLexicon(input);
  const frozenCopy = freezeLexicon(input);
  reserved.add("foo");
  assert.deepEqual([...copy.reserved], ["select"]);
  assert.deepEqual([...frozenCopy.reserved], ["select"]);
});

test("name codecs ignore later mutation of the input lexicon's sets", () => {
  const input: PostgresLexicon = {
    columnName: new Set(columnNameKeywords),
    reserved: new Set(reservedKeywords),
    typeFunctionName: new Set(typeFunctionNameKeywords),
    unreserved: new Set(unreservedKeywords),
  };
  const built = postgresNames(input);
  (input.reserved as Set<string>).add("foo");
  (input.reserved as Set<string>).delete("select");
  (input.columnName as Set<string>).add("bar");
  assert.equal(value(built.columnId, "foo"), "foo");
  assert.equal(encode(built.columnId, "foo"), "foo");
  assert.equal(encode(built.columnId, "bar"), "bar");
  assert.equal(failure(built.columnId, "select").committed, false);
  assert.equal(encode(built.columnId, "select"), '"select"');
  assert.ok(Object.isFrozen(built));
});

// Identifiers

test("bare identifiers fold ASCII letters to lower case only", () => {
  assert.equal(value(identifier, "Foo"), "foo");
  assert.equal(value(identifier, "FOO_bar$1"), "foo_bar$1");
  assert.equal(value(identifier, "ÉTÉ"), "ÉtÉ");
  assert.equal(value(identifier, "_X"), "_x");
  assert.equal(value(identifier, "a$b"), "a$b");
});

test("non-ASCII characters are identifier letters", () => {
  assert.equal(value(identifier, "Ωmega"), "Ωmega");
  assert.equal(value(identifier, "😀X"), "😀x");
});

test("identifiers skip leading trivia and stop at non-identifier characters", () => {
  assert.equal(value(identifier, " /* c */ Foo.bar"), "foo");
  assert.equal(end(identifier, " /* c */ Foo.bar"), 12);
});

test("quoted identifiers keep their value and unescape doubled quotes", () => {
  assert.equal(value(identifier, '"Foo"'), "Foo");
  assert.equal(value(identifier, '"a""b"'), 'a"b');
  assert.equal(value(identifier, '"select"'), "select");
  assert.equal(value(identifier, '"with space"'), "with space");
  assert.equal(value(identifier, '""""'), '"');
});

test('Foo and "foo" decode to the same semantic name', () => {
  assert.equal(value(identifier, "Foo"), value(identifier, '"foo"'));
});

test("an empty quoted identifier is a committed error", () => {
  const error = failure(identifier, ' ""');
  assert.equal(error.committed, true);
  assert.equal(error.offset, 1);
});

test("an unterminated quoted identifier is a committed error", () => {
  assert.equal(failure(identifier, '"abc').committed, true);
});

test('U&"…" identifiers decode to their name and are written quoted', () => {
  assert.equal(value(identifier, 'U&"d\\0061t"'), "dat");
  assert.equal(value(identifier, 'u&"x"'), "x");
  assert.equal(value(identifier, "U&\"d!0061t\" UESCAPE '!'"), "dat");
  assert.equal(value(identifier, 'U&"a""b"'), 'a"b');
  assert.equal(value(identifier, 'U&"\\+01F600"'), "😀");
  assert.equal(encode(identifier, "dat"), "dat");
  assert.equal(encode(identifier, "Data"), '"Data"');
  assert.equal(failure(identifier, 'U&""').committed, true);
  assert.equal(failure(identifier, 'U&"\\00"').committed, true);
  assert.equal(failure(identifier, "U&\"x\" UESCAPE '+'").committed, true);
  // Without a quote after the ampersand, `u` is an ordinary identifier.
  assert.equal(end(identifier, "u&x"), 1);
});

test("ColId accepts unreserved and column-name keywords bare, and rejects the others", () => {
  assert.equal(value(names.columnId, "schema"), "schema");
  assert.equal(value(names.columnId, "INTEGER"), "integer");
  for (const word of ["select", "table", "left", "authorization"]) {
    assert.equal(failure(names.columnId, word).committed, false, word);
  }
});

test("type_function_name accepts unreserved and type/function-name keywords bare", () => {
  assert.equal(value(names.typeFunctionName, "schema"), "schema");
  assert.equal(value(names.typeFunctionName, "LEFT"), "left");
  for (const word of ["select", "integer", "coalesce"]) {
    assert.equal(failure(names.typeFunctionName, word).committed, false, word);
  }
});

test("ColLabel accepts every keyword bare", () => {
  for (const word of ["select", "integer", "left", "schema", "user"]) {
    assert.equal(value(names.columnLabel, word.toUpperCase()), word);
  }
});

test("every keyword class reads quoted keywords", () => {
  for (const codec of [names.columnId, names.typeFunctionName, names.columnLabel]) {
    assert.equal(value(codec, '"select"'), "select");
  }
});

test("names are written bare only when lower-case safe and not a non-unreserved keyword", () => {
  assert.equal(encode(identifier, "users"), "users");
  assert.equal(encode(identifier, "_a$1"), "_a$1");
  assert.equal(encode(identifier, "schema"), "schema");
  assert.equal(encode(identifier, "select"), '"select"');
  assert.equal(encode(identifier, "integer"), '"integer"');
  assert.equal(encode(identifier, "left"), '"left"');
  assert.equal(encode(identifier, "Foo"), '"Foo"');
  assert.equal(encode(identifier, "FOO"), '"FOO"');
  assert.equal(encode(identifier, "1a"), '"1a"');
  assert.equal(encode(identifier, "$a"), '"$a"');
  assert.equal(encode(identifier, "été"), '"été"');
  assert.equal(encode(identifier, 'a"b'), '"a""b"');
  assert.equal(encode(identifier, "a b"), '"a b"');
});

test("every keyword class writes names the same way", () => {
  for (const name of ["select", "left", "integer", "schema", "Foo", "plain"]) {
    const written = encode(names.columnId, name);
    assert.equal(encode(names.typeFunctionName, name), written, name);
    assert.equal(encode(names.columnLabel, name), written, name);
  }
});

test("empty names and names with NUL cannot be written", () => {
  assert.ok(encodeFails(identifier, ""));
  assert.ok(encodeFails(identifier, "a\0b"));
});

test("decode(encode(name)) === name for sample names in every keyword class", () => {
  const samples = [
    "a",
    "users",
    "Users",
    "USERS",
    "_",
    "_x",
    "a$",
    "$a",
    "1",
    "a1",
    "a b",
    'quote"d',
    '"',
    "été",
    "Été",
    "😀",
    "e",
    "x",
    "u",
    "b",
    "u&",
    "--",
    "/*",
    "'",
    "a.b",
    ...reservedKeywords,
    ...typeFunctionNameKeywords,
    ...columnNameKeywords,
    ...unreservedKeywords.slice(0, 40),
  ];
  const extended = samples.flatMap((name) => [name, name.toUpperCase(), `${name}_1`]);
  for (const codec of [names.columnId, names.typeFunctionName, names.columnLabel]) {
    for (const name of extended) {
      const written = encode(codec, name);
      const result = decode(codec, `${written} `);
      assert.ok(Result.isSuccess(result), written);
      assert.equal(result.success.value, name, written);
      assert.equal(result.success.next.offset, written.length, written);
    }
  }
});

test("E followed by a quote is a string, not an identifier", () => {
  assert.equal(failure(identifier, "E'x'").committed, false);
  assert.equal(value(identifier, "e"), "e");
  assert.equal(value(identifier, "Ex"), "ex");
});

// Keywords, punctuation and lexemes

test("keywords match case-insensitively at a word boundary and print in upper case", () => {
  const create = keyword("create");
  assert.equal(end(create, "  Create table"), 8);
  assert.equal(failure(create, "creates").committed, false);
  assert.equal(failure(create, "create_x").committed, false);
  assert.equal(failure(create, "create$").committed, false);
  assert.equal(encode(create, undefined), "CREATE");
  assert.throws(() => keyword("not null"), TypeError);
});

test("punctuation matches its text after trivia, including the :: cast", () => {
  assert.equal(end(punctuation("("), " ( a"), 2);
  assert.equal(end(punctuation("::"), "::int"), 2);
  assert.equal(encode(punctuation("::"), undefined), "::");
  assert.throws(() => punctuation("="), TypeError);
  assert.throws(() => punctuation(""), TypeError);
});

test("lexeme propagates an unterminated block comment as a committed error", () => {
  const error = failure(identifier, " /* open");
  assert.equal(error.committed, true);
  assert.equal(error.offset, 1);
});

test("a $ at the start of a token opens a dollar-quoted string or nothing", () => {
  assert.equal(value(stringValue, "$$body$$"), "body");
  assert.equal(value(stringValue, " $tag$x$tag$"), "x");
  assert.equal(value(stringValue, "$a$ $b$ $a$"), " $b$ ");
  assert.equal(value(stringValue, "$é$x$é$"), "x");
  assert.equal(value(stringValue, "$$$$"), "");
  for (const source of ["$x", "$ 1", "$$"]) {
    for (const codec of [identifier, punctuation("(")] as Codec<unknown>[]) {
      assert.equal(failure(codec, source).committed, false, source);
    }
  }
  assert.equal(failure(stringValue, "$x").committed, false);
  assert.equal(failure(stringValue, "$$").committed, true);
  assert.deepEqual(failure(stringValue, "$a$b$A$").expected, ["closing $a$"]);
  assert.equal(failure(stringValue, "$$a\0b$$").committed, true);
  assert.equal(encode(stringValue, "it's"), "'it''s'");
});

test("$n is a parameter token, and a name does not start with it", () => {
  assert.equal(failure(identifier, "$1").committed, false);
  assert.equal(value(parameterValue, " $12"), 12);
  assert.equal(encode(parameterValue, 3), "$3");
  assert.match(failure(parameterValue, "$99999999999").expected.join(), /too large/);
  assert.match(failure(parameterValue, "$1a").expected.join(), /trailing junk after parameter/);
  assert.equal(failure(parameterValue, "$a").committed, false);
});

test("$ inside an identifier is an ordinary character", () => {
  assert.equal(value(identifier, "a$1$"), "a$1$");
});

test("trivia and skipPostgresTrivia stay exported", () => {
  assert.equal(skipPostgresTrivia(" x", 0), 1);
  assert.equal(encode(trivia, undefined), "");
  assert.equal(typeof lexeme, "function");
});

// Strings

test("standard strings decode with '' as the escape", () => {
  assert.equal(value(stringValue, "'abc'"), "abc");
  assert.equal(value(stringValue, "'it''s'"), "it's");
  assert.equal(value(stringValue, "''"), "");
  assert.equal(value(stringValue, "'a\\nb'"), "a\\nb");
  assert.equal(value(stringValue, "  'x' "), "x");
});

test("escape strings decode their backslash escapes", () => {
  assert.equal(value(stringValue, "E'a\\bb'"), "a\bb");
  assert.equal(value(stringValue, "e'\\f\\n\\r\\t'"), "\f\n\r\t");
  assert.equal(value(stringValue, "E'\\\\'"), "\\");
  assert.equal(value(stringValue, "E'\\''"), "'");
  assert.equal(value(stringValue, "E'a''b'"), "a'b");
  assert.equal(value(stringValue, "E'\\101\\0610'"), "A10");
  assert.equal(value(stringValue, "E'\\x41\\x4a\\x4'"), "AJ\u0004");
  assert.equal(value(stringValue, "E'\\u00e9'"), "é");
  assert.equal(value(stringValue, "E'\\U0001F600'"), "😀");
  assert.equal(value(stringValue, "E'\\uD83D\\uDE00'"), "😀");
  assert.equal(value(stringValue, "E'\\q\\x'"), "qx");
  assert.equal(value(stringValue, "E'\\303\\251'"), "é");
  assert.equal(value(stringValue, "E'😀'"), "😀");
});

test("invalid escape strings are committed errors", () => {
  for (const source of [
    "E'\\u12'",
    "E'\\U0011FFFF'",
    "E'\\uD83D'",
    "E'\\000'",
    "E'\\xff'",
    "E'abc",
    "E'\\",
  ]) {
    assert.equal(failure(stringValue, source).committed, true, source);
  }
});

test("strings always encode as standard strings", () => {
  assert.equal(encode(stringValue, "it's"), "'it''s'");
  assert.equal(encode(stringValue, "a\\b\n"), "'a\\b\n'");
  assert.equal(encode(stringValue, ""), "''");
  assert.ok(encodeFails(stringValue, "a\0"));
  for (const sample of ["", "'", "''", "a\\nb", "é😀", "\n\t"]) {
    assert.equal(value(stringValue, encode(stringValue, sample)), sample);
  }
});

test("an unterminated string is a committed error", () => {
  assert.equal(failure(stringValue, "'abc").committed, true);
});

test("adjacent string literals across a newline are joined", () => {
  assert.equal(value(stringValue, "'a'\n'b'"), "ab");
  assert.equal(value(stringValue, "'a'\r\n  \t'b'\n\n'c'"), "abc");
  assert.equal(value(stringValue, "'a' -- note\n  -- more\n 'b'"), "ab");
  assert.equal(value(stringValue, "E'a\\n'\n'b'"), "a\nb");
  assert.equal(value(stringValue, "'a'\nE'b'"), "a");
  assert.equal(end(stringValue, "'a'\nE'b'"), 3);
  // Joining stops at the first constant without a newline before it, and at a block comment.
  assert.equal(end(stringValue, "'a' 'b'"), 3);
  assert.equal(end(stringValue, "'a' /* c */\n'b'"), 3);
  assert.equal(end(stringValue, "'a'\n/* c */ 'b'"), 3);
  assert.equal(end(stringValue, "'a'\n$$b$$"), 3);
  assert.equal(value(stringValue, "U&'a'\n'\\0062'"), "ab");
  assert.equal(value(stringValue, "'a'\n''''"), "a'");
  assert.equal(failure(stringValue, "'a'\n'b").committed, true);
});

test("U&'…' strings decode their Unicode escapes and an optional UESCAPE", () => {
  assert.equal(value(stringValue, "U&'\\0041\\+000042'"), "AB");
  assert.equal(value(stringValue, "u&'d\\0061t\\+000061'"), "data");
  assert.equal(value(stringValue, "U&'\\\\'"), "\\");
  assert.equal(value(stringValue, "U&'\\D83D\\DE00'"), "😀");
  assert.equal(value(stringValue, "U&'\\D83D\\+00DE00'"), "😀");
  assert.equal(value(stringValue, "U&'a''b'"), "a'b");
  assert.equal(value(stringValue, "U&'!0041' UESCAPE '!'"), "A");
  assert.equal(value(stringValue, "U&'d!!x\\' UESCAPE '!'"), "d!x\\");
  assert.equal(value(stringValue, "U&'!0041' uescape\n/* c */ E'!'"), "A");
  assert.equal(value(stringValue, "U&'!0041' UESCAPE $$!$$"), "A");
  assert.equal(end(stringValue, "U&'x' UESCAPEx"), 5);
  assert.equal(encode(stringValue, "A😀"), "'A😀'");
});

test("invalid Unicode strings are committed errors with PostgreSQL's messages", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["U&'\\D83D'", "invalid Unicode surrogate pair"],
    ["U&'\\DE00'", "invalid Unicode surrogate pair"],
    ["U&'\\D83D\\0041'", "invalid Unicode surrogate pair"],
    ["U&'\\0000'", "invalid Unicode escape value"],
    ["U&'\\+110000'", "invalid Unicode escape value"],
    ["U&'\\00'", "invalid Unicode escape: Unicode escapes must be \\XXXX or \\+XXXXXX"],
    ["U&'a\\z'", "invalid Unicode escape: Unicode escapes must be \\XXXX or \\+XXXXXX"],
    ["U&'x' UESCAPE 'ab'", "invalid Unicode escape character"],
    ["U&'x' UESCAPE ''", "invalid Unicode escape character"],
    ["U&'x' UESCAPE 'é'", "invalid Unicode escape character"],
    ["U&'x' UESCAPE 'a'", "invalid Unicode escape character"],
    ["U&'x' UESCAPE '7'", "invalid Unicode escape character"],
    ["U&'x' UESCAPE '+'", "invalid Unicode escape character"],
    ["U&'x' UESCAPE ' '", "invalid Unicode escape character"],
    ["U&'x' UESCAPE '\"'", "invalid Unicode escape character"],
    ["U&'x' UESCAPE ''''", "invalid Unicode escape character"],
    ["U&'x' UESCAPE 5", "UESCAPE must be followed by a simple string literal"],
    ["U&'x' UESCAPE U&'!'", "UESCAPE must be followed by a simple string literal"],
    ["U&'x", "closing '"],
  ];
  for (const [source, message] of cases) {
    const error = failure(stringValue, source);
    assert.equal(error.committed, true, source);
    assert.deepEqual(error.expected, [message], source);
  }
});

test("B'…' and X'…' read to their binary digits and are written as B'…'", () => {
  assert.equal(value(bitStringValue, "B'101'"), "101");
  assert.equal(value(bitStringValue, "b''"), "");
  assert.equal(value(bitStringValue, "X'1F'"), "00011111");
  assert.equal(value(bitStringValue, "x'aF0'"), "101011110000");
  assert.equal(value(bitStringValue, "B'01'\n'10'"), "0110");
  assert.equal(value(bitStringValue, "X'1'\n-- c\n'F'"), "00011111");
  assert.equal(end(bitStringValue, "B'1' 'x'"), 4);
  assert.equal(encode(bitStringValue, "0110"), "B'0110'");
  assert.equal(encode(bitStringValue, ""), "B''");
  assert.ok(encodeFails(bitStringValue, "012"));
  assert.deepEqual(failure(bitStringValue, "B'102'").expected, ['"2" is not a valid binary digit']);
  assert.deepEqual(failure(bitStringValue, "X'1g'").expected, [
    '"g" is not a valid hexadecimal digit',
  ]);
  assert.equal(failure(bitStringValue, "B'1").committed, true);
  assert.equal(failure(bitStringValue, "'1'").committed, false);
  assert.equal(failure(stringValue, "B'1'").committed, false);
  // `b` and `x` before a quote are never names.
  assert.equal(failure(identifier, "b'1'").committed, false);
});

// Numbers

test("numeric constants read decimal integers, decimals and exponents", () => {
  for (const source of ["0", "42", "3.14", "1.", ".5", "1e10", "1.5E-3", "2e+7", ".5e1"]) {
    assert.equal(value(numberValue, source), source);
    assert.equal(encode(numberValue, source), source);
  }
  assert.equal(value(numberValue, " 1)"), "1");
  assert.equal(end(numberValue, "1..2"), 1);
  assert.equal(failure(numberValue, ".").committed, false);
  assert.equal(failure(numberValue, "-1").committed, false);
});

test("hexadecimal, octal and binary integers and digit separators read to decimal", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["0x1F", "31"],
    ["0X1f", "31"],
    ["0o17", "15"],
    ["0O_1_755", "1005"],
    ["0b101", "5"],
    ["0B1_0", "2"],
    ["0x_f", "15"],
    ["0xFFFFFFFFFFFFFFFF", "18446744073709551615"],
    ["1_000", "1000"],
    ["1_000e1_0", "1000e10"],
    ["1_0.0_1e+1_0", "10.01e+10"],
    ["1.5_0", "1.50"],
    [".5_5", ".55"],
    ["0_0", "00"],
  ];
  for (const [source, expected] of cases) {
    assert.equal(value(numberValue, source), expected, source);
    assert.equal(end(numberValue, source), source.length, source);
  }
  assert.equal(end(numberValue, "0x1F.5"), 4);
  assert.equal(end(numberValue, "1_0..2"), 3);
  assert.ok(encodeFails(numberValue, "0x1F"));
  assert.ok(encodeFails(numberValue, "1_000"));
  assert.ok(encodeFails(numberValue, "-1"));
});

test("malformed numbers are committed errors with PostgreSQL's messages", () => {
  const junk = "trailing junk after numeric literal";
  const cases: readonly (readonly [string, string])[] = [
    ["1_", junk],
    ["1__0", junk],
    ["1._5", junk],
    ["0b1_", junk],
    ["0xg", junk],
    ["0b2", junk],
    ["0o8", junk],
    ["12abc", junk],
    ["0x", "invalid hexadecimal integer"],
    ["0x_", "invalid hexadecimal integer"],
    ["0o", "invalid octal integer"],
    ["0b", "invalid binary integer"],
    ["1e", "exponent digits"],
    ["1e+", "exponent digits"],
  ];
  for (const [source, message] of cases) {
    const error = failure(numberValue, source);
    assert.equal(error.committed, true, source);
    assert.deepEqual(error.expected, [message], source);
  }
});

// Operators

test("operator tokens follow PostgreSQL's longest-run rule", () => {
  assert.equal(scanOperator("a<-1", 1), 2);
  assert.equal(scanOperator("a<=b", 1), 3);
  assert.equal(scanOperator("+-1", 0), 1);
  assert.equal(scanOperator("@-1", 0), 2);
  assert.equal(scanOperator("~+", 0), 2);
  assert.equal(scanOperator("*--c", 0), 1);
  assert.equal(scanOperator("</*c*/", 0), 1);
  assert.equal(scanOperator("--c", 0), 0);
  assert.equal(scanOperator("@>x", 0), 2);
  assert.equal(scanOperator("a", 0), 0);
});

test("a<-1 lexes as a, <, - and 1", () => {
  const source = "a<-1";
  assert.equal(value(identifier, source), "a");
  const comparison = operatorOf(["<", "<=", "=", ">"]);
  assert.equal(value(comparison, source, 1), "<");
  assert.equal(end(comparison, source, 1), 2);
  assert.equal(end(operator("-"), source, 2), 3);
  assert.equal(value(numberValue, source, 3), "1");
});

test("an unknown operator token is rejected instead of being split", () => {
  const comparison = operatorOf(["<", ">", "="]);
  const error = failure(comparison, "a <@ b", 1);
  assert.equal(error.committed, true);
  assert.equal(error.offset, 2);
  assert.match(error.expected.join(), /<@/);
  assert.equal(failure(operator(">"), ">= b").committed, false);
  assert.equal(failure(comparison, "a b", 1).committed, false);
});

test("operator tokens stop before comments", () => {
  assert.equal(value(operatorOf(["<"]), "a</* c */b", 1), "<");
  assert.equal(end(operator("*"), "*-- c\n", 0), 1);
});

test("operator codecs encode their text", () => {
  assert.equal(encode(operator("<="), undefined), "<=");
  assert.equal(encode(operatorOf(["<", "<="]), "<="), "<=");
  assert.ok(encodeFails(operatorOf(["<"]), "<@"));
  assert.throws(() => operator("<-"), TypeError);
});
