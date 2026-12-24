// Characterization of the MySQL script-lifetime primitive (MYF-02b) on the shared core Space
// (ADR 0065 Decision 2.1): exact relation spelling against ASCII-only column folding, the
// connection database against named ones, drop/recreate suffixes and their source hash, renames
// left to right, DROP DATABASE and external relations.
import assert from "node:assert/strict";
import { test } from "node:test";

import { foldKey } from "../src/model/names.ts";
import { lifetimes, relationKey } from "../src/script-lifetimes.ts";

const source = "CREATE TABLE t (a INT);";

test("relation keys keep the exact spelling while column keys fold ASCII letters only", () => {
  // Relations compare exactly, whatever the case rules of the server.
  assert.equal(relationKey(undefined, "Foo"), JSON.stringify([null, null, "Foo"]));
  assert.equal(relationKey("Db", "Foo"), JSON.stringify([null, "Db", "Foo"]));
  assert.notEqual(relationKey(undefined, "Foo"), relationKey(undefined, "foo"));
  assert.notEqual(relationKey("Db", "t"), relationKey("db", "t"));
  // Columns fold ASCII letters only: non-ASCII spellings stay distinct.
  assert.equal(foldKey("MyCol"), "mycol");
  assert.equal(foldKey("ÉCol"), "Écol");
  assert.notEqual(foldKey("Écol"), foldKey("écol"));

  const names = lifetimes(source);
  const upper = names.create(undefined, "Foo", 0);
  const lower = names.create(undefined, "foo", 1);
  assert.notEqual(upper.relation, lower.relation);
  const column = names.declare(upper.relation.columns, "MyCol", "MyCol", 0);
  // Every ASCII spelling of the column reads the same running lifetime.
  assert.equal(upper.relation.columns.live("MYCOL"), column);
  assert.equal(upper.relation.columns.live("mycol"), column);
  // The column key folds; the relation part keeps the exact spelling.
  assert.equal(
    names.columnKeyOf(upper.relation, column)(),
    JSON.stringify([null, null, "Foo", "mycol"]),
  );
  assert.equal(names.relationKeyOf(upper, undefined, "Foo")(), relationKey(undefined, "Foo"));
  assert.equal(names.relationKeyOf(lower, undefined, "foo")(), relationKey(undefined, "foo"));
});

test("the connection database is distinct from every named database", () => {
  assert.equal(relationKey(undefined, "t"), JSON.stringify([null, null, "t"]));
  assert.notEqual(relationKey(undefined, "t"), relationKey("db", "t"));
  assert.notEqual(relationKey(undefined, "t"), relationKey("main", "t"));
  const names = lifetimes(source);
  const unqualified = names.create(undefined, "t", 0);
  const qualified = names.create("db", "t", 1);
  assert.notEqual(unqualified.relation, qualified.relation);
  assert.equal(names.relations.live(relationKey(undefined, "t")), unqualified);
  assert.equal(names.relations.live(relationKey("db", "t")), qualified);
  // Dropping one leaves the other live.
  names.drop(unqualified, 2);
  assert.equal(names.relations.live(relationKey(undefined, "t")), undefined);
  assert.equal(names.relations.live(relationKey("db", "t")), qualified);
});

test("a second CREATE of a live name declares into the same lifetime", () => {
  const names = lifetimes(source);
  const first = names.create(undefined, "t", 0);
  assert.equal(names.create(undefined, "t", 1), first);
  assert.equal(first.born, 0);
  assert.equal(first.endedAt, undefined);
});

