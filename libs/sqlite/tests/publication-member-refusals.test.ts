// ADR 0073 Decision 17: SQLite refuses external publications, wrappers and servers, and members.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

type Diagnosed = Error & { diagnostics?: { code: string; message: string }[] };

const member = {
  definition: {},
  publication: "supabase_realtime",
  table: { name: "messages", schema: "public" },
};
const lower = (
  procedures: Parameters<typeof lowerMigration>[0]["procedures"],
  previous: DatabaseSchema,
  next: DatabaseSchema,
) => {
  const lowered = Effect.runSync(Effect.result(lowerMigration({ procedures }, previous, next)));
  assert.ok(Result.isFailure(lowered));
  return (lowered.failure as Diagnosed).diagnostics?.[0];
};

test("SQLite refuses a member of an external publication by its table", () => {
  const model: DatabaseSchema = { publicationMembers: [member], tables: [] };
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(written));
  const message =
    "Member public.messages of publication supabase_realtime cannot be written: the SQLite subset has no publications yet; remove it";
  assert.equal((written.failure as Error).message, message);
  const diagnostic = lower([], { tables: [] }, model);
  assert.equal(diagnostic?.code, "UnsupportedPublication");
  assert.equal(diagnostic?.message, message);
});

test("SQLite refuses member procedures with UnsupportedPublication", () => {
  for (const procedure of [
    { _tag: "CreatePublicationMember", member },
    { _tag: "DropPublicationMember", member },
    { _tag: "AlterPublicationMember", after: member, before: member },
  ] as const) {
    const diagnostic = lower([procedure], { tables: [] }, { tables: [] });
    assert.equal(diagnostic?.code, "UnsupportedPublication");
    assert.ok(
      diagnostic?.message.startsWith("Member public.messages of publication supabase_realtime"),
    );
  }
});

test("SQLite refuses external publications, wrappers and servers with UnsupportedExternal", () => {
  for (const [externals, label] of [
    [{ publications: [{ definition: {}, name: "p" }] }, "External publication p"],
    [
      { foreignData: [{ definition: {}, kind: "foreignDataWrapper", name: "w" }] },
      "External foreign data wrapper w",
    ],
    [{ foreignData: [{ definition: {}, kind: "server", name: "s" }] }, "External server s"],
  ] as const) {
    const model: DatabaseSchema = { externals, tables: [] };
    const written = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
    assert.ok(Result.isFailure(written));
    assert.ok((written.failure as Error).message.startsWith(`${label} cannot be written`));
    const diagnostic = lower([], { tables: [] }, model);
    assert.equal(diagnostic?.code, "UnsupportedExternal");
    assert.ok(diagnostic?.message.startsWith(`${label} cannot be written`));
  }
});
