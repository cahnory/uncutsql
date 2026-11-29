import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";

import { skipPostgresTrivia, trivia } from "../src/tokens.ts";

const skip = (source: string, offset = 0) => skipPostgresTrivia(source, offset);

const decodeTrivia = (source: string, offset = 0) =>
  Effect.runSync(Effect.result(trivia.decode({ offset, source })));

test("space, tab, line feed, carriage return, form feed and vertical tab are whitespace", () => {
  for (const char of [" ", "\t", "\n", "\r", "\f", "\v"]) {
    assert.equal(skip(`${char}x`), 1, JSON.stringify(char));
  }
});

test("a non-breaking space and a byte-order mark are not PostgreSQL whitespace", () => {
  assert.equal(skip(" x"), 0);
  assert.equal(skip("﻿x"), 0);
});

test("line comments run to the line feed or carriage return that ends them", () => {
  assert.equal(skip("-- note\nx"), 8);
  assert.equal(skip("-- note\rx"), 8);
  assert.equal(skip("-- a -- b\n\n"), 11);
});

test("a line comment at the end of input consumes the rest of the source", () => {
  assert.equal(skip("x -- tail", 1), 9);
  assert.equal(skip("--"), 2);
});

test("a block comment is skipped as one comment", () => {
  assert.equal(skip("/* a */x"), 7);
});

test("nested block comments are skipped as one comment", () => {
  assert.equal(skip("/* a /* b */ c */x"), 17);
  assert.equal(skip("/* /* /* */ */ */x"), 17);
});

test("a block comment containing a line comment marker is not split by it", () => {
  assert.equal(skip("/* -- */ x"), 9);
});

test("a line comment containing a block comment opener does not open a block comment", () => {
  assert.equal(skip("-- /* \nx"), 7);
});

test("trivia runs across mixed whitespace, line comments and block comments", () => {
  const source = " \t-- one\n /* two /* nested */ */\r\n\fx";
  assert.equal(skip(source), source.indexOf("x"));
});

test("skipping starts at the given offset", () => {
  assert.equal(skip("ab  c", 2), 4);
  assert.equal(skip("ab  c", 5), 5);
});

test("an unterminated block comment is not consumed", () => {
  assert.equal(skip("x /* open", 1), 2);
  assert.equal(skip("x /* a /* b */ open", 1), 2);
});

test("an unterminated block comment fails with a committed ParseError at its opening /*", () => {
  const result = decodeTrivia("select 1 /* never closed", 8);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof ParseError);
  assert.equal(result.failure.committed, true);
  assert.equal(result.failure.offset, 9);
});

test("an unterminated nested block comment reports the outer opening /*", () => {
  const result = decodeTrivia("/* a /* b */ c");
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof ParseError);
  assert.equal(result.failure.committed, true);
  assert.equal(result.failure.offset, 0);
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