test("drop and recreate suffix the ended keys and keep the new ones plain", () => {
  const names = lifetimes(source);
  const first = names.create(undefined, "t", 0);
  const column = names.declare(first.relation.columns, "a", "a", 0);
  const tableKey = names.relationKeyOf(first, undefined, "t");
  const columnKey = names.columnKeyOf(first.relation, column);
  // While the lifetimes run, the keys are plain.
  assert.equal(tableKey(), relationKey(undefined, "t"));
  assert.equal(columnKey(), JSON.stringify([null, null, "t", "a"]));
  names.drop(first, 1);
  // Ended, they read the source-hash + id suffix.
  assert.equal(tableKey(), relationKey(undefined, "t") + names.suffix(first.id));
  assert.equal(columnKey(), JSON.stringify([null, null, "t", "a"]) + names.suffix(column.id));
  const second = names.create(undefined, "t", 2);
  assert.notEqual(second, first);
  assert.notEqual(second.relation, first.relation);
  // The recreated relation keeps the plain key; the ended one keeps its suffix.
  assert.equal(names.relationKeyOf(second, undefined, "t")(), relationKey(undefined, "t"));
  assert.equal(tableKey(), relationKey(undefined, "t") + names.suffix(first.id));
  assert.equal(names.relations.live(relationKey(undefined, "t")), second);
});

test("the suffix separates equal names of different sources", () => {
  const one = lifetimes("CREATE TABLE t (a INT);");
  const other = lifetimes("CREATE TABLE t (a INT, b INT);");
  const first = one.create(undefined, "t", 0);
  const second = other.create(undefined, "t", 0);
  assert.equal(first.id, second.id);
  one.drop(first, 1);
  other.drop(second, 1);
  assert.notEqual(one.suffix(first.id), other.suffix(second.id));
  assert.notEqual(
    one.relationKeyOf(first, undefined, "t")(),
    other.relationKeyOf(second, undefined, "t")(),
  );
  // The same source reads the same suffix.
  const same = lifetimes("CREATE TABLE t (a INT);");
  assert.equal(same.suffix(first.id), one.suffix(first.id));
});

test("a column reference resolves through the relation's declared lifetimes", () => {
  const names = lifetimes(source);
  const created = names.create(undefined, "t", 0);
  const column = names.declare(created.relation.columns, "a", "a", 0);
  // A declared column reads the relation's key parts, folded.
  assert.equal(
    names.columnKey(created, undefined, "t", "A", 0)(),
    JSON.stringify([null, null, "t", "a"]),
  );
  // An undeclared column keeps the folded key of the names written with it.
  assert.equal(
    names.columnKey(created, undefined, "t", "b", 0)(),
    JSON.stringify([null, null, "t", "b"]),
  );
  // Ending the column suffixes its key; a recreated one reads plain again.
  names.end(column, 1);
  assert.equal(
    names.columnKey(created, undefined, "t", "a", 0)(),
    JSON.stringify([null, null, "t", "a"]) + names.suffix(column.id),
  );
  const recreated = names.declare(created.relation.columns, "A", "A", 2);
  assert.notEqual(recreated, column);
  assert.equal(
    names.columnKey(created, undefined, "t", "a", 2)(),
    JSON.stringify([null, null, "t", "a"]),
  );
});

test("the column scope follows the relation's final name and drop", () => {
  const names = lifetimes(source);
  const created = names.create(undefined, "t", 0);
  const scope = names.columnScope(created.relation);
  assert.equal(scope(), relationKey(undefined, "t"));
  names.drop(created, 1);
  assert.equal(scope(), relationKey(undefined, "t") + names.suffix(created.relation.id));
});

test("a column declaration scope reads the column's end when the key is read", () => {
  const names = lifetimes(source);
  const created = names.create(undefined, "t", 0);
  const column = names.declare(created.relation.columns, "a", "a", 0);
  const scope = names.columnScopeOf(created.relation, column);
  // Read while the column runs: the live relation scope.
  assert.equal(scope(), relationKey(undefined, "t"));
  // Ending the column after the scope was taken changes the read: the column's own ended suffix,
  // not the relation's — the branch is evaluated inside the returned key, not at creation.
  names.end(column, 1);
  assert.equal(scope(), relationKey(undefined, "t") + names.suffix(column.id));
  assert.notEqual(scope(), relationKey(undefined, "t") + names.suffix(created.relation.id));
  // A relation drop still suffixes a running column's scope with the relation's own end.
  const dropped = lifetimes(source);
  const droppedCreated = dropped.create(undefined, "t", 0);
  const running = dropped.declare(droppedCreated.relation.columns, "a", "a", 0);
  const droppedScope = dropped.columnScopeOf(droppedCreated.relation, running);
  dropped.drop(droppedCreated, 1);
  assert.equal(
    droppedScope(),
    relationKey(undefined, "t") + dropped.suffix(droppedCreated.relation.id),
  );
});

