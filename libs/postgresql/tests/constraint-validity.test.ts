// NOT VALID, [NOT] ENFORCED, NO INHERIT, table-level NOT NULL, VALIDATE CONSTRAINT and ALTER
// CONSTRAINT (ADR 0056 Decisions 2.4 and 8, PGT-05): parse and print, the constraint properties,
// replay, write-back and the trigger states of a NOT ENFORCED foreign key. The native tests check
// the same forms against pg_constraint (`tests/native/constraint-validity.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Constraint, DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelOf = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && JSON.stringify(result.failure))}`,
  );
  return result.success;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

/** The text without the layout the printer chooses: case, spaces and the break after `(`. */
const flat = (text: string) =>
  text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .trim()
    .replace(/;$/, "");

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(flat(printed), flat(expected));
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
};

const refused = (sql: string) =>
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);

const table = (sql: string, name = "t") => modelOf(sql).tables.find((item) => item.name === name)!;

const entries = (sql: string): readonly Constraint[] => table(sql).constraints;

/** The SQL the model of `sql` writes back, through JSON as a restored model is. */
const written = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelOf(sql)))),
      documentCodec.encode,
    ),
  );

const base = "CREATE TABLE p (id integer PRIMARY KEY);\n";

test("the attributes round trip as written", () => {
  for (const sql of [
    "CREATE TABLE t (a integer NOT NULL NO INHERIT)",
    "CREATE TABLE t (a integer CHECK (a > 0) NO INHERIT)",
    "CREATE TABLE t (a integer CHECK (a > 0) NOT ENFORCED)",
    "CREATE TABLE t (a integer CHECK (a > 0) NO INHERIT ENFORCED)",
    "CREATE TABLE t (a integer REFERENCES p (id) DEFERRABLE NOT ENFORCED)",
    "CREATE TABLE t (a integer, CHECK (a > 0) NO INHERIT NOT VALID NOT ENFORCED)",
    "CREATE TABLE t (a integer, FOREIGN KEY (a) REFERENCES p (id) NOT DEFERRABLE NOT VALID ENFORCED)",
    "CREATE TABLE t (a integer, NOT NULL a)",
    "CREATE TABLE t (a integer, CONSTRAINT n NOT NULL a NO INHERIT NOT VALID)",
    "ALTER TABLE t ADD CONSTRAINT n NOT NULL a NOT VALID",
    "ALTER TABLE t ADD NOT NULL a NO INHERIT",
    "ALTER TABLE t ADD CHECK (a > 0) NOT VALID",
    "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p (id) NOT ENFORCED",
    "ALTER TABLE t VALIDATE CONSTRAINT c",
    "ALTER TABLE t ALTER CONSTRAINT c DEFERRABLE INITIALLY DEFERRED NOT ENFORCED",
    "ALTER TABLE t ALTER CONSTRAINT c NOT DEFERRABLE",
    "ALTER TABLE t ALTER CONSTRAINT c ENFORCED",
    "ALTER TABLE t ALTER CONSTRAINT c INHERIT",
    "ALTER TABLE t ALTER CONSTRAINT c NO INHERIT",
  ]) {
    roundTrip(sql);
  }
});

