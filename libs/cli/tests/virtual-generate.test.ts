// `generate` and finalize on the answers of a changed virtual table (ADR 0077, SQV-07).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { finalizeDraft } from "../src/draft.ts";
import { generateMigration, prepareGeneratedDecisions } from "../src/generate.ts";

type Dialect = Parameters<typeof generateMigration>[0];

// The CLI does not depend on the dialects, so they are loaded from their source.
const sqlite = () => import(new URL("../../sqlite/src/index.ts", import.meta.url).href);

const run = <T>(effect: unknown) => Effect.runPromise(effect as Effect.Effect<T, Error>);

/** Generates `from`, then the change to `to` with every question answered `action`. */
const project = async (
  from: string,
  to: string,
  action: string,
  use: (context: {
    dialect: Dialect;
    directory: string;
    result: { draftPaths?: string[]; migrationPath?: string };
  }) => Promise<void>,
) => {
  const { dialect } = (await sqlite()) as { dialect: Dialect };
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-virtual-"));
  try {
    const parse = (sql: string) => run<never>(dialect.parse(sql));
    await run(generateMigration(dialect, await parse(from), directory));
    const next = await parse(to);
    const pending = await run<{ decisions: object[] }>(
      prepareGeneratedDecisions(dialect, next, directory),
    );
    const result = await run<{ draftPaths?: string[]; migrationPath?: string }>(
      generateMigration(dialect, next, directory, {
        ...pending,
        decisions: pending.decisions.map((item) => ({ ...item, resolution: { action } })),
      }),
    );
    await use({ dialect, directory, result });
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

test("a copy migration raises no question, and down copies back", async () => {
  for (const [from, to] of [
    ["fts5(a, b)", "fts5(a, b, tokenize = 'porter')"],
    ["fts5(a)", "fts5(a, b)"],
    ["rtree(id, x0, x1)", "rtree_i32(id, x0, x1)"],
    ["rtree(id, x0, x1)", "rtree_i32(ID, x0, x1)"],
    ["geopoly(a)", "geopoly(a, b)"],
  ]) {
    await project(
      `CREATE VIRTUAL TABLE t USING ${from};`,
      `CREATE VIRTUAL TABLE t USING ${to};`,
      "copy",
      async ({ result }) => {
        const up = readFileSync(result.migrationPath!, "utf8");
        assert.match(up, /INSERT OR ROLLBACK INTO "?main"?\."?__uncutsql_rebuild"?/);
        const down = readFileSync(result.migrationPath!.replace(".up.", ".down."), "utf8");
        // Down copies back where the old module can take the rows without losing any.
        assert.equal(
          down.includes("__uncutsql_rebuild"),
          from !== "geopoly(a)" && from !== "fts5(a)",
          down,
        );
      },
    );
  }
});

test("an unfilled migrate draft of a virtual table is refused at finalize", async () => {
  await project(
    "CREATE VIRTUAL TABLE docs USING fts5(body);",
    "CREATE VIRTUAL TABLE docs USING fts5(text);",
    "migrate",
    async ({ dialect, directory, result }) => {
      const [upPath] = result.draftPaths!;
      await assert.rejects(run(finalizeDraft(dialect, directory)), /body/);
      writeFileSync(
        upPath!,
        readFileSync(upPath!, "utf8").replace(
          "-- Fill: write the data step here.",
          'INSERT INTO main.docs (rowid, "text") SELECT rowid, body FROM main.__uncutsql_old_docs;',
        ),
      );
      await run(finalizeDraft(dialect, directory));
    },
  );
});
