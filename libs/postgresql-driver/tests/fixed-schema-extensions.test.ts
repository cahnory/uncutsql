// ADR 0073 Decision 15.3: extensions whose control file fixes `pg_catalog`, read and checked without
// a server (the native round trip is in extract.native.test.ts, where the library loads).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { PostgresSession } from "@uncutsql/postgresql-driver";

import { checkExtensions } from "../src/extensions.ts";
import { catalogExtension, catalogExtensionNames, extensionOfRow } from "../src/inspect.ts";

/** A session whose `pg_extension` lookup finds `installed`. */
const session = (installed: { schema: string; version: string } | undefined): PostgresSession => ({
  query: (sql) =>
    Promise.resolve({
      rows: sql.includes("FROM pg_extension e") && installed !== undefined ? [installed] : [],
    }),
});

const check = (installed: { schema: string; version: string }, name: string) =>
  Effect.runPromise(
    Effect.match(checkExtensions(session(installed), { extensions: [{ name }], tables: [] }), {
      onFailure: (error) => error.message,
      onSuccess: () => undefined,
    }),
  );

test("pg_catalog holds plpgsql and the extensions with a fixed schema", () => {
  assert.deepEqual(catalogExtensionNames, [
    "plpgsql",
    "plperl",
    "plperlu",
    "plpython3u",
    "pltcl",
    "pltclu",
  ]);
  assert.match(catalogExtension("e"), /^e\.extname IN \(E'plpgsql', E'plperl'/);
});

test("a fixed-schema extension is read without schema, with its version", () => {
  const row = (name: string, schema: string, version = "1.0") => ({
    comment: "kept",
    name,
    schema,
    version,
  });
  assert.deepEqual(extensionOfRow(row("plperl", "pg_catalog")), {
    comment: "kept",
    name: "plperl",
    version: "1.0",
  });
  assert.deepEqual(extensionOfRow(row("plpgsql", "pg_catalog")), {
    comment: "kept",
    name: "plpgsql",
  });
  assert.deepEqual(extensionOfRow(row("citext", "public", "1.6")), {
    comment: "kept",
    name: "citext",
    schema: "public",
    version: "1.6",
  });
});

test("an installed fixed-schema extension is checked against pg_catalog", async () => {
  assert.equal(await check({ schema: "pg_catalog", version: "1.0" }, "plperl"), undefined);
  assert.equal(await check({ schema: "pg_catalog", version: "1.0" }, "plpgsql"), undefined);
  assert.match(
    (await check({ schema: "public", version: "1.0" }, "plperl")) ?? "",
    /plperl is installed in schema public, declared pg_catalog/,
  );
});