test("attributes are accepted where PostgreSQL's grammar accepts them and refused elsewhere", () => {
  for (const sql of [
    // Column constraints: NO INHERIT after CHECK and NOT NULL only, NOT VALID never.
    "CREATE TABLE t (a integer NOT NULL NOT VALID)",
    "CREATE TABLE t (a integer CHECK (a > 0) NOT VALID)",
    "CREATE TABLE t (a integer REFERENCES p (id) NOT VALID)",
    "CREATE TABLE t (a integer CHECK (a > 0) ENFORCED NO INHERIT)",
    "CREATE TABLE t (a integer NOT NULL ENFORCED)",
    "CREATE TABLE t (a integer UNIQUE NOT ENFORCED)",
    "CREATE TABLE t (a integer PRIMARY KEY NO INHERIT)",
    "CREATE TABLE t (a integer REFERENCES p (id) NO INHERIT)",
    // Table constraints: each kind takes its own attributes.
    "CREATE TABLE t (a integer, UNIQUE (a) NOT VALID)",
    "CREATE TABLE t (a integer, PRIMARY KEY (a) NOT ENFORCED)",
    "CREATE TABLE t (a integer, FOREIGN KEY (a) REFERENCES p (id) NO INHERIT)",
    "CREATE TABLE t (a integer, CHECK (a > 0) DEFERRABLE)",
    "CREATE TABLE t (a integer, NOT NULL a NOT ENFORCED)",
    "CREATE TABLE t (a integer, NOT NULL a DEFERRABLE)",
    "CREATE TABLE t (a integer, CHECK (a > 0) ENFORCED NOT ENFORCED)",
    // ALTER CONSTRAINT.
    "ALTER TABLE t ALTER CONSTRAINT c NOT VALID",
    "ALTER TABLE t ALTER CONSTRAINT c",
    "ALTER TABLE t ALTER CONSTRAINT c NO INHERIT DEFERRABLE",
    "ALTER TABLE t VALIDATE c",
  ]) {
    refused(sql);
  }
});

test("a constraint property is absent at its default", () => {
  const [inherit, plain, enforced, key] = entries(
    `${base}CREATE TABLE t (a integer, b integer, CHECK (a > 0) NO INHERIT, CONSTRAINT v CHECK (b > 0), CONSTRAINT e CHECK (b > 1) NOT ENFORCED, FOREIGN KEY (a) REFERENCES p (id) NOT ENFORCED)`,
  ).map((item) => item.properties);
  assert.deepEqual(
    [inherit!["noInherit"], inherit!["notValid"], inherit!["notEnforced"]],
    [true, undefined, undefined],
  );
  assert.deepEqual(Object.keys(plain!).toSorted(), ["expression", "name"]);
  assert.deepEqual(
    [enforced!["notEnforced"], enforced!["notValid"], enforced!["noInherit"]],
    [true, true, undefined],
  );
  assert.deepEqual([key!["notEnforced"], key!["notValid"]], [true, true]);
});

test("a table in CREATE TABLE has its NOT VALID constraints valid", () => {
  const [check, key] = entries(
    `${base}CREATE TABLE t (a integer, CONSTRAINT c CHECK (a > 0) NOT VALID, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id) NOT VALID)`,
  );
  assert.equal(check!.properties["notValid"], undefined);
  assert.equal(key!.properties["notValid"], undefined);
  const nonNull = table("CREATE TABLE t (a integer, NOT NULL a NOT VALID)");
  assert.deepEqual(nonNull.columns[0]!.constraints, [{ kind: "NotNull", properties: {} }]);
});

test("ADD … NOT VALID records the property and VALIDATE removes it", () => {
  const sql = `${base}CREATE TABLE t (a integer, b integer);
ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID;
ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (b) REFERENCES p (id) NOT VALID;
ALTER TABLE t ADD CONSTRAINT n NOT NULL a NOT VALID;`;
  const invalid = table(sql);
  assert.deepEqual(
    invalid.constraints.map((item) => item.properties["notValid"]),
    [true, true],
  );
  assert.deepEqual(invalid.columns[0]!.constraints, [
    { kind: "NotNull", properties: { name: "n", notValid: true } },
  ]);
  const valid = table(
    `${sql}\nALTER TABLE t VALIDATE CONSTRAINT c, VALIDATE CONSTRAINT f, VALIDATE CONSTRAINT n;`,
  );
  assert.deepEqual(
    valid.constraints.map((item) => item.properties["notValid"]),
    [undefined, undefined],
  );
  assert.deepEqual(valid.columns[0]!.constraints, [{ kind: "NotNull", properties: { name: "n" } }]);
});

