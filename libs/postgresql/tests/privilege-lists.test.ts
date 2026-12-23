// ADR 0074 Decision 5: canonical models drop the access lists, as owners, until the driver reads them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema } from "../src/index.ts";

const target = { identity: { name: "t", schema: "public" }, kind: "table" } as const;
const empty: DatabaseSchema = {
  namespaces: [
    { identity: { name: "public" }, name: "public", options: { "postgresql:predefined": true } },
  ],
  tables: [],
};
const privileged: DatabaseSchema = { ...empty, privileges: [{ items: [], target }] };

test("canonical models drop privileges", () => {
  const canonical = Effect.runSync(canonicalDatabaseSchema(privileged));
  assert.equal(canonical.privileges, undefined);
});
