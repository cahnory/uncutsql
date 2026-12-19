// The shared script lifetimes of ADR 0065 Decision 2.1: PostgreSQL's Space semantics, with the
// key fold as a parameter.
import assert from "node:assert/strict";
import { test } from "node:test";

import { space } from "../src/index.ts";
import type { Lifetime } from "../src/index.ts";
import { uppercaseAscii } from "../src/utils.ts";

const lifetime = (id: number, born: number, endedAt?: number): Lifetime => ({
  born,
  ...(endedAt === undefined ? {} : { endedAt }),
  id,
  name: `n${id}`,
});

test("add, has and live keep PostgreSQL's exact-key semantics with the identity fold", () => {
  const names = space<Lifetime>();
  const first = lifetime(1, 0);
  assert.equal(names.add("key", first), first);
  assert.equal(names.has("key"), true);
  assert.equal(names.has("Key"), false);
  assert.equal(names.has("other"), false);
  assert.equal(names.live("key"), first);
  const second = lifetime(2, 1);
  names.add("key", second);
  assert.equal(names.live("key"), second);
  assert.equal(names.live("other"), undefined);
});

test("at selects the running lifetime, else the first future one", () => {
  const names = space<Lifetime>();
  const ended = lifetime(1, 0, 2);
  const middle = lifetime(2, 2, 5);
  const last = lifetime(3, 5);
  names.add("key", ended);
  names.add("key", middle);
  names.add("key", last);
  // A reference before every lifetime names the first future one.
  assert.equal(names.at("key", -1), ended);
  // born <= statement < endedAt is running.
  assert.equal(names.at("key", 0), ended);
  assert.equal(names.at("key", 1), ended);
  assert.equal(names.at("key", 2), middle);
  assert.equal(names.at("key", 4), middle);
  assert.equal(names.at("key", 5), last);
  assert.equal(names.at("key", 9), last);
  assert.equal(names.at("other", 0), undefined);
});

test("live inspects only the last lifetime of a key", () => {
  const names = space<Lifetime>();
  const first = lifetime(1, 0);
  const second = lifetime(2, 1);
  names.add("key", first);
  names.add("key", second);
  // Ending the last hides the key even though the first still runs.
  second.endedAt = 2;
  assert.equal(names.live("key"), undefined);
  assert.equal(names.has("key"), true);
  const third = lifetime(3, 2);
  names.add("key", third);
  assert.equal(names.live("key"), third);
});

test("every lookup folds its raw key", () => {
  const names = space<Lifetime>(uppercaseAscii);
  const first = lifetime(1, 0);
  names.add("column", first);
  assert.equal(names.has("COLUMN"), true);
  assert.equal(names.live("Column"), first);
  assert.equal(names.at("cOlUmN", 0), first);
  // A folded lookup appends to the same entry, whatever the spelling.
  first.endedAt = 1;
  assert.equal(names.live("column"), undefined);
  const second = lifetime(2, 1);
  names.add("COLUMN", second);
  assert.equal(names.live("column"), second);
  assert.equal(names.at("Column", 0), first);
  assert.equal(names.at("column", 1), second);
  // A key that folds elsewhere is independent.
  const third = lifetime(3, 0);
  names.add("other", third);
  assert.equal(names.has("OTHER"), true);
  assert.equal(names.live("OTHER"), third);
  assert.equal(names.live("column"), second);
});
