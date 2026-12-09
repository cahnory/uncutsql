import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { loadCorpus, validateManifest } from "../src/manifest.ts";

const fixtures = join(import.meta.dirname, "fixtures");

/** The message of the error `effect` fails with. */
const failure = (effect: Effect.Effect<unknown, Error>) =>
  Effect.runSync(Effect.flip(effect)).message;

const valid = {
  files: [{ path: "schema.sql", sha256: "a".repeat(64) }],
  id: "sample",
  kind: "ddl",
  license: "MIT",
  licenseFile: "LICENSE",
  origin: "prisma",
  postgresVersion: "unspecified",
  revision: "v1.0.0",
  source: "https://example.invalid/sample",
};

test("accepts a valid manifest and an empty one", () => {
  assert.equal(Effect.runSync(validateManifest({ entries: [valid] }))[0]?.id, "sample");
  assert.deepEqual(Effect.runSync(validateManifest({ entries: [] })), []);
});

test("rejects invalid entries with an error naming the entry", () => {
  const invalid: [Record<string, unknown>, RegExp][] = [
    [{ ...valid, kind: "dump" }, /entry "sample": kind must be one of ddl, pg_dump/],
    [{ ...valid, origin: "hibernate" }, /entry "sample": origin must be one of/],
    [{ ...valid, license: "GPL-3.0-only" }, /entry "sample": license GPL-3.0-only is not in/],
    [{ ...valid, files: [] }, /entry "sample": files must be a non-empty array/],
    [
      { ...valid, files: [{ path: "../x.sql", sha256: "a".repeat(64) }] },
      /entry "sample": files\[0\]/,
    ],
    [
      { ...valid, licenseFile: "/etc/LICENSE" },
      /entry "sample": licenseFile must be a relative path/,
    ],
    [{ ...valid, revision: undefined }, /entry "sample": revision must be a non-empty string/],
    [{ ...valid, native: "valid" }, /entry "sample": native must be \{ status: valid/],
    [{ ...valid, native: { server: "18.7", status: "ok" } }, /entry "sample": native must be/],
    [{ ...valid, native: { status: "valid" } }, /entry "sample": native must be/],
    [{ ...valid, native: { server: "18.7", status: "valid", x: 1 } }, /native must be/],
    [{ ...valid, notes: 1 }, /entry "sample": notes must be a string/],
    [{ ...valid, extra: true }, /entry "sample": unknown field "extra"/],
    [{ ...valid, id: undefined }, /entry #0: id must be/],
  ];
  for (const [entry, pattern] of invalid) {
    assert.match(failure(validateManifest({ entries: [entry] })), pattern);
  }
  assert.match(
    failure(validateManifest({ entries: [valid, valid] })),
    /entry "sample": duplicate id/,
  );
  assert.match(failure(validateManifest([])), /entries array/);
});

test("verifies each file's sha256 at load", () => {
  assert.match(
    failure(loadCorpus(join(fixtures, "sha-mismatch"))),
    /Corpus entry "broken": file schema\.sql sha256 mismatch \(manifest 0{64}, file [0-9a-f]{64}\)/,
  );
  assert.deepEqual(
    Effect.runSync(loadCorpus(join(fixtures, "corpus"))).map((item) =>
      item.files.map((file) => file.path),
    ),
    [["01-header.sql", "02-objects.sql"], ["schema.sql"]],
  );
});
