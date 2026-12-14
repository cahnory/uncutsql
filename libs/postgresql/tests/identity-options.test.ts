// Identity options of ADR 0056 Decisions 2.5 and 2.9 (PGT-04): `SEQUENCE NAME`, `RESTART`, several
// changes in one `ALTER COLUMN`, the sequence name kept under renames, and the generated renames.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffStructures, SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";

const identity = "GENERATED ALWAYS AS IDENTITY";

const parse = (sql: string) => Effect.runSync(Effect.result(dialect.parse(sql)));

const model = (sql: string): DatabaseSchema => modelOf(sql);

const failure = (sql: string): string => {
  const result = parse(sql);
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};

const diagnostics = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(dialect.toDatabaseSchema(Effect.runSync(dialect.parse(sql)))),
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics;
};

/** Parses `source`, which prints and parses back to the same AST, with `snippet` in its text. */
const roundTrip = (source: string, snippet: string) => {
  const ast = Effect.runSync(dialect.parse(source));
  const written = Effect.runSync(dialect.format(ast));
  assert.ok(written.includes(snippet), written);
  assert.deepEqual(Effect.runSync(dialect.parse(written)), ast);
  return ast;
};

/** The recorded sequence name of the identity of column `column` of table `table`. */
const recorded = (sql: string, table: string, column: string) =>
  model(sql)
    .tables.find((item) => item.name === table)
    ?.columns.find((item) => item.name === column)
    ?.constraints.find((item) => item.kind === "Identity")?.properties["sequenceName"];

test("SEQUENCE NAME parses in CREATE TABLE, ADD COLUMN and ADD GENERATED, and prints canonically", () => {
  roundTrip(
    `CREATE TABLE t (a int ${identity} (START WITH 5 SEQUENCE NAME "My Seq" CYCLE));`,
    `${identity} (START WITH 5 SEQUENCE NAME "My Seq" CYCLE)`,
  );
  roundTrip(
    `ALTER TABLE t ADD COLUMN b int ${identity} (SEQUENCE NAME bn);`,
    `${identity} (SEQUENCE NAME bn)`,
  );
  roundTrip(
    `ALTER TABLE t ALTER COLUMN a ADD ${identity} (sequence   name an INCREMENT 2);`,
    `ADD ${identity} (SEQUENCE NAME an INCREMENT BY 2)`,
  );
});

test("a schema-qualified SEQUENCE NAME, LOGGED and UNLOGGED parse and print canonically", () => {
  for (const option of ["SEQUENCE NAME s.x", 'SEQUENCE NAME "S"."X y"', "LOGGED", "UNLOGGED"]) {
    for (const sql of [
      `CREATE TABLE t (a int ${identity} (${option}))`,
      `ALTER TABLE t ADD COLUMN a int ${identity} (${option})`,
      `ALTER TABLE t ALTER a ADD ${identity} (${option})`,
    ]) {
      roundTrip(`${sql};`, `(${option})`);
    }
  }
  const [create] = Effect.runSync(
    dialect.parse(`CREATE TABLE t (a int ${identity} (SEQUENCE NAME s.x UNLOGGED))`),
  ) as unknown as readonly {
    elements: readonly { constraints: readonly { options: unknown }[] }[];
  }[];
  assert.deepEqual(create?.elements[0]?.constraints[0]?.options, [
    { _tag: "SequenceName", name: "x", schema: "s" },
    { _tag: "Persistence", unlogged: true },
  ]);
  for (const sql of [
    `CREATE TABLE t (a int ${identity} (SEQUENCE NAME a SEQUENCE NAME b))`,
    `CREATE TABLE t (a int ${identity} (LOGGED UNLOGGED))`,
    `CREATE TABLE t (a int ${identity} (UNLOGGED UNLOGGED))`,
    `ALTER TABLE t ALTER a SET LOGGED SET UNLOGGED`,
  ]) {
    assert.ok(failure(sql).includes("without conflicting or redundant"), sql);
  }
});

