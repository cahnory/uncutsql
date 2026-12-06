// Migration scenarios covering every script shape of the SQLite lowering: plain envelope,
// drop guards, guard-only view drops and rebuilds with indexes, triggers, views and sequences.
import { Effect } from "effect";

import { planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../src/index.ts";
import type { MigrationPlan } from "../src/index.ts";
import { diffSchemas } from "./workflow.ts";

export interface Lowering {
  readonly encodeMigration: (plan: MigrationPlan) => Effect.Effect<string, unknown>;
  readonly lowerMigration: (
    migration: DatabaseMigration,
    before: DatabaseSchema,
    after: DatabaseSchema,
  ) => Effect.Effect<MigrationPlan, unknown>;
}

export interface Scenario {
  readonly after: string;
  readonly before: string;
  /** Turn every removed table into a drop guard, as a `drop_if_empty` decision does. */
  readonly guarded?: boolean;
}

export const scenarios: Readonly<Record<string, Scenario>> = {
  addColumn: {
    after: "CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT, note TEXT DEFAULT 'n')",
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT)",
  },
  createTables: {
    after:
      "CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id REFERENCES parent(id))",
    before: "",
  },
  dropIfEmpty: {
    after: "CREATE TABLE kept (id INTEGER PRIMARY KEY)",
    before: "CREATE TABLE kept (id INTEGER PRIMARY KEY); CREATE TABLE gone (id INTEGER)",
    guarded: true,
  },
  dropTables: {
    after: "",
    before:
      "CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id REFERENCES parent(id))",
  },
  dropView: {
    after: "CREATE TABLE t (id INTEGER PRIMARY KEY)",
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY); CREATE VIEW v AS SELECT id FROM t",
  },
  rebuild: {
    after:
      "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, value INTEGER NOT NULL DEFAULT 0) STRICT; CREATE INDEX t_value ON t (value); CREATE TABLE log (id INTEGER); CREATE TRIGGER t_log AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); END; CREATE VIEW v AS SELECT id FROM t",
    before:
      "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, value INT, extra TEXT) STRICT; CREATE INDEX t_value ON t (value); CREATE TABLE log (id INTEGER); CREATE TRIGGER t_log AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); END; CREATE VIEW v AS SELECT id FROM t",
  },
  rebuildWithGuard: {
    after: "CREATE TABLE t (id INTEGER PRIMARY KEY, value INTEGER) STRICT",
    before:
      "CREATE TABLE t (id INTEGER PRIMARY KEY, value INT) STRICT; CREATE TABLE gone (id INTEGER PRIMARY KEY)",
    guarded: true,
  },
};

const model = (sql: string) => Effect.runSync(toDatabaseSchema(Effect.runSync(schema.decode(sql))));

/** The script of a scenario under a lowering. */
export const script = (lowering: Lowering, scenario: Scenario): string => {
  const before = model(scenario.before),
    after = model(scenario.after);
  const parse = (sql: string) => Effect.runSync(schema.decode(sql));
  const diff = Effect.runSync(diffSchemas(parse(scenario.before), parse(scenario.after)));
  const migration = planDatabaseMigration(diff);
  const dropGuards = scenario.guarded
    ? diff.changes.flatMap((change) =>
        change._tag === "TableRemoved" ? [{ table: change.table }] : [],
      )
    : [];
  return Effect.runSync(
    Effect.flatMap(
      lowering.lowerMigration(
        dropGuards.length ? { ...migration, dropGuards } : migration,
        before,
        after,
      ),
      lowering.encodeMigration,
    ),
  );
};

/** Every scenario's script under a lowering, by scenario name. */
export const scripts = (lowering: Lowering): Record<string, string> =>
  Object.fromEntries(
    Object.entries(scenarios).map(([name, scenario]) => [name, script(lowering, scenario)]),
  );
