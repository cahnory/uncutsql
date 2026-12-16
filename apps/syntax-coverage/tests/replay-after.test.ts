// ADR 0061 Decision 16: replaying probes after a shared setup gives what `replayProbe` gives, for
// every parsed probe of the catalogs. This is what keeps the reports unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { replayProbe, replayProbesAfter } from "@uncutsql/core";
import type { Dialect } from "@uncutsql/core";
import { dialect as postgresql } from "@uncutsql/postgresql";
import { dialect as sqlite } from "@uncutsql/sqlite";

import { postgresqlCatalog } from "../catalogs/postgresql/index.ts";
import { sqliteCatalog } from "../catalogs/sqlite/index.ts";
import type { Catalog } from "../src/catalog.ts";

/** The outcome of a replay, a thrown defect included, as a comparable value. */
const outcome = (run: () => Effect.Effect<unknown, unknown>): unknown => {
  try {
    const result = Effect.runSync(Effect.result(run()));
    return Result.isSuccess(result) ? { success: result.success } : { failure: result.failure };
  } catch (error) {
    return { defect: error instanceof Error ? error.message : String(error) };
  }
};

const parses = <Ast>(dialect: Dialect<Ast, unknown, Error, never>, source: string) =>
  Result.isSuccess(Effect.runSync(Effect.result(dialect.parse(source))));

const equivalent = <Ast, Plan>(dialect: Dialect<Ast, Plan, Error, never>, catalog: Catalog) => {
  const bySetup = new Map<string, ReturnType<typeof replayProbesAfter<Ast, Plan, Error, never>>>();
  let compared = 0;
  for (const section of catalog.sections) {
    for (const item of section.items) {
      const setup = item.setup ?? "";
      const options = item.openTransaction ? { oneDocument: true } : undefined;
      const key = `${options ? "1" : "2"}\u0000${setup}`;
      const after = bySetup.get(key) ?? replayProbesAfter(dialect, setup, options);
      bySetup.set(key, after);
      for (const probe of item.probes) {
        if (!parses(dialect as Dialect<Ast, unknown, Error, never>, probe)) {
          continue;
        }
        assert.deepStrictEqual(
          outcome(() => after(probe)),
          outcome(() => replayProbe(dialect, setup, probe, options)),
          `${section.title} / ${item.form}: ${probe}`,
        );
        compared += 1;
      }
    }
  }
  assert.ok(compared > 0);
};

test("PostgreSQL: every parsed probe replays after its setup as replayProbe replays it", () => {
  equivalent(postgresql as unknown as Dialect<unknown, unknown, Error, never>, postgresqlCatalog);
});

test("SQLite: every parsed probe replays after its setup as replayProbe replays it", () => {
  equivalent(sqlite as unknown as Dialect<unknown, unknown, Error, never>, sqliteCatalog);
});
