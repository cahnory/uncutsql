// A split migration with carried statements (ADR 0050), for the static and native tests.
import assert from "node:assert/strict";

import { Effect } from "effect";

import {
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseMigration, MigrationDecision } from "@uncutsql/core";

import { dialect } from "../../src/dialect.ts";
import { modelOf, script } from "../workflow.ts";

// An added column, a dropped column and a type change, none answered `migrate`.
export const carryBefore = "CREATE TABLE public.t (id integer PRIMARY KEY, a text, b integer);";
export const carryAfter = "CREATE TABLE public.t (id integer PRIMARY KEY, b bigint, c text);";

export const carryFill =
  "update public.t\n  SET c = a -- keep the old value\n  where a IS NOT NULL;";

/** The up of `before` to `after` with every removal and type change answered `drop`. */
export const dropping = (before: string, after: string): DatabaseMigration =>
  Effect.runSync(
    Effect.gen(function* () {
      const review = yield* prepareMigrationDecisions(
        modelOf(before),
        modelOf(after),
        dialect.typeChange,
      );
      const decisions = review.decisions.map(
        (decision) => ({ ...decision, resolution: { action: "drop" } }) as MigrationDecision,
      );
      const { diff } = yield* resolveMigrationDecisions(
        modelOf(before),
        modelOf(after),
        { ...review, decisions },
        dialect.typeChange,
      );
      return planDatabaseMigration(diff);
    }),
  );

export const encoded = (migration: DatabaseMigration, before: string, after: string): string =>
  Effect.runSync(script(migration, modelOf(before), modelOf(after)));

/** The expand, fill and contract parts of a phased script. */
export const phasesOf = (text: string) => {
  const found =
    /-- Expand\n([^]*)-- Fill: write the data step here\.\n([^]*?)-- Contract\n([^]*)/.exec(text);
  assert.ok(found, text);
  return { contract: found[3]!, expand: found[1]!, fill: found[2]! };
};