test("NOT ENFORCED is stored as not valid and VALIDATE refuses it", () => {
  const sql = `${base}CREATE TABLE t (a integer, CONSTRAINT c CHECK (a > 0) NOT ENFORCED)`;
  assert.deepEqual(
    [
      table(sql).constraints[0]!.properties["notValid"],
      table(sql).constraints[0]!.properties["notEnforced"],
    ],
    [true, true],
  );
  assert.match(
    diagnostics(`${sql};\nALTER TABLE t VALIDATE CONSTRAINT c`)[0]!,
    /cannot validate NOT ENFORCED constraint/,
  );
});

test("VALIDATE CONSTRAINT refuses a missing constraint and a kind PostgreSQL cannot validate", () => {
  assert.match(
    diagnostics(`${base}ALTER TABLE p VALIDATE CONSTRAINT nope`)[0]!,
    /^UndeclaredConstraint: .*nope/,
  );
  assert.match(
    diagnostics(`${base}ALTER TABLE p VALIDATE CONSTRAINT p_pkey`)[0]!,
    /^IncompatibleChange: .*cannot validate constraint "p_pkey" of relation "p"/,
  );
});

test("table-level NOT NULL is the column's NotNull entry", () => {
  assert.deepEqual(table("CREATE TABLE t (a integer, NOT NULL a)").columns[0]!.constraints, [
    { kind: "NotNull", properties: {} },
  ]);
  assert.deepEqual(
    table("CREATE TABLE t (a integer, CONSTRAINT x NOT NULL a NO INHERIT)").columns[0]!.constraints,
    [{ kind: "NotNull", properties: { name: "x", noInherit: true } }],
  );
  // Merged with the column's own, the explicit name wins.
  assert.deepEqual(
    table("CREATE TABLE t (a integer NOT NULL, CONSTRAINT x NOT NULL a)").columns[0]!.constraints,
    [{ kind: "NotNull", properties: { name: "x" } }],
  );
  assert.match(
    diagnostics("CREATE TABLE t (a integer CONSTRAINT y NOT NULL, CONSTRAINT x NOT NULL a)")[0]!,
    /conflicting not-null constraint names "y" and "x"/,
  );
  assert.match(
    diagnostics("CREATE TABLE t (a integer NOT NULL, NOT NULL a NO INHERIT)")[0]!,
    /conflicting NO INHERIT declaration for not-null constraint on column "a"/,
  );
  assert.match(diagnostics("CREATE TABLE t (a integer, NOT NULL nope)")[0]!, /^UndeclaredColumn: /);
});

test("ADD NOT NULL follows PostgreSQL on a column that has one", () => {
  const sql = "CREATE TABLE t (a integer NOT NULL, b integer NOT NULL NO INHERIT, c integer)";
  assert.match(
    diagnostics(`${sql};\nALTER TABLE t ADD CONSTRAINT x NOT NULL a`)[0]!,
    /cannot create not-null constraint "x" on column "a" of table "t"/,
  );
  assert.match(
    diagnostics(`${sql};\nALTER TABLE t ADD NOT NULL a NO INHERIT`)[0]!,
    /cannot change NO INHERIT status of NOT NULL constraint "t_a_not_null" on relation "t"/,
  );
  assert.match(
    diagnostics(`${sql};\nALTER TABLE t ADD NOT NULL b`)[0]!,
    /cannot change NO INHERIT status of NOT NULL constraint "t_b_not_null" on relation "t"/,
  );
  assert.match(
    diagnostics(`${sql};\nALTER TABLE t ALTER COLUMN b SET NOT NULL`)[0]!,
    /cannot change NO INHERIT status of NOT NULL constraint "t_b_not_null" on relation "t"/,
  );
  assert.match(
    diagnostics(
      `${sql};\nALTER TABLE t ADD CONSTRAINT x NOT NULL c NOT VALID;\nALTER TABLE t ADD NOT NULL c`,
    )[0]!,
    /incompatible NOT VALID constraint "x" on relation "t"/,
  );
  // The same constraint again is no change; SET NOT NULL validates one that is not valid.
  assert.deepEqual(table(`${sql};\nALTER TABLE t ADD NOT NULL a`).columns[0]!.constraints, [
    { kind: "NotNull", properties: {} },
  ]);
  assert.deepEqual(
    table(
      `${sql};\nALTER TABLE t ADD CONSTRAINT x NOT NULL c NOT VALID;\nALTER TABLE t ALTER COLUMN c SET NOT NULL`,
    ).columns[2]!.constraints,
    [{ kind: "NotNull", properties: { name: "x" } }],
  );
});

