// The script diagnostics frame of ADR 0065 Decision 2.2: injected replay, one visitor per failed
// script, diagnostic order, and adapter-controlled suppression, failure and result shape.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Data, Effect } from "effect";

import { SchemaDiffError, scriptDiagnosticsFrame } from "../src/index.ts";
import type { DiffDiagnostic, ScriptDiagnosticsAdapter } from "../src/index.ts";

class ReplayError extends Data.TaggedError("ReplayError")<{ readonly message: string }> {}

interface Result {
  readonly failed: ReadonlySet<number>;
  readonly localFailure: boolean;
  readonly shown: ReadonlyMap<number, readonly DiffDiagnostic[]>;
}

const diagnostic = (code: string, statement?: number): DiffDiagnostic => ({
  code,
  message: code,
  side: "after",
  table: { name: "t" },
  ...(statement === undefined ? {} : { statement }),
});

const failed = (diagnostics: readonly DiffDiagnostic[]) =>
  Effect.fail(new SchemaDiffError({ diagnostics }));

/** An adapter that suppresses `External` codes and records the rest like PostgreSQL does. */
const adapter = (log: string[]): ScriptDiagnosticsAdapter<string, Result> => ({
  record: (accumulator, item, index, statement) => {
    log.push(`record:${item.code}:${String(index)}:${String(statement)}`);
    accumulator.localFailure = true;
    if (index === undefined) {
      return;
    }
    accumulator.failed.add(index);
    accumulator.shown.set(index, [...(accumulator.shown.get(index) ?? []), item]);
  },
  result: ({ failed, localFailure, shown }) => ({ failed, localFailure, shown }),
  visitor: (statements) => {
    log.push(`visitor:${statements.join(",")}`);
    return (statement, item, index) => {
      log.push(`visit:${item.code}:${String(index)}:${String(statement)}`);
      return item.code === "External";
    };
  },
});

test("a successful replay gives the empty result without building a visitor", () => {
  const log: string[] = [];
  const result = scriptDiagnosticsFrame(["one", "two"], () => Effect.succeed({}), adapter(log));
  assert.deepEqual(log, []);
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
  assert.equal(result.localFailure, false);
});

test("a failure that is not a SchemaDiffError is empty by default", () => {
  const log: string[] = [];
  const result = scriptDiagnosticsFrame(
    ["one"],
    () => Effect.fail(new ReplayError({ message: "boom" })),
    adapter(log),
  );
  assert.deepEqual(log, []);
  assert.deepEqual([...result.failed], []);
  assert.equal(result.localFailure, false);
});

test("the adapter's own empty answer overrides the default", () => {
  const log: string[] = [];
  const result = scriptDiagnosticsFrame(["one"], () => failed([diagnostic("Local", 0)]), {
    ...adapter(log),
    empty: () => true,
  });
  assert.deepEqual(log, []);
  assert.deepEqual([...result.failed], []);
  assert.equal(result.localFailure, false);
});

test("one visitor is built per failed script and answers for each diagnostic", () => {
  const log: string[] = [];
  const result = scriptDiagnosticsFrame(
    ["one", "two"],
    () => failed([diagnostic("Local", 0), diagnostic("External", 1), diagnostic("Local", 1)]),
    adapter(log),
  );
  assert.deepEqual(log, [
    "visitor:one,two",
    "visit:Local:0:one",
    "record:Local:0:one",
    "visit:External:1:two",
    "visit:Local:1:two",
    "record:Local:1:two",
  ]);
  assert.deepEqual([...result.failed], [0, 1]);
  assert.equal(result.localFailure, true);
});

test("diagnostics keep their order, per statement and overall", () => {
  const log: string[] = [];
  const first = diagnostic("First", 1);
  const second = diagnostic("Second", 0);
  const third = diagnostic("Third", 1);
  const result = scriptDiagnosticsFrame(
    ["one", "two"],
    () => failed([first, second, third]),
    adapter(log),
  );
  assert.deepEqual(
    log.filter((entry) => entry.startsWith("record:")),
    ["record:First:1:two", "record:Second:0:one", "record:Third:1:two"],
  );
  assert.deepEqual(result.shown.get(1), [first, third]);
  assert.deepEqual(result.shown.get(0), [second]);
  assert.deepEqual([...result.failed], [1, 0]);
});

test("a diagnostic without a statement reaches the visitor and the record as undefined", () => {
  const log: string[] = [];
  const result = scriptDiagnosticsFrame(
    ["one"],
    () => failed([diagnostic("Indexless")]),
    adapter(log),
  );
  assert.deepEqual(log, [
    "visitor:one",
    "visit:Indexless:undefined:undefined",
    "record:Indexless:undefined:undefined",
  ]);
  // The adapter counts the local failure but has no statement to fail or show.
  assert.equal(result.localFailure, true);
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
});

test("suppressed diagnostics leave no local failure behind", () => {
  const log: string[] = [];
  const result = scriptDiagnosticsFrame(
    ["one"],
    () => failed([diagnostic("External", 0)]),
    adapter(log),
  );
  assert.deepEqual(log, ["visitor:one", "visit:External:0:one"]);
  assert.equal(result.localFailure, false);
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
});
