// The `GRANT` and `REVOKE` statements of a migration (ADR 0074 Decision 5.6, planner decision F11),
// phase 12e. The fixtures `migrations-driver-pending/privileges-*` run natively, up and down.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema } from "../src/database.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const roles = "DECLARE EXTERNAL ROLE r; DECLARE EXTERNAL ROLE s; DECLARE EXTERNAL ROLE o;";

/** The statements of the up migration between two documents, without `BEGIN` and `COMMIT`. */
const up = (before: string, after: string, resolutions?: Resolutions): readonly string[] => {
  const from = modelOf(`${roles} ${before}`);
  const to = modelOf(`${roles} ${after}`);
  return statements(from, to, resolutions);
};

const statements = (
  from: DatabaseSchema,
  to: DatabaseSchema,
  resolutions?: Resolutions,
): readonly string[] =>
  Effect.runSync(script(upMigration(from, to, resolutions), from, to))
    .split("\n")
    .filter((line) => line.endsWith(";") && line !== "BEGIN;" && line !== "COMMIT;");

/** The privilege statements of the up migration. */
const grants = (before: string, after: string, resolutions?: Resolutions) =>
  up(before, after, resolutions).filter((line) => /^(GRANT|REVOKE) /.test(line));

const fn = (result = "integer") =>
  `CREATE FUNCTION f() RETURNS ${result} LANGUAGE sql AS $$ SELECT 1 $$;`;
const table = "CREATE TABLE t (a integer, b integer);";

test("a kept object gets the difference, one statement per grantee, revokes first", () => {
  assert.deepEqual(
    grants(
      `${table} GRANT SELECT, INSERT ON t TO r; GRANT UPDATE ON t TO s WITH GRANT OPTION;`,
      `${table} GRANT SELECT, DELETE ON t TO r; GRANT UPDATE ON t TO s;`,
    ),
    [
      "REVOKE INSERT ON TABLE public.t FROM r;",
      "REVOKE GRANT OPTION FOR UPDATE ON TABLE public.t FROM s;",
      "GRANT DELETE ON TABLE public.t TO r;",
    ],
  );
  assert.deepEqual(
    grants(`${table} GRANT SELECT ON t TO r;`, `${table} GRANT SELECT ON t TO r;`),
    [],
  );
});

test("a created object gets its grants after its creation and comment", () => {
  const written = up(
    "",
    `${table} COMMENT ON TABLE t IS 'x'; GRANT SELECT ON t TO r; GRANT SELECT (a) ON t TO s;`,
  );
  assert.deepEqual(written.slice(-2), [
    "GRANT SELECT ON TABLE public.t TO r;",
    "GRANT SELECT (a) ON TABLE public.t TO s;",
  ]);
  assert.match(written.join("\n"), /COMMENT ON TABLE[\s\S]*GRANT/);
});

test("phase 12e follows the security labels and precedes DROP SCHEMA", () => {
  const written = up(
    "CREATE SCHEMA gone;",
    `${table} GRANT SELECT ON t TO r; SECURITY LABEL FOR p ON TABLE t IS 'x';`,
  );
  const at = (start: string) => written.findIndex((line) => line.startsWith(start));
  assert.ok(at("SECURITY LABEL") < at("GRANT"));
  assert.ok(at("GRANT") < at("DROP SCHEMA"));
});

test("a recreated function is revoked from PUBLIC again, after its owner", () => {
  const list = "REVOKE EXECUTE ON FUNCTION f() FROM PUBLIC; ALTER FUNCTION f() OWNER TO o;";
  const written = up(`${fn()} ${list}`, `${fn("bigint")} ${list}`);
  assert.deepEqual(written.slice(-2), [
    "ALTER FUNCTION public.f() OWNER TO o;",
    "REVOKE EXECUTE ON FUNCTION public.f() FROM PUBLIC;",
  ]);
});

