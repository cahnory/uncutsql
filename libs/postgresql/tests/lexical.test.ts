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
  copyLexicon,
  freezeLexicon,
  identifier,
  keyword,
  lexeme,
  numberValue,
  operator,
  operatorOf,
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

test('U&"…" identifiers are rejected with a committed error', () => {
  for (const source of ['U&"d\\0061t"', 'u&"x"']) {
    const error = failure(identifier, source);
    assert.equal(error.committed, true);
    assert.match(error.expected.join(), /Unicode escape/);
  }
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

test("a $ at the start of a token is a committed dollar-quote error", () => {
  for (const source of ["$$body$$", "$tag$x$tag$", " $x"]) {
    for (const codec of [identifier, stringValue, punctuation("(")] as Codec<unknown>[]) {
      const error = failure(codec, source);
      assert.equal(error.committed, true);
      assert.deepEqual(error.expected, [
        "dollar-quoted strings outside function bodies are not supported yet",
      ]);
    }
  }
});

test("$n parameters are rejected", () => {
  const error = failure(identifier, "$1");
  assert.equal(error.committed, true);
  assert.match(error.expected.join(), /parameters/);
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

test("adjacent string literals across a newline are rejected", () => {
  const error = failure(stringValue, "'a'\n'b'");
  assert.equal(error.committed, true);
  assert.equal(error.offset, 4);
  assert.equal(end(stringValue, "'a' 'b'"), 3);
});

test("U&'…', B'…' and X'…' strings are rejected", () => {
  for (const source of ["U&'x'", "B'101'", "b'1'", "X'1F'", "x'1f'"]) {
    assert.equal(failure(stringValue, source).committed, true, source);
  }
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

test("hexadecimal, octal and binary integers and digit separators are rejected", () => {
  for (const source of ["0x1F", "0o17", "0b101", "0X1f", "1_000", "1.5_0", "1e", "1e+", "12abc"]) {
    assert.equal(failure(numberValue, source).committed, true, source);
  }
  assert.match(failure(numberValue, "0x1F").expected.join(), /0x/);
  assert.match(failure(numberValue, "1_000").expected.join(), /separators/);
  assert.ok(encodeFails(numberValue, "0x1F"));
  assert.ok(encodeFails(numberValue, "-1"));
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
