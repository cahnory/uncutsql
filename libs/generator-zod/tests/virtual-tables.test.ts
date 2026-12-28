import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Result } from "effect";

import { virtualTablesSchema } from "@uncutsql/typescript/virtual-tables";

import { renderZodModule } from "../src/zod-module.ts";

const content = Result.getOrThrow(renderZodModule(virtualTablesSchema));

test("types virtual tables as tables, a read-only one with no insert and no update", (t) => {
  t.assert.fileSnapshot(
    content,
    fileURLToPath(new URL("virtual-tables.snapshot", import.meta.url)),
    {
      serializers: [(value) => value as string],
    },
  );
});

test("has no hidden column to write, and no write schema of a read-only table", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "zod-virtual-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "schemas.mts"), content);
  writeFileSync(
    join(cwd, "consumer.mts"),
    `import type { z } from "zod";
import { tables } from "./schemas.mts";

declare const row: z.output<typeof tables.docs.select>;
// @ts-expect-error A row has no hidden column.
row.rank;
// @ts-expect-error No insert writes the rank.
const insert: z.input<typeof tables.docs.insert> = { rank: 1 };
// @ts-expect-error No update writes the hidden rowid.
const update: z.input<typeof tables.docs.update> = { rowid: 1 };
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
