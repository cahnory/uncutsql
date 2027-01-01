// Derived constraint names and supporting foreign-key indexes of ADR 0010 Decision 1: positional
// CHECK and FOREIGN KEY names, their renumbering, the post-rename rule and supporting indexes.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import {
  constraintNames,
  derivedNameCollisions,
  longDerivedNames,
  renamedConstraintName,
  schema,
  supportIndexes,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";
import { compareNameParts } from "../src/model/names.ts";

const schemaDocument = document(schema, trivia);

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const tableOf = (sql: string, name: string): DatabaseTable =>
  modelOf(sql).tables.find((table) => table.name === name)!;

const namesOf = (sql: string, name: string) =>
  constraintNames(tableOf(sql, name)).map((item) => [item.kind, item.name, item.derived]);

const parents = `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));`;

test("unnamed CHECKs and foreign keys are numbered per table and kind in model order", () => {
  assert.deepEqual(
    namesOf(
      `${parents}
      CREATE TABLE t (a INT CHECK (a > 0), b INT CONSTRAINT named CHECK (b > 0) CHECK (b < 9),
        CHECK (a < b), FOREIGN KEY (a) REFERENCES p (id), CONSTRAINT fk FOREIGN KEY (b)
        REFERENCES p (id), FOREIGN KEY (a, b) REFERENCES p (id, k), CHECK (a <> 7))`,
      "t",
    ),
    [
      ["Check", "t_chk_1", true],
      ["Check", "named", false],
      ["Check", "t_chk_2", true],
      ["Check", "t_chk_3", true],
      ["ForeignKey", "t_ibfk_1", true],
      ["ForeignKey", "fk", false],
      ["ForeignKey", "t_ibfk_2", true],
      ["Check", "t_chk_4", true],
    ],
  );
  // The table check comes after the column checks whatever the source order.
  assert.deepEqual(namesOf("CREATE TABLE u (CHECK (b > 0), b INT CHECK (b < 9))", "u"), [
    ["Check", "u_chk_1", true],
    ["Check", "u_chk_2", true],
  ]);
  assert.equal(
    constraintNames(tableOf("CREATE TABLE u (b INT CHECK (b < 9))", "u"))[0]!.column,
    "b",
  );
});

test("positional names renumber when an unnamed constraint is inserted or removed", () => {
  const before = namesOf("CREATE TABLE t (a INT, CHECK (a > 0), CHECK (a < 9))", "t");
  const inserted = namesOf(
    "CREATE TABLE t (a INT CHECK (a <> 5), CHECK (a > 0), CHECK (a < 9))",
    "t",
  );
  const removed = namesOf("CREATE TABLE t (a INT, CHECK (a < 9))", "t");
  assert.deepEqual(
    before.map(([, name]) => name),
    ["t_chk_1", "t_chk_2"],
  );
  assert.deepEqual(
    inserted.map(([, name]) => name),
    ["t_chk_1", "t_chk_2", "t_chk_3"],
  );
  assert.deepEqual(
    removed.map(([, name]) => name),
    ["t_chk_1"],
  );
  // A named constraint takes no number, so naming one shifts the later ones.
  assert.deepEqual(
    namesOf("CREATE TABLE t (a INT, CONSTRAINT c CHECK (a > 0), CHECK (a < 9))", "t").map(
      ([, name]) => name,
    ),
    ["c", "t_chk_1"],
  );
});

test("RENAME TABLE rewrites <old>_chk_ and <old>_ibfk_ prefixes, declared or derived", () => {
  assert.equal(renamedConstraintName("ch_chk_abc", "ch", "cr"), "cr_chk_abc");
  assert.equal(renamedConstraintName("ch_chk_1", "ch", "cr"), "cr_chk_1");
  assert.equal(renamedConstraintName("ch_ibfk_2", "ch", "cr"), "cr_ibfk_2");
  for (const name of ["ch_check_1", "chx_chk_1", "other", "ch_ibf_1", "x_ch_chk_1"]) {
    assert.equal(renamedConstraintName(name, "ch", "cr"), name);
  }
});

test("supporting indexes take the constraint, index or column name, with _2 suffixes", () => {
  const table = tableOf(
    `${parents}
    CREATE TABLE c (a INT, b INT, c INT, d INT, e INT, f INT, g INT, INDEX a (b),
      INDEX ix (c DESC, a), INDEX e (f), INDEX pre (g, a),
      CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id),
      FOREIGN KEY ib (a) REFERENCES p (id),
      FOREIGN KEY (b) REFERENCES p (id),
      FOREIGN KEY (c) REFERENCES p (id),
      FOREIGN KEY (d, e) REFERENCES p (id, k),
      FOREIGN KEY (d) REFERENCES p (id),
      FOREIGN KEY ie (e) REFERENCES p (id),
      FOREIGN KEY (f) REFERENCES p (id),
      FOREIGN KEY (g) REFERENCES p (id),
      FOREIGN KEY (a, b) REFERENCES p (id, k))`,
    "c",
  );
  assert.deepEqual(
    supportIndexes(table).map((index) => [index.name, index.terms]),
    [
      // A DESC column is not usable.
      ["c", [{ column: "c" }]],
      // (d) is covered by the longer (d, e).
      ["d", [{ column: "d" }, { column: "e" }]],
      ["ie", [{ column: "e" }]],
      // fa and ib on (a) are covered by (a, b); `a` is a model index on (b).
      ["a_2", [{ column: "a" }, { column: "b" }]],
    ],
  );
  assert.ok(supportIndexes(table).every((index) => !index.unique && index.where === null));
  assert.deepEqual(
    supportIndexes(
      tableOf(
        `${parents}
        CREATE TABLE c (a INT, a_2 INT, b INT, INDEX a (b), INDEX a_2 (b, a),
          FOREIGN KEY (a) REFERENCES p (id))`,
        "c",
      ),
    ).map((index) => index.name),
    ["a_3"],
  );
});

