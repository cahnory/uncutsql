// ADR 0073 Decision 17 (PGC-11-2): until PGC-11-5 writes them, the member procedures are refused.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { lowerMigration } from "../src/index.ts";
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
