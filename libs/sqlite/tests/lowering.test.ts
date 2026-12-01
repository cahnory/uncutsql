import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  encodeMigration,
  lowerMigration,
  sqliteLowering,
  sqliteLoweringProfile,
} from "../src/index.ts";
import type { SqliteLoweringProfile } from "../src/index.ts";
import { loweringOf } from "../src/migration.ts";
import { scenarios, script, scripts } from "./lowering-corpus.ts";

// Scripts written by the lowering before profiles existed.
const recorded: Record<string, string> = JSON.parse(
  readFileSync(new URL("fixtures/migration/default-scripts.json", import.meta.url), "utf8"),
);

const rows = "INSERT INTO t (id, value) VALUES (1, '10'), (2, '20')";

/** Runs a scenario's script on its `before` schema holding `setup` rows; returns the database. */
const execute = (
  name: keyof typeof scenarios,
  sql: string,
  { setup = "", wrap = false }: { readonly setup?: string; readonly wrap?: boolean } = {},
) => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys=ON");
  database.exec(scenarios[name]!.before);
  if (setup) {
    database.exec(setup);
  }
  database.exec(wrap ? `BEGIN;\n${sql}\nCOMMIT;` : sql);
  return database;
};
const names = (database: DatabaseSync, schema: "main" | "temp") =>
  database
    .prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE name LIKE '__uncutsql%' ORDER BY name`)
    .all()
    .map((row) => row.name);

test("the default instance writes the recorded scripts byte for byte", () => {
  for (const lowering of [
    { encodeMigration, lowerMigration },
    sqliteLowering(),
    sqliteLowering({ ...sqliteLoweringProfile }),
    loweringOf(sqliteLoweringProfile),
  ]) {
    assert.deepEqual(scripts(lowering), recorded);
  }
  for (const name of Object.keys(scenarios)) {
    execute(name, recorded[name]!, { setup: name.startsWith("rebuild") ? rows : "" }).close();
  }
});

test("scratchSchema main places every scratch table in main and drops it", () => {
  const lowering = sqliteLowering({ scratchSchema: "main" });
  for (const name of ["rebuildWithGuard", "dropView"] as const) {
    const sql = script(lowering, scenarios[name]!);
    assert.equal(
      sql,
      recorded[name]!.replaceAll('"temp"."__uncutsql_', '"main"."__uncutsql_'),
      name,
    );
    assert.doesNotMatch(sql, /"temp"\."__uncutsql/);
    const database = execute(name, sql, { setup: name === "dropView" ? "" : rows });
    try {
      assert.deepEqual(names(database, "main"), []);
      assert.deepEqual(names(database, "temp"), []);
    } finally {
      database.close();
    }
  }
  // Allocation still avoids model names in main.
  const sql = script(lowering, {
    ...scenarios.rebuildWithGuard!,
    after: `${scenarios.rebuildWithGuard!.after}; CREATE TABLE __uncutsql_drop_guard (id INTEGER)`,
  });
  assert.match(sql, /CREATE TABLE "main"\."__uncutsql_drop_guard_1"/);
});

test("abortStatement INSERT writes plain guard and row-copy inserts", () => {
  const lowering = sqliteLowering({ abortStatement: "INSERT" });
  for (const name of ["rebuild", "rebuildWithGuard", "dropIfEmpty", "dropView"] as const) {
    const sql = script(lowering, scenarios[name]!);
    assert.equal(sql, recorded[name]!.replaceAll("INSERT OR ROLLBACK INTO", "INSERT INTO"), name);
    execute(name, sql, { setup: name.startsWith("rebuild") ? rows : "" }).close();
  }
  // A failing guard aborts only its statement: the transaction stays open for the executor.
  const sql = script(lowering, scenarios.dropIfEmpty!);
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(scenarios.dropIfEmpty!.before);
    database.exec("INSERT INTO gone VALUES (1)");
    assert.throws(() => database.exec(sql), { message: /drop_if_empty/ });
    assert.equal(database.isTransaction, true);
    database.exec("ROLLBACK");
    assert.deepEqual(
      database
        .prepare("SELECT id FROM gone")
        .all()
        .map((row) => row.id),
      [1],
    );
  } finally {
    database.close();
  }
});

test("envelope none writes only the warning lines and the body", () => {
  // `sqliteLowering` refuses "none" until a rebuild strategy keeps foreign keys enabled; the
  // unchecked factory shows the script format.
  const lowering = loweringOf({ ...sqliteLoweringProfile, envelope: "none" });
  const envelope =
    /^(?:BEGIN(?: IMMEDIATE)?;|COMMIT;|PRAGMA foreign_keys=(?:ON|OFF);|-- Rebuild:.*)$/;
  for (const name of Object.keys(scenarios)) {
    const sql = script(lowering, scenarios[name]!);
    assert.equal(
      sql,
      recorded[name]!.split("\n")
        .filter((line) => !envelope.test(line))
        .join("\n"),
      name,
    );
    // The executor owns atomicity; foreign keys stay on.
    const database = execute(name, sql, {
      setup: name.startsWith("rebuild") ? rows : "",
      wrap: true,
    });
    try {
      assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
      assert.deepEqual(names(database, "temp"), []);
    } finally {
      database.close();
    }
  }
});

test("envelope none is refused without the closure rebuild strategy", () => {
  for (const profile of [
    { envelope: "none" },
    { envelope: "none", referencedRebuild: "disableForeignKeys" },
  ] satisfies Partial<SqliteLoweringProfile>[]) {
    assert.throws(() => sqliteLowering(profile), {
      message: /envelope "none" requires referencedRebuild "closure"/,
      name: "TypeError",
    });
  }
  assert.throws(
    () => sqliteLowering({ scratchSchema: "aux" } as unknown as Partial<SqliteLoweringProfile>),
    { message: 'Unknown SQLite lowering scratchSchema: "aux"', name: "TypeError" },
  );
});
