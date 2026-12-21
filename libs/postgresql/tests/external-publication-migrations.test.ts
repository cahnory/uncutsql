// `generate` for members of external publications (ADR 0073 Decision 17.3, PGC-11-5): only
// `ALTER PUBLICATION … ADD | DROP TABLE` is written, never the publication itself; a member of a
// dropped table has no statement and one of a recreated table is added again. The native runs are
// the `publication-members-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { tableKey } from "@uncutsql/core";

import { publicationOperations } from "../src/migration/publications.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const declare = "DECLARE EXTERNAL PUBLICATION rt;";
const tables = `CREATE TABLE t (id integer PRIMARY KEY, a text, b text);
  CREATE TABLE w (id integer PRIMARY KEY);`;

const statementsOf = (sql: string): string[] =>
  sql.split("\n").filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line) && line[0] !== "-");
const publications = (lines: readonly string[]) => lines.filter((line) => /PUBLICATION/.test(line));

/** The up and the down of a pair, each checked to replay to its target model. */
const generated = (before: string, after: string, resolutions?: Resolutions) => {
  const beforeModel = modelOf(`${declare} ${before}`);
  const afterModel = modelOf(`${declare} ${after}`);
  const up = upMigration(beforeModel, afterModel, resolutions);
  // A removal has no down migration (its data is gone): core refuses it.
  const down = downMigration(up);
  const upSql = Effect.runSync(script(up, beforeModel, afterModel));
  const downSql =
    typeof down === "string" ? undefined : Effect.runSync(script(down, afterModel, beforeModel));
  for (const [from, sql, to] of [
    [`${declare} ${before}`, upSql, afterModel],
    [`${declare} ${after}`, downSql, beforeModel],
  ] as const) {
    if (sql === undefined) {
      continue;
    }
    const replayed = modelOf(`${from}\n${sql}`);
    // The members the script leaves are the target's; derived constraint names differ in the
    // replayed tables, which the native fixtures compare in the catalog.
    assert.deepEqual(replayed.publicationMembers ?? [], to.publicationMembers ?? [], sql);
    assert.deepEqual(
      replayed.tables.map((table) => table.identity),
      to.tables.map((table) => table.identity),
    );
  }
  return {
    down: downSql === undefined ? [] : statementsOf(downSql),
    removes: downSql === undefined,
    up: statementsOf(upSql),
  };
};

const position = (lines: readonly string[], text: string): number => {
  const at = lines.findIndex((line) => line.startsWith(text));
  assert.ok(at >= 0, `${text} in ${lines.join("\n")}`);
  return at;
};

test("an added member is ALTER PUBLICATION ADD TABLE, with ONLY, columns and filter as written", () => {
  const { down, up } = generated(
    `${tables} CREATE TABLE par (id integer); CREATE TABLE chi (x integer) INHERITS (par);`,
    `${tables} CREATE TABLE par (id integer); CREATE TABLE chi (x integer) INHERITS (par);
     ALTER PUBLICATION rt ADD TABLE t (id, a) WHERE (id > 0), ONLY par;`,
  );
  assert.deepEqual(publications(up), [
    "ALTER PUBLICATION rt ADD TABLE ONLY public.par, public.t (id, a) WHERE (id > 0);",
  ]);
  assert.deepEqual(publications(down), [
    "ALTER PUBLICATION rt DROP TABLE ONLY public.par, public.t;",
  ]);
});

test("a removed member of a kept table is ALTER PUBLICATION DROP TABLE; the down adds it", () => {
  const { down, up } = generated(
    `${tables} ALTER PUBLICATION rt ADD TABLE t, w;`,
    `${tables} ALTER PUBLICATION rt ADD TABLE w;`,
  );
  assert.deepEqual(publications(up), ["ALTER PUBLICATION rt DROP TABLE public.t;"]);
  assert.deepEqual(publications(down), ["ALTER PUBLICATION rt ADD TABLE public.t;"]);
});

test("a changed member is a drop, then an add; the down is the reverse change", () => {
  const { down, up } = generated(
    `${tables} ALTER PUBLICATION rt ADD TABLE t (id, a);`,
    `${tables} ALTER PUBLICATION rt ADD TABLE t (id, b) WHERE (id > 1);`,
  );
  assert.deepEqual(publications(up), [
    "ALTER PUBLICATION rt DROP TABLE public.t;",
    "ALTER PUBLICATION rt ADD TABLE public.t (id, b) WHERE (id > 1);",
  ]);
  assert.deepEqual(publications(down), [
    "ALTER PUBLICATION rt DROP TABLE public.t;",
    "ALTER PUBLICATION rt ADD TABLE public.t (id, a);",
  ]);
});

