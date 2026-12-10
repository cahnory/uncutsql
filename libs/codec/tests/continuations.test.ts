import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { continuationScans, firstContinuation } from "../src/index.ts";
import type { Continuation, Cursor } from "../src/index.ts";

interface Left {
  readonly next: Cursor;
}

/** A continuation that applies where `text` follows, and records every position it was tried at. */
const recording = (text: string, tried: string[]): Continuation<Left, string> => ({
  match: ({ next }) =>
    Effect.sync(() => {
      tried.push(`${text}@${next.offset}`);
      return next.source.startsWith(text, next.offset) ? text : undefined;
    }),
});

const at = (source: string, offset: number): Left => ({ next: { offset, source } });

test("firstContinuation finds the first continuation that applies, in order", () => {
  const tried: string[] = [];
  const continuations = [recording("+", tried), recording("*", tried), recording("*", tried)];
  const found = Effect.runSync(firstContinuation(continuations, at("a*b", 1), continuationScans()));
  assert.equal(found, "*");
  assert.deepEqual(tried, ["+@1", "*@1"]);
});

test("a second scan at the same position starts at the continuation found", () => {
  const tried: string[] = [];
  const continuations = [recording("+", tried), recording("*", tried)];
  const scans = continuationScans();
  const source = "a*b";
  Effect.runSync(firstContinuation(continuations, at(source, 1), scans));
  tried.length = 0;
  assert.equal(Effect.runSync(firstContinuation(continuations, at(source, 1), scans)), "*");
  assert.deepEqual(tried, ["*@1"]);
});

test("a second scan where nothing applied tries nothing", () => {
  const tried: string[] = [];
  const continuations = [recording("+", tried), recording("*", tried)];
  const scans = continuationScans();
  const source = "a)";
  assert.equal(Effect.runSync(firstContinuation(continuations, at(source, 1), scans)), undefined);
  tried.length = 0;
  assert.equal(Effect.runSync(firstContinuation(continuations, at(source, 1), scans)), undefined);
  assert.deepEqual(tried, []);
});

test("another position or another source scans again", () => {
  const tried: string[] = [];
  const continuations = [recording("+", tried), recording("*", tried)];
  const scans = continuationScans();
  Effect.runSync(firstContinuation(continuations, at("a)", 1), scans));
  tried.length = 0;
  assert.equal(Effect.runSync(firstContinuation(continuations, at("a+b", 1), scans)), "+");
  assert.equal(Effect.runSync(firstContinuation(continuations, at("a+b", 2), scans)), undefined);
  assert.deepEqual(tried, ["+@1", "+@2", "*@2"]);
});
