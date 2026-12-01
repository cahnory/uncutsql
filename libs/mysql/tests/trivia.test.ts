import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";

import { skipMysqlTrivia, trivia } from "../src/tokens.ts";

const skip = (source: string, offset = 0) => skipMysqlTrivia(source, offset);

const decodeTrivia = (source: string, offset = 0) =>
  Effect.runSync(Effect.result(trivia.decode({ offset, source })));

const versionMessage = "version comments are not supported: the server executes their content";
const hintMessage = "optimizer hints are not supported: the server applies their content";

test("space, tab, line feed, carriage return, vertical tab and form feed are whitespace", () => {
  for (const char of [" ", "\t", "\n", "\r", "\v", "\f"]) {
    assert.equal(skip(`${char}x`), 1, JSON.stringify(char));
  }
});

test("a non-breaking space and a byte-order mark are not MySQL whitespace", () => {
  assert.equal(skip(" x"), 0);
  assert.equal(skip("﻿x"), 0);
});

test("a hash starts a comment that runs to the end of the line", () => {
  assert.equal(skip("# note\nx"), 7);
  assert.equal(skip("#x"), 2);
});

test("a dash-dash followed by a space starts a line comment", () => {
  assert.equal(skip("-- note\nx"), 8);
});

test("a dash-dash followed by a non-space character is two minus tokens", () => {
  assert.equal(skip("--x"), 0);
  assert.equal(skip("5--1", 1), 1);
});

test("a dash-dash followed by a control character starts a line comment", () => {
  assert.equal(skip("--\x01x"), 4);
  assert.equal(skip("--\nx"), 3);
});

test("a dash-dash at the end of input is a comment", () => {
  assert.equal(skip("x --", 1), 4);
  assert.equal(skip("--"), 2);
});

test("a line comment at the end of input consumes the rest of the source", () => {
  assert.equal(skip("x # tail", 1), 8);
});

test("a block comment is skipped as one comment", () => {
  assert.equal(skip("/* a */x"), 7);
});

test("block comments do not nest: the first closing marker ends the comment", () => {
  const source = "/* a /* b */ c */x";
  assert.equal(skip(source), source.indexOf("c"));
});

test("a slash-star-slash is not a closed block comment", () => {
  assert.equal(skip("/*/ x */y"), 8);
});

test("a block comment containing a line comment marker is not split by it", () => {
  assert.equal(skip("/* -- # */ x"), 11);
});

test("a line comment containing a block comment opener does not open a block comment", () => {
  assert.equal(skip("# /* \nx"), 6);
});

test("trivia runs across mixed whitespace, comments of each kind and line comments", () => {
  const source = " \t-- one\n # two\n /* three */\r\n\fx";
  assert.equal(skip(source), source.indexOf("x"));
});

test("skipping starts at the given offset", () => {
  assert.equal(skip("ab  c", 2), 4);
  assert.equal(skip("ab  c", 5), 5);
});

test("an unterminated block comment is not consumed", () => {
  assert.equal(skip("x /* open", 1), 2);
});

test("a version comment is not consumed, with or without a version number", () => {
  assert.equal(skip("  /*!50000 SET x */"), 2);
  assert.equal(skip("  /*! SET x */"), 2);
});

test("an optimizer hint is not consumed", () => {
  assert.equal(skip("  /*+ MAX_EXECUTION_TIME(1) */ x"), 2);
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
  assert.equal(result.failure.offset, 8);
});

test("a version comment fails with a committed ParseError at its opening /*!", () => {
  const result = decodeTrivia("select 1 /*!50000 SET x */", 8);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof ParseError);
  assert.equal(result.failure.committed, true);
  assert.equal(result.failure.offset, 9);
  assert.deepEqual(result.failure.expected, [versionMessage]);
  assert.match(result.failure.message, /version comments are not supported: the server executes/);
});

test("a version comment without a version number is rejected with the same message", () => {
  const result = decodeTrivia("/*! SET x */");
  assert.ok(Result.isFailure(result));
  assert.deepEqual(result.failure.expected, [versionMessage]);
  assert.equal(result.failure.offset, 0);
});

test("an optimizer hint fails with a committed ParseError with its own message", () => {
  const result = decodeTrivia("select /*+ NO_INDEX(t) */ 1", 6);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof ParseError);
  assert.equal(result.failure.committed, true);
  assert.equal(result.failure.offset, 7);
  assert.deepEqual(result.failure.expected, [hintMessage]);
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

test("the trivia codec encodes to an empty string", () => {
  assert.equal(Effect.runSync(trivia.encode(undefined)), "");
});
