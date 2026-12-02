// Derived constraint names of ADR 0004 Decision 1: PostgreSQL 18's default naming, makeObjectName's
// truncation, implied NOT NULL names and collision detection.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../src/index.ts";
import {
  checkName,
  columnsAddition,
  derivedNameCollisions,
  expressionColumns,
  foreignKeyName,
  identitySequenceName,
  implicitSequenceCollisions,
  makeObjectName,
  notNullName,
  primaryKeyName,
  tableConstraintNames,
  uniqueName,
} from "../src/migration/names.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const convert = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const bytes = (name: string): number => new TextEncoder().encode(name).length;

/** `[kind, name, derived]` of every constraint of the first table. */
const names = (sql: string) =>
  tableConstraintNames(convert(sql).tables[0]!).map((item) => [item.kind, item.name, item.derived]);

test("each default naming rule", () => {
  assert.equal(primaryKeyName("t"), "t_pkey");
  assert.equal(uniqueName("t", ["a", "b"]), "t_a_b_key");
  assert.equal(foreignKeyName("t", ["a", "b"]), "t_a_b_fkey");
  assert.equal(notNullName("t", "a"), "t_a_not_null");
  assert.equal(identitySequenceName("t", "a"), "t_a_seq");
});

test("a CHECK is named after its column only when it reads exactly one distinct column", () => {
  const check = (sql: string) => {
    const table = convert(`CREATE TABLE t (a integer, b integer, ${sql})`).tables[0]!;
    return checkName("t", table.constraints[0]!.properties["expression"]);
  };
  assert.equal(check("CHECK (a > 0)"), "t_a_check");
  assert.equal(check("CHECK (a > 0 AND a < length(a::text) AND t.a <> 3)"), "t_a_check");
  assert.equal(check("CHECK (a > b)"), "t_check");
  assert.equal(check("CHECK (true)"), "t_check");
  assert.deepEqual(expressionColumns({ _tag: "ColumnReference", column: "x" }), ["x"]);
});

test("column and table constraints resolve to explicit or derived names", () => {
  assert.deepEqual(
    names(`CREATE TABLE child (
      id integer PRIMARY KEY,
      p integer REFERENCES parent,
      q integer CONSTRAINT q_fk REFERENCES parent (id),
      quantity integer CONSTRAINT quantity_nn NOT NULL CHECK (quantity > 0),
      note text NULL CHECK (note <> '' AND length(note) < 100),
      label text UNIQUE NOT NULL,
      UNIQUE (p, q), FOREIGN KEY (p, q) REFERENCES parent, CHECK (p < q),
      CONSTRAINT named CHECK (p > 0));
      CREATE TABLE parent (id integer PRIMARY KEY)`),
    [
      ["PrimaryKey", "child_pkey", true],
      ["ForeignKey", "child_p_fkey", true],
      ["ForeignKey", "q_fk", false],
      ["Check", "child_quantity_check", true],
      ["Check", "child_note_check", true],
      ["Unique", "child_label_key", true],
      ["Unique", "child_p_q_key", true],
      ["ForeignKey", "child_p_q_fkey", true],
      ["Check", "child_check", true],
      ["Check", "named", false],
      ["NotNull", "child_id_not_null", true],
      ["NotNull", "quantity_nn", false],
      ["NotNull", "child_label_not_null", true],
    ],
  );
});

test("NOT NULL implied by a primary key or an identity column is named", () => {
  assert.deepEqual(
    names(`CREATE TABLE t (a integer, b integer CONSTRAINT b_nn NOT NULL,
      c bigint GENERATED ALWAYS AS IDENTITY, d integer, PRIMARY KEY (a, b))`),
    [
      ["PrimaryKey", "t_pkey", true],
      ["NotNull", "t_a_not_null", true],
      ["NotNull", "b_nn", false],
      ["NotNull", "t_c_not_null", true],
    ],
  );
});

test("makeObjectName trims the longer part first, to 63 bytes", () => {
  const name = notNullName("t".repeat(40), "c".repeat(40));
  assert.equal(name, `${"t".repeat(27)}_${"c".repeat(26)}_not_null`);
  assert.equal(bytes(name), 63);
  assert.equal(primaryKeyName("t".repeat(63)), `${"t".repeat(58)}_pkey`);
  assert.equal(makeObjectName("short", "c".repeat(63), "check"), `short_${"c".repeat(51)}_check`);
});

