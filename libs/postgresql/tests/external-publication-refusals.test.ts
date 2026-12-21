// ADR 0073 Decision 17 (PGC-11-2): until PGC-11-3, 11-4 and 11-5 write them, the model's external
// publications, wrappers and servers, its publication members and member procedures are refused.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";
import { externalStatements } from "../src/model/externals.ts";
import { modelOf } from "./workflow.ts";

const member = {
  definition: {},
  publication: "supabase_realtime",
  table: { name: "messages", schema: "public" },
};
const base = modelOf("");
const failure = <A, E>(effect: Effect.Effect<A, E>) => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result));
  return result.failure as { readonly _tag?: string; readonly message: string };
};

test("external publications, wrappers and servers are not written yet", () => {
  for (const externals of [
    { publications: [{ definition: {}, name: "p" }] },
    { foreignData: [{ definition: {}, kind: "foreignDataWrapper" as const, name: "w" }] },
    { foreignData: [{ definition: {}, kind: "server" as const, name: "s" }] },
  ]) {
    const model: DatabaseSchema = { ...base, externals };
    const expected = "External publications, foreign data wrappers and servers are not written yet";
    assert.equal(failure(externalStatements(model)).message, expected);
    const written = failure(fromDatabaseSchema(model));
    assert.equal(written._tag, "EncodeError");
    assert.equal(written.message, expected);
  }
});

test("publication members are not written yet", () => {
  const written = failure(fromDatabaseSchema({ ...base, publicationMembers: [member] }));
  assert.equal(written._tag, "EncodeError");
  assert.equal(written.message, "Publication members of external publications are not written yet");
});

test("member procedures are not lowered yet", () => {
  for (const procedure of [
    { _tag: "CreatePublicationMember", member },
    { _tag: "DropPublicationMember", member },
    { _tag: "AlterPublicationMember", after: member, before: member },
  ] as const) {
    const lowered = failure(lowerMigration({ procedures: [procedure] }, base, base));
    assert.equal(lowered._tag, "EncodeError");
    assert.equal(
      lowered.message,
      "Publication members of external publications are not written yet",
    );
  }
});