test("ALTER COLUMN SET LOGGED and SET UNLOGGED parse, print, and are refused by replay as PostgreSQL refuses them", () => {
  roundTrip("ALTER TABLE t ALTER c SET LOGGED;", "ALTER c SET LOGGED");
  roundTrip("ALTER TABLE t ALTER c SET UNLOGGED SET INCREMENT BY 2;", "SET UNLOGGED SET INCREMENT");
  for (const option of ["LOGGED", "UNLOGGED"]) {
    const found = diagnostics(
      `CREATE TABLE t (a int ${identity});\nALTER TABLE t ALTER a SET ${option};`,
    );
    assert.deepEqual(
      found.map((item) => item.code),
      ["IncompatibleChange"],
    );
    assert.ok(found[0]?.message.includes(`option "${option.toLowerCase()}" not recognized`));
  }
});

/** The identity properties of column `column` of table `table`. */
const identityOf = (sql: string, table: string, column: string) =>
  model(sql)
    .tables.find((item) => item.name === table)
    ?.columns.find((item) => item.name === column)
    ?.constraints.find((item) => item.kind === "Identity")?.properties;

test("sequencePersistence is absent when it equals the table's persistence", () => {
  const persistence = (sql: string, table = "t", column = "a") =>
    identityOf(sql, table, column)?.["sequencePersistence"];
  assert.equal(persistence(`CREATE TABLE t (a int ${identity} (UNLOGGED))`), "unlogged");
  assert.equal(persistence(`CREATE TABLE t (a int ${identity} (LOGGED))`), undefined);
  assert.equal(persistence(`CREATE UNLOGGED TABLE t (a int ${identity})`), undefined);
  assert.equal(persistence(`CREATE UNLOGGED TABLE t (a int ${identity} (UNLOGGED))`), undefined);
  assert.equal(persistence(`CREATE UNLOGGED TABLE t (a int ${identity} (LOGGED))`), "logged");
  const add = (table: string, column: string, option: string) =>
    persistence(`${table};\nALTER TABLE t ADD COLUMN b int ${identity} (${option});`, "t", column);
  assert.equal(add("CREATE TABLE t (a int)", "b", "UNLOGGED"), "unlogged");
  assert.equal(add("CREATE UNLOGGED TABLE t (a int)", "b", "UNLOGGED"), undefined);
  assert.equal(add("CREATE UNLOGGED TABLE t (a int)", "b", "LOGGED"), "logged");
  assert.equal(
    persistence(
      `CREATE UNLOGGED TABLE t (a int NOT NULL);\nALTER TABLE t ALTER a ADD ${identity} (LOGGED);`,
    ),
    "logged",
  );
  assert.equal(
    persistence(
      `CREATE TABLE t (a int NOT NULL);\nALTER TABLE t ALTER a ADD ${identity} (LOGGED);`,
    ),
    undefined,
  );
});

test("ALTER TABLE SET LOGGED and SET UNLOGGED remove the identities' sequencePersistence", () => {
  const persistence = (sql: string, column = "a") =>
    identityOf(sql, "t", column)?.["sequencePersistence"];
  const base = `CREATE TABLE t (a int ${identity} (UNLOGGED), b int ${identity})`;
  assert.equal(persistence(`${base};\nALTER TABLE t SET UNLOGGED;`), undefined);
  assert.equal(persistence(`${base};\nALTER TABLE t SET UNLOGGED;`, "b"), undefined);
  assert.equal(persistence(`${base};\nALTER TABLE t SET LOGGED;`), "unlogged");
  // A change of persistence is needed: SET LOGGED of a logged table leaves the sequences alone.
  assert.equal(
    persistence(`${base};\nALTER TABLE t SET UNLOGGED;\nALTER TABLE t SET LOGGED;`),
    undefined,
  );
  // A column added by the same statement keeps the persistence the table had.
  const added = `CREATE TABLE t (x int);\nALTER TABLE t ADD COLUMN a int ${identity}, SET UNLOGGED;`;
  assert.equal(persistence(added), "logged");
  assert.equal(
    persistence(
      `CREATE TABLE t (x int);\nALTER TABLE t ADD COLUMN a int ${identity} (UNLOGGED), SET UNLOGGED;`,
    ),
    undefined,
  );
  assert.equal(
    persistence(
      `CREATE UNLOGGED TABLE t (x int);\nALTER TABLE t SET LOGGED, ADD COLUMN a int ${identity};`,
    ),
    "unlogged",
  );
  // ADD GENERATED is linked before the change: the sequence follows the table.
  assert.equal(
    persistence(
      `CREATE TABLE t (a int NOT NULL);\nALTER TABLE t ALTER a ADD ${identity} (LOGGED), SET UNLOGGED;`,
    ),
    undefined,
  );
  // SET of an identity keeps the persistence.
  assert.equal(persistence(`${base};\nALTER TABLE t ALTER a SET INCREMENT BY 3;`), "unlogged");
});