test("a rebuilt view and a rebuilt materialized view get their owner and grants again", () => {
  for (const [kind, word] of [
    ["VIEW", "VIEW"],
    ["MATERIALIZED VIEW", "MATERIALIZED VIEW"],
  ] as const) {
    const view = (type: string) =>
      `CREATE ${kind} v AS SELECT 1::${type} AS a; ALTER ${word} v OWNER TO o; GRANT SELECT ON v TO r; GRANT SELECT (a) ON v TO s;`;
    const written = up(view("integer"), view("bigint"));
    assert.ok(written.includes(`ALTER ${word} public.v OWNER TO o;`), written.join("\n"));
    assert.deepEqual(
      written.filter((line) => line.startsWith("GRANT")),
      ["GRANT SELECT ON TABLE public.v TO r;", "GRANT SELECT (a) ON TABLE public.v TO s;"],
    );
  }
});

test("rebuilt enums and types, sequences and domains get their owner and grants again", () => {
  const enumType = (values: string) =>
    `CREATE TYPE e AS ENUM (${values}); ALTER TYPE e OWNER TO o; REVOKE USAGE ON TYPE e FROM PUBLIC;`;
  const rebuilt = up(enumType("'a', 'b'"), enumType("'a'"), {
    "public.e.b": { action: "migrate" } as never,
  });
  assert.ok(rebuilt.includes("ALTER TYPE public.e OWNER TO o;"), rebuilt.join("\n"));
  assert.ok(rebuilt.includes("REVOKE USAGE ON TYPE public.e FROM PUBLIC;"), rebuilt.join("\n"));
  const domain = (schema: string) =>
    `CREATE SCHEMA x; CREATE SCHEMA y; CREATE DOMAIN ${schema}.d AS integer; ALTER DOMAIN ${schema}.d OWNER TO o; GRANT USAGE ON DOMAIN ${schema}.d TO r;
     CREATE SEQUENCE ${schema}.q; ALTER SEQUENCE ${schema}.q OWNER TO o; GRANT USAGE ON SEQUENCE ${schema}.q TO r;`;
  const moved = up(domain("x"), domain("y"));
  for (const line of [
    "ALTER DOMAIN y.d OWNER TO o;",
    "GRANT USAGE ON DOMAIN y.d TO r;",
    "ALTER SEQUENCE y.q OWNER TO o;",
    "GRANT USAGE ON SEQUENCE y.q TO r;",
  ]) {
    assert.ok(moved.includes(line), moved.join("\n"));
  }
});

test("a recreated wrapper and server get their grants again", () => {
  const server = (type: string) =>
    `CREATE FOREIGN DATA WRAPPER w; CREATE SERVER x TYPE '${type}' FOREIGN DATA WRAPPER w;
     ALTER SERVER x OWNER TO o; GRANT USAGE ON FOREIGN SERVER x TO r; GRANT USAGE ON FOREIGN DATA WRAPPER w TO r;`;
  const written = up(server("a"), server("b"));
  assert.ok(written.includes("ALTER SERVER x OWNER TO o;"), written.join("\n"));
  assert.deepEqual(
    written.filter((line) => line.startsWith("GRANT")),
    ["GRANT USAGE ON FOREIGN SERVER x TO r;"],
  );
});

test("an identity sequence gets its grants when its column or its identity is added", () => {
  const identity = "CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS IDENTITY);";
  const grant = "GRANT SELECT ON SEQUENCE t_b_seq TO r;";
  for (const before of [
    "CREATE TABLE t (a integer);",
    "CREATE TABLE t (a integer, b integer NOT NULL);",
  ]) {
    assert.deepEqual(grants(before, `${identity} ${grant}`), [
      "GRANT SELECT ON SEQUENCE public.t_b_seq TO r;",
    ]);
  }
  assert.deepEqual(grants(`${identity} ${grant}`, `${identity} ${grant}`), []);
});

