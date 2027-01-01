// The difference lines of `compact`'s restore check, without a server.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect, toDatabaseSchema } from "@uncutsql/mysql";

import { restoreDifferences } from "../src/compact.ts";
import type { ReplayedState } from "../src/compact.ts";

const modelOf = (text: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (statements) => toDatabaseSchema(statements)));

const state: ReplayedState = {
  data: [
    { label: "log", written: ["1"] },
    { label: "app.t", written: ["1", "2"] },
    { label: "gone", written: [] },
  ],
  fingerprint: { "check <default>.log.c": "a", "view <default>.v": "SELECT 1" },
  model: modelOf("CREATE TABLE log (a INT)"),
};

test("an identical restore has no difference", () => {
  assert.deepEqual(Effect.runSync(restoreDifferences(state, state)), []);
});

test("every difference of model, fingerprint and rows has one line", () => {
  const restored: ReplayedState = {
    data: [
      { label: "log", written: ["1", "1"] },
      { label: "app.t", written: ["1", "3"] },
    ],
    fingerprint: { "check <default>.log.c": "b", "default <default>.log.a": "0" },
    model: modelOf("CREATE TABLE log (a INT); CREATE TABLE extra (a INT)"),
  };
  assert.deepEqual(Effect.runSync(restoreDifferences(state, restored)), [
    'TableAdded {"name":"extra"}',
    "changed check log.c",
    "unexpected default log.a",
    "missing view v",
    "changed rows of table log: 2 rows instead of 1",
    "changed rows of table app.t: contents",
  ]);
});
