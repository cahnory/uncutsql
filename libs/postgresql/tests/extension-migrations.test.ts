// ADR 0026 Decision 5: planning and lowering of extension changes. Nothing runs on a server here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import { extensionMoveDiagnostics, extensionOperations } from "../src/migration/lower.ts";
import { extensionByName } from "../src/model/extensions/catalog.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const scriptOf = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(script(migration, before, after));

/** The statements of the up migration, without the envelope and warnings. */
const statements = (
  beforeSql: string,
  afterSql: string,
  resolutions?: Resolutions,
): readonly string[] => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return body(scriptOf(upMigration(before, after, resolutions), before, after));
};

const body = (text: string): readonly string[] =>
  text.split("\n").filter((line) => /^(CREATE|DROP|ALTER) /.test(line));

/** The statements of the down migration, or the reason there is none. */
const down = (beforeSql: string, afterSql: string): readonly string[] | string => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const migration = downMigration(upMigration(before, after));
  return typeof migration === "string" ? migration : body(scriptOf(migration, after, before));
};

test("an added extension is created in an explicit schema, with its pinned version", () => {
  assert.deepEqual(statements("", "CREATE EXTENSION IF NOT EXISTS citext"), [
    "CREATE EXTENSION citext SCHEMA public;",
  ]);
  assert.deepEqual(statements("", `CREATE EXTENSION "uuid-ossp" WITH VERSION '1.1'`), [
    `CREATE EXTENSION "uuid-ossp" SCHEMA public VERSION '1.1';`,
  ]);
});

test("a removed extension is dropped without a decision, and recreated unpinned", () => {
  assert.deepEqual(statements(`CREATE EXTENSION "uuid-ossp"`, "", {}), [
    `DROP EXTENSION "uuid-ossp";`,
  ]);
  assert.deepEqual(down("CREATE EXTENSION citext", ""), ["CREATE EXTENSION citext SCHEMA public;"]);
  assert.deepEqual(down("CREATE EXTENSION citext VERSION '1.6'", ""), [
    "CREATE EXTENSION citext SCHEMA public VERSION '1.6';",
  ]);
  assert.deepEqual(down("", "CREATE EXTENSION citext"), ["DROP EXTENSION citext;"]);
});

test("a version change or a new pin updates, and has no down migration", () => {
  const cases = [
    ["VERSION '1.6'", "VERSION '1.8'", "from 1.8 to 1.6"],
    ["", "VERSION '1.8'", "from 1.8 to an unpinned version"],
  ] as const;
  for (const [old, next, reason] of cases) {
    const before = `CREATE EXTENSION citext ${old}`;
    const after = `CREATE EXTENSION citext ${next}`;
    assert.deepEqual(statements(before, after), ["ALTER EXTENSION citext UPDATE TO '1.8';"]);
    assert.equal(down(before, after), `extension citext cannot be downgraded ${reason}`);
  }
  assert.deepEqual(
    statements("CREATE EXTENSION citext VERSION '1.6'", "CREATE EXTENSION citext"),
    [],
  );
});

test("moving a relocatable extension is one ALTER EXTENSION … SET SCHEMA", () => {
  const moved = "CREATE SCHEMA extensions; CREATE EXTENSION citext SCHEMA extensions";
  assert.deepEqual(statements("CREATE SCHEMA extensions; CREATE EXTENSION citext", moved), [
    "ALTER EXTENSION citext SET SCHEMA extensions;",
  ]);
  assert.deepEqual(down("CREATE SCHEMA extensions; CREATE EXTENSION citext", moved), [
    "ALTER EXTENSION citext SET SCHEMA public;",
  ]);
});

test("moving an extension the catalog marks not relocatable is refused, naming the property", () => {
  const before = modelOf("CREATE EXTENSION citext");
  const after = modelOf("CREATE SCHEMA extensions; CREATE EXTENSION citext SCHEMA extensions");
  const procedure = upMigration(before, after).procedures.find(
    (item) => item._tag === "MoveExtension",
  )!;
  const fixed = { ...extensionByName("citext")!, relocatable: false };
  assert.deepEqual(
    extensionMoveDiagnostics(procedure as never, () => fixed).map(({ code, message }) => [
      code,
      message,
    ]),
    [
      [
        "UnsupportedExtensionChange",
        "Extension citext moves from schema public to extensions: the extension is not relocatable, so PostgreSQL refuses ALTER EXTENSION … SET SCHEMA",
      ],
    ],
  );
});

test("the members of a moved extension and its catalog types follow without statements", () => {
  const before =
    "CREATE SCHEMA x; CREATE EXTENSION citext; CREATE TABLE t (a citext); CREATE SEQUENCE s; ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD SEQUENCE s;";
  const after =
    "CREATE SCHEMA x; CREATE EXTENSION citext SCHEMA x; CREATE TABLE x.t (a x.citext); CREATE SEQUENCE x.s; ALTER EXTENSION citext ADD TABLE x.t; ALTER EXTENSION citext ADD SEQUENCE x.s;";
  assert.deepEqual(statements(before, after), ["ALTER EXTENSION citext SET SCHEMA x;"]);
});

