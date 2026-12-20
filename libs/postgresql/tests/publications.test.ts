// ADR 0073 Decision 11 (PGC-08-3): CREATE, ALTER and DROP PUBLICATION in the codec, replay and
// write-back. PostgreSQL's side is in native/publications.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { schemaDependencies } from "../src/schema-dependencies.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const documents = document(schema, trivia);
const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(sql)));
const failures = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), sql);
  return result.failure.diagnostics.map((item) => [item.code, item.message]);
};
/** The model written as SQL and read again, which must be the same model. */
const roundTrip = (model: DatabaseSchema): string => {
  const statements: readonly Statement[] = run(
    fromDatabaseSchema(JSON.parse(JSON.stringify(model))),
  );
  const text = run(documents.encode(statements));
  assert.deepEqual(convert(text), model, text);
  return text;
};

const base = `CREATE TABLE t (a int, b int, c text); CREATE TABLE u (a int);
  CREATE TABLE par (a int); CREATE TABLE chi (x int) INHERITS (par);
  CREATE SCHEMA s2; CREATE TABLE s2.w (a int); CREATE VIEW vw AS SELECT 1 AS a;`;
const definitionOf = (model: DatabaseSchema, name: string) =>
  model.publications!.find((item) => item.name === name)!.definition as Record<string, unknown>;
const tablesOf = (model: DatabaseSchema, name: string) =>
  (
    (definitionOf(model, name)["postgresql:tables"] ?? []) as readonly {
      columns?: readonly string[];
      name: string;
      schema: string;
    }[]
  ).map((item) => `${item.schema}.${item.name}${item.columns ? `(${item.columns})` : ""}`);

test("every form parses and is written back canonically", () => {
  for (const sql of [
    "CREATE PUBLICATION p",
    "CREATE PUBLICATION p FOR ALL TABLES",
    "CREATE PUBLICATION p FOR TABLE t, ONLY u, s2.w",
    "CREATE PUBLICATION p FOR TABLE t (a, b) WHERE (a > 0), TABLES IN SCHEMA s2, CURRENT_SCHEMA",
    "CREATE PUBLICATION p FOR ALL TABLES WITH (publish = 'insert, update', publish_via_partition_root = true, publish_generated_columns = stored)",
    "CREATE PUBLICATION p WITH (publish = '')",
    "ALTER PUBLICATION p ADD TABLE t WHERE (a > 0), ONLY u",
    "ALTER PUBLICATION p SET TABLES IN SCHEMA s2, TABLE t (a)",
    "ALTER PUBLICATION p DROP TABLE t, ONLY u, TABLES IN SCHEMA CURRENT_SCHEMA",
    "ALTER PUBLICATION p SET (publish = 'delete', publish_via_partition_root = false)",
    "ALTER PUBLICATION p OWNER TO CURRENT_ROLE",
    "ALTER PUBLICATION p RENAME TO q",
    "DROP PUBLICATION IF EXISTS p, q CASCADE",
  ]) {
    const statements = parse(sql);
    assert.equal(run(documents.encode(statements)).replace(/;$/, ""), sql, sql);
  }
  // Spellings that are not canonical.
  const spelled = (sql: string) => run(documents.encode(parse(sql))).replace(/;$/, "");
  assert.equal(spelled("create publication p for table t *"), "CREATE PUBLICATION p FOR TABLE t");
  assert.equal(
    spelled("CREATE PUBLICATION p WITH (publish_via_partition_root, publish = 'Update, INSERT')"),
    "CREATE PUBLICATION p WITH (publish = 'insert, update', publish_via_partition_root = true)",
  );
  assert.equal(
    spelled("ALTER PUBLICATION p ADD TABLE t, TABLES IN SCHEMA a, b"),
    "ALTER PUBLICATION p ADD TABLE t, TABLES IN SCHEMA a, b",
  );
  assert.equal(spelled("DROP PUBLICATION p RESTRICT"), "DROP PUBLICATION p");
});

