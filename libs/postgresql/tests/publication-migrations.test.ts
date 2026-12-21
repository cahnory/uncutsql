// `generate` for publications (ADR 0073 Decision 2.5, PGC-08-6): a publication after its tables
// and the columns it lists, dropped before them; members, parameters and owner changed in place; a
// switch to or from `FOR ALL TABLES` is a drop and a create; a table that goes takes its membership
// and is written again. The native runs are the `publications-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { tableKey } from "@uncutsql/core";

import { publicationOperations } from "../src/migration/publications.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const generated = (before: string, after: string): string[] => {
  const up = upMigration(modelOf(before), modelOf(after));
  assert.ok(typeof up !== "string");
  return Effect.runSync(script(up, modelOf(before), modelOf(after)))
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line) && !line.startsWith("--"));
};

const publications = (lines: readonly string[]) => lines.filter((line) => /PUBLICATION/.test(line));

const tables = `CREATE TABLE t (id integer PRIMARY KEY, name text, active boolean);
  CREATE TABLE w (id integer PRIMARY KEY);`;

test("a publication follows its tables and the columns it lists", () => {
  const lines = generated(
    "",
    `${tables} CREATE PUBLICATION p FOR TABLE t (id, name) WHERE (active), w;`,
  );
  const create = lines.findIndex((line) => line.startsWith("CREATE PUBLICATION"));
  assert.equal(
    lines[create],
    "CREATE PUBLICATION p FOR TABLE public.t (id, name) WHERE (active), public.w;",
  );
  for (const table of ["t", "w"]) {
    assert.ok(lines.findIndex((line) => line.startsWith(`CREATE TABLE public.${table}`)) < create);
  }
});

test("a publication is dropped before its tables, without IF EXISTS or CASCADE", () => {
  const lines = generated(`${tables} CREATE PUBLICATION p FOR TABLE t;`, "");
  assert.deepEqual(publications(lines), ["DROP PUBLICATION p;"]);
  assert.ok(
    lines.findIndex((line) => line === "DROP PUBLICATION p;") <
      lines.findIndex((line) => line.startsWith("DROP TABLE")),
  );
  assert.ok(lines.every((line) => !/IF EXISTS|CASCADE/.test(line)));
});

test("members, schemas, parameters and owner change in place", () => {
  const before = `${tables} CREATE SCHEMA app; CREATE TABLE app.u (id integer PRIMARY KEY);
    CREATE PUBLICATION p FOR TABLE w, TABLES IN SCHEMA app;`;
  const after = `${tables} CREATE SCHEMA app; CREATE TABLE app.u (id integer PRIMARY KEY);
    CREATE PUBLICATION p FOR TABLE t WHERE (id > 1), TABLES IN SCHEMA public
      WITH (publish = 'insert, update', publish_via_partition_root = true);
    ALTER PUBLICATION p OWNER TO pg_read_all_data;`;
  assert.deepEqual(publications(generated(before, after)), [
    "ALTER PUBLICATION p SET (publish = 'insert, update', publish_via_partition_root = true);",
    "ALTER PUBLICATION p DROP TABLE public.w, TABLES IN SCHEMA app;",
    "ALTER PUBLICATION p ADD TABLE public.t WHERE (id > 1), TABLES IN SCHEMA public;",
    "ALTER PUBLICATION p OWNER TO pg_read_all_data;",
  ]);
});

test("a parameter back to its default is set, and a removed owner is CURRENT_USER", () => {
  const before = `${tables} CREATE PUBLICATION p FOR TABLE t WITH (publish = 'insert');
    ALTER PUBLICATION p OWNER TO pg_read_all_data;`;
  const after = `${tables} CREATE PUBLICATION p FOR TABLE t;`;
  assert.deepEqual(publications(generated(before, after)), [
    "ALTER PUBLICATION p SET (publish = 'insert, update, delete, truncate');",
    "ALTER PUBLICATION p OWNER TO CURRENT_USER;",
  ]);
});