test("a qualified SEQUENCE NAME in the table's schema is the unqualified name; another schema is SequenceOwnerSchema", () => {
  assert.equal(
    recorded(`CREATE TABLE public.t (a int ${identity} (SEQUENCE NAME public.n))`, "t", "a"),
    "n",
  );
  assert.equal(
    recorded(`CREATE TABLE public.t (a int ${identity} (SEQUENCE NAME public.t_a_seq))`, "t", "a"),
    undefined,
  );
  assert.equal(
    recorded(
      `CREATE TABLE t (a int NOT NULL);\nALTER TABLE t ADD COLUMN b int ${identity} (SEQUENCE NAME public.n);\nALTER TABLE t ALTER a ADD ${identity} (SEQUENCE NAME public.m);`,
      "t",
      "a",
    ),
    "m",
  );
  const setup = "CREATE SCHEMA s;\nCREATE TABLE t (a int NOT NULL);\n";
  for (const sql of [
    `CREATE SCHEMA s;\nCREATE TABLE t (a int ${identity} (SEQUENCE NAME s.n));`,
    `${setup}ALTER TABLE t ADD COLUMN b int ${identity} (SEQUENCE NAME s.n);`,
    `${setup}ALTER TABLE t ALTER a ADD ${identity} (SEQUENCE NAME s.n);`,
  ]) {
    const found = diagnostics(sql);
    assert.deepEqual(
      found.map((item) => item.code),
      ["SequenceOwnerSchema"],
      sql,
    );
    assert.ok(found[0]?.message.includes('relation "s.t" does not exist'), found[0]?.message);
  }
});

test("a temporary table refuses the identity LOGGED and UNLOGGED options as PostgreSQL does", () => {
  for (const option of ["LOGGED", "UNLOGGED"]) {
    const found = diagnostics(`CREATE TEMP TABLE t (a int ${identity} (${option}))`);
    assert.deepEqual(
      found.map((item) => item.code),
      ["InvalidTemporaryTable"],
    );
    assert.ok(found[0]?.message.includes("cannot set logged status of a temporary sequence"));
  }
});

test("fromDatabaseSchema writes the identity's LOGGED and UNLOGGED, and a new identity in generate has them", () => {
  const found = scripts(
    "CREATE TABLE t (a int NOT NULL);",
    `CREATE TABLE t (a int NOT NULL, b int ${identity} (UNLOGGED));`,
  );
  assert.ok(found.up.includes("(UNLOGGED)"), found.up);
  const created = scripts("", `CREATE TABLE t (a int ${identity} (SEQUENCE NAME an UNLOGGED));`);
  assert.ok(created.up.includes("SEQUENCE NAME an UNLOGGED"), created.up);
  const logged = scripts("", `CREATE UNLOGGED TABLE t (a int ${identity} (LOGGED));`);
  assert.ok(logged.up.includes("LOGGED"), logged.up);
  const plain = scripts("", `CREATE UNLOGGED TABLE t (a int ${identity});`);
  assert.ok(!plain.up.includes(`${identity} (`), plain.up);
});

