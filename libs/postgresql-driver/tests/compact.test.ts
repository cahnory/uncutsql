// The restore comparison over fixed snapshots and data (ADR 0033 Decision 7, test 5).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "../src/catalog.ts";
import { restoreDifferences } from "../src/compact.ts";
import type { BaselineData, ReplayedState } from "../src/compact.ts";

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

const fingerprint = (...schemas: readonly string[]) =>
  ({ schemas: schemas.map((name) => ({ name })) }) as unknown as CatalogFingerprint;

const data: BaselineData = {
  materializedViews: [{ name: "public.mv", populated: true }],
  sequences: [
    { name: "public.counter", next: "1" },
    // Beyond the exact range of a JavaScript number.
    { name: "public.t.id", next: "9007199254740993" },
  ],
  tables: [
    { digest: "a", name: "public.log", rows: "1" },
    { digest: "b", name: "public.other", rows: "3" },
  ],
};

const state = (changes: Partial<ReplayedState> = {}): ReplayedState => ({
  data,
  fingerprint: fingerprint("app"),
  model: modelOf("CREATE TABLE public.t (id integer);"),
  ...changes,
});

const compare = (actual: ReplayedState) => Effect.runPromise(restoreDifferences(state(), actual));

test("identical states give no line", async () => {
  assert.deepEqual(await compare(state()), []);
});

test("fingerprint and data differences give their lines", async () => {
  const lines = await compare(
    state({
      data: {
        materializedViews: [{ name: "public.mv", populated: false }],
        sequences: [
          { name: "public.counter", next: "100" },
          { name: "public.t.id", next: "9007199254740992" },
        ],
        tables: [
          { digest: "c", name: "public.log", rows: "2" },
          { digest: "d", name: "public.other", rows: "3" },
        ],
      },
      fingerprint: fingerprint("app", "extra"),
    }),
  );
  assert.deepEqual(lines, [
    "unexpected schema extra",
    "changed rows of table public.log: 2 rows instead of 1",
    "changed rows of table public.other: contents",
    "changed position of sequence public.counter: 100 instead of 1",
    "changed position of sequence public.t.id: 9007199254740992 instead of 9007199254740993",
    "changed population of materialized view public.mv: not populated instead of populated",
  ]);
});

test("a model difference that the fingerprint does not show is core's model diff", async () => {
  assert.deepEqual(
    await compare(state({ model: modelOf("CREATE TABLE public.t (id integer, n text);") })),
    ['TableChanged {"name":"t","schema":"public"}'],
  );
});