test("ALTER CONSTRAINT is accepted where PostgreSQL 18 accepts it", () => {
  const sql = `${base}CREATE TABLE t (a integer NOT NULL, b integer, CONSTRAINT f FOREIGN KEY (b) REFERENCES p (id), CONSTRAINT c CHECK (a > 0));\n`;
  const foreignKey = (more: string) =>
    table(`${sql}ALTER TABLE t ALTER CONSTRAINT f ${more}`).constraints[0]!.properties;
  assert.equal(foreignKey("DEFERRABLE")["deferrable"], true);
  assert.deepEqual(
    [foreignKey("INITIALLY DEFERRED")["deferrable"], foreignKey("INITIALLY DEFERRED")["initially"]],
    [true, "DEFERRED"],
  );
  // INITIALLY IMMEDIATE alone makes the key not deferrable.
  assert.equal(
    table(
      `${sql}ALTER TABLE t ALTER CONSTRAINT f DEFERRABLE;\nALTER TABLE t ALTER CONSTRAINT f INITIALLY IMMEDIATE`,
    ).constraints[0]!.properties["deferrable"],
    undefined,
  );
  assert.deepEqual(
    [foreignKey("NOT ENFORCED")["notEnforced"], foreignKey("NOT ENFORCED")["notValid"]],
    [true, true],
  );
  assert.equal(
    table(
      `${sql}ALTER TABLE t ALTER CONSTRAINT f NOT ENFORCED;\nALTER TABLE t ALTER CONSTRAINT f ENFORCED`,
    ).constraints[0]!.properties["notValid"],
    undefined,
  );
  assert.deepEqual(
    table(`${sql}ALTER TABLE t ALTER CONSTRAINT t_a_not_null NO INHERIT`).columns[0]!.constraints,
    [{ kind: "NotNull", properties: { noInherit: true } }],
  );
  for (const [action, message] of [
    ["c DEFERRABLE", /constraint "c" of relation "t" is not a foreign key constraint/],
    ["c ENFORCED", /cannot alter enforceability of constraint "c" of relation "t"/],
    ["t_a_not_null NOT ENFORCED", /cannot alter enforceability of constraint "t_a_not_null"/],
    ["f NO INHERIT", /constraint "f" of relation "t" is not a not-null constraint/],
    ["nope INHERIT", /constraint .*nope/],
  ] as const) {
    const [first] = diagnostics(`${sql}ALTER TABLE t ALTER CONSTRAINT ${action}`);
    assert.match(first!, message, action);
  }
  assert.match(
    diagnostics(`${sql}ALTER TABLE t ALTER CONSTRAINT nope DEFERRABLE`)[0]!,
    /^UndeclaredConstraint: /,
  );
});

test("a NOT ENFORCED foreign key has no internal triggers", () => {
  const sql = `${base}CREATE TABLE t (a integer, b integer, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id) NOT ENFORCED, CONSTRAINT g FOREIGN KEY (b) REFERENCES p (id));\n`;
  const states = (text: string) =>
    table(text).constraints.map((item) => [
      item.properties["checkTriggers"],
      item.properties["actionTriggers"],
    ]);
  // ALL reaches the enforced key only.
  assert.deepEqual(states(`${sql}ALTER TABLE t DISABLE TRIGGER ALL`), [
    [undefined, undefined],
    ["disabled", undefined],
  ]);
  // ENFORCED creates the triggers, in origin mode.
  assert.deepEqual(
    states(`${sql}ALTER TABLE t DISABLE TRIGGER ALL;\nALTER TABLE t ALTER CONSTRAINT f ENFORCED`),
    [
      [undefined, undefined],
      ["disabled", undefined],
    ],
  );
  // NOT ENFORCED drops the triggers and their states.
  assert.deepEqual(
    states(
      `${sql}ALTER TABLE t DISABLE TRIGGER ALL;\nALTER TABLE t ALTER CONSTRAINT g NOT ENFORCED`,
    ),
    [
      [undefined, undefined],
      [undefined, undefined],
    ],
  );
});

