import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseTable, SchemaDiffError } from "@uncutsql/core";

import {
  fromDatabaseSchema,
  mysqlModel,
  mysqlModelProfile,
  schema,
  supportIndexes,
  toDatabaseSchema,
} from "../src/index.ts";
import type { CharsetTable, ConstraintNameScope, MysqlModel, UsableKeyPart } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

// Neutral derivations of each model-profile field (ADR 0012 Decision 4): made-up data and rules,
// each checked against the default model in the same process.

const schemaDocument = document(schema, trivia);
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (text: string) => run(schemaDocument.decode(text));

const modelOf = (target: MysqlModel, text: string): DatabaseSchema =>
  run(target.toDatabaseSchema(parse(text)));

/** The diagnostics of a document that `target` rejects. */
const diagnostics = (target: MysqlModel, text: string) => {
  const result = run(Effect.result(target.toDatabaseSchema(parse(text))));
  assert.ok(Result.isFailure(result), `${text} is accepted`);
  return (result.failure as SchemaDiffError).diagnostics;
};
const codes = (target: MysqlModel, text: string) =>
  diagnostics(target, text).map((item) => item.code);

/** The charset pair of a column's model type. */
const typeOf = (table: DatabaseTable, column: number) =>
  table.columns[column]!.dataType as { readonly charset?: string; readonly collation?: string };

const defaultModel = mysqlModel();

/** A made-up table: `koi8r`, a `utf8mb4` with another default, and an alias kept as written. */
const charsets: CharsetTable = {
  collations: {
    koi8r_bin: "koi8r",
    koi8r_general_ci: "koi8r",
    utf8mb4_0900_ai_ci: "utf8mb4",
    utf8mb4_bin: "utf8mb4",
    utf8mb4_test_ci: "utf8mb4",
  },
  defaults: { koi8r: "koi8r_general_ci", utf8mb4: "utf8mb4_test_ci" },
};

/** Per table, `CHECK` and foreign-key names together, a foreign key's `index` included. */
const perTable: ConstraintNameScope = {
  names: (table: DatabaseTable) =>
    [...table.constraints, ...table.columns.flatMap((column) => column.constraints)].flatMap(
      (item) => {
        const name =
          item.kind === "Check"
            ? item.properties["name"]
            : item.kind === "ForeignKey"
              ? (item.properties["name"] ?? item.properties["index"])
              : undefined;
        return typeof name === "string" ? [name] : [];
      },
    ),
  scope: tableKey,
  within: "its table",
};

/** A `DESC` column covers a foreign key; a prefix still does not. */
const descCovers: UsableKeyPart = (term) => term.length === undefined;

test("mysqlModel() is the default instance of the exported functions", () => {
  const text = `CREATE DATABASE d CHARSET latin1;
    CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE d.t (id INT PRIMARY KEY, v VARCHAR(5), c TEXT CHARSET utf8mb4,
      CONSTRAINT k CHECK (id > 0), FOREIGN KEY fx (id) REFERENCES p (id), KEY x (v DESC));
    CREATE VIEW w AS SELECT id FROM p`;
  const model = modelOf(defaultModel, text);
  assert.deepEqual(model, run(toDatabaseSchema(parse(text))));
  assert.deepEqual(run(defaultModel.fromDatabaseSchema(model)), run(fromDatabaseSchema(model)));
  assert.deepEqual(modelOf(mysqlModel(mysqlModelProfile), text), model);
  assert.deepEqual(codes(defaultModel, "CREATE TABLE t (v TEXT CHARSET koi8r)"), [
    "InvalidDataType",
  ]);
});