test("a column the tail re-creation adds again gets its grants", () => {
  const before = "CREATE TABLE t (a integer, b integer); GRANT SELECT (b) ON t TO r;";
  const after = "CREATE TABLE t (b integer); GRANT SELECT (b) ON t TO r;";
  const from = modelOf(`${roles} ${after}`);
  const to = modelOf(`${roles} ${before}`);
  const migration = upMigration(from, to);
  const down = downMigration(migration);
  if (typeof down === "string") {
    throw new Error(down);
  }
  const written = Effect.runSync(script(down, to, from));
  assert.doesNotMatch(written, /REVOKE/);
  const added = modelOf(
    `${roles} CREATE TABLE t (b integer, a integer); GRANT SELECT (a) ON t TO r;`,
  );
  const restored = modelOf(`${roles} CREATE TABLE t (b integer); `);
  const back = downMigration(upMigration(added, restored, { "public.t.a": { action: "drop" } }));
  if (typeof back !== "string") {
    assert.match(
      Effect.runSync(script(back, restored, added)),
      /^GRANT SELECT \(a\) ON TABLE public\.t TO r;$/m,
    );
  }
});

test("an owner change moves the list, and writes nothing when that gives the wanted list", () => {
  const owned = (owner: string, list: string) =>
    `${table} ALTER TABLE t OWNER TO ${owner}; ${list}`;
  assert.deepEqual(
    grants(owned("o", "GRANT SELECT ON t TO r;"), owned("s", "GRANT SELECT ON t TO r;")),
    [],
  );
  // The new owner holds only what the list gave it before: the default needs the rest.
  const revoked = "REVOKE ALL ON t FROM o; GRANT SELECT ON t TO s;";
  assert.deepEqual(grants(owned("o", revoked), owned("s", revoked)), [
    "GRANT INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLE public.t TO s;",
  ]);
  assert.deepEqual(grants(owned("o", "GRANT SELECT ON t TO s;"), owned("s", "")), []);
});

test("a revoke on a relation is followed by the column grants it takes away", () => {
  assert.deepEqual(
    grants(
      `${table} GRANT SELECT ON t TO r; GRANT SELECT (a) ON t TO r;`,
      `${table} GRANT SELECT (a) ON t TO r;`,
    ),
    ["REVOKE SELECT ON TABLE public.t FROM r;", "GRANT SELECT (a) ON TABLE public.t TO r;"],
  );
});

test("a dropped object writes nothing, and a rename keeps the list", () => {
  assert.deepEqual(grants(`${table} GRANT SELECT ON t TO r;`, ""), []);
  assert.deepEqual(
    grants(
      `${table} GRANT SELECT ON t TO r; GRANT SELECT (a) ON t TO s;`,
      "CREATE TABLE u (a integer, b integer); GRANT SELECT ON u TO r; GRANT SELECT (a) ON u TO s;",
      { "public.t": { action: "rename", target: "u" } },
    ),
    [],
  );
});

test("a list on a dropped view is not kept for the table or sequence that takes its name", () => {
  const view = "CREATE VIEW v AS SELECT 1 AS a;";
  const matview = "CREATE MATERIALIZED VIEW v AS SELECT 1 AS a;";
  const table = "CREATE TABLE v (a integer);";
  const sequence = "CREATE SEQUENCE v;";
  const grant = "GRANT SELECT ON v TO r;";
  assert.deepEqual(grants(`${view} ${grant}`, `${table} ${grant}`), [
    "GRANT SELECT ON TABLE public.v TO r;",
  ]);
  assert.deepEqual(grants(`${matview} ${grant}`, `${table} ${grant}`), [
    "GRANT SELECT ON TABLE public.v TO r;",
  ]);
  assert.deepEqual(grants(`${view} ${grant}`, `${sequence} ${grant}`), [
    "GRANT SELECT ON SEQUENCE public.v TO r;",
  ]);
  const columns = "GRANT SELECT (a) ON v TO s;";
  const written = grants(`${view} ${grant} ${columns}`, `${table} ${grant} ${columns}`);
  assert.deepEqual(written, [
    "GRANT SELECT ON TABLE public.v TO r;",
    "GRANT SELECT (a) ON TABLE public.v TO s;",
  ]);
  assert.deepEqual(grants(`${view} ${grant}`, table), []);
  // A table taking the name of a dropped view: the view's grant is written.
  assert.deepEqual(grants(`${table} ${grant}`, `${view} ${grant}`), [
    "GRANT SELECT ON TABLE public.v TO r;",
  ]);
});