test("the constraint actions apply in PostgreSQL's pass order", () => {
  const sql = `${base}CREATE TABLE t (a integer, b integer);\n`;
  // VALIDATE and ALTER CONSTRAINT run after ADD, whatever the written order.
  const model = table(
    `${sql}ALTER TABLE t VALIDATE CONSTRAINT c, ALTER CONSTRAINT f DEFERRABLE, ADD CONSTRAINT c CHECK (a > 0) NOT VALID, ADD CONSTRAINT f FOREIGN KEY (b) REFERENCES p (id)`,
  );
  assert.equal(model.constraints[0]!.properties["notValid"], undefined);
  assert.equal(model.constraints[1]!.properties["deferrable"], true);
  // ADD NOT NULL runs after SET NOT NULL, so the derived name wins and the named add is refused.
  assert.match(
    diagnostics(`${sql}ALTER TABLE t ADD CONSTRAINT n NOT NULL a, ALTER COLUMN a SET NOT NULL`)[0]!,
    /cannot create not-null constraint "n"/,
  );
});

test("the model writes back", () => {
  for (const sql of [
    `${base}CREATE TABLE t (a integer NOT NULL NO INHERIT, b integer CHECK (b > 0) NO INHERIT, c integer REFERENCES p (id) NOT ENFORCED, CONSTRAINT e CHECK (a > 1) NOT ENFORCED)`,
    `${base}CREATE TABLE t (a integer, b integer);\nALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID;\nALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (b) REFERENCES p (id) NOT VALID`,
    `${base}CREATE TABLE t (a integer, b integer, CONSTRAINT v CHECK (b > 0));\nALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID;\nALTER TABLE t ADD CONSTRAINT w CHECK (a > 1)`,
    `CREATE TABLE t (a integer, b integer);\nALTER TABLE t ADD CONSTRAINT n NOT NULL a NOT VALID;\nALTER TABLE t ADD NOT NULL b NO INHERIT`,
    `${base}CREATE TABLE t (a integer, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id) DEFERRABLE);\nALTER TABLE t ALTER CONSTRAINT f NOT ENFORCED`,
  ]) {
    const model = modelOf(sql);
    const text = written(sql);
    const again = modelOf(text);
    assert.deepEqual(again.tables, model.tables, text);
  }
  // A NOT VALID constraint follows its table.
  assert.match(
    written(`CREATE TABLE t (a integer);\nALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID`),
    /CREATE TABLE public\.t \(\s*a INTEGER\s*\);\s+ALTER TABLE public\.t ADD CONSTRAINT c CHECK \(a > 0\) NOT VALID;/,
  );
});

test("a model that a column definition cannot write is refused", () => {
  const model = JSON.parse(JSON.stringify(modelOf("CREATE TABLE t (a integer CHECK (a > 0))")));
  model.tables[0].columns[0].constraints[0].properties.notValid = true;
  assert.ok(
    Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema(model)))),
    "a column CHECK cannot be NOT VALID inline",
  );
});

test("a NO INHERIT NOT NULL constraint on a primary key column is refused as CREATE TABLE refuses it", () => {
  assert.match(
    diagnostics("CREATE TABLE t (a integer NOT NULL NO INHERIT PRIMARY KEY)")[0]!,
    /conflicting NO INHERIT declarations for not-null constraints on column "a"/,
  );
  // ALTER CONSTRAINT reaches it, and the model cannot be written back (it has no statement for it).
  const model = JSON.parse(
    JSON.stringify(
      modelOf(
        "CREATE TABLE t (a integer PRIMARY KEY);\nALTER TABLE t ALTER CONSTRAINT t_a_not_null NO INHERIT",
      ),
    ),
  );
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema(model)))));
});
