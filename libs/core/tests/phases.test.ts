import assert from "node:assert/strict";
import { test } from "node:test";

import { fillLine, fillSubjects, migratedOf, relaxedConstraints } from "../src/index.ts";
import type { FillNames, MigratedKeys, TableIdentity } from "../src/index.ts";

const keys: MigratedKeys = {
  column: (name) => name.toUpperCase(),
  table: ({ name, schema }) => `${schema}.${name}`,
};

const users: TableIdentity = { name: "users", schema: "app" };
const logs: TableIdentity = { name: "logs", schema: "app" };
const mood: TableIdentity = { name: "mood", schema: "app" };
const removedColumn = { column: "nick", table: users };
const removedTable = { table: logs };
const removedLabel = { enum: mood, value: "it's" };

test("migratedOf lists removals, then migrated type changes, and keys them", () => {
  const migrated = migratedOf(
    {
      migrations: [removedColumn, removedTable, removedLabel],
      procedures: [],
      typeChanges: [
        { column: "age", loss: "guard", table: users },
        { column: "Born", migrate: true, table: users },
      ],
    },
    keys,
  );
  assert.deepEqual(migrated, {
    columns: new Map([["app.users", new Set(["NICK", "BORN"])]]),
    recreated: [],
    subjects: [removedColumn, removedTable, removedLabel, { column: "Born", table: users }],
    tables: new Set(["app.logs"]),
  });
});

test("migratedOf applies to carried statements and to a down that re-creates, alone", () => {
  assert.deepEqual(migratedOf({ carry: true, procedures: [] }, keys)?.subjects, []);
  const down = migratedOf({ down: { recreated: [removedTable] }, procedures: [] }, keys);
  assert.deepEqual(down?.recreated, [removedTable]);
  assert.deepEqual(down?.tables, new Set());
});

test("migratedOf is undefined for another migration", () => {
  assert.equal(
    migratedOf(
      {
        down: { recreated: [] },
        migrations: [],
        procedures: [],
        typeChanges: [{ column: "age", loss: "guard", table: users }],
      },
      keys,
    ),
    undefined,
  );
});

const names: FillNames = {
  current: (subject) =>
    subject.table.name === "users"
      ? { ...subject, table: { ...subject.table, name: "people" } }
      : subject,
  relation: ({ name, schema }) => `${schema}.${name}`,
};

test("fillSubjects names the subjects as the fill sees them, enum labels on request", () => {
  const subjects = [removedColumn, removedTable, removedLabel];
  assert.deepEqual(fillSubjects(subjects, names), ["app.people.nick", "table app.logs"]);
  assert.deepEqual(fillSubjects(subjects, names, true), [
    "app.people.nick",
    "table app.logs",
    "app.mood value 'it''s'",
  ]);
});

test("fillLine keeps a name with line breaks on one comment line", () => {
  assert.equal(
    fillLine("app.a\r\nb.c", "still holds the old values"),
    "-- app.a b.c still holds the old values.",
  );
  assert.equal(
    fillLine("table app.t", "is re-created empty"),
    "-- table app.t is re-created empty.",
  );
});

test("relaxedConstraints drops what the fill's data must satisfy, except the kept ones", () => {
  const kinds = ["Default", "Check", "NotNull", "PrimaryKey", "References", "Unique", "Identity"];
  const same = (kind: string) => kind;
  assert.deepEqual(
    relaxedConstraints(kinds, same, () => false),
    ["Default", "Identity"],
  );
  assert.deepEqual(
    relaxedConstraints(kinds, same, (kind) => kind === "NotNull"),
    ["Default", "NotNull", "Identity"],
  );
});
