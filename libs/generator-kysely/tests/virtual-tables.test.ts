import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Result } from "effect";

import { virtualTablesSchema } from "@uncutsql/typescript/virtual-tables";

import { renderDatabaseModule } from "../src/database-module.ts";

const content = Result.getOrThrow(renderDatabaseModule(virtualTablesSchema));

test("types virtual tables as tables, a read-only one with nothing to write", (t) => {
  t.assert.fileSnapshot(
    content,
    fileURLToPath(new URL("virtual-tables.snapshot", import.meta.url)),
    {
      serializers: [(value) => value as string],
    },
  );
});

test("has no hidden column to write, and no write of a read-only table", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "kysely-virtual-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "database.mts"), content);
  writeFileSync(
    join(cwd, "consumer.mts"),
    `import type { Insertable, Kysely, Selectable, Updateable } from "kysely";
import type { DB } from "./database.mts";

declare const row: Selectable<DB["docs"]>;
// @ts-expect-error A row has no hidden column.
row.rank;
// @ts-expect-error No insert writes the rank.
const insert: Insertable<DB["docs"]> = { rank: 1 };
// @ts-expect-error No update writes the column named after the table.
const update: Updateable<DB["docs"]> = { docs: "rebuild" };
declare const db: Kysely<DB>;
db.insertInto("docs").values({ body: "b", title: "t" });
// @ts-expect-error A hidden rowid is not inserted.
db.insertInto("docs").values({ rowid: 1 });
// @ts-expect-error A read-only table takes no update.
db.updateTable("stats").set({ name: "x" });
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--strict",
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