test("a switch to or from FOR ALL TABLES is a drop and a create", () => {
  const lines = generated(
    `${tables} CREATE PUBLICATION p FOR TABLE t; CREATE PUBLICATION q FOR ALL TABLES;`,
    `${tables} CREATE PUBLICATION p FOR ALL TABLES; CREATE PUBLICATION q FOR TABLE t;`,
  );
  assert.deepEqual(publications(lines), [
    "DROP PUBLICATION p;",
    "DROP PUBLICATION q;",
    "CREATE PUBLICATION p FOR ALL TABLES;",
    "CREATE PUBLICATION q FOR TABLE public.t;",
  ]);
});

test("a rename is a drop and a create, with the comment written again", () => {
  assert.deepEqual(
    publications(
      generated(
        `${tables} CREATE PUBLICATION p FOR TABLE t; COMMENT ON PUBLICATION p IS 'c';`,
        `${tables} CREATE PUBLICATION r FOR TABLE t; COMMENT ON PUBLICATION r IS 'c';`,
      ),
    ),
    [
      "DROP PUBLICATION p;",
      "CREATE PUBLICATION r FOR TABLE public.t;",
      "COMMENT ON PUBLICATION r IS 'c';",
    ],
  );
});

test("a listed column that is dropped leaves the publication first and is listed again", () => {
  const lines = generated(
    "CREATE TABLE t (id integer PRIMARY KEY, a text, b text); CREATE PUBLICATION p FOR TABLE t (id, a);",
    "CREATE TABLE t (id integer PRIMARY KEY, b text, c text); CREATE PUBLICATION p FOR TABLE t (id, c);",
  );
  assert.deepEqual(publications(lines), [
    "ALTER PUBLICATION p DROP TABLE public.t;",
    "ALTER PUBLICATION p ADD TABLE public.t (id, c);",
  ]);
  assert.ok(
    lines.findIndex((line) => line.startsWith("ALTER PUBLICATION p DROP")) <
      lines.findIndex((line) => line.includes("DROP COLUMN a")),
  );
});

test("a dropped table takes its membership; a table created again is written again", () => {
  const before = modelOf(`${tables} CREATE PUBLICATION p FOR TABLE t, w;`);
  const after = modelOf(`${tables} CREATE PUBLICATION p FOR TABLE t, w;`);
  const operations = publicationOperations({
    after: after.publications ?? [],
    afterMembers: [],
    afterTables: after.tables,
    before: before.publications ?? [],
    beforeMembers: [],
    beforeTables: before.tables,
    columnRenames: new Map(),
    columnsRemoved: new Map(),
    droppedTables: new Set([tableKey({ name: "t", schema: "public" })]),
    rewrittenColumns: new Map(),
    tableRenames: new Map(),
  });
  // Nothing is dropped from the publication: the engine removed `t` with its table.
  assert.deepEqual(operations.detaches, []);
  assert.deepEqual(operations.drops, []);
  assert.deepEqual(
    operations.writes.map((operation) =>
      operation._tag === "AlterPublication" &&
      operation.statement._tag === "AlterPublicationObjects"
        ? [
            operation.statement.action,
            operation.statement.objects.map((object) =>
              object._tag === "PublicationTable" ? object.table : object.schema,
            ),
          ]
        : operation._tag,
    ),
    [["ADD", ["t"]]],
  );
});

test("a publication that does not change writes nothing", () => {
  assert.deepEqual(
    publications(
      generated(
        "CREATE TABLE t (id integer PRIMARY KEY, a boolean); CREATE PUBLICATION p FOR TABLE t (id, a) WHERE (a);",
        "CREATE TABLE t (id integer PRIMARY KEY, a boolean); CREATE PUBLICATION p FOR TABLE t (id, a) WHERE (a);",
      ),
    ),
    [],
  );
});

test("a model without publications writes none", () => {
  assert.deepEqual(
    publications(generated("CREATE TABLE t (a integer);", "CREATE TABLE t (a integer, b text);")),
    [],
  );
});