test("charsets: a derived table changes resolution, defaults, aliases and messages", () => {
  const derived = mysqlModel({ charsets });
  const columnPair = (target: MysqlModel, text: string) => {
    const { charset, collation } = typeOf(modelOf(target, text).tables[0]!, 0);
    return [charset, collation];
  };
  const koi8r = "CREATE TABLE t (v VARCHAR(5) CHARACTER SET koi8r)";
  assert.deepEqual(columnPair(derived, koi8r), ["koi8r", "koi8r_general_ci"]);
  const [refused] = diagnostics(defaultModel, koi8r);
  assert.match(refused!.message, /use utf8mb4, utf8mb3, latin1 or ascii/);
  // A charset alone takes the table's default collation.
  const utf8mb4 = "CREATE TABLE t (v TEXT CHARSET utf8mb4)";
  assert.deepEqual(columnPair(derived, utf8mb4), ["utf8mb4", "utf8mb4_test_ci"]);
  assert.deepEqual(columnPair(defaultModel, utf8mb4), ["utf8mb4", "utf8mb4_0900_ai_ci"]);
  // An alias is a collation of its own: it is kept as written.
  assert.deepEqual(columnPair(derived, "CREATE TABLE t (v TEXT COLLATE UTF8MB4_0900_AI_CI)"), [
    "utf8mb4",
    "utf8mb4_0900_ai_ci",
  ]);
  // Messages list the derived table's charsets, in its order.
  const [latin1] = diagnostics(derived, "CREATE DATABASE d CHARSET latin1");
  assert.equal(latin1!.code, "InvalidCharset");
  assert.match(latin1!.message, /unsupported charset latin1: use koi8r or utf8mb4$/);
  const [collation] = diagnostics(derived, "CREATE TABLE t (v TEXT COLLATE latin1_bin)");
  assert.match(collation!.message, /the supported charsets are koi8r and utf8mb4\)$/);
  // Writing back checks pairs against the same table.
  const model = modelOf(derived, `CREATE DATABASE d CHARSET koi8r; CREATE TABLE d.t (v TEXT)`);
  assert.deepEqual(model.namespaces![0]!.options, {
    "mysql:charset": "koi8r",
    "mysql:collation": "koi8r_general_ci",
  });
  assert.equal(run(derived.fromDatabaseSchema(model)).length, 2);
  const result = run(Effect.result(defaultModel.fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(result));
  assert.match(result.failure.message, /with a charset among utf8mb4, utf8mb3, latin1 and ascii$/);
});

test("constraintNameScope: a per-table scope that includes a foreign key's index name", () => {
  const derived = mysqlModel({ constraintNameScope: perTable });
  // Equal CHECK names in two tables: one database scope, two table scopes.
  const twoTables = `CREATE TABLE a (x INT, CONSTRAINT c CHECK (x > 0));
    CREATE TABLE b (x INT, CONSTRAINT c CHECK (x > 0))`;
  const [duplicate] = diagnostics(defaultModel, twoTables);
  assert.equal(duplicate!.code, "DuplicateConstraintName");
  assert.match(duplicate!.message, /already used in its database by a CHECK or FOREIGN KEY$/);
  assert.equal(modelOf(derived, twoTables).tables.length, 2);
  // A foreign key's index name joins the scope only in the derivation.
  const indexName = `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, CONSTRAINT k CHECK (x > 0), FOREIGN KEY k (x) REFERENCES p (id))`;
  assert.equal(modelOf(defaultModel, indexName).tables.length, 2);
  const [own] = diagnostics(derived, indexName);
  assert.equal(own!.code, "DuplicateConstraintName");
  assert.equal(
    own!.message,
    "Constraint name k of c is already used in its table by a CHECK or FOREIGN KEY",
  );
});

test("usableKeyPart: a rule under which a DESC key part covers a foreign key", () => {
  const derived = mysqlModel({ usableKeyPart: descCovers });
  // The generated key `a` survives a DESC key under MySQL's rule and takes the name `a` first.
  const text = `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES p (id), KEY a (a DESC))`;
  assert.deepEqual(codes(defaultModel, text), ["DuplicateIndex"]);
  const table = modelOf(derived, text).tables[1]!;
  assert.deepEqual(
    table.indexes?.map((index) => index.name),
    ["a"],
  );
  // supportIndexes takes the same rule.
  const covered = modelOf(
    defaultModel,
    `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES p (id), KEY x (a DESC))`,
  ).tables[1]!;
  assert.deepEqual(
    supportIndexes(covered).map((index) => index.name),
    ["a"],
  );
  assert.deepEqual(supportIndexes(covered, descCovers), []);
  // A prefix still does not cover.
  assert.deepEqual(
    supportIndexes(
      modelOf(
        derived,
        `CREATE TABLE p (id INT PRIMARY KEY);
        CREATE TABLE c (a VARCHAR(9), FOREIGN KEY (a) REFERENCES p (id), KEY x (a(3)))`,
      ).tables[1]!,
      descCovers,
    ).map((index) => index.name),
    ["a"],
  );
});

test("derived models and the default coexist without shared state", () => {
  const all = mysqlModel({ charsets, constraintNameScope: perTable, usableKeyPart: descCovers });
  const one = mysqlModel({ charsets });
  const text = `CREATE TABLE a (x INT, CONSTRAINT c CHECK (x > 0));
    CREATE TABLE b (x INT, v TEXT CHARSET utf8mb4, CONSTRAINT c CHECK (x > 0))`;
  for (let round = 0; round < 2; round++) {
    assert.equal(typeOf(modelOf(all, text).tables[1]!, 1).collation, "utf8mb4_test_ci");
    assert.deepEqual(codes(one, text), ["DuplicateConstraintName"]);
    assert.deepEqual(codes(defaultModel, text), ["DuplicateConstraintName"]);
    assert.deepEqual(
      diagnostics(defaultModel, text)[0]!.message,
      diagnostics(mysqlModel(), text)[0]!.message,
    );
  }
});
