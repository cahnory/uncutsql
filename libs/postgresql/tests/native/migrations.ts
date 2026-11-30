// Native lowering oracle of ADR 0004 Decision 7, items 1 and 2, registered by `native.test.ts` so
// that one cluster serves the file. A missing golden `expected.sql` is written for review; set
// UNCUTSQL_UPDATE_GOLDEN=1 to rewrite existing ones after reviewing a change.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import {
  caseModel,
  caseResolutions,
  downMigration,
  modelOf,
  script,
  upMigration,
} from "../workflow.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { CatalogSnapshot } from "./catalog.ts";
import type { NativeServer } from "./server.ts";

type Native = (name: string, body: (t: TestContext) => Promise<void>) => void;

const cases = new URL("../fixtures/migrations/", import.meta.url);

/** Pair cases: every directory of `fixtures/migrations/` but `unsupported/`. */
const pairCases = (): readonly string[] =>
  globSync("*/after.sql", { cwd: cases })
    .map((file) => file.slice(0, -"/after.sql".length))
    .filter((name) => name !== "unsupported")
    .toSorted();

const optional = (url: URL): string | undefined =>
  existsSync(url) ? readFileSync(url, "utf8") : undefined;

/** Runs a script; an empty script runs nothing. */
const execute = async (
  client: Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0],
  sql: string,
) => {
  if (sql.trim() !== "") {
    await client.query(sql);
  }
};

export const migrationTests = (
  native: Native,
  server: NativeServer,
  corpus: readonly { readonly file: string; readonly text: string }[],
): void => {
  const emptyModel = modelOf("");
  const snapshotOf = (sql: string): Promise<CatalogSnapshot> =>
    server.withDatabase(async (client) => {
      await execute(client, sql);
      return catalogSnapshot(client);
    });

  // 1. Corpus migrations: empty → fixture builds the fresh catalog, fixture → empty removes it.
  for (const { file, text } of corpus) {
    native(`${file}: migrating from an empty database gives a fresh build's catalog`, async () => {
      const after = modelOf(text);
      const up = Effect.runSync(script(upMigration(emptyModel, after), emptyModel, after));
      assert.deepEqual(await snapshotOf(up), await snapshotOf(text));
    });
    native(`${file}: migrating to an empty schema gives an empty catalog`, async () => {
      const before = modelOf(text);
      const down = Effect.runSync(script(upMigration(before, emptyModel), before, emptyModel));
      assert.deepEqual(await snapshotOf(`${text};\n${down}`), await snapshotOf(""));
    });
  }

  // 2. Pair cases.
  test("the migration pair cases are not empty", () => {
    assert.ok(pairCases().length >= 4);
  });
  for (const name of pairCases()) {
    const directory = new URL(`${name}/`, cases);
    const read = (file: string) => optional(new URL(file, directory));
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const up = upMigration(before, after, caseResolutions(directory));
    const upSql = () => Effect.runSync(script(up, before, after));

    test(`migrations/${name}: the up script equals expected.sql`, () => {
      const expected = new URL("expected.sql", directory);
      if (process.env["UNCUTSQL_UPDATE_GOLDEN"] === "1" || !existsSync(expected)) {
        // A new case gets its golden written once, for review.
        writeFileSync(expected, `${upSql()}\n`);
      }
      assert.equal(`${upSql()}\n`, readFileSync(expected, "utf8"));
    });

    native(
      `migrations/${name}: up gives the after catalog, keeps data, and down restores`,
      async () => {
        const beforeSql = read("before.sql")!;
        const afterSql = read("after.sql")!;
        const fresh = await snapshotOf(afterSql);
        const original = await snapshotOf(beforeSql);
        const down = downMigration(up);
        await server.withDatabase(async (client) => {
          await execute(client, beforeSql);
          await execute(client, read("seed.sql") ?? "");
          await execute(client, upSql());
          assert.deepEqual(await catalogSnapshot(client), fresh);
          await execute(client, read("check.sql") ?? "");
          if (typeof down === "string") {
            return;
          }
          await execute(client, Effect.runSync(script(down, after, before)));
          assert.deepEqual(await catalogSnapshot(client), original);
        });
      },
    );
  }
};
