// Characterization of SQLite's lifetime walk on the shared core Space (ADR 0065 Decision 2.1):
// exact folded keys, end, recreate, forward references and foreign-key parents, with the ID
// order and key suffixes the walk had before the column lifetimes moved to `space(uppercaseAscii)`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { uppercaseAscii } from "@uncutsql/core/utils";

import { keyOf, lifetimes } from "../src/script-lifetimes.ts";

const source = "CREATE TABLE t (a);";

test("keys fold every part with ASCII-only uppercasing", () => {
  assert.equal(keyOf("main", "Tags", "myCol"), JSON.stringify(["MAIN", "TAGS", "MYCOL"]));
  assert.equal(keyOf("main", "tags", "MYCOL"), keyOf("MAIN", "Tags", "mycol"));
  assert.notEqual(keyOf("main", "t", "a"), keyOf("main", "t", "b"));
});

test("column lifetimes fold raw lookup keys and keep the ID order", () => {
  const names = lifetimes(source);
  const table = names.create("main", "t", true, 0);
  // The table and its lifetime take the first two IDs, as before.
  assert.equal(table.id, 1);
  assert.equal(table.lifetime?.id, 2);
  assert.equal(table.lifetime?.born, 0);
  const first = names.columnLifetime(table, "myCol", 0);
  assert.equal(first.id, 3);
  assert.equal(first.born, 0);
  assert.equal(first.name, "myCol");
  // Every spelling of the folded name reads the same running lifetime.
  assert.equal(names.columnLifetime(table, "MYCOL", 1), first);
  assert.equal(names.columnLifetime(table, "mycol", 2), first);
  assert.equal(table.columnLifetimes.live("MyCoL"), first);
  // A running column of a live table keeps the plain folded key.
  assert.equal(names.columnKey(table, "myCol", 0)(), keyOf("main", "t", "myCol"));
  assert.equal(names.columnKey(table, "MYCOL", 0)(), keyOf("main", "t", "myCol"));
});

test("endColumn ends the running lifetime and suffixes its key", () => {
  const names = lifetimes(source);
  const table = names.create("main", "t", true, 0);
  const first = names.columnLifetime(table, "myCol", 0);
  const running = names.columnKey(table, "myCol", 0);
  const ended = names.endColumn(table, "MYCOL", 1);
  assert.equal(first.endedAt, 1);
  assert.equal(table.columnLifetimes.live("myCol"), undefined);
  // The key captured while running reads the ended lifetime once the walk is over.
  assert.equal(running(), keyOf("main", "t", "myCol") + names.suffix(first.id));
  assert.equal(ended(), keyOf("main", "t", "myCol") + names.suffix(first.id));
});

test("a recreated column adds a new lifetime and keeps the plain key", () => {
  const names = lifetimes(source);
  const table = names.create("main", "t", true, 0);
  const first = names.columnLifetime(table, "a", 0);
  const ended = names.endColumn(table, "a", 1);
  const second = names.columnLifetime(table, "A", 2);
  assert.notEqual(second, first);
  // The ID order is unchanged: the recreated lifetime takes the next ID.
  assert.equal(second.id, first.id + 1);
  assert.equal(second.born, 2);
  assert.equal(table.columnLifetimes.live("a"), second);
  // Running again, the recreated column keeps the plain key; the ended one keeps its suffix.
  assert.equal(names.columnKey(table, "a", 2)(), keyOf("main", "t", "a"));
  assert.equal(ended(), keyOf("main", "t", "a") + names.suffix(first.id));
});

test("a forward reference creates the lifetime lazily with its own statement as born", () => {
  const names = lifetimes(source);
  const table = names.create("main", "t", true, 0);
  // A reference at statement 3 names a column the document declares only at statement 5.
  const early = names.columnKey(table, "later", 3);
  const declared = names.columnLifetime(table, "later", 5);
  assert.equal(declared.id, 3);
  assert.equal(declared.born, 3);
  assert.equal(early(), keyOf("main", "t", "later"));
  assert.equal(names.columnKey(table, "later", 5)(), keyOf("main", "t", "later"));
});

test("a column another document declares keeps the key of the name written with it", () => {
  const names = lifetimes(source);
  // No CREATE: the table is external, without a lifetime.
  const table = names.external("main", "t", true);
  assert.equal(table.lifetime, undefined);
  assert.equal(names.columnKey(table, "a", 0)(), keyOf("main", "t", "a"));
  assert.equal(table.columnLifetimes.live("a"), undefined);
});

test("a foreign-key parent token resolves by name and keeps the ended lifetime on rename", () => {
  const names = lifetimes(source);
  const child = names.create("main", "c", true, 0);
  const token = names.parent(child, "p", 1);
  // Unbound, the token reads the plain key of the name written with it.
  assert.equal(token.table(), keyOf("main", "p"));
  assert.equal(token.column("id")(), keyOf("main", "p", "id"));
  // The parent is created at statement 2 and declares its column.
  const parent = names.create("main", "p", true, 2);
  parent.columns.add(uppercaseAscii("id"));
  const id = names.columnLifetime(parent, "id", 2);
  assert.equal(token.table(), keyOf("main", "p"));
  assert.equal(token.column("id")(), names.columnKey(parent, "id", 2)());
  // RENAME TO binds the token to the parent, whose old lifetime ends at statement 3.
  names.rename(parent, "main", "p", "q", true, 3);
  assert.equal(token.table(), keyOf("main", "p") + names.suffix(4));
  // SQLite rewrote the reference: the column key follows the new name.
  assert.equal(token.column("id")(), keyOf("main", "q", "id"));
  assert.equal(id.endedAt, undefined);
});

test("a parent column the walk never named is created lazily with the reference as born", () => {
  const names = lifetimes(source);
  const child = names.create("main", "c", true, 0);
  const token = names.parent(child, "p", 1);
  const parent = names.create("main", "p", true, 2);
  names.rename(parent, "main", "p", "q", true, 3);
  // Reading the token names a column no statement declared: the lifetime is created now,
  // with the foreign-key reference's statement as its born, not the read time.
  assert.equal(token.column("missing")(), keyOf("main", "q", "missing"));
  const created = names.columnLifetime(parent, "missing", 99);
  assert.equal(created.born, 1);
  assert.equal(created.id, 6);
});
