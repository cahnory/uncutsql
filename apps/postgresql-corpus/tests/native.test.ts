// Native validity check against the pinned PostgreSQL 18.7 server (embedded by default,
// `UNCUTSQL_POSTGRES_URL` for an external one), skipped with its reason under
// `UNCUTSQL_POSTGRES=off`. Every native check lives in this file so a run starts one cluster.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { executor } from "@uncutsql/postgresql-driver";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { extractCheck, extractStage } from "../src/extract-stage.ts";
import type { LoadedEntry } from "../src/manifest.ts";
import { validateEntries } from "../src/native.ts";

const server = nativeServer();
const fixtures = join(import.meta.dirname, "fixtures/native");

const entry = (id: string, file: string, managedSchemas?: readonly string[]): LoadedEntry => ({
  entry: {
    ...(managedSchemas === undefined ? {} : { managedSchemas }),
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
    assert.deepEqual(Object.fromEntries([...results].map(([id, result]) => [id, result.native])), {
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

test(
  "loaded entries are extracted: round-trips, omissions, managed schemas and fails",
  { skip: server.skip },
  async () => {
    const cluster = await server.cluster();
    const results = await validateEntries(cluster, [
      entry("round-trips", "round-trips.sql"),
      entry("omissions", "omissions.sql"),
      entry("managed", "omissions.sql", ["public"]),
      entry("invalid", "invalid.sql"),
      entry("fails", "fails.sql"),
    ]);
    assert.deepEqual(Object.fromEntries([...results].map(([id, result]) => [id, result.extract])), {
      fails: {
        detail: 'replay: constraints[0].name: expected "t_id_required", got "t_id_not_null"',
        server: "18.7",
        status: "fails",
      },
      invalid: undefined,
      managed: {
        detail:
          "1 unsupported, 1 unmanaged: unsupported domain public.positive; unmanaged policy public.accounts.everyone",
        server: "18.7",
        status: "omissions",
      },
      omissions: {
        detail:
          "2 unsupported, 1 unmanaged: unsupported domain other.code; unsupported domain public.positive; unmanaged policy public.accounts.everyone",
        server: "18.7",
        status: "omissions",
      },
      "round-trips": { server: "18.7", status: "round-trips" },
    });
  },
);

test(
  "a part that is not a formatting fixed point or loses an object fails its step",
  { skip: server.skip },
  async () => {
    await server.withDatabase(async (client) => {
      await client.query("CREATE TABLE public.t (id integer); CREATE TABLE public.u (id integer)");
      const target = (await server.cluster()).url(client.database!);
      const unused = () => Promise.reject(new Error("no replay"));
      const altered =
        (change: (sql: string) => string): NonNullable<typeof executor.extract> =>
        (url, options) =>
          Effect.map(executor.extract!(url, options), (result) => ({
            ...result,
            parts: result.parts.map((part) => ({ ...part, sql: change(part.sql) })),
          }));
      const stage = async (change: (sql: string) => string) =>
        extractCheck(
          await extractStage({ client, target }, undefined, unused, altered(change)),
          "18.7",
        );
      const spaced = await stage((sql) => sql.replace("CREATE TABLE", "CREATE  TABLE"));
      assert.equal(spaced.status, "fails");
      assert.match(spaced.detail!, /^fixed point: .*line \[0\]: expected "CREATE  TABLE/);
      const lost = await stage((sql) => (sql.includes("public.u") ? "" : sql));
      assert.match(lost.detail!, /^round trip: tables/);
    });
  },
);