test("makeObjectName truncates on a UTF-8 character boundary", () => {
  // 60 bytes of two-byte characters; 57 bytes remain beside `_check`, clipped to 56.
  assert.equal(makeObjectName("é".repeat(30), undefined, "check"), `${"é".repeat(28)}_check`);
  // 60 bytes of three-byte characters; 58 bytes remain beside `_pkey`, clipped to 57.
  assert.equal(primaryKeyName("日".repeat(20)), `${"日".repeat(19)}_pkey`);
  const mixed = notNullName("é".repeat(25), "日".repeat(15));
  assert.ok(bytes(mixed) <= 63);
  assert.equal(mixed, `${"é".repeat(13)}_${"日".repeat(8)}_not_null`);
  assert.equal(
    new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(mixed)),
    mixed,
  );
});

test("column lists stop growing once they reach NAMEDATALEN bytes", () => {
  const columns = ["a".repeat(40), "b".repeat(40), "c".repeat(5)];
  assert.equal(columnsAddition(columns), `${"a".repeat(40)}_${"b".repeat(40)}`);
  assert.equal(uniqueName("t", columns), `t_${"a".repeat(40)}_${"b".repeat(16)}_key`);
  assert.equal(bytes(uniqueName("t", columns)), 63);
});

test("a derived name that equals another constraint or relation name in its namespace collides", () => {
  assert.deepEqual(
    derivedNameCollisions(convert("CREATE TABLE t (a integer CHECK (a > 0), CHECK (a < 9))")),
    [
      { column: "a", name: "t_a_check", table: { name: "t", schema: "public" } },
      { name: "t_a_check", table: { name: "t", schema: "public" } },
    ],
  );
  assert.deepEqual(
    derivedNameCollisions(
      convert(
        "CREATE TABLE t (a integer UNIQUE); CREATE TABLE u (b integer CONSTRAINT t_a_key CHECK (b > 0))",
      ),
    ),
    [{ column: "a", name: "t_a_key", table: { name: "t", schema: "public" } }],
  );
  assert.deepEqual(
    derivedNameCollisions(
      convert("CREATE TABLE t (id integer PRIMARY KEY); CREATE TABLE t_pkey (x integer)"),
    ),
    [{ column: "id", name: "t_pkey", table: { name: "t", schema: "public" } }],
  );
  assert.deepEqual(
    derivedNameCollisions(
      convert(
        "CREATE TABLE t (a integer NOT NULL); CREATE TABLE u (b integer); CREATE INDEX t_a_not_null ON u (b)",
      ),
    ),
    [{ column: "a", name: "t_a_not_null", table: { name: "t", schema: "public" } }],
  );
  // Another namespace, or explicit names only: no collision.
  assert.deepEqual(
    derivedNameCollisions(
      convert(`CREATE SCHEMA s; CREATE TABLE t (id integer PRIMARY KEY); CREATE TABLE s.t_pkey (x integer);
        CREATE TABLE a (x integer CONSTRAINT k CHECK (x > 0)); CREATE TABLE b (y integer CONSTRAINT k CHECK (y > 0))`),
    ),
    [],
  );
});

test("an identity column whose implicit sequence name is taken collides", () => {
  assert.deepEqual(
    implicitSequenceCollisions(
      convert(
        "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY); CREATE VIEW t_id_seq AS SELECT 1",
      ),
    ),
    [{ column: "id", name: "t_id_seq", table: { name: "t", schema: "public" } }],
  );
  assert.deepEqual(
    implicitSequenceCollisions(
      convert(`CREATE TABLE a_b (c integer GENERATED ALWAYS AS IDENTITY);
        CREATE TABLE a (b_c integer GENERATED BY DEFAULT AS IDENTITY)`),
    ),
    [
      { column: "c", name: "a_b_c_seq", table: { name: "a_b", schema: "public" } },
      { column: "b_c", name: "a_b_c_seq", table: { name: "a", schema: "public" } },
    ],
  );
  assert.deepEqual(
    implicitSequenceCollisions(
      convert(
        "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY CONSTRAINT t_id_seq UNIQUE)",
      ),
    ),
    [{ column: "id", name: "t_id_seq", table: { name: "t", schema: "public" } }],
  );
  assert.deepEqual(
    implicitSequenceCollisions(
      convert(
        "CREATE SCHEMA s; CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY); CREATE TABLE s.t_id_seq ()",
      ),
    ),
    [],
  );
});