test("unknown, repeated and malformed parameters are parse errors", () => {
  for (const parameters of [
    "bogus = 1",
    "publish = 'insert', publish = 'update'",
    "publish = 'insert, bogus'",
    "publish",
    "publish_via_partition_root = maybe",
    "publish_generated_columns = bogus",
    "publish_generated_columns",
    "publish = 'insert,,update'",
  ]) {
    assert.throws(
      () => parse(`CREATE PUBLICATION p WITH (${parameters})`),
      () => true,
      parameters,
    );
    assert.throws(
      () => parse(`ALTER PUBLICATION p SET (${parameters})`),
      () => true,
      parameters,
    );
  }
  assert.throws(() => parse("ALTER PUBLICATION p DROP TABLE t (a)"));
  assert.throws(() => parse("ALTER PUBLICATION p DROP TABLE t WHERE (a > 0)"));
  assert.throws(() => parse("CREATE PUBLICATION p FOR t"));
  assert.throws(() => parse("CREATE PUBLICATION p FOR TABLE t, CURRENT_SCHEMA"));
});

test("members are what PostgreSQL records: descendants, one partitioned table, one entry per table", () => {
  const model = convert(
    `${base} CREATE PUBLICATION a FOR TABLE par; CREATE PUBLICATION b FOR TABLE ONLY par, par, chi;
     CREATE PUBLICATION c FOR TABLE t (b, a), u WHERE (a > 0);`,
  );
  assert.deepEqual(tablesOf(model, "a"), ["public.chi", "public.par"]);
  assert.deepEqual(tablesOf(model, "b"), ["public.chi", "public.par"]);
  assert.deepEqual(tablesOf(model, "c"), ["public.t(a,b)", "public.u"]);
  const text = roundTrip(model);
  assert.match(
    text,
    /CREATE PUBLICATION c FOR TABLE public\.t \(a, b\), public\.u WHERE \(a > 0\);/,
  );
});

test("defaults are absent from the model", () => {
  const model = convert(
    `${base} CREATE PUBLICATION d WITH (publish = 'insert, update, delete, truncate', publish_via_partition_root = false, publish_generated_columns = none);
     CREATE PUBLICATION e FOR ALL TABLES WITH (publish = 'update', publish_via_partition_root);`,
  );
  assert.deepEqual(definitionOf(model, "d"), {});
  assert.deepEqual(definitionOf(model, "e"), {
    "postgresql:allTables": true,
    "postgresql:publish": ["update"],
    "postgresql:viaRoot": true,
  });
  roundTrip(model);
});

test("alterations replay as PostgreSQL does", () => {
  const model = convert(
    `${base} CREATE PUBLICATION a FOR TABLE t, TABLES IN SCHEMA s2;
     ALTER PUBLICATION a SET TABLE u; ALTER PUBLICATION a ADD TABLE par, TABLES IN SCHEMA s2;
     ALTER PUBLICATION a DROP TABLE ONLY par; ALTER PUBLICATION a SET (publish = 'insert');
     ALTER PUBLICATION a OWNER TO someone; ALTER PUBLICATION a RENAME TO b; COMMENT ON PUBLICATION b IS 'hello';`,
  );
  assert.deepEqual(
    model.publications!.map((item) => item.name),
    ["b"],
  );
  assert.deepEqual(tablesOf(model, "b"), ["public.chi", "public.u"]);
  assert.deepEqual(definitionOf(model, "b")["postgresql:schemas"], ["s2"]);
  assert.equal(definitionOf(model, "b")["postgresql:owner"], "someone");
  assert.equal(model.publications![0]!.comment, "hello");
  roundTrip(model);
});