test("RESTART and several changes are AlterIdentityChange entries in written order", () => {
  const ast = roundTrip(
    "ALTER TABLE t ALTER COLUMN c SET GENERATED BY DEFAULT RESTART WITH 3 SET MAXVALUE 100 SET INCREMENT BY 2;",
    "SET GENERATED BY DEFAULT RESTART WITH 3 SET MAXVALUE 100 SET INCREMENT BY 2",
  );
  const [statement] = ast as unknown as readonly { actions: readonly { changes: unknown }[] }[];
  assert.deepEqual(statement?.actions[0]?.changes, [
    { _tag: "Generation", generation: "BY DEFAULT" },
    { _tag: "Restart", value: "3", withKeyword: true },
    { _tag: "MaxValue", value: "100" },
    { _tag: "Increment", value: "2" },
  ]);
  // RESTART alone, with and without a value, with and without WITH, kept as written.
  for (const form of ["RESTART", "RESTART 5", "RESTART WITH 5", "RESTART WITH -5"]) {
    roundTrip(`ALTER TABLE t ALTER c ${form};`, ` ${form}`);
  }
  roundTrip(
    "ALTER TABLE t ALTER c SET SEQUENCE NAME x SET INCREMENT BY 2;",
    "SET SEQUENCE NAME x SET INCREMENT BY 2",
  );
  roundTrip("ALTER TABLE t ALTER c SET CYCLE RESTART;", "SET CYCLE RESTART");
  for (const bad of [
    "RESTART RESTART",
    "RESTART WITH",
    "RESTART WITH 1.5",
    "SET RESTART",
    "RESTART SET GENERATED ALWAYS SET GENERATED BY DEFAULT",
    "SET SEQUENCE NAME a SET SEQUENCE NAME b",
  ]) {
    failure(`ALTER TABLE t ALTER c ${bad}`);
  }
});

test("the sequence name is absent from the model when it is the derived one", () => {
  assert.equal(recorded(`CREATE TABLE t (a int ${identity} (SEQUENCE NAME n))`, "t", "a"), "n");
  assert.equal(
    recorded(`CREATE TABLE t (a int ${identity} (SEQUENCE NAME t_a_seq))`, "t", "a"),
    undefined,
  );
  assert.equal(
    recorded(
      `CREATE TABLE t (a int NOT NULL);\nALTER TABLE t ADD COLUMN b int ${identity} (SEQUENCE NAME n);`,
      "t",
      "b",
    ),
    "n",
  );
  assert.equal(
    recorded(
      `CREATE TABLE t (a int NOT NULL);\nALTER TABLE t ALTER a ADD ${identity} (SEQUENCE NAME t_a_seq);`,
      "t",
      "a",
    ),
    undefined,
  );
  assert.equal(
    recorded(
      `CREATE TABLE t (a int NOT NULL);\nALTER TABLE t ALTER a ADD ${identity} (SEQUENCE NAME n);`,
      "t",
      "a",
    ),
    "n",
  );
});

test("RENAME TO and RENAME COLUMN record the old name, and drop the record when it is derived again", () => {
  const table = `CREATE TABLE t (a int ${identity});\n`;
  assert.equal(recorded(`${table}ALTER TABLE t RENAME TO u;`, "u", "a"), "t_a_seq");
  assert.equal(recorded(`${table}ALTER TABLE t RENAME COLUMN a TO b;`, "t", "b"), "t_a_seq");
  assert.equal(
    recorded(`${table}ALTER TABLE t RENAME TO u;\nALTER TABLE u RENAME TO t;`, "t", "a"),
    undefined,
  );
  assert.equal(
    recorded(
      `${table}ALTER TABLE t RENAME COLUMN a TO b;\nALTER TABLE t RENAME COLUMN b TO a;`,
      "t",
      "a",
    ),
    undefined,
  );
  assert.equal(
    recorded(
      `CREATE TABLE t (a int ${identity} (SEQUENCE NAME n));\nALTER TABLE t RENAME TO u;`,
      "u",
      "a",
    ),
    "n",
  );
  // SET SCHEMA moves the sequence under its name.
  const moved = model(
    `${table}CREATE SCHEMA s;\nALTER TABLE t RENAME TO u;\nALTER TABLE u SET SCHEMA s;`,
  );
  assert.equal(
    moved.tables[0]?.columns[0]?.constraints.find((item) => item.kind === "Identity")?.properties[
      "sequenceName"
    ],
    "t_a_seq",
  );
});

