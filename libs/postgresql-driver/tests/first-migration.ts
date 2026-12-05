// Test support: applies the first migration of extracted parts, as `generate` writes it.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases } from "@uncutsql/core";
import type { ExtractedPart } from "@uncutsql/core";

import { firstMigration, partsModel } from "../src/compact.ts";
import { applyMigrations } from "../src/index.ts";

/** Generates migration 1 from `parts` and applies it to the empty database `target`. */
export const applyExtracted = async (target: string, parts: readonly ExtractedPart[]) => {
  const desired = await Effect.runPromise(partsModel(parts));
  const sql = await Effect.runPromise(firstMigration(desired));
  const result = await Effect.runPromise(
    applyMigrations(
      target,
      [migrationSource({ down: { reason: "Fixture has no rollback SQL." }, id: 1, up: sql })],
      desired,
      (actual, expected, stage) =>
        Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
          diff.changes.length
            ? Effect.fail(
                new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
              )
            : Effect.void,
        ),
    ),
  );
  assert.deepEqual(result.appliedIds, [1]);
};
