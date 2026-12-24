// The attribution of external mismatches and the report of ADR 0038 Decision 2, with a stand-in
// for the catalog queries.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseExternals, DatabaseSchema } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

import type { PostgresSession } from "../src/connection.ts";
import { externalMismatches, formatExternalsReport } from "../src/externals.ts";
import type { ExternalReliance } from "../src/externals.ts";

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

const externals = modelOf(`
  DECLARE EXTERNAL TABLE auth.profiles
    (id uuid PRIMARY KEY, email character varying(255) UNIQUE);
  DECLARE EXTERNAL TABLE auth.audit (id uuid);
  DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid;`).externals!;

const table = (name: string) => externals.tables!.find((item) => item.name === name)!;

/** What SQL using the named columns of `auth.profiles`, and no key unless `keys`, relies on. */
const profiles = (columns: readonly string[], keys: readonly string[] = []): DatabaseExternals => {
  const whole = table("profiles");
  return {
    tables: [
      {
        ...whole,
        columns: whole.columns.filter((column) => columns.includes(column.name)),
        constraints: whole.constraints.filter((item) => keys.includes(item.kind)),
      },
    ],
  };
};

/** A catalog where `auth.profiles` has `email text` without a key, and nothing else exists. */
const session = {
  query: async (sql: string) => ({
    rows: sql.includes("c.relname = E'profiles'")
      ? [
          {
            columns: ["id uuid", "email text"].map((item) => {
              const [name, type] = item.split(" ");
              return {
                dimensions: 0,
                enumType: null,
                extensionType: null,
                name,
                notNull: true,
                type,
              };
            }),
            keys: [{ columns: ["id"], primary: true, referenceable: true }],
            kind: "r",
          },
        ]
      : [],
  }),
} as unknown as PostgresSession;

const mismatches = Effect.runPromise(externalMismatches(session, externals));

const report = async (
  direction: "down" | "up",
  migrations: readonly ExternalReliance[],
): Promise<readonly string[]> =>
  formatExternalsReport(direction, externals, await mismatches, migrations).split("\n");

const header =
  "External objects are not compatible with the migrations to apply; nothing was applied:";
const windows =
  "Migrations relying on each external (change one before the first or after the last):";
const unrelied = "declared in the lock; no migration to apply relies on it";
const type = "table auth.profiles column email is text, declared character varying(255)";
const key = "table auth.profiles has no unique key on (email)";

test("mismatches carry their external and part, in report order", async () => {
  assert.deepEqual(
    (await mismatches).map(({ external, part }) => [external.label, part]),
    [
      ["table auth.audit", { kind: "object" }],
      ["table auth.profiles", { column: "email", kind: "column" }],
      ["table auth.profiles", { columns: ["email"], kind: "key", primary: false }],
      ["function auth.uid()", { kind: "object" }],
    ],
  );
});

test("each mismatch names the migrations relying on its part, then the windows", async () => {
  assert.deepEqual(
    await report("up", [
      { externals: profiles(["email"]), id: 4 },
      { externals: { functions: externals.functions! }, id: 5 },
      { externals: profiles(["email"], ["Unique"]), id: 6 },
      { externals: profiles(["id"], ["PrimaryKey"]), id: 7 },
      { externals: {}, id: 8 },
    ]),
    [
      header,
      `  table auth.audit is missing: ${unrelied}`,
      `  ${type}: needed by migrations 4, 6`,
      `  ${key}: needed by migration 6`,
      "  function auth.uid() is missing: needed by migration 5",
      windows,
      "  table auth.profiles: 4–7",
      "  function auth.uid(): 5",
    ],
  );
});

test("a whole-object mismatch goes to any use; a source without externals relies on all", async () => {
  const view = { tables: [{ ...table("audit"), columns: [], constraints: [] }] };
  assert.deepEqual(await report("up", [{ externals: view, id: 1 }, { id: 2 }]), [
    header,
    "  table auth.audit is missing: needed by migrations 1, 2",
    `  ${type}: needed by migration 2`,
    `  ${key}: needed by migration 2`,
    "  function auth.uid() is missing: needed by migration 2",
    windows,
    "  table auth.audit: 1–2",
    "  table auth.profiles: 2",
    "  function auth.uid(): 2",
  ]);
});

test("with nothing pending, the report lists no migration and no window", async () => {
  assert.deepEqual(await report("up", []), [
    header,
    ...(await mismatches).map(({ message }) => `  ${message}: ${unrelied}`),
  ]);
});

test("a rollback report names the down script", async () => {
  const down = profiles(["email"]);
  const found = await Effect.runPromise(externalMismatches(session, down));
  assert.equal(
    formatExternalsReport("down", down, found, [{ externals: down, id: 7 }]),
    [
      "External objects are not compatible with the rollback of migration 7; nothing was rolled back:",
      `  ${type}: needed by the down script of migration 7`,
      windows,
      "  table auth.profiles: 7",
    ].join("\n"),
  );
});

test("missing roles, databases and tablespaces are reported by name, with the migrations relying on each", async () => {
  const cluster = {
    databases: [{ name: "analytics" }],
    roles: [{ name: "app_owner" }, { name: "reader" }],
    tablespaces: [{ name: "fast" }],
  };
  const catalogs: string[] = [];
  const empty = { query: async (sql: string) => (catalogs.push(sql), { rows: [] }) };
  const found = await Effect.runPromise(
    externalMismatches(empty as unknown as PostgresSession, cluster),
  );
  assert.ok(catalogs.some((sql) => sql.includes("FROM pg_roles WHERE rolname = E'reader'")));
  assert.ok(catalogs.some((sql) => sql.includes("FROM pg_database WHERE datname = E'analytics'")));
  assert.ok(catalogs.some((sql) => sql.includes("FROM pg_tablespace WHERE spcname = E'fast'")));
  assert.equal(
    formatExternalsReport("up", cluster, found, [
      { externals: { roles: [{ name: "app_owner" }] }, id: 1 },
      { externals: { tablespaces: [{ name: "fast" }] }, id: 2 },
      { externals: { roles: [{ name: "app_owner" }] }, id: 3 },
    ]),
    [
      header,
      "  role app_owner is missing: needed by migrations 1, 3",
      `  role reader is missing: ${unrelied}`,
      `  database analytics is missing: ${unrelied}`,
      "  tablespace fast is missing: needed by migration 2",
      windows,
      "  role app_owner: 1–3",
      "  tablespace fast: 2",
    ].join("\n"),
  );
});
