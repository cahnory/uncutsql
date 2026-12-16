// Server-independent parts of the extract stage: status mapping, differences, completeness, and the
// `managedSchemas` and `extract` manifest fields.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema, ExtractOmission } from "@uncutsql/core";

import { extractCheck, firstDifference, unaccounted } from "../src/extract-stage.ts";
import type { CatalogObject } from "../src/extract-stage.ts";
import { loadCorpus, validateManifest, writeNativeResults } from "../src/manifest.ts";
import { extractCell } from "../src/render.ts";

const omission = (
  category: ExtractOmission["category"],
  kind: string,
  name: string,
  detail?: string,
): ExtractOmission => ({ category, kind, name, ...(detail === undefined ? {} : { detail }) });

test("maps extract outcomes to manifest statuses", () => {
  assert.deepEqual(extractCheck({ kind: "round-trips" }, "18.7"), {
    server: "18.7",
    status: "round-trips",
  });
  const omissions = extractCheck(
    {
      kind: "omissions",
      omitted: [
        omission("dependent", "view", "public.v", "domain public.d"),
        omission("unsupported", "domain", "public.d"),
        omission("unmanaged", "policy", "public.t.p"),
        omission("unsupported", "domain", "public.e"),
      ],
    },
    "18.7",
  );
  assert.deepEqual(omissions, {
    detail:
      "2 unsupported, 1 unmanaged, 1 dependent: unsupported domain public.d; unsupported domain public.e; unmanaged policy public.t.p",
    server: "18.7",
    status: "omissions",
  });
  assert.equal(
    extractCell(omissions),
    "omissions on 18.7: 2 unsupported, 1 unmanaged, 1 dependent",
  );
  const fails = extractCheck(
    { difference: `a\n  b ${"x".repeat(500)}`, kind: "fails", step: "replay" },
    "18.7",
  );
  assert.match(fails.detail!, /^replay: a b x+…$/);
  assert.equal(extractCell(fails), `fails on 18.7: ${fails.detail}`);
  assert.equal(extractCell({ server: "18.7", status: "round-trips" }), "round-trips on 18.7");
  assert.equal(extractCell(undefined), "not checked");
});

test("names the first difference of two values", () => {
  assert.equal(firstDifference({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), undefined);
  assert.equal(
    firstDifference({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] }),
    "a[1].b: expected 2, got 3",
  );
  assert.equal(firstDifference({ a: 1 }, {}), "a: expected 1, got absent");
});

test("completeness accepts objects in the model or named by an omission or their unit", () => {
  const model = {
    functions: [{ identity: { name: "f", schema: "s" }, name: "f" }],
    tables: [
      {
        constraints: [{ kind: "PrimaryKey", properties: { name: "t_pkey" } }],
        identity: { name: "t", schema: "s" },
        indexes: [{ name: "t_i" }],
        name: "t",
      },
    ],
    triggers: [{ name: "g", target: { name: "t", schema: "s" } }],
  } as unknown as DatabaseSchema;
  const object = (
    kind: CatalogObject["kind"],
    name: string,
    owner: string | null = null,
  ): CatalogObject => ({ kind, name, owner, schema: "s" });
  const omitted = [
    omission("unsupported", "column type d", "s.gone.c"),
    omission("unsupported", "domain", "s.d"),
    omission("unmanaged", "policy", "s.t.p"),
    omission("unsupported", "function", "s.f"),
  ];
  assert.deepEqual(
    unaccounted(
      [
        object("relation", "t"),
        object("constraint", "t_pkey", "t"),
        object("index", "t_i", "t"),
        object("trigger", "g", "t"),
        object("policy", "p", "t"),
        // Parts of an omitted table.
        object("relation", "gone"),
        object("constraint", "gone_pkey", "gone"),
        object("relation", "gone_id_seq", "gone"),
        object("type", "d"),
        object("constraint", "d_check", "d"),
        // Two overloads: one extracted, one omitted.
        object("function", "f"),
        object("function", "f"),
      ],
      model,
      omitted,
    ),
    [],
  );
  // A written table's missing part is not covered by another omission of the table.
  assert.deepEqual(
    unaccounted(
      [
        object("constraint", "t_check", "t"),
        object("index", "other", "t"),
        object("rule", "r", "t"),
        object("relation", "absent"),
        object("type", "e"),
        object("function", "h"),
      ],
      model,
      omitted,
    ),
    [
      "constraint s.t.t_check",
      "index s.t.other",
      "rule s.t.r",
      "relation s.absent",
      "type s.e",
      "function s.h",
    ],
  );
});

test("validates managedSchemas and extract", () => {
  const entry = {
    files: [{ path: "x.sql", sha256: "a".repeat(64) }],
    id: "sample",
    kind: "pg_dump",
    license: "MIT",
    licenseFile: "LICENSE",
    origin: "other",
    postgresVersion: "18",
    revision: "r",
    source: "https://example.invalid",
  };
  const extract = { detail: "d", server: "18.7", status: "fails" };
  assert.deepEqual(
    Effect.runSync(
      validateManifest({ entries: [{ ...entry, extract, managedSchemas: ["public", "a"] }] }),
    )[0],
    { ...entry, extract, managedSchemas: ["public", "a"] },
  );
  for (const [change, pattern] of [
    [{ managedSchemas: [] }, /managedSchemas must/],
    [{ managedSchemas: ["app"] }, /managedSchemas must/],
    [{ managedSchemas: ["public", "public"] }, /managedSchemas must/],
    [{ managedSchemas: "public" }, /managedSchemas must/],
    [{ extract: { server: "18.7", status: "valid" } }, /extract must be \{ status: round-trips/],
    [{ extract: { status: "fails" } }, /extract must be/],
  ] as const) {
    assert.match(
      Effect.runSync(Effect.flip(validateManifest({ entries: [{ ...entry, ...change }] }))).message,
      pattern,
    );
  }
});

test("writes extract after native, and removes it when the entry no longer loads", () => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-corpus-"));
  try {
    cpSync(join(import.meta.dirname, "fixtures/corpus"), directory, { recursive: true });
    const native = { server: "18.7", status: "valid" as const };
    const extract = { server: "18.7", status: "round-trips" as const };
    Effect.runSync(writeNativeResults(directory, new Map([["dump", { extract, native }]])));
    assert.deepEqual(
      Effect.runSync(loadCorpus(directory)).find((item) => item.entry.id === "dump")?.entry.extract,
      extract,
    );
    const read = () =>
      JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")).entries.find(
        (entry: { id: string }) => entry.id === "dump",
      );
    assert.deepEqual(Object.keys(read()).slice(-2), ["native", "extract"]);
    Effect.runSync(writeNativeResults(directory, new Map([["dump", { native }]])));
    assert.equal(read().extract, undefined);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("completeness accepts a domain and its checks that the model holds", () => {
  const model = {
    domains: [
      {
        definition: { "postgresql:checks": [{ name: "d_check" }] },
        identity: { name: "d", schema: "s" },
        name: "d",
      },
    ],
    tables: [],
  } as unknown as DatabaseSchema;
  const object = (kind: CatalogObject["kind"], name: string, owner: string | null) => ({
    kind,
    name,
    owner,
    schema: "s",
  });
  assert.deepEqual(
    unaccounted(
      [object("type", "d", null), object("constraint", "d_check", "d"), object("type", "e", null)],
      model,
      [],
    ),
    ["type s.e"],
  );
});
