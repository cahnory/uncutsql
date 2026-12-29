import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  encodeMigration,
  lowerMigration,
  mysqlLowering,
  mysqlLoweringProfile,
  mysqlModel,
  schema,
} from "../src/index.ts";
import type { DerivedNames, MysqlLowering, RenameRule } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf, upMigration } from "./native/migrations.ts";
import type { Resolutions } from "./native/migrations.ts";

// Neutral derivations of each lowering-profile field (ADR 0012 Decision 4): made-up rules, each
// checked against the default lowering in the same process.

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const exports: MysqlLowering = {
  canonicalDatabaseSchema,
  encodeMigration,
  lowerMigration,
};

const planOf = (
  target: MysqlLowering,
  before: DatabaseSchema,
  after: DatabaseSchema,
  resolutions?: Resolutions,
) => run(target.lowerMigration(upMigration(before, after, resolutions), before, after));

const scriptOf = (
  target: MysqlLowering,
  beforeSql: string,
  afterSql: string,
  resolutions?: Resolutions,
): readonly string[] =>
  run(target.encodeMigration(planOf(target, modelOf(beforeSql), modelOf(afterSql), resolutions)))
    .split("\n")
    .filter((line) => line !== "");

const defaults = {
  connection: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

/** The names of a canonical model's constraints, per table. */
const canonicalNames = (target: MysqlLowering, model: DatabaseSchema) =>
  Effect.runSync(target.canonicalDatabaseSchema(model, defaults)).tables.map((table) => [
    table.name,
    table.constraints.map((item) => String(item.properties["name"])),
  ]);

const pairs: readonly (readonly [string, string, Resolutions?])[] = [
  [
    "",
    `CREATE TABLE p (id INT PRIMARY KEY);
     CREATE TABLE t (a INT CHECK (a > 0), b INT, CHECK (a < b), FOREIGN KEY (b) REFERENCES p (id))`,
  ],
  [
    `CREATE TABLE p (id INT PRIMARY KEY);
     CREATE TABLE c (p_id INT, FOREIGN KEY (p_id) REFERENCES p (id)); CREATE TABLE k (id INT)`,
    "CREATE TABLE k (id INT)",
  ],
  [
    "CREATE TABLE p (id INT, CHECK (id > 0), CONSTRAINT p_chk_named CHECK (id < 9))",
    "CREATE TABLE q (id INT, CHECK (id > 0), CONSTRAINT p_chk_named CHECK (id < 9))",
    { p: { action: "rename", target: "q" } },
  ],
];

test("mysqlLowering() and mysqlLowering(mysqlLoweringProfile) are the exported lowering", () => {
  for (const target of [mysqlLowering(), mysqlLowering(mysqlLoweringProfile)]) {
    for (const [before, after, resolutions] of pairs) {
      const expected = planOf(exports, modelOf(before), modelOf(after), resolutions);
      assert.deepEqual(planOf(target, modelOf(before), modelOf(after), resolutions), expected);
      assert.deepEqual(
        scriptOf(target, before, after, resolutions),
        scriptOf(exports, before, after, resolutions),
      );
      assert.deepEqual(
        canonicalNames(target, modelOf(after)),
        canonicalNames(exports, modelOf(after)),
      );
    }
  }
});

/**
 * A made-up scheme: a column check takes its column's name, another check the lowest free
 * `ck<n>`; a foreign key its index name, else `fk_<table>_<n>`.
 */
const derivedNames: DerivedNames = {
  check: ({ column, taken }) => {
    if (column !== undefined) {
      return column;
    }
    let n = 1;
    while (taken(`ck${n}`)) {
      n += 1;
    }
    return `ck${n}`;
  },
  foreignKey: ({ constraint, ordinal, table }) =>
    typeof constraint.properties["index"] === "string"
      ? constraint.properties["index"]
      : `fk_${table}_${ordinal}`,
};

test("derivedNames names the CHECKs and foreign keys of plans, scripts and canonical models", () => {
  const named = mysqlLowering({ derivedNames });
  const before = "CREATE TABLE p (id INT PRIMARY KEY)";
  const after = `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE t (a INT CHECK (a > 0), b INT, CONSTRAINT CK1 CHECK (b > 0), CHECK (a < b),
      FOREIGN KEY fx (a) REFERENCES p (id), FOREIGN KEY (b) REFERENCES p (id))`;
  const plan = planOf(named, modelOf(before), modelOf(after));
  const create = plan.statements.find((statement) => statement._tag === "CreateTable")!;
  assert.deepEqual(
    create.definition.elements.flatMap((element) =>
      element._tag === "Check" || element._tag === "ForeignKey" ? [element.constraint] : [],
    ),
    ["a", "CK1", "ck2", "fx", "fk_t_2"],
  );
  assert.deepEqual(scriptOf(named, before, after), [
    "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.",
    "CREATE TABLE t (a INT, b INT, INDEX fx (a), INDEX b (b), CONSTRAINT a CHECK (a > 0), CONSTRAINT CK1 CHECK (b > 0), CONSTRAINT ck2 CHECK (a < b), CONSTRAINT fx FOREIGN KEY (a) REFERENCES p (id), CONSTRAINT fk_t_2 FOREIGN KEY (b) REFERENCES p (id));",
  ]);
  assert.deepEqual(scriptOf(exports, before, after).slice(1), [
    "CREATE TABLE t (a INT, b INT, INDEX fx (a), INDEX b (b), CONSTRAINT t_chk_1 CHECK (a > 0), CONSTRAINT CK1 CHECK (b > 0), CONSTRAINT t_chk_2 CHECK (a < b), CONSTRAINT t_ibfk_1 FOREIGN KEY (a) REFERENCES p (id), CONSTRAINT t_ibfk_2 FOREIGN KEY (b) REFERENCES p (id));",
  ]);
  assert.deepEqual(canonicalNames(named, modelOf(after))[1], [
    "t",
    ["CK1", "a", "ck2", "fk_t_2", "fx"],
  ]);
  // Renumbering follows the rule: removing the first column check renames nothing else.
  assert.deepEqual(
    scriptOf(
      named,
      "CREATE TABLE t (a INT CHECK (a > 0), b INT CHECK (b > 0))",
      "CREATE TABLE t (a INT, b INT CHECK (b > 0))",
    ),
    [
      "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.",
      "ALTER TABLE t DROP CHECK a;",
    ],
  );
});

test("renameRule decides which constraint names RENAME TABLE rewrites", () => {
  const keep = mysqlLowering({ renameRule: ((name) => name) satisfies RenameRule });
  const rename = { p: { action: "rename", target: "q" } } as const;
  // A declared name with the old prefix: MySQL rewrites it, so the desired name is recreated.
  const declaredBefore = "CREATE TABLE p (id INT, CONSTRAINT p_chk_named CHECK (id < 9))";
  const declaredAfter = "CREATE TABLE q (id INT, CONSTRAINT p_chk_named CHECK (id < 9))";
  assert.deepEqual(scriptOf(exports, declaredBefore, declaredAfter, rename).slice(1), [
    "-- WARNING: CHECK q_chk_named of q is recreated as p_chk_named, since the server cannot rename a constraint; its rows are checked again.",
    "RENAME TABLE p TO q;",
    "ALTER TABLE q DROP CHECK q_chk_named, ADD CONSTRAINT p_chk_named CHECK (id < 9);",
  ]);
  assert.deepEqual(scriptOf(keep, declaredBefore, declaredAfter, rename).slice(1), [
    "RENAME TABLE p TO q;",
  ]);
  // A derived name: MySQL's rewrite gives the new derived name; a rule that keeps it does not.
  const derivedBefore = "CREATE TABLE p (id INT, CHECK (id > 0))";
  const derivedAfter = "CREATE TABLE q (id INT, CHECK (id > 0))";
  assert.deepEqual(scriptOf(exports, derivedBefore, derivedAfter, rename).slice(1), [
    "RENAME TABLE p TO q;",
  ]);
  assert.deepEqual(scriptOf(keep, derivedBefore, derivedAfter, rename).slice(1), [
    "-- WARNING: CHECK p_chk_1 of q is recreated as q_chk_1, since the server cannot rename a constraint; its rows are checked again.",
    "RENAME TABLE p TO q;",
    "ALTER TABLE q DROP CHECK p_chk_1, ADD CONSTRAINT q_chk_1 CHECK (id > 0);",
  ]);
});

test("dropTables perTable writes one DROP TABLE per table, in the same order", () => {
  const [before, after] = pairs[1]!;
  const perTable = mysqlLowering({ dropTables: "perTable" });
  const drops = (target: MysqlLowering) =>
    planOf(target, modelOf(before), modelOf(after)).statements.filter(
      (statement) => statement._tag === "DropTables",
    );
  assert.deepEqual(drops(exports), [
    { _tag: "DropTables", tables: [{ name: "c" }, { name: "p" }] },
  ]);
  assert.deepEqual(drops(perTable), [
    { _tag: "DropTables", tables: [{ name: "c" }] },
    { _tag: "DropTables", tables: [{ name: "p" }] },
  ]);
  const statements = (target: MysqlLowering) =>
    scriptOf(target, before, after).filter((line) => line.startsWith("DROP"));
  assert.deepEqual(statements(exports), ["DROP TABLE c, p;"]);
  assert.deepEqual(statements(perTable), ["DROP TABLE c;", "DROP TABLE p;"]);
});

test("dropCheck dropConstraint writes DROP CONSTRAINT for a removed CHECK, and nothing else", () => {
  // A named CHECK is removed from a table that remains, and another is added to it.
  const before = "CREATE TABLE t (a INT, b INT, CONSTRAINT c CHECK (a > 0))";
  const after = "CREATE TABLE t (a INT, b INT, CONSTRAINT d CHECK (b > 0))";
  const dropConstraint = mysqlLowering({ dropCheck: "dropConstraint" });
  assert.deepEqual(scriptOf(exports, before, after), [
    "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.",
    "ALTER TABLE t DROP CHECK c, ADD CONSTRAINT d CHECK (b > 0);",
  ]);
  assert.deepEqual(scriptOf(dropConstraint, before, after), [
    "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.",
    "ALTER TABLE t DROP CONSTRAINT c, ADD CONSTRAINT d CHECK (b > 0);",
  ]);
});

test("omittedAction fills an omitted foreign-key action in the canonical form and the diff", () => {
  // A foreign key without actions, and the same key with explicit RESTRICT actions.
  const omitted =
    "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (b INT, FOREIGN KEY (b) REFERENCES p (id))";
  const explicit = `CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (b INT,
    FOREIGN KEY (b) REFERENCES p (id) ON DELETE RESTRICT ON UPDATE RESTRICT)`;
  const restrict = mysqlLowering({ omittedAction: "RESTRICT" });
  const actions = (target: MysqlLowering, sql: string) =>
    Effect.runSync(target.canonicalDatabaseSchema(modelOf(sql), defaults))
      .tables.find((table) => table.name === "t")!
      .constraints.map((item) => [item.properties["onDelete"], item.properties["onUpdate"]]);
  assert.deepEqual(actions(exports, omitted), [["NO ACTION", "NO ACTION"]]);
  assert.deepEqual(actions(restrict, omitted), [["RESTRICT", "RESTRICT"]]);
  assert.deepEqual(actions(restrict, explicit), [["RESTRICT", "RESTRICT"]]);
  // Under RESTRICT the live key already equals the desired one, so the foreign key is kept.
  const alters = (target: MysqlLowering, before: string, after: string) =>
    scriptOf(target, before, after).filter((line) => line.startsWith("ALTER"));
  assert.deepEqual(alters(restrict, omitted, explicit), []);
  assert.notDeepEqual(alters(exports, omitted, explicit), []);
});

test("scriptHeader is the first line of every script", () => {
  const header = "-- The server commits each statement.";
  const target = mysqlLowering({ scriptHeader: header });
  assert.deepEqual(scriptOf(target, "", "CREATE TABLE t (a INT)"), [
    header,
    "CREATE TABLE t (a INT);",
  ]);
  const empty = { statements: [], warnings: [] };
  assert.equal(run(target.encodeMigration(empty)), header);
  // A profile without data statements has no empty draft to write.
  assert.equal(run(mysqlLowering({ dataStatements: false }).encodeMigration(empty)), "");
  assert.notEqual(scriptOf(exports, "", "CREATE TABLE t (a INT)")[0], header);
});

test("model fields reach lowering and the canonical model", () => {
  // A rule under which a DESC key part covers a foreign key: no supporting index is added.
  const usableKeyPart = (term: { readonly length?: unknown }) => term.length === undefined;
  const target = mysqlLowering({ model: { usableKeyPart } });
  const text = `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE t (a INT, KEY x (a DESC), FOREIGN KEY (a) REFERENCES p (id))`;
  const model = run(
    mysqlModel({ usableKeyPart }).toDatabaseSchema(run(document(schema, trivia).decode(text))),
  );
  const indexes = (lowering: MysqlLowering) =>
    Effect.runSync(lowering.canonicalDatabaseSchema(model, defaults))
      .tables.find((table) => table.name === "t")!
      .indexes!.map((index) => index.name);
  assert.deepEqual(indexes(target), ["x"]);
  assert.deepEqual(indexes(exports), ["a", "x"]);
  const create = (lowering: MysqlLowering) =>
    run(
      lowering.encodeMigration(
        run(
          lowering.lowerMigration(
            upMigration({ namespaces: [], tables: [] }, model),
            { namespaces: [], tables: [] },
            model,
          ),
        ),
      ),
    )
      .split("\n")
      .filter((line) => line.startsWith("CREATE TABLE t"));
  assert.deepEqual(create(target), [
    "CREATE TABLE t (a INT, INDEX x (a DESC), CONSTRAINT t_ibfk_1 FOREIGN KEY (a) REFERENCES p (id));",
  ]);
});

test("derived and default lowerings alternate without shared state", () => {
  const derived = mysqlLowering({
    derivedNames,
    dropCheck: "dropConstraint",
    dropTables: "perTable",
    scriptHeader: "-- X",
  });
  const [before, after] = pairs[0]!;
  const first = scriptOf(exports, before, after);
  const other = scriptOf(derived, before, after);
  assert.notDeepEqual(first, other);
  for (let round = 0; round < 3; round += 1) {
    assert.deepEqual(scriptOf(exports, before, after), first);
    assert.deepEqual(scriptOf(derived, before, after), other);
  }
});
