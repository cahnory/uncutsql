import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { resolveMigrationDecisions } from "@uncutsql/core";
import type { DatabaseSchema, MigrationDecisions } from "@uncutsql/core";

import { loadRange, replayChain, replayFile } from "../src/chain.ts";
import { validatePairWithQuestions } from "../src/finalize.ts";
import { generateMigration, readBaseline } from "../src/generate.ts";
import { schemaDigest } from "../src/lock.ts";
import { decisionsLine } from "../src/migration-pair.ts";

// ADR 0046 Decision 4.7: how many questions finalize asks on realistic data migrations.
// A case is `parent.sql` (the parent schema) and the draft's `up.sql` and `down.sql` without the
// chain header, which the test writes as `generate --draft` would.

// The CLI does not depend on the dialects, so they are loaded from their source.
const loaders = {
  postgresql: () => import(new URL("../../postgresql/src/index.ts", import.meta.url).href),
  sqlite: () => import(new URL("../../sqlite/src/index.ts", import.meta.url).href),
};
type CorpusDialect = Parameters<typeof generateMigration>[0];

const run = <A>(effect: unknown) => Effect.runPromise(effect as Effect.Effect<A, Error>);

const countQuestions = async (dialect: CorpusDialect, fixture: string) => {
  const read = (file: string) => readFileSync(join(fixture, file), "utf8");
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-data-corpus-"));
  try {
    const ast = await run<never>(dialect.parse(read("parent.sql")));
    await run(generateMigration(dialect, ast, directory));
    const parent = await run<Parameters<typeof validatePairWithQuestions>[2]>(
      readBaseline(directory, dialect),
    );
    assert.ok("formatVersion" in parent);
    const chain = (
      await run<Parameters<typeof replayFile>[1][]>(
        loadRange(directory, parent, { id: 0, sha256: null }, "verify"),
      )
    ).map((file) => replayFile(directory, file));
    const upPath = join(directory, "draft.up.sql");
    const downPath = join(directory, "draft.down.sql");
    const body = read("up.sql");
    const { replayed } = await run<{ replayed: DatabaseSchema }>(
      replayChain(
        directory,
        [...chain, { path: upPath, sql: body }],
        dialect,
        parent.database.externals,
        true,
      ),
    );
    // A column or table the up removes was answered `drop` when the draft was generated.
    const removals = await run<MigrationDecisions>(
      resolveMigrationDecisions(parent.database, replayed, undefined, dialect.typeChange).pipe(
        Effect.map(({ decisions }) => decisions),
        Effect.catchTag("MigrationDecisionError", ({ pending }) => Effect.succeed(pending)),
      ),
    );
    const dropped = removals.decisions.map((item) => ({
      ...item,
      resolution: { action: "drop" },
    }));
    const header = `-- uncutsql-chain v1 ${parent.lastMigrationSha256} ${schemaDigest(replayed)}\n`;
    const metadata = dropped.length ? decisionsLine({ ...removals, decisions: dropped }) : "";
    const { questions } = await run<{ questions: { decisions: { file: string }[] } }>(
      validatePairWithQuestions(dialect, directory, parent, {
        down: read("down.sql"),
        downPath,
        up: header + metadata + body,
        upPath,
      }),
    );
    const of = (file: string) => questions.decisions.filter((item) => item.file === file).length;
    return `${of("up")} up + ${of("down")} down`;
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const measure = async (name: keyof typeof loaders) => {
  const { dialect } = (await loaders[name]()) as { dialect: CorpusDialect };
  const corpus = fileURLToPath(new URL(`./fixtures/data-corpus/${name}/`, import.meta.url));
  const counts: Record<string, string> = {};
  for (const fixture of readdirSync(corpus).sort()) {
    try {
      counts[fixture] = await countQuestions(dialect, join(corpus, fixture));
    } catch (cause) {
      throw new Error(`${name}/${fixture}: ${(cause as Error).message}`, { cause });
    }
  }
  return counts;
};

// A change here changes the measurement recorded in ADR 0046 Decision 4.7.
const shared = {
  "backfill-conditional": "0 up + 0 down",
  "backfill-from-columns": "0 up + 0 down",
  "backfill-update-from": "0 up + 0 down",
  "cleanup-duplicates-before-unique": "2 up + 0 down",
  "cleanup-normalize-values": "7 up + 0 down",
  "cleanup-rename-status-values": "2 up + 2 down",
  "fill-not-null-column": "0 up + 0 down",
  "mixed-purge-before-index": "5 up + 0 down",
  "seed-existing-table": "0 up + 1 down",
  "seed-new-lookup-table": "0 up + 0 down",
  "seed-on-conflict-ignore": "2 up + 1 down",
  "seed-on-conflict-update": "1 up + 2 down",
};
const expected = {
  postgresql: {
    ...shared,
    "cleanup-rebuild-derived-table": "2 up + 0 down",
    "mixed-extract-table": "2 up + 0 down",
  },
  sqlite: {
    ...shared,
    // All but mixed-extract-table are SQLite forms, added after the measurement.
    "backfill-row-value": "1 up + 0 down",
    "cleanup-returning": "2 up + 0 down",
    "cleanup-with": "2 up + 0 down",
    "mixed-extract-table": "2 up + 0 down",
    "seed-replace-into": "1 up + 2 down",
    "seed-returning": "0 up + 1 down",
    "seed-upsert-row-value": "1 up + 2 down",
    "seed-with-insert": "1 up + 1 down",
  },
};

// ADR 0046 Decision 4.7: the cap is a corpus exit criterion, up and down together.
const cap = 7;

for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: finalize questions per data migration`, async () => {
    const counts = await measure(name);
    assert.deepEqual(counts, expected[name]);
    for (const [fixture, text] of Object.entries(counts)) {
      const match = /^(\d+) up \+ (\d+) down$/.exec(text);
      assert.ok(match, `${name}/${fixture}: unparsed question count "${text}"`);
      const total = Number(match[1]) + Number(match[2]);
      assert.ok(total <= cap, `${name}/${fixture}: ${total} questions, cap is ${cap}`);
    }
  });
}
