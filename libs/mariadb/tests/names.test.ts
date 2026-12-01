// MariaDB's derived constraint names (ADR 0012 rows 22 and 25 after P12, P13 and P14): column
// checks take their column's name, table checks the lowest free CONSTRAINT_<n>, foreign keys their
// index name or a number, and RENAME TABLE renames none of them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { constraintNames, derivedNameCollisions } from "@uncutsql/mysql";

import { mariadbDerivedNames, mariadbRenameRule } from "../src/lowering.ts";
import { mariadbConstraintNameScope } from "../src/model.ts";
import { modelOf } from "./native/migrations.ts";

const namesOf = (sql: string, table: string) =>
  constraintNames(
    modelOf(sql).tables.find((item) => item.name === table)!,
    mariadbDerivedNames,
  ).map((item) => [item.kind, item.name, item.derived]);

const parent = "CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));";

test("column checks take their column's name; table checks the lowest free CONSTRAINT_<n>", () => {
  assert.deepEqual(
    namesOf(
      `CREATE TABLE t (a INT CHECK (a > 0), b INT, CHECK (a < b), CONSTRAINT CONSTRAINT_2 CHECK
        (a <> 5), CHECK (a <> 7), CONSTRAINT other CHECK (b > 0), CHECK (b < 9))`,
      "t",
    ),
    [
      ["Check", "a", true],
      ["Check", "CONSTRAINT_1", true],
      ["Check", "CONSTRAINT_2", false],
      ["Check", "CONSTRAINT_3", true],
      ["Check", "other", false],
      ["Check", "CONSTRAINT_4", true],
    ],
  );
  // A declared name is taken whatever its letter case.
  assert.deepEqual(
    namesOf("CREATE TABLE u (a INT, CHECK (a > 0), CONSTRAINT constraint_1 CHECK (a < 9))", "u"),
    [
      ["Check", "CONSTRAINT_2", true],
      ["Check", "constraint_1", false],
    ],
  );
});

test("foreign keys take their name, else their index name, else a number among the others", () => {
  assert.deepEqual(
    namesOf(
      `${parent}
      CREATE TABLE c (a INT, b INT, c INT, d INT, e INT,
        CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id), FOREIGN KEY (b) REFERENCES p (id),
        FOREIGN KEY ie (e) REFERENCES p (id), FOREIGN KEY (c) REFERENCES p (id),
        FOREIGN KEY (d, e) REFERENCES p (id, k))`,
      "c",
    ),
    [
      ["ForeignKey", "fa", false],
      ["ForeignKey", "1", true],
      ["ForeignKey", "ie", true],
      ["ForeignKey", "2", true],
      ["ForeignKey", "3", true],
    ],
  );
});

test("a declared number an unnamed foreign key takes is a collision, as on the server (P12)", () => {
  const model = modelOf(`${parent}
    CREATE TABLE f6 (a INT, b INT, CONSTRAINT \`1\` FOREIGN KEY (a) REFERENCES p (id),
      FOREIGN KEY (b) REFERENCES p (id));
    CREATE TABLE f7 (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id),
      CONSTRAINT \`2\` FOREIGN KEY (b) REFERENCES p (id))`);
  assert.deepEqual(
    derivedNameCollisions(model, mariadbDerivedNames, mariadbConstraintNameScope).map((issue) => [
      issue.table.name,
      issue.name,
    ]),
    [["f6", "1"]],
  );
});

test("equal derived names in two tables do not collide (per-table scope, P12)", () => {
  const model = modelOf(`CREATE TABLE t1 (a INT CHECK (a > 0), CHECK (a < 9));
    CREATE TABLE t2 (a INT CHECK (a > 0), CHECK (a < 9))`);
  assert.deepEqual(
    derivedNameCollisions(model, mariadbDerivedNames, mariadbConstraintNameScope),
    [],
  );
});

test("RENAME TABLE renames no constraint (P14)", () => {
  for (const name of ["ch_chk_1", "ch_ibfk_x", "CONSTRAINT_1", "1", "a"]) {
    assert.equal(mariadbRenameRule(name, "ch", "cr"), name);
  }
});
