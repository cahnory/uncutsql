// Native checks against the dialect's test server (ADR 0003 Decision 6). `UNCUTSQL_POSTGRES=off`
// skips them; `UNCUTSQL_POSTGRES_URL` selects an external server.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { nativeServer } from "@uncutsql/postgresql/native-testing";

import {
  openClient,
  parseTarget,
  setUpTransaction,
  verifyServerVersion,
} from "../src/connection.ts";

const server = nativeServer();

test(
  "a url() target connects, passes the version check and sets up a transaction",
  {
    skip: server.skip,
  },
  async () => {
    const cluster = await server.cluster();
    const target = Effect.runSync(parseTarget(cluster.url(cluster.adminDatabase)));
    const client = await Effect.runPromise(openClient(target));
    try {
      await Effect.runPromise(verifyServerVersion(client, target));
      await client.query("BEGIN");
      await Effect.runPromise(setUpTransaction(client, target));
      const shown = async (name: string) =>
        (await client.query(`SHOW ${name}`)).rows[0]?.[name] as string;
      assert.equal(await shown("search_path"), "public");
      assert.equal(await shown("standard_conforming_strings"), "on");
      assert.equal(await shown("client_encoding"), "UTF8");
      assert.equal(await shown("lock_timeout"), "5s");
      await client.query("ROLLBACK");
      // SET LOCAL lasts until the end of the transaction only.
      assert.equal(await shown("lock_timeout"), "0");
    } finally {
      await client.end();
    }
  },
);
