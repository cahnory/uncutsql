// ADR 0074 Decision 5: canonical models keep the access lists (planner decision J1),
// without the items of the migration role on `public` (J5).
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

test("canonical models keep privileges", () => {
  const canonical = Effect.runSync(canonicalDatabaseSchema(privileged));
  assert.deepEqual(canonical.privileges, privileged.privileges);
});

test("canonical models leave out the migration role on public", () => {
  const item = (grantee: string, privilege: string) => ({
    grantable: false,
    grantee,
    grantor: "pg_database_owner",
    privilege,
  });
  const listed = (...items: ReturnType<typeof item>[]) =>
    Effect.runSync(
      canonicalDatabaseSchema({
        ...empty,
        privileges: [{ items, target: { identity: { name: "public" }, kind: "namespace" } }],
      }),
    ).privileges?.[0]?.items;
  const initial = [
    item("pg_database_owner", "CREATE"),
    item("pg_database_owner", "USAGE"),
    item("public", "USAGE"),
  ];
  assert.equal(listed(item("CURRENT_USER", "CREATE"), ...initial), undefined);
  assert.deepEqual(listed(item("CURRENT_USER", "CREATE"), initial[0]!), [initial[0]]);
});
