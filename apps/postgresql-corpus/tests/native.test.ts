// Native validity check against the pinned PostgreSQL 18.7 server (embedded by default,
// `UNCUTSQL_POSTGRES_URL` for an external one), skipped with its reason under
// `UNCUTSQL_POSTGRES=off`. Every native check lives in this file so a run starts one cluster.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { nativeServer } from "@uncutsql/postgresql/native-testing";

import type { LoadedEntry } from "../src/manifest.ts";
import { validateEntries } from "../src/native.ts";

const server = nativeServer();
const fixtures = join(import.meta.dirname, "fixtures/native");

const entry = (id: string, file: string): LoadedEntry => ({
  entry: {
    files: [{ path: file, sha256: "0".repeat(64) }],
    id,
    kind: "pg_dump",
    license: "MIT",
    licenseFile: "LICENSE",
    origin: "other",
    postgresVersion: "18",
    revision: "fixture",
    source: "https://example.invalid/fixture",
  },
  files: [{ path: file, text: readFileSync(join(fixtures, file), "utf8") }],
});

test(
  "valid, invalid and extension fixtures yield valid, invalid and unverified",
  { skip: server.skip },
  async () => {
    const cluster = await server.cluster();
    const results = await validateEntries(cluster, [
      entry("valid", "valid.sql"),
      entry("invalid", "invalid.sql"),
      entry("extension", "extension.sql"),
      // Roles are dropped after each entry: loading the same entry twice still succeeds.
      entry("valid-again", "valid.sql"),
    ]);
    assert.deepEqual(Object.fromEntries(results), {
      extension: {
        detail: 'extension "uncutsql_missing_extension" not available on the server',
        server: "18.7",
        status: "unverified",
      },
      invalid: {
        detail: 'invalid/invalid.sql:4:1: relation "publishers" does not exist',
        server: "18.7",
        status: "invalid",
      },
      valid: {
        detail: "4 statements executed, 2 psql meta-commands skipped",
        server: "18.7",
        status: "valid",
      },
      "valid-again": {
        detail: "4 statements executed, 2 psql meta-commands skipped",
        server: "18.7",
        status: "valid",
      },
    });
  },
);
