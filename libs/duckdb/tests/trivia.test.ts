import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";

import { skipDuckdbTrivia, trivia } from "../src/tokens.ts";

const skip = (source: string, offset = 0) => skipDuckdbTrivia(source, offset);

const decodeTrivia = (source: string, offset = 0) =>
  Effect.runSync(Effect.result(trivia.decode({ offset, source })));

const nestedMessage = "nested block comments are not supported";

test("space, tab, line feed, carriage return, vertical tab and form feed are whitespace", () => {
  for (const char of [" ", "\t", "\n", "\r", "\v", "\f"]) {
    assert.equal(skip(`${char}x`), 1, JSON.stringify(char));
  }
});

test("a non-breaking space and a byte-order mark are not DuckDB whitespace", () => {
  assert.equal(skip(" x"), 0);
  assert.equal(skip("﻿x"), 0);
});

test("a hash is not a comment: it is read as a token", () => {
  assert.equal(skip("# note\nx"), 0);
  assert.equal(skip("x # tail", 1), 2);
});

test("a dash-dash starts a line comment that runs to the end of the line", () => {
  assert.equal(skip("-- note\nx"), 8);
  assert.equal(skip("--x\ny"), 4);
  assert.equal(skip("--\r\nx"), 4);
});

test("a dash-dash at the end of input is a comment", () => {
  assert.equal(skip("x --", 1), 4);
  assert.equal(skip("--"), 2);
});

test("a line comment at the end of input consumes the rest of the source", () => {
  assert.equal(skip("x -- tail", 1), 9);
});

test("a single dash is an operator, not trivia", () => {
  assert.equal(skip("-x"), 0);
  assert.equal(skip("5-1", 1), 1);
});

test("a block comment is skipped as one comment", () => {
  assert.equal(skip("/* a */x"), 7);
  assert.equal(skip("/**/x"), 4);
});

test("a block comment containing a line comment marker or a hash is not split", () => {
  assert.equal(skip("/* -- # */ x"), 11);
});

test("a line comment containing a block comment opener does not open a block comment", () => {
  assert.equal(skip("-- /* \nx"), 7);
});

test("a slash-star-slash is not a closed block comment", () => {
  assert.equal(skip("/*/ x */y"), 8);
});

test("trivia runs across mixed whitespace, both comment kinds and line breaks", () => {
  const source = " \t-- one\n /* two */\r\n\fx";
  assert.equal(skip(source), source.indexOf("x"));
});

test("skipping starts at the given offset", () => {
  assert.equal(skip("ab  c", 2), 4);
  assert.equal(skip("ab  c", 5), 5);
});

test("a nested block comment is not consumed: the skipper stops at the outer opening", () => {
  assert.equal(skip("x /* a /* b */ c */", 1), 2);
});

test("an unterminated block comment is not consumed", () => {
  assert.equal(skip("x /* open", 1), 2);
});

test("a nested block comment fails with a committed ParseError at the outer opening", () => {
  const result = decodeTrivia("select 1 /* a /* b */ c */", 8);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof ParseError);
  assert.equal(result.failure.committed, true);
  assert.equal(result.failure.offset, 9);
  assert.deepEqual(result.failure.expected, [nestedMessage]);
  assert.match(result.failure.message, /nested block comments are not supported/);
});

test("a /* nested in an unclosed block comment is the nested error", () => {
  const result = decodeTrivia("/* a /* b");
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.committed, true);
  assert.equal(result.failure.offset, 0);
  assert.deepEqual(result.failure.expected, [nestedMessage]);
});

test("an unterminated block comment fails with a committed ParseError at its opening /*", () => {
  const result = decodeTrivia("select 1 /* never closed", 8);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof ParseError);
  assert.equal(result.failure.committed, true);
  assert.equal(result.failure.offset, 9);
  assert.deepEqual(result.failure.expected, ['"*/"']);
});

test("an unterminated block comment after a closed one reports its own opening /*", () => {
  const result = decodeTrivia("/* a */ /* b");
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.committed, true);
  assert.equal(result.failure.offset, 8);
  assert.deepEqual(result.failure.expected, ['"*/"']);
});

test("a hash is not an error: the trivia codec succeeds at it", () => {
  const result = Effect.runSync(trivia.decode({ offset: 0, source: "# not a comment" }));
  assert.equal(result.next.offset, 0);
});

test("the trivia codec advances past trivia and reports the new offset", () => {
  const result = Effect.runSync(trivia.decode({ offset: 0, source: "  -- c\n  id" }));
  assert.equal(result.next.offset, 9);
  assert.equal(result.next.source, "  -- c\n  id");
});

test("the trivia codec succeeds without trivia at the offset", () => {
  const result = Effect.runSync(trivia.decode({ offset: 3, source: "abc" }));
  assert.equal(result.next.offset, 3);
});

test("the trivia codec encodes to the empty string", () => {
  assert.equal(Effect.runSync(trivia.encode(undefined)), "");
});
