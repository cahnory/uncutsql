// The default privileges of a migration (ADR 0074 Decision 6.4, planner decision G7): the changed
// entries and the access lists of new objects. The fixtures
// `migrations-driver-pending/default-privileges-*` run natively, up and down.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { downMigration, modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const roles = "DECLARE EXTERNAL ROLE r; DECLARE EXTERNAL ROLE o;";

/** The statements of the up migration between two documents, without `BEGIN` and `COMMIT`. */
const up = (before: string, after: string, resolutions?: Resolutions): readonly string[] => {
  const from = modelOf(`${roles} ${before}`);
  const to = modelOf(`${roles} ${after}`);
  return Effect.runSync(script(upMigration(from, to, resolutions), from, to))
    .split("\n")
    .filter(
      (line) =>
        (line.endsWith(";") || line.startsWith("CREATE ")) &&
        line !== "BEGIN;" &&
        line !== "COMMIT;",
    );
};

const privileges = (before: string, after: string, resolutions?: Resolutions) =>
  up(before, after, resolutions).filter((line) => /^(ALTER DEFAULT|GRANT|REVOKE) /.test(line));

const entry = (action: string, clauses = "") => `ALTER DEFAULT PRIVILEGES ${clauses}${action};`;
const select = entry("GRANT SELECT ON TABLES TO r");
const table = "CREATE TABLE t (a integer);";

test("an entry is added, changed and removed", () => {
  assert.deepEqual(up("", select), ["ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r;"]);
  assert.deepEqual(up(select, entry("GRANT INSERT ON TABLES TO r")), [
    "ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM r;",
    "ALTER DEFAULT PRIVILEGES GRANT INSERT ON TABLES TO r;",
  ]);
  assert.deepEqual(up(select, ""), ["ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM r;"]);
  assert.deepEqual(up(select, select), []);
});

test("FOR ROLE is written for a named role only", () => {
  assert.deepEqual(up("", entry("GRANT SELECT ON TABLES TO r", "FOR ROLE o ")), [
    "ALTER DEFAULT PRIVILEGES FOR ROLE o GRANT SELECT ON TABLES TO r;",
  ]);
  assert.deepEqual(up("", entry("GRANT SELECT ON TABLES TO r", "FOR ROLE CURRENT_USER ")), [
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r;",
  ]);
});

test("entries precede CREATE SCHEMA, those of a schema follow it, and both precede creations", () => {
  const written = up(
    "",
    `CREATE SCHEMA app; ${entry("GRANT SELECT ON TABLES TO r", "IN SCHEMA app ")}
     ${entry("GRANT USAGE ON SCHEMAS TO r")} CREATE TABLE app.t (a integer);`,
  );
  const at = (start: string) => written.findIndex((line) => line.startsWith(start));
  assert.ok(at("ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS") < at("CREATE SCHEMA"));
  assert.ok(at("CREATE SCHEMA") < at("ALTER DEFAULT PRIVILEGES IN SCHEMA app"));
  assert.ok(at("ALTER DEFAULT PRIVILEGES IN SCHEMA app") < at("CREATE TABLE"));
});

test("the entry of a dropped schema goes with it", () => {
  const before = `CREATE SCHEMA app; ${entry("GRANT SELECT ON TABLES TO r", "IN SCHEMA app ")}`;
  assert.deepEqual(up(before, ""), ["DROP SCHEMA app;"]);
});

test("the entry of a renamed schema follows it", () => {
  const schema = (name: string) =>
    `CREATE SCHEMA ${name}; ${entry("GRANT SELECT ON TABLES TO r", `IN SCHEMA ${name} `)}
     CREATE VIEW ${name}.v AS SELECT 1 AS a;`;
  assert.deepEqual(up(schema("a"), schema("b")), ["ALTER SCHEMA a RENAME TO b;"]);
});

test("a new table needs no GRANT when the entry gives it, and a REVOKE when it declares less", () => {
  assert.deepEqual(privileges("", `${select} ${table}`), [
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r;",
  ]);
  // The table is declared before the entry: its list is PostgreSQL's default.
  assert.deepEqual(privileges("", `${table} ${select}`), [
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r;",
    "REVOKE SELECT ON TABLE public.t FROM r;",
  ]);
  assert.deepEqual(privileges(select, `${select} ${table} REVOKE SELECT ON t FROM r;`), [
    "REVOKE SELECT ON TABLE public.t FROM r;",
  ]);
  // A kept object is not affected.
  assert.deepEqual(privileges(table, `${table} ${select}`), [
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r;",
  ]);
});

test("a new object of every kind that declares the default is revoked from the entry", () => {
  const entries = [
    "GRANT SELECT ON TABLES TO r",
    "GRANT USAGE ON SEQUENCES TO r",
    "GRANT EXECUTE ON FUNCTIONS TO r",
    "GRANT USAGE ON TYPES TO r",
    "GRANT USAGE ON SCHEMAS TO r",
  ]
    .map((action) => entry(action))
    .join(" ");
  const objects = `CREATE SCHEMA app; CREATE TABLE app.t (a integer GENERATED ALWAYS AS IDENTITY, b serial);
    CREATE VIEW app.v AS SELECT 1 AS a; CREATE SEQUENCE app.s; CREATE TYPE app.e AS ENUM ('a');
    CREATE TYPE app.c AS (a integer); CREATE DOMAIN app.d AS integer;
    CREATE FUNCTION app.f() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;`;
  assert.deepEqual(
    privileges("", `${objects} ${entries}`)
      .filter((line) => line.startsWith("REVOKE"))
      .toSorted(),
    [
      "REVOKE EXECUTE ON FUNCTION app.f() FROM r;",
      "REVOKE SELECT ON TABLE app.t FROM r;",
      "REVOKE SELECT ON TABLE app.v FROM r;",
      "REVOKE USAGE ON DOMAIN app.d FROM r;",
      "REVOKE USAGE ON SCHEMA app FROM r;",
      "REVOKE USAGE ON SEQUENCE app.s FROM r;",
      "REVOKE USAGE ON SEQUENCE app.t_a_seq FROM r;",
      "REVOKE USAGE ON SEQUENCE app.t_b_seq FROM r;",
      "REVOKE USAGE ON TYPE app.c FROM r;",
      "REVOKE USAGE ON TYPE app.e FROM r;",
    ],
  );
  // Declared after the entries, they need nothing.
  assert.deepEqual(
    privileges("", `${entries} ${objects}`).filter((line) => !line.startsWith("ALTER DEFAULT")),
    [],
  );
});

