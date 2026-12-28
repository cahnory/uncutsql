import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Result } from "effect";

import { virtualTablesSchema } from "@uncutsql/typescript/virtual-tables";

import { renderEffectModule } from "../src/effect-module.ts";

const content = Result.getOrThrow(renderEffectModule(virtualTablesSchema));

test("types virtual tables as models, a read-only one as its rows alone", (t) => {
  t.assert.fileSnapshot(
    content,
    fileURLToPath(new URL("virtual-tables.snapshot", import.meta.url)),
    {
      serializers: [(value) => value as string],
    },
  );
});

test("gives no repository entry to a virtual table, a writable one included", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-virtual-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "models.mts"), content);
  writeFileSync(
    join(cwd, "consumer.mts"),
    `import { repositories } from "./models.mts";

// @ts-expect-error makeRepository reads rows back with RETURNING, which SQLite refuses on virtual tables.
repositories.boxes;
// @ts-expect-error No repository entry for a read-only virtual table.
repositories.stats;
// @ts-expect-error No repository entry for an FTS5 table.
repositories.docs;
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--allowImportingTsExtensions",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "--skipLibCheck",
      "consumer.mts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("has no hidden column to write, and no write variant of a read-only table", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-virtual-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "models.mts"), content);
  writeFileSync(
    join(cwd, "consumer.mts"),
    `import { tables } from "./models.mts";

declare const row: typeof tables.docs.Type;
// @ts-expect-error A row has no hidden column.
row.rank;
// @ts-expect-error No insert writes the rank.
const insert: typeof tables.docs.insert.Type = { rank: 1 };
// @ts-expect-error No update writes the hidden rowid.
const update: typeof tables.docs.update.Type = { rowid: 1 };
// @ts-expect-error A read-only table has no insert.
tables.stats.insert;
// @ts-expect-error A read-only table has no update.
tables.stats.update;
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--allowImportingTsExtensions",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "--skipLibCheck",
      "consumer.mts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