test("ALTER SEQUENCE RENAME TO of an identity sequence works in any document, any number of times", () => {
  const table = `CREATE TABLE t (a int ${identity});\n`;
  assert.equal(
    recorded(
      `${table}ALTER SEQUENCE t_a_seq RENAME TO n;\nALTER SEQUENCE n RENAME TO m;`,
      "t",
      "a",
    ),
    "m",
  );
  assert.equal(
    recorded(
      `${table}ALTER SEQUENCE t_a_seq RENAME TO n;\nALTER SEQUENCE n RENAME TO t_a_seq;`,
      "t",
      "a",
    ),
    undefined,
  );
  assert.equal(
    recorded(
      `${table}BEGIN;\nALTER SEQUENCE t_a_seq RENAME TO n;\nCOMMIT;\nALTER SEQUENCE n RENAME TO m;`,
      "t",
      "a",
    ),
    "m",
  );
  assert.deepEqual(
    diagnostics(`${table}ALTER SEQUENCE t_a_seq RENAME TO t;`).map((item) => item.code),
    ["RelationNameCollision"],
  );
  // The old name is free again, and the new one is taken.
  assert.deepEqual(
    diagnostics(`${table}ALTER SEQUENCE t_a_seq RENAME TO n;\nCREATE SEQUENCE n;`).map(
      (item) => item.code,
    ),
    ["RelationNameCollision"],
  );
  model(`${table}ALTER SEQUENCE t_a_seq RENAME TO n;\nCREATE SEQUENCE t_a_seq;`);
});

test("a SEQUENCE NAME that is a relation collides with PostgreSQL's message", () => {
  for (const sql of [
    `CREATE TABLE u (b int);\nCREATE TABLE t (a int ${identity} (SEQUENCE NAME u));`,
    `CREATE TABLE t (a int ${identity} (SEQUENCE NAME t));`,
    `CREATE TABLE t (a int ${identity} (SEQUENCE NAME n), b int ${identity} (SEQUENCE NAME n));`,
    `CREATE TABLE u (b int ${identity});\nCREATE TABLE t (a int ${identity} (SEQUENCE NAME u_b_seq));`,
    `CREATE TABLE t (a int ${identity});\nALTER TABLE t ADD COLUMN b int ${identity} (SEQUENCE NAME t_a_seq);`,
    `CREATE TABLE t (a int NOT NULL);\nALTER TABLE t ALTER a ADD ${identity} (SEQUENCE NAME t);`,
    `CREATE SEQUENCE n;\nCREATE TABLE t (a int ${identity} (SEQUENCE NAME n));`,
  ]) {
    const [found, ...rest] = diagnostics(sql);
    assert.deepEqual(rest, [], sql);
    assert.equal(found?.code, "RelationNameCollision", sql);
    assert.match(found?.message ?? "", /relation "\w+" already exists/, sql);
  }
});

test("SET SEQUENCE NAME parses and replay refuses it as PostgreSQL does", () => {
  const [found] = diagnostics(
    `CREATE TABLE t (a int ${identity});\nALTER TABLE t ALTER a SET SEQUENCE NAME x;`,
  );
  assert.equal(found?.code, "IncompatibleChange");
  assert.match(found?.message ?? "", /invalid sequence option SEQUENCE NAME/);
});

test("RESTART has no structural effect and is checked against the resolved bounds", () => {
  const table = `CREATE TABLE t (a int ${identity});\n`;
  const plain = model(table);
  for (const restart of [
    "RESTART",
    "RESTART WITH 5",
    "RESTART 3 SET INCREMENT BY 1",
    "RESTART WITH 50 SET MAXVALUE 100",
  ]) {
    const next = model(`${table}ALTER TABLE t ALTER a ${restart};`);
    const diff = Effect.runSync(diffStructures(dialect, plain, next));
    assert.deepEqual(diff.changes.length, restart.includes("SET MAXVALUE") ? 1 : 0, restart);
  }
  for (const [restart, message] of [
    ["RESTART WITH -5", "RESTART value (-5) cannot be less than MINVALUE (1)"],
    [
      "RESTART WITH 99999999999",
      "RESTART value (99999999999) cannot be greater than MAXVALUE (2147483647)",
    ],
    ["RESTART WITH 50 SET MAXVALUE 10", "RESTART value (50) cannot be greater than MAXVALUE (10)"],
  ]) {
    const [found] = diagnostics(`${table}ALTER TABLE t ALTER a ${restart};`);
    assert.equal(found?.code, "IncompatibleChange", restart);
    assert.ok(found?.message.includes(message!), found?.message);
  }
  const [notIdentity] = diagnostics("CREATE TABLE t (a int);\nALTER TABLE t ALTER a RESTART;");
  assert.equal(notIdentity?.code, "IncompatibleChange");
  assert.match(notIdentity?.message ?? "", /is not an identity column/);
});