test("rename preserves the relation and its column lifetimes under the final name", () => {
  const names = lifetimes(source);
  const created = names.create(undefined, "a", 0);
  const column = names.declare(created.relation.columns, "myCol", "myCol", 0);
  const oldKey = names.relationKeyOf(created, undefined, "a");
  const columnKey = names.columnKeyOf(created.relation, column);
  const renamed = names.rename(created, { name: "b" }, 1);
  // The same relation, with the same column lifetimes, now reads the final name.
  assert.equal(renamed.relation, created.relation);
  assert.equal(renamed.relation.columns.live("MYCOL"), column);
  assert.equal(column.endedAt, undefined);
  assert.equal(created.endedAt, 1);
  assert.equal(renamed.born, 1);
  assert.equal(renamed.name, "b");
  // The old name's key is suffixed; the final name and the columns read plain final keys.
  assert.equal(oldKey(), relationKey(undefined, "a") + names.suffix(created.id));
  assert.equal(names.relationKeyOf(renamed, undefined, "b")(), relationKey(undefined, "b"));
  assert.equal(columnKey(), JSON.stringify([null, null, "b", "mycol"]));
  // A reference resolves to the lifetime running at its statement.
  assert.equal(names.relations.at(relationKey(undefined, "a"), 0), created);
  assert.equal(names.relations.at(relationKey(undefined, "b"), 1), renamed);
});

test("rename moves a relation across databases", () => {
  const names = lifetimes(source);
  const created = names.create("one", "t", 0);
  const column = names.declare(created.relation.columns, "a", "a", 0);
  const renamed = names.rename(created, { database: "two", name: "t" }, 1);
  assert.equal(renamed.relation.database, "two");
  assert.equal(names.relations.live(relationKey("one", "t")), undefined);
  assert.equal(names.relations.live(relationKey("two", "t")), renamed);
  assert.equal(
    names.relationKeyOf(created, "one", "t")(),
    relationKey("one", "t") + names.suffix(created.id),
  );
  assert.equal(
    names.columnKeyOf(renamed.relation, column)(),
    JSON.stringify([null, "two", "t", "a"]),
  );
});

test("RENAME TABLE applies pairs left to right, so a swap through a third name works", () => {
  const names = lifetimes(source);
  const a = names.create(undefined, "a", 0);
  const b = names.create(undefined, "b", 1);
  const columnA = names.declare(a.relation.columns, "id", "id", 0);
  const columnB = names.declare(b.relation.columns, "id", "id", 1);
  const applied = names.renameTable(
    [
      { from: { name: "a" }, to: { name: "tmp" } },
      { from: { name: "b" }, to: { name: "a" } },
      { from: { name: "tmp" }, to: { name: "b" } },
    ],
    2,
  );
  assert.equal(applied?.length, 3);
  const [first, second, third] = applied!;
  // The relations exchanged names; the third name is free again.
  assert.equal(a.relation.name, "b");
  assert.equal(b.relation.name, "a");
  assert.equal(names.relations.live(relationKey(undefined, "a"))?.relation, b.relation);
  assert.equal(names.relations.live(relationKey(undefined, "b"))?.relation, a.relation);
  assert.equal(names.relations.live(relationKey(undefined, "tmp")), undefined);
  // The column lifetimes travelled with their relations.
  assert.equal(a.relation.columns.live("id"), columnA);
  assert.equal(b.relation.columns.live("id"), columnB);
  // The intermediate name lived and ended within the statement.
  assert.equal(first!.created.name, "tmp");
  assert.equal(first!.created.born, 2);
  assert.equal(first!.created.endedAt, 2);
  assert.equal(third!.source, first!.created);
  assert.equal(second!.created.relation, b.relation);
  assert.equal(third!.created.relation, a.relation);
  // Ended names read suffixed keys; the final names read plain ones.
  assert.equal(
    names.relationKeyOf(a, undefined, "a")(),
    relationKey(undefined, "a") + names.suffix(a.id),
  );
  assert.equal(
    names.relationKeyOf(b, undefined, "b")(),
    relationKey(undefined, "b") + names.suffix(b.id),
  );
  assert.equal(names.relationKeyOf(second!.created, undefined, "a")(), relationKey(undefined, "a"));
  assert.equal(names.relationKeyOf(third!.created, undefined, "b")(), relationKey(undefined, "b"));
});