test("membership is written by ALTER EXTENSION, and never rebuilds the object", () => {
  const ext =
    "CREATE EXTENSION citext; CREATE TABLE t (id integer); CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1';";
  const added = `${ext} ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD FUNCTION f();`;
  assert.deepEqual(statements(ext, added), [
    "ALTER EXTENSION citext ADD TABLE public.t;",
    "ALTER EXTENSION citext ADD FUNCTION public.f();",
  ]);
  assert.deepEqual(down(ext, added), [
    "ALTER EXTENSION citext DROP TABLE public.t;",
    "ALTER EXTENSION citext DROP FUNCTION public.f();",
  ]);
  assert.deepEqual(statements(added, ext), [
    "ALTER EXTENSION citext DROP TABLE public.t;",
    "ALTER EXTENSION citext DROP FUNCTION public.f();",
  ]);
});

test("a member of a removed extension is written as DROP EXTENSION alone, a freed one is released first", () => {
  const ext =
    "CREATE EXTENSION citext; CREATE TABLE t (id integer); CREATE TABLE u (id integer); ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD TABLE u;";
  assert.deepEqual(statements(ext, "CREATE TABLE u (id integer);"), [
    "ALTER EXTENSION citext DROP TABLE public.u;",
    "DROP EXTENSION citext;",
  ]);
});

const withCitext = `CREATE SCHEMA app; CREATE EXTENSION citext SCHEMA app;
  CREATE TABLE app.t (a app.citext)`;

test("extensions are created after their schema and before what uses them", () => {
  assert.deepEqual(
    statements("", withCitext).map((line) => line.split(" ", 3).join(" ")),
    ["CREATE SCHEMA app;", "CREATE EXTENSION citext", "CREATE TABLE app.t"],
  );
});

test("extensions are dropped after other drops and before their schema", () => {
  assert.deepEqual(statements(withCitext, "", { "app.t": { action: "drop" } }), [
    "DROP TABLE app.t;",
    "DROP EXTENSION citext;",
    "DROP SCHEMA app;",
  ]);
});

test("an update runs before new objects, and a drop after new ones", () => {
  const lines = statements(
    "CREATE EXTENSION citext VERSION '1.6'; CREATE EXTENSION hstore",
    "CREATE EXTENSION citext VERSION '1.8'; CREATE TABLE t (a citext)",
  );
  assert.deepEqual(
    lines.map((line) => line.split(" ", 2).join(" ")),
    ["ALTER EXTENSION", "CREATE TABLE", "DROP EXTENSION"],
  );
});

test("extensions are created by requirements then name, and dropped in reverse", () => {
  const model = modelOf(
    "CREATE EXTENSION pg_trgm; CREATE EXTENSION hstore; CREATE EXTENSION citext",
  );
  const empty = modelOf("");
  // No catalog entry requires another: citext is given a requirement on pg_trgm.
  const lookup = (name: string) => {
    const entry = extensionByName(name);
    return name === "citext" ? { ...entry!, requires: ["pg_trgm"] } : entry;
  };
  const names = (before: DatabaseSchema, after: DatabaseSchema) => {
    const { drop, ensure } = extensionOperations(upMigration(before, after).procedures, lookup);
    return [...ensure, ...drop].map((operation) =>
      operation._tag === "CreateExtension"
        ? operation.definition.name
        : operation._tag === "DropExtension"
          ? operation.name
          : operation._tag,
    );
  };
  assert.deepEqual(names(empty, model), ["pg_trgm", "citext", "hstore"]);
  assert.deepEqual(names(model, empty), ["hstore", "citext", "pg_trgm"]);
  assert.deepEqual(statements("", "CREATE EXTENSION pg_trgm; CREATE EXTENSION citext"), [
    "CREATE EXTENSION citext SCHEMA public;",
    "CREATE EXTENSION pg_trgm SCHEMA public;",
  ]);
});

test("external extensions are never created, updated or dropped", () => {
  const external = "DECLARE EXTERNAL EXTENSION citext SCHEMA x";
  assert.deepEqual(statements("", external), []);
  assert.deepEqual(statements(external, ""), []);
  assert.deepEqual(statements(external, `${external} VERSION '1.8'`), []);
  assert.deepEqual(statements(external, "DECLARE EXTERNAL EXTENSION citext SCHEMA y"), []);
  assert.deepEqual(
    statements("", `${external}; CREATE TABLE t (a x.citext)`).map((line) => line.split(" ", 2)[1]),
    ["TABLE"],
  );
});

test("a pinned plpgsql is created without SCHEMA, as PostgreSQL requires pg_catalog", () => {
  assert.deepEqual(
    statements(
      "DROP EXTENSION plpgsql",
      "DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql VERSION '1.0'",
    ),
    ["CREATE EXTENSION plpgsql VERSION '1.0';"],
  );
  assert.deepEqual(
    down(
      "DROP EXTENSION plpgsql",
      "DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql VERSION '1.0'",
    ),
    ["DROP EXTENSION plpgsql;"],
  );
});