test("RESTART gives a structure flow whose cost is the table lock", () => {
  const flows = Effect.runSync(
    dialect.toDataFlow!(
      Effect.runSync(
        dialect.parse(`CREATE TABLE t (a int ${identity});\nALTER TABLE t ALTER a RESTART WITH 4;`),
      ),
    ),
  );
  assert.equal(flows[1]?._tag, "StructureFlow");
  assert.deepEqual(
    (flows[1]?.costs ?? []).map((item) => (item._tag === "Lock" ? item.mode : item._tag)),
    ["ACCESS EXCLUSIVE"],
  );
});

/** The up and down scripts that take `before` to `after`, after the renames `resolutions` give. */
const scripts = (
  beforeSql: string,
  afterSql: string,
  resolutions?: Parameters<typeof upMigration>[2],
) => {
  const before = model(beforeSql);
  const after = model(afterSql);
  const up = upMigration(before, after, resolutions);
  const down = downMigration(up);
  assert.ok(typeof down !== "string");
  return {
    down: Effect.runSync(script(down, after, before)),
    up: Effect.runSync(script(up, before, after)),
  };
};

test("generate renames the identity sequence after a table or column rename, up and down", () => {
  const found = scripts(
    `CREATE TABLE item (id int ${identity}, tag int ${identity});`,
    `CREATE TABLE product (id int ${identity}, mark int ${identity});`,
    {
      "public.item": { action: "rename", target: "product" },
      "public.item.tag": { action: "rename", target: "mark" },
    },
  );
  assert.ok(
    found.up.includes(
      `ALTER TABLE public.product RENAME COLUMN tag TO mark;
ALTER SEQUENCE public.item_id_seq RENAME TO product_id_seq;
ALTER SEQUENCE public.item_tag_seq RENAME TO product_mark_seq;`,
    ),
    found.up,
  );
  assert.ok(
    found.down.includes(
      `ALTER SEQUENCE public.product_id_seq RENAME TO item_id_seq;
ALTER SEQUENCE public.product_mark_seq RENAME TO item_tag_seq;`,
    ),
    found.down,
  );
});

test("a declared SEQUENCE NAME changes the sequence name with ALTER SEQUENCE RENAME TO, both ways", () => {
  const found = scripts(
    `CREATE TABLE t (a int ${identity});`,
    `CREATE TABLE t (a int ${identity} (SEQUENCE NAME n));`,
  );
  assert.ok(found.up.includes("ALTER SEQUENCE public.t_a_seq RENAME TO n;"), found.up);
  assert.ok(found.down.includes("ALTER SEQUENCE public.n RENAME TO t_a_seq;"), found.down);
  const same = scripts(
    `CREATE TABLE t (a int ${identity});`,
    `CREATE TABLE t (a int ${identity} (SEQUENCE NAME t_a_seq));`,
  );
  assert.ok(!same.up.includes("SEQUENCE"), same.up);
});

test("a new identity writes its SEQUENCE NAME", () => {
  const found = scripts(
    "CREATE TABLE t (a int NOT NULL);",
    `CREATE TABLE t (a int NOT NULL, b int ${identity} (SEQUENCE NAME bn));`,
  );
  assert.ok(found.up.includes("(SEQUENCE NAME bn)"), found.up);
  const created = scripts("", `CREATE TABLE t (a int ${identity} (SEQUENCE NAME an START 4));`);
  assert.ok(created.up.includes("SEQUENCE NAME an"), created.up);
});

test("a table rename of a declared sequence name keeps the name and writes no sequence rename", () => {
  const found = scripts(
    `CREATE TABLE t (a int ${identity} (SEQUENCE NAME n));`,
    `CREATE TABLE u (a int ${identity} (SEQUENCE NAME n));`,
    { "public.t": { action: "rename", target: "u" } },
  );
  assert.ok(!found.up.includes("ALTER SEQUENCE"), found.up);
});