test("a new object with a named owner takes the entry, moved to the owner", () => {
  const owned = "ALTER TABLE t OWNER TO o;";
  assert.deepEqual(privileges(select, `${select} ${table} ${owned}`), []);
  assert.deepEqual(privileges(select, `${table} ${owned} ${select}`), [
    "REVOKE SELECT ON TABLE public.t FROM r;",
  ]);
});

test("a recreated function, enum and view start from the entries again", () => {
  const entries = ["EXECUTE ON FUNCTIONS", "USAGE ON TYPES", "SELECT ON TABLES"]
    .map((action) => entry(`GRANT ${action} TO r`))
    .join(" ");
  const objects = (type: string, values: string) =>
    `CREATE TYPE e AS ENUM (${values}); CREATE VIEW v AS SELECT 1::${type} AS a;
     CREATE FUNCTION f() RETURNS ${type} LANGUAGE sql AS $$ SELECT 1 $$;`;
  const before = `${entries} ${objects("integer", "'a', 'b'")}`;
  const after = `${entries} ${objects("bigint", "'a'")}`;
  const resolutions: Resolutions = { "public.e.b": { action: "migrate" } as never };
  // The lists the entries give are the declared ones.
  assert.deepEqual(privileges(before, after, resolutions), []);
  // Without the entries in the after documents' objects, the recreations are revoked.
  const later = `${objects("bigint", "'a'")} ${entries}`;
  assert.deepEqual(privileges(before, later, resolutions).toSorted(), [
    "REVOKE EXECUTE ON FUNCTION public.f() FROM r;",
    "REVOKE SELECT ON TABLE public.v FROM r;",
    "REVOKE USAGE ON TYPE public.e FROM r;",
  ]);
});

test("objects replaced in place keep their lists", () => {
  const objects = (value: number) =>
    `CREATE VIEW v AS SELECT ${value} AS a;
     CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS $$ SELECT ${value} $$;`;
  assert.deepEqual(privileges(`${objects(1)} ${select}`, `${objects(2)} ${select}`), []);
});

const usage = (clauses = "") => entry("GRANT USAGE ON SEQUENCES TO r", clauses);
const ownedByO = "ALTER TABLE t OWNER TO o;";
const identity = "CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS IDENTITY);";
/** The two ways a kept table gains an identity: a new column, and an existing one. */
const gains = ["CREATE TABLE t (a integer);", "CREATE TABLE t (a integer, b integer NOT NULL);"];

test("the identity of a kept table takes the entries of the table's owner", () => {
  for (const before of gains) {
    // The schema file creates the table as the migration role, so it declares the entry of that
    // role, which the owner `o` does not have.
    assert.deepEqual(
      privileges(`${usage()} ${before} ${ownedByO}`, `${usage()} ${identity} ${ownedByO}`),
      ["GRANT USAGE ON SEQUENCE public.t_b_seq TO r;"],
    );
    const entries = usage("FOR ROLE o ");
    assert.deepEqual(
      privileges(`${entries} ${before} ${ownedByO}`, `${entries} ${identity} ${ownedByO}`),
      ["REVOKE USAGE ON SEQUENCE public.t_b_seq FROM r;"],
    );
  }
});

test("an identity added with an owner change takes the entries of the before owner", () => {
  const entries = usage("FOR ROLE o ");
  for (const before of gains) {
    assert.deepEqual(privileges(`${entries} ${before} ${ownedByO}`, `${entries} ${identity}`), [
      "REVOKE USAGE ON SEQUENCE public.t_b_seq FROM r;",
    ]);
  }
});

test("the identity the tail creates again gets its statements after it exists", () => {
  const table = (columns: string) =>
    `CREATE TABLE t (${columns}, c integer GENERATED ALWAYS AS IDENTITY);`;
  const before = table("a integer, b integer");
  const after = table("a integer");
  for (const [owned, entries, downOwned] of [
    ["", usage(), ""],
    [ownedByO, usage("FOR ROLE o "), ownedByO],
    // The down migration gives the table back to `o` before the tail adds the identity.
    [ownedByO, usage("FOR ROLE o "), ""],
  ] as const) {
    const from = modelOf(`${roles} ${before} ${owned} ${entries}`);
    const to = modelOf(`${roles} ${after} ${downOwned} ${entries}`);
    const down = downMigration(upMigration(from, to, { "public.t.b": { action: "migrate" } }));
    if (typeof down === "string") {
      throw new Error(down);
    }
    const written = Effect.runSync(script(down, to, from)).split("\n");
    const at = (pattern: RegExp) => written.findIndex((line) => pattern.test(line));
    const revoke = at(/^REVOKE USAGE ON SEQUENCE public\.t_c_seq FROM r;$/);
    assert.ok(revoke > at(/ADD GENERATED/), written.join("\n"));
    assert.ok(revoke < at(/DROP COLUMN/), written.join("\n"));
  }
});