test("the external publication itself is never created, dropped, set or renamed", () => {
  for (const [before, after] of [
    [tables, `${tables} ALTER PUBLICATION rt ADD TABLE t;`],
    [`${tables} ALTER PUBLICATION rt ADD TABLE t;`, tables],
    [`${tables} ALTER PUBLICATION rt ADD TABLE t;`, `${tables} ALTER PUBLICATION rt ADD TABLE w;`],
  ]) {
    const { down, up } = generated(before as string, after as string);
    for (const line of [...publications(up), ...publications(down)]) {
      assert.match(line, /^ALTER PUBLICATION rt (ADD|DROP) TABLE /);
    }
  }
});

test("a new table is added after it is created, and a dropped table's member has no statement", () => {
  const { removes, up } = generated(
    `${tables} ALTER PUBLICATION rt ADD TABLE t;`,
    `${tables.replace("CREATE TABLE t (id integer PRIMARY KEY, a text, b text);", "")}
     CREATE TABLE n (id integer PRIMARY KEY); ALTER PUBLICATION rt ADD TABLE n;`,
    { "public.t": { action: "drop" } },
  );
  assert.deepEqual(publications(up), ["ALTER PUBLICATION rt ADD TABLE public.n;"]);
  assert.ok(position(up, "CREATE TABLE public.n") < position(up, "ALTER PUBLICATION"));
  assert.ok(removes, "a removed table has no down migration");
});

test("a renamed table keeps its member: no statement", () => {
  const { down, up } = generated(
    `${tables} ALTER PUBLICATION rt ADD TABLE t;`,
    `${tables.replace("TABLE t (", "TABLE t2 (")} ALTER PUBLICATION rt ADD TABLE t2;`,
    { "public.t": { action: "rename", target: "t2" } },
  );
  assert.deepEqual(publications(up), []);
  assert.deepEqual(publications(down), []);
  assert.ok(up.includes("ALTER TABLE public.t RENAME TO t2;"));
});

test("a column that the column list or filter uses leaves first and is listed again", () => {
  const { removes, up } = generated(
    `${tables} ALTER PUBLICATION rt ADD TABLE t (id, a) WHERE (a IS NOT NULL);`,
    `CREATE TABLE t (id integer PRIMARY KEY, b text, c text); CREATE TABLE w (id integer PRIMARY KEY);
     ALTER PUBLICATION rt ADD TABLE t (id, c) WHERE (c IS NOT NULL);`,
    { "public.t.a": { action: "drop" } },
  );
  assert.deepEqual(publications(up), [
    "ALTER PUBLICATION rt DROP TABLE public.t;",
    "ALTER PUBLICATION rt ADD TABLE public.t (id, c) WHERE (c IS NOT NULL);",
  ]);
  assert.ok(
    position(up, "ALTER PUBLICATION rt DROP") < position(up, "ALTER TABLE public.t DROP COLUMN a"),
  );
  assert.ok(
    position(up, "ALTER TABLE public.t ADD COLUMN c") < position(up, "ALTER PUBLICATION rt ADD"),
  );
  assert.ok(removes, "a removed column has no down migration");
});

test("the member of a table that is dropped and created again is added again", () => {
  const model = modelOf(`${declare} ${tables} ALTER PUBLICATION rt ADD TABLE t (id), w;`);
  const members = model.publicationMembers ?? [];
  const operations = publicationOperations({
    after: [],
    afterMembers: members,
    afterTables: model.tables,
    before: [],
    beforeMembers: members,
    beforeTables: model.tables,
    columnRenames: new Map(),
    columnsRemoved: new Map(),
    droppedTables: new Set([tableKey({ name: "t", schema: "public" })]),
    rewrittenColumns: new Map(),
    tableRenames: new Map(),
  });
  // Nothing leaves the publication: the engine removed `t` with its table; `w` is unchanged.
  assert.deepEqual(operations.detaches, []);
  assert.deepEqual(operations.drops, []);
  assert.deepEqual(
    operations.writes.map((operation) =>
      operation._tag === "AlterPublication" &&
      operation.statement._tag === "AlterPublicationObjects"
        ? [
            operation.statement.action,
            operation.statement.name,
            operation.statement.objects.map((object) =>
              object._tag === "PublicationTable" ? object.table : object.schema,
            ),
          ]
        : operation._tag,
    ),
    [["ADD", "rt", ["t"]]],
  );
});

test("a model without members of external publications writes none", () => {
  const { down, up } = generated(tables, `${tables} ALTER TABLE t ADD COLUMN c text;`);
  assert.deepEqual(publications(up), []);
  assert.deepEqual(publications(down), []);
});