test("the down of a view that became a table writes the view's grants", () => {
  // The up drops the view and creates the table; its down drops the table, which is allowed.
  const from = modelOf(`${roles} CREATE VIEW v AS SELECT 1 AS a; GRANT SELECT ON v TO r;`);
  const to = modelOf(`${roles} CREATE TABLE v (a integer); GRANT SELECT ON v TO r;`);
  const down = downMigration(upMigration(from, to));
  if (typeof down === "string") {
    throw new Error(down);
  }
  const written = Effect.runSync(script(down, to, from));
  assert.doesNotMatch(written, /REVOKE/);
  assert.match(written, /^GRANT SELECT ON TABLE public\.v TO r;$/m);
});

test("a built-in object returns to its default when its list is no longer written", () => {
  assert.deepEqual(grants("REVOKE USAGE ON SCHEMA public FROM PUBLIC;", ""), [
    "GRANT USAGE ON SCHEMA public TO PUBLIC;",
  ]);
});

test("an extension object starts from its initial list", () => {
  assert.deepEqual(
    grants("", "CREATE EXTENSION citext; REVOKE USAGE ON TYPE citext FROM PUBLIC;"),
    ["REVOKE USAGE ON TYPE public.citext FROM PUBLIC;"],
  );
  assert.deepEqual(
    grants("CREATE EXTENSION citext; REVOKE USAGE ON TYPE citext FROM PUBLIC;", ""),
    [],
  );
});

test("a list with a grantor other than the owner cannot be written", () => {
  const model = modelOf(`${roles} ${table}`);
  const target = { identity: model.tables[0]!.identity, kind: "table" } as const;
  const foreign: DatabaseSchema = {
    ...model,
    privileges: [
      { items: [{ grantable: false, grantee: "r", grantor: "s", privilege: "SELECT" }], target },
    ],
  };
  const result = Effect.runSync(Effect.result(script(upMigration(model, foreign), model, foreign)));
  assert.ok(result._tag === "Failure" && result.failure._tag === "EncodeError");
  assert.match(result.failure.message, /grantor/);
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(foreign)));
  assert.equal(written._tag, "Failure");
});

test("renames of identity sequences, enums in signatures and schemas keep the lists", () => {
  const identity = (name: string) =>
    `CREATE TABLE ${name} (b integer GENERATED ALWAYS AS IDENTITY); GRANT SELECT ON SEQUENCE ${name}_b_seq TO r;`;
  assert.deepEqual(
    grants(identity("t"), identity("u"), { "public.t": { action: "rename", target: "u" } }),
    [],
  );
  const enumArgument = (name: string) =>
    `CREATE TYPE ${name} AS ENUM (\x27a\x27); CREATE FUNCTION f(x ${name}) RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;
     REVOKE EXECUTE ON FUNCTION f(${name}) FROM PUBLIC;`;
  assert.deepEqual(
    grants(enumArgument("e"), enumArgument("g"), {
      "public.e": { action: "rename", target: "g" },
    }),
    [],
  );
  const schema = (name: string) =>
    `CREATE SCHEMA ${name}; CREATE SEQUENCE ${name}.q; GRANT USAGE ON SCHEMA ${name} TO r; GRANT USAGE ON SEQUENCE ${name}.q TO r;`;
  assert.deepEqual(grants(schema("x"), schema("y")), []);
});

test("a grant on an identity sequence the tail creates again follows its identity", () => {
  const table = (columns: string) =>
    `CREATE TABLE t (${columns}, c integer GENERATED ALWAYS AS IDENTITY);
     GRANT SELECT ON SEQUENCE t_c_seq TO r;`;
  const from = modelOf(`${roles} ${table("a integer, b integer")}`);
  const to = modelOf(`${roles} ${table("a integer")}`);
  const down = downMigration(upMigration(from, to, { "public.t.b": { action: "migrate" } }));
  if (typeof down === "string") {
    throw new Error(down);
  }
  const written = Effect.runSync(script(down, to, from)).split("\n");
  const at = (pattern: RegExp) => written.findIndex((line) => pattern.test(line));
  const grant = at(/^GRANT SELECT ON SEQUENCE public\.t_c_seq TO r;$/);
  assert.ok(grant > at(/ADD GENERATED/), written.join("\n"));
  assert.ok(grant < at(/DROP COLUMN/), written.join("\n"));
});
