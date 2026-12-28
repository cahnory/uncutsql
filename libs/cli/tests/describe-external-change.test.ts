// ADR 0073 Decision 17: the `generate` confirmation names external publications, wrappers, servers.
import assert from "node:assert/strict";
import { test } from "node:test";

import { changedExternals } from "@uncutsql/core";

import { describeExternalChange } from "../src/generate.ts";

test("describeExternalChange names external publications, wrappers and servers", () => {
  const changes = changedExternals(undefined, {
    enums: [{ identity: { name: "role", schema: "auth" }, name: "role", values: [] }],
    extensions: [{ name: "citext" }],
    foreignData: [
      { definition: {}, kind: "foreignDataWrapper", name: "w" },
      { definition: {}, kind: "server", name: "s" },
    ],
    publications: [{ definition: {}, name: "p" }],
  });
  assert.deepEqual(changes.map(describeExternalChange), [
    "new enum auth.role",
    "new extension citext",
    "new publication p",
    "new foreign data wrapper w",
    "new server s",
  ]);
});