test("a direct swap fails because the first destination is live", () => {
  const names = lifetimes(source);
  names.create(undefined, "a", 0);
  names.create(undefined, "b", 1);
  const applied = names.renameTable(
    [
      { from: { name: "a" }, to: { name: "b" } },
      { from: { name: "b" }, to: { name: "a" } },
    ],
    2,
  );
  assert.equal(applied, undefined);
});

test("a failed RENAME TABLE mutates no prior lifetime", () => {
  const names = lifetimes(source);
  const a = names.create(undefined, "a", 0);
  const b = names.create(undefined, "b", 1);
  const column = names.declare(a.relation.columns, "id", "id", 0);
  const keyA = names.relationKeyOf(a, undefined, "a");
  // The second pair names a source that does not exist.
  const applied = names.renameTable(
    [
      { from: { name: "a" }, to: { name: "c" } },
      { from: { name: "missing" }, to: { name: "d" } },
    ],
    2,
  );
  assert.equal(applied, undefined);
  // Nothing moved: the first pair did not apply either.
  assert.equal(a.endedAt, undefined);
  assert.equal(a.relation.name, "a");
  assert.equal(names.relations.live(relationKey(undefined, "a")), a);
  assert.equal(names.relations.live(relationKey(undefined, "c")), undefined);
  assert.equal(names.relations.has(relationKey(undefined, "c")), false);
  assert.equal(names.relations.live(relationKey(undefined, "b")), b);
  assert.equal(column.endedAt, undefined);
  assert.equal(keyA(), relationKey(undefined, "a"));
  // A destination that is live fails too, and leaves the source untouched.
  assert.equal(names.renameTable([{ from: { name: "a" }, to: { name: "b" } }], 3), undefined);
  assert.equal(a.endedAt, undefined);
  assert.equal(a.relation.name, "a");
  assert.equal(names.relations.live(relationKey(undefined, "a")), a);
  // The walk still applies a valid rename afterwards.
  const renamed = names.renameTable([{ from: { name: "a" }, to: { name: "c" } }], 4);
  assert.equal(renamed?.length, 1);
  assert.equal(a.endedAt, 4);
  assert.equal(a.relation.name, "c");
  assert.equal(keyA(), relationKey(undefined, "a") + names.suffix(a.id));
});

test("a rename may take the name of a dropped relation", () => {
  const names = lifetimes(source);
  const dropped = names.create(undefined, "old", 0);
  names.drop(dropped, 1);
  const moving = names.create(undefined, "new", 2);
  const applied = names.renameTable([{ from: { name: "new" }, to: { name: "old" } }], 3);
  assert.equal(applied?.length, 1);
  assert.equal(names.relations.live(relationKey(undefined, "old"))?.relation, moving.relation);
  // The dropped lifetime keeps its suffixed key under the same written name.
  assert.equal(
    names.relationKeyOf(dropped, undefined, "old")(),
    relationKey(undefined, "old") + names.suffix(dropped.id),
  );
  assert.equal(
    names.relationKeyOf(applied![0]!.created, undefined, "old")(),
    relationKey(undefined, "old"),
  );
});

