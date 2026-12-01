// The local transport on the pinned Miniflare: a d1-local:// target, the split script sent as one
// batch, and Wrangler's local layout (ADR 0016 Decision 4, checked in slice 4).
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { splitScript } from "../../src/script.ts";
import { parseTarget } from "../../src/target.ts";
import { localTransport } from "../../src/transport.ts";
import { rows, skip, withDatabase } from "./harness.ts";

/**
 * Where workerd stores a D1 database of Miniflare 4 and of Miniflare 5 (bundled by Wrangler
 * 4.169.1): `<d1 directory>/miniflare-D1DatabaseObject/<id>.sqlite`, the Durable Object id of the
 * database id in the namespace `miniflare-D1DatabaseObject`.
 */
const wranglerFile = (d1Directory: string, databaseId: string) => {
  const uniqueKey = "miniflare-D1DatabaseObject";
  const key = createHash("sha256").update(uniqueKey).digest();
  const name = createHmac("sha256", key).update(databaseId).digest().subarray(0, 16);
  const check = createHmac("sha256", key).update(name).digest().subarray(0, 16);
  return join(d1Directory, uniqueKey, `${Buffer.concat([name, check]).toString("hex")}.sqlite`);
};

const withDirectory = async (body: (directory: string) => Promise<void>) => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-d1-"));
  try {
    await body(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const script = [
  "-- UncutSQL migration 1",
  "CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT);",
  "INSERT INTO p (v) VALUES ('a'), ('b'); -- two rows",
].join("\n");

test("a d1-local target runs a split script as one batch in Wrangler's layout", { skip }, () =>
  withDirectory(async (cwd) => {
    const databaseId = "5f1e2b4c-0000-4000-8000-000000000001";
    const target = await Effect.runPromise(parseTarget(`d1-local://${databaseId}`, cwd));
    assert.equal(target.kind, "local");
    if (target.kind !== "local") {
      return;
    }
    const transport = await Effect.runPromise(localTransport(target));
    try {
      const statements = await Effect.runPromise(splitScript(script));
      const results = await Effect.runPromise(transport.batch(statements));
      assert.deepEqual(
        results.map((result) => result.changes),
        [0, 2],
      );
      const [read] = await Effect.runPromise(transport.batch(["SELECT v FROM p ORDER BY id"]));
      assert.deepEqual(read!.rows, [{ v: "a" }, { v: "b" }]);
    } finally {
      await Effect.runPromise(transport.close());
    }
    // `wrangler dev` and `wrangler d1 execute --local` run from `cwd` open this file for a
    // binding whose `preview_database_id ?? database_id` is `databaseId`.
    assert.ok(existsSync(wranglerFile(join(cwd, ".wrangler/state/v3/d1"), databaseId)));
    // A second Miniflare on the same directory and id sees the data.
    await withDatabase(
      async (db) => assert.deepEqual(await rows(db, "SELECT count(*) AS n FROM p"), [{ n: 2 }]),
      { databaseId, persist: target.persist },
    );
  }),
);

test("a failing batch of the transport changes nothing and reports D1's message", { skip }, () =>
  withDirectory(async (directory) => {
    const target = await Effect.runPromise(parseTarget(`d1-local://db?persist=${directory}`));
    if (target.kind !== "local") {
      assert.fail("expected a local target");
    }
    const transport = await Effect.runPromise(localTransport(target));
    try {
      const exit = await Effect.runPromiseExit(
        transport.batch(["CREATE TABLE t (a)", "INSERT INTO missing VALUES (1)"]),
      );
      assert.match(String(exit._tag === "Failure" && exit.cause), /no such table: missing/);
      const [tables] = await Effect.runPromise(
        transport.batch(["SELECT name FROM sqlite_schema WHERE name = 't'"]),
      );
      assert.deepEqual(tables!.rows, []);
      assert.deepEqual(await Effect.runPromise(transport.batch([])), []);
    } finally {
      await Effect.runPromise(transport.close());
    }
  }),
);