test("refusals carry PostgreSQL's messages", () => {
  const refused = (sql: string) =>
    failures(`${base} ${sql}`).map(([code, message]) => `${code}: ${message}`);
  assert.deepEqual(refused("CREATE PUBLICATION p FOR TABLE vw"), [
    'IncompatibleChange: CREATE PUBLICATION p: cannot add relation "vw" to publication. This operation is not supported for views.',
  ]);
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE nosuch")[0]!,
    /^UndeclaredTable: .*"nosuch" does not exist/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLES IN SCHEMA nosuch")[0]!,
    /^UndeclaredNamespace: /,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t (nosuch)")[0]!,
    /^UndeclaredColumn: .*"nosuch" of relation "t"/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t, t WHERE (a > 0)")[0]!,
    /conflicting or redundant WHERE clauses for table "t"/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t (a), t")[0]!,
    /conflicting or redundant column lists for table "t"/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t WHERE (a)")[0]!,
    /argument of PUBLICATION WHERE must be type boolean, not type integer/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t WHERE (random() > 0.5)")[0]!,
    /User-defined or built-in mutable functions are not allowed/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t WHERE (a IN (SELECT a FROM u))")[0]!,
    /Only columns, constants, built-in operators/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR ALL TABLES; ALTER PUBLICATION p ADD TABLE t")[0]!,
    /is defined as FOR ALL TABLES/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t; ALTER PUBLICATION p ADD TABLE t")[0]!,
    /relation "t" is already member of publication "p"/,
  );
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t; ALTER PUBLICATION p DROP TABLE u")[0]!,
    /relation "u" is not part of the publication/,
  );
  assert.match(
    refused("CREATE PUBLICATION p; CREATE PUBLICATION p")[0]!,
    /^DuplicatePublication: /,
  );
  assert.match(refused("DROP PUBLICATION nosuch")[0]!, /^UndeclaredPublication: /);
  assert.match(refused("ALTER PUBLICATION nosuch RENAME TO q")[0]!, /^UndeclaredPublication: /);
});

test("a column list or filter keeps its column until CASCADE", () => {
  const refused = (sql: string) =>
    failures(`${base} ${sql}`).map(([code, message]) => `${code}: ${message}`);
  assert.match(
    refused("CREATE PUBLICATION p FOR TABLE t (a, b); ALTER TABLE t DROP COLUMN b")[0]!,
    /^DependentObject: .*publication of table t in publication p depends on column b/,
  );
  assert.match(
    refused(
      "CREATE PUBLICATION p FOR TABLE t WHERE (b > 0); ALTER TABLE t ALTER COLUMN b TYPE bigint",
    )[0]!,
    /^IncompatibleChange: .*cannot alter type of a column used by a publication WHERE clause/,
  );
  const model = convert(
    `${base} CREATE PUBLICATION p FOR TABLE t (a, b); CREATE PUBLICATION q FOR TABLE t (a, c);
     ALTER TABLE t DROP COLUMN b CASCADE; ALTER TABLE t RENAME COLUMN c TO cc;
     ALTER TABLE t RENAME TO t2; ALTER TABLE t2 SET SCHEMA s2; DROP TABLE u;`,
  );
  assert.deepEqual(tablesOf(model, "p"), []);
  assert.deepEqual(tablesOf(model, "q"), ["s2.t2(a,cc)"]);
});

test("dropping a table or a schema removes the membership", () => {
  const model = convert(
    `${base} CREATE PUBLICATION p FOR TABLE t, s2.w, TABLES IN SCHEMA s2;
     ALTER SCHEMA s2 RENAME TO s3; DROP TABLE t; DROP SCHEMA s3 CASCADE;`,
  );
  assert.deepEqual(definitionOf(model, "p"), {});
});

test("fromDatabaseSchema writes publications after their tables", () => {
  const model = convert(
    `${base} CREATE PUBLICATION p FOR TABLE t, TABLES IN SCHEMA s2 WITH (publish = 'insert'); ALTER PUBLICATION p OWNER TO me;`,
  );
  const text = roundTrip(model);
  assert.ok(text.indexOf("CREATE PUBLICATION p") > text.indexOf("CREATE TABLE s2.w"), text);
  assert.match(text, /ALTER PUBLICATION p OWNER TO me;/);
  const malformed = {
    ...model,
    publications: [{ definition: { "postgresql:tables": 1 }, name: "x" }],
  };
  const result = run(Effect.result(fromDatabaseSchema(malformed as unknown as DatabaseSchema)));
  assert.ok(Result.isFailure(result));
});

test("a publication needs its tables and schemas", () => {
  const { declares, needs } = schemaDependencies(
    parse("CREATE PUBLICATION p FOR TABLE s2.w, t, TABLES IN SCHEMA s3"),
  );
  assert.deepEqual(declares, []);
  assert.deepEqual(
    needs.map((item) => item.label),
    ["table s2.w", "table public.t", "schema s3"],
  );
});