test("DROP DATABASE ends the relations and column lifetimes of its database only", () => {
  const names = lifetimes(source);
  const inDb = names.create("db", "t", 0);
  const other = names.create("other", "t", 1);
  const unqualified = names.create(undefined, "t", 2);
  const column = names.declare(inDb.relation.columns, "id", "id", 0);
  const keyInDb = names.relationKeyOf(inDb, "db", "t");
  const columnKeyInDb = names.columnKeyOf(inDb.relation, column);
  names.dropDatabase("db", 3);
  assert.equal(inDb.endedAt, 3);
  assert.equal(inDb.relation.droppedAt, 3);
  assert.equal(keyInDb(), relationKey("db", "t") + names.suffix(inDb.id));
  assert.equal(columnKeyInDb(), JSON.stringify([null, "db", "t", "id"]) + names.suffix(column.id));
  // Other databases and the connection database are untouched.
  assert.equal(other.endedAt, undefined);
  assert.equal(unqualified.endedAt, undefined);
  assert.equal(names.relations.live(relationKey("other", "t")), other);
  assert.equal(names.relations.live(relationKey(undefined, "t")), unqualified);
  // Recreating after the drop gives plain keys again.
  const recreated = names.create("db", "t", 4);
  assert.equal(names.relationKeyOf(recreated, "db", "t")(), relationKey("db", "t"));
  assert.equal(keyInDb(), relationKey("db", "t") + names.suffix(inDb.id));
});

test("DROP DATABASE follows relations renamed into or out of the database", () => {
  const names = lifetimes(source);
  const movedOut = names.create("one", "t", 0);
  const away = names.rename(movedOut, { database: "two", name: "t" }, 1);
  const movedIn = names.create("two", "u", 2);
  const home = names.rename(movedIn, { database: "one", name: "u" }, 3);
  names.dropDatabase("one", 4);
  // The relation renamed out survives under its new database.
  assert.equal(away.endedAt, undefined);
  assert.equal(away.relation.droppedAt, undefined);
  assert.equal(names.relations.live(relationKey("two", "t")), away);
  // The relation renamed in ends with the database.
  assert.equal(home.endedAt, 4);
  assert.equal(home.relation.droppedAt, 4);
  assert.equal(names.relations.live(relationKey("one", "u")), undefined);
});

test("an external relation is born at -1 and keeps a plain key", () => {
  const names = lifetimes(source);
  const found = names.external("db", "t");
  assert.equal(found.born, -1);
  assert.equal(found.external, true);
  assert.equal(found.name, "t");
  // A second read of the live name returns the same lifetime.
  assert.equal(names.external("db", "t"), found);
  // References that resolve to it read the plain key of the written name.
  assert.equal(names.relationKeyOf(found, "db", "t")(), relationKey("db", "t"));
  assert.equal(
    names.relationKeyOf(names.relations.at(relationKey("db", "t"), 0), "db", "t")(),
    relationKey("db", "t"),
  );
  // Undeclared columns keep the folded key of the names written with them.
  assert.equal(
    names.columnKey(found, "db", "t", "AnyCol", 0)(),
    JSON.stringify([null, "db", "t", "anycol"]),
  );
  // Even ended, an external lifetime reads the plain key.
  names.drop(found, 1);
  assert.equal(found.endedAt, 1);
  assert.equal(names.relationKeyOf(found, "db", "t")(), relationKey("db", "t"));
});

test("DROP DATABASE leaves another document's external relation live", () => {
  const names = lifetimes(source);
  const found = names.external("db", "t");
  const mine = names.create("db", "u", 0);
  names.dropDatabase("db", 1);
  assert.equal(mine.endedAt, 1);
  assert.equal(found.endedAt, undefined);
  assert.equal(names.relations.live(relationKey("db", "t")), found);
});