test("a later foreign key on the same columns, or a longer one, covers an earlier one", () => {
  const support = (body: string) =>
    supportIndexes(tableOf(`${parents} CREATE TABLE c (a INT, d INT, e INT, ${body})`, "c")).map(
      (index) => [index.name, index.terms],
    );
  assert.deepEqual(
    support(
      "CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id), FOREIGN KEY ib (a) REFERENCES p (id)",
    ),
    [["ib", [{ column: "a" }]]],
  );
  assert.deepEqual(
    support(
      "FOREIGN KEY ib (a) REFERENCES p (id), CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id)",
    ),
    [["fa", [{ column: "a" }]]],
  );
  assert.deepEqual(
    support(
      "FOREIGN KEY (a) REFERENCES p (id), FOREIGN KEY (a) REFERENCES p (id), FOREIGN KEY (a) REFERENCES p (id)",
    ),
    [["a", [{ column: "a" }]]],
  );
  for (const body of [
    "FOREIGN KEY (d) REFERENCES p (id), FOREIGN KEY (d, e) REFERENCES p (id, k)",
    "FOREIGN KEY (d, e) REFERENCES p (id, k), FOREIGN KEY (d) REFERENCES p (id)",
  ]) {
    assert.deepEqual(support(body), [["d", [{ column: "d" }, { column: "e" }]]]);
  }
});

test("supporting indexes are named after the model indexes, as the server names them", () => {
  const fk = "FOREIGN KEY (a, b) REFERENCES p (id, k)";
  const support = (body: string) =>
    supportIndexes(
      tableOf(`${parents} CREATE TABLE c (a INT, b INT, d INT, e INT, ${body})`, "c"),
    ).map((index) => index.name);
  assert.deepEqual(support(`${fk}, UNIQUE (a)`), ["a"]);
  assert.deepEqual(support(`UNIQUE (a), ${fk}`), ["a_2"]);
  assert.deepEqual(
    support(
      "FOREIGN KEY (d) REFERENCES p (id), KEY d (b), FOREIGN KEY (d, e) REFERENCES p (id, k)",
    ),
    ["d_2"],
  );
  // A covering CREATE INDEX leaves no supporting index.
  assert.deepEqual(
    supportIndexes(
      tableOf(
        `${parents} CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
        CREATE INDEX a ON c (a, b)`,
        "c",
      ),
    ),
    [],
  );
});

test("primary keys cover foreign keys; prefix-length parts do not", () => {
  const table = tableOf(
    `CREATE TABLE p (id INT PRIMARY KEY, s VARCHAR(20), UNIQUE (s));
    CREATE TABLE c (id INT, s VARCHAR(20), t VARCHAR(20), PRIMARY KEY (id, s), INDEX t (t(4)),
      FOREIGN KEY (id) REFERENCES p (id), FOREIGN KEY (s) REFERENCES p (s),
      FOREIGN KEY (t) REFERENCES p (s))`,
    "c",
  );
  assert.deepEqual(
    supportIndexes(table).map((index) => index.name),
    ["s", "t_2"],
  );
});

test("derived names over 64 characters and database-wide collisions are detected", () => {
  // `<58 characters>_chk_1` has 64 characters, the limit.
  const long = "t".repeat(58);
  assert.deepEqual(
    longDerivedNames(
      modelOf(`CREATE TABLE ${long} (a INT CHECK (a > 0), CONSTRAINT c CHECK (a < 9))`),
    ),
    [],
  );
  const longer = "t".repeat(59);
  assert.deepEqual(
    longDerivedNames(
      modelOf(
        `CREATE TABLE ${longer} (a INT CHECK (a > 0), CONSTRAINT ${"c".repeat(64)} CHECK (a < 9))`,
      ),
    ),
    [{ kind: "Check", name: `${longer}_chk_1`, table: { name: longer } }],
  );
  const model = modelOf(`CREATE DATABASE d;
    CREATE TABLE a (x INT CHECK (x > 0));
    CREATE TABLE b (x INT, CONSTRAINT A_CHK_1 CHECK (x > 0));
    CREATE TABLE d.c (x INT, CONSTRAINT a_chk_2 CHECK (x > 0));
    CREATE TABLE d.a (x INT CHECK (x > 0), CHECK (x < 9))`);
  assert.deepEqual(derivedNameCollisions(model), [
    { kind: "Check", name: "a_chk_1", table: { name: "a" } },
    { kind: "Check", name: "a_chk_2", table: { name: "a", schema: "d" } },
  ]);
});

test("a pair of name parts is distinct when its length or its ASCII positions prove it", () => {
  for (const [left, right, relation] of [
    ["café", "café", "exact"],
    ["Orders", "orders", "case-variant"],
    ["café", "orders", "distinct"],
    ["bäse", "other", "distinct"],
    ["İ", "i\u0307", "distinct"],
    ["bäse", "bäsf", "distinct"],
    ["a€", "a$", "distinct"],
    ["a1", "aé", "distinct"],
    ["😀", "é", "distinct"],
    ["İ", "i", "unproven"],
    ["Σ", "σ", "unproven"],
    ["ΟΣ", "ος", "unproven"],
    ["\u212A", "k", "unproven"],
  ] as const) {
    assert.equal(compareNameParts(left, right), relation, `${left} / ${right}`);
    assert.equal(compareNameParts(right, left), relation, `${right} / ${left}`);
  }
});
