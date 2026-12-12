// ADR 0028 Decision 3: string literals that resolve to an enum, and `enum_ops`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError, SchemaValue } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../src/index.ts";
import { mapEnumLiterals } from "../src/model/enum-literals.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const diagnostics = (sql: string): SchemaDiffError["diagnostics"] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isFailure(result) ? result.failure.diagnostics : [];
};

const base = `CREATE TYPE s AS ENUM ('a', 'b', 'c d');
  CREATE TABLE t (id integer, e s, es s[], x text);
  CREATE TABLE u (e text);
  CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
  `;

/** `sql` after `base` has one `UnknownEnumValue` for the label `z`, on the object and column. */
const unknown = (sql: string, object: string, column?: string): void => {
  const found = diagnostics(base + sql);
  assert.deepEqual(
    found.map((item) => [item.code, `${item.table.schema}.${item.table.name}`, item.column]),
    [["UnknownEnumValue", object, column]],
    `${sql}: ${JSON.stringify(found)}`,
  );
  assert.match(found[0]!.message, /public\.s in .*"z" is not a label of the type$/);
};

const accepted = (sql: string): void => assert.deepEqual(diagnostics(base + sql), [], sql);

test("UnknownEnumValue in a column default", () => {
  unknown("CREATE TABLE v (e s DEFAULT 'z')", "public.v", "e");
  unknown("ALTER TABLE t ALTER COLUMN e SET DEFAULT 'z'", "public.t", "e");
  unknown("CREATE TABLE v (e s[] DEFAULT '{a,z}')", "public.v", "e");
  accepted("CREATE TABLE v (e s DEFAULT 'c d', es s[] DEFAULT '{}', n s DEFAULT NULL)");
});

test("UnknownEnumValue in casts, element-wise for arrays", () => {
  for (const expression of [
    "'z'::s",
    "CAST('z' AS public.s)",
    "'{a,z}'::s[]",
    `' [0:1] = { "c d" , z } '::s[]`,
    "'{{a},{z}}'::s[][]",
    "ARRAY['a'::s, 'z'::s]",
    "ARRAY['a', 'z']::s[]",
    "ARRAY[ARRAY['a'], ARRAY['z']]::s[]",
  ]) {
    unknown(`CREATE TABLE v (x text DEFAULT (${expression})::text)`, "public.v", "x");
  }
  unknown("CREATE VIEW v AS SELECT 'z'::s AS e", "public.v");
  unknown(
    "CREATE FUNCTION g(x s DEFAULT 'z'::s) RETURNS void LANGUAGE sql AS ''",
    "public.g",
    undefined,
  );
  accepted(`CREATE TABLE v (a s[] DEFAULT '{a,"c d",NULL, c\\ d}'::s[], b s DEFAULT 'a'::s,
    c s[] DEFAULT ARRAY['b'::s], d s DEFAULT NULL::s, m s[] DEFAULT 'not an array'::s[])`);
});

test("UnknownEnumValue in comparisons with an enum column", () => {
  for (const condition of [
    "e = 'z'",
    "'z' = e",
    "e <> 'z'",
    "e != 'z'",
    "e < 'z'",
    "e <= 'z'",
    "e > 'z'",
    "t.e >= 'z'",
    "e IN ('a', 'z')",
    "e NOT IN ('z')",
    "e = ANY (ARRAY['a', 'z'])",
    "e = SOME (ARRAY['z'])",
    "x > '' AND NOT (e = 'z')",
  ]) {
    unknown(`ALTER TABLE t ADD CHECK (${condition})`, "public.t");
  }
  unknown("CREATE TABLE v (e s CHECK (e <> 'z'))", "public.v", "e");
  unknown("CREATE INDEX i ON t (id) WHERE e = 'z'", "public.i");
  unknown("CREATE INDEX i ON t ((e = 'z'))", "public.i");
});

test("UnknownEnumValue in view queries", () => {
  for (const query of [
    "SELECT id FROM t WHERE e = 'z'",
    "SELECT y.e IN ('z') AS found FROM t AS y",
    "SELECT id FROM public.t WHERE public.t.e = 'z'",
    "SELECT id FROM t JOIN u ON t.e = 'z'",
    "SELECT id FROM t WHERE EXISTS (SELECT 1 FROM u WHERE t.e = 'z')",
    "SELECT id FROM t WHERE EXISTS (SELECT 1 FROM t AS y WHERE y.id = 1 AND e = 'z')",
    "SELECT id FROM t ORDER BY e = 'z'",
    "SELECT id FROM t UNION SELECT id FROM t WHERE e = 'z'",
    "WITH c AS (SELECT e AS k FROM t) SELECT k FROM c WHERE k = 'z'",
    "WITH c (k) AS (SELECT * FROM t) SELECT e FROM c WHERE e = 'z'",
  ]) {
    unknown(`CREATE VIEW v AS ${query}`, "public.v");
  }
  // Columns of other views, and of external tables.
  unknown(
    "CREATE VIEW w (k) AS SELECT e FROM t; CREATE VIEW v AS SELECT k FROM w WHERE k = 'z'",
    "public.v",
  );
  unknown(
    "DECLARE EXTERNAL TABLE auth.t (r s); CREATE VIEW v AS SELECT r FROM auth.t WHERE r = 'z'",
    "public.v",
  );
});

test("UnknownEnumValue in trigger WHEN conditions", () => {
  for (const condition of ["OLD.e = 'z'", "NEW.e IN ('z')"]) {
    unknown(
      `CREATE TRIGGER g BEFORE UPDATE ON t FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION f()`,
      "public.t",
    );
  }
});

test("UnknownEnumValue resolves external enums", () => {
  const found = diagnostics(
    "DECLARE EXTERNAL TYPE auth.l AS ENUM ('x'); CREATE TABLE t (a auth.l DEFAULT 'z')",
  );
  assert.deepEqual(
    found.map((item) => item.code),
    ["UnknownEnumValue"],
  );
  assert.match(found[0]!.message, /auth\.l/);
});

test("positions that are not typed take any literal", () => {
  accepted(`ALTER TABLE t ADD CHECK (x = 'z' AND e IS DISTINCT FROM 'z' AND e LIKE 'z'
      AND e BETWEEN 'z' AND 'z' AND e <> ALL (ARRAY['z']) AND es = '{z}'
      AND coalesce(e, 'z') = 'z' AND e::text = 'z');
    CREATE TABLE v (e s, g boolean GENERATED ALWAYS AS (e = 'z') STORED, x text DEFAULT 'z');
    CREATE INDEX i ON u (e) WHERE e = 'z';
    CREATE VIEW w AS SELECT e FROM u WHERE e = 'z';
    CREATE VIEW q AS SELECT t.id FROM t CROSS JOIN u WHERE u.e = 'z'`);
  // An inner column hides the outer enum column, as does a relation with unknown columns.
  accepted("CREATE VIEW v AS SELECT id FROM t WHERE EXISTS (SELECT 1 FROM u WHERE e = 'z')");
  accepted(`CREATE VIEW w AS SELECT upper(x) FROM t;
    CREATE VIEW v AS SELECT id FROM t WHERE EXISTS (SELECT 1 FROM w WHERE e = 'z')`);
  accepted("CREATE VIEW v AS SELECT id FROM t JOIN u USING (e) WHERE e = 'z'");
  accepted("CREATE FUNCTION g() RETURNS void LANGUAGE sql AS 'SELECT ''z''::public.s'");
});

test("mapEnumLiterals rewrites the resolved literals and keeps unchanged objects", () => {
  const value = model(`${base}
    CREATE TABLE v (e s DEFAULT 'a', es s[] DEFAULT '{a, "b"}', x text DEFAULT 'a' CHECK (e = 'a'));
    CREATE VIEW w AS SELECT id FROM t WHERE e = ANY (ARRAY['a'])`);
  assert.equal(
    mapEnumLiterals(value, (label) => label),
    value,
  );
  const changed = mapEnumLiterals(value, (label) => (label === "a" ? 'new "a"' : label));
  assert.equal(changed.tables[0], value.tables[0]);
  assert.match(JSON.stringify(changed.views), /"value":"new \\"a\\""/);
  const defaults = changed.tables[2]!.columns!.map(
    (column) =>
      (column.constraints![0]!.properties["expression"] as { [key: string]: SchemaValue })["value"],
  );
  assert.deepEqual(defaults, ['new "a"', '{"new \\"a\\"", "b"}', "a"]);
});

test("enum literals follow FROM column aliases, aliased joins and derived tables", () => {
  const types = `CREATE TYPE e1 AS ENUM ('p', 'q'); CREATE TYPE e2 AS ENUM ('r', 's');
    CREATE TABLE t (id integer, a e1); CREATE TABLE w (a e1, b e2); CREATE TABLE u (id integer);`;
  const view = (query: string) => `${types} CREATE VIEW v AS ${query}`;
  const refused = (sql: string) =>
    assert.deepEqual(
      diagnostics(sql).map((item) => item.code),
      ["UnknownEnumValue"],
      sql,
    );
  assert.deepEqual(diagnostics(view("SELECT 1 FROM w AS x (b, a) WHERE x.a = 'r'")), []);
  refused(view("SELECT 1 FROM w AS x (b, a) WHERE x.b = 'r'"));

  const rename = (sql: string) => {
    const changed = mapEnumLiterals(model(sql), (label) => (label === "p" ? "pp" : label));
    return JSON.stringify(changed.views);
  };
  assert.match(
    rename(view("SELECT 1 FROM (t JOIN u ON t.id = u.id) AS j WHERE j.a = 'p'")),
    /"value":"pp"/,
  );
  assert.match(
    rename(view("SELECT 1 FROM (SELECT a FROM t) AS d (c) WHERE d.c = 'p'")),
    /"value":"pp"/,
  );
  assert.doesNotMatch(
    rename(view("SELECT 1 FROM (t JOIN u USING (id)) AS j WHERE j.a = 'p'")),
    /"value":"pp"/,
  );
});

test("enum_ops is accepted on enum columns of btree and hash indexes, and dropped", () => {
  const value = model(`${base}
    CREATE INDEX i ON t USING btree (e enum_ops);
    CREATE INDEX j ON t USING hash (e pg_catalog.enum_ops);
    CREATE INDEX k ON t ((coalesce(e, 'a'::s)) enum_ops)`);
  assert.deepEqual(
    value.tables[0]!.indexes!.flatMap((index) =>
      index.terms.map((term) => (term as { [key: string]: SchemaValue })["opclass"]),
    ),
    [undefined, undefined, undefined],
  );
});

test("enum_ops refusals", () => {
  for (const [index, expected] of [
    ["USING btree (x enum_ops)", /enum_ops does not accept data type text$/],
    ["USING hash (es enum_ops)", /enum_ops does not accept data type public\.s\[\]$/],
    ["USING btree (id enum_ops)", /enum_ops does not accept data type integer$/],
    ["USING gin (e enum_ops)", /enum_ops does not exist for access method gin without extension/],
    ["USING gist (e enum_ops)", /enum_ops does not exist for access method gist$/],
    ["USING brin (e enum_ops)", /enum_ops does not exist for access method brin$/],
  ] as const) {
    const found = diagnostics(`${base} CREATE INDEX i ON t ${index}`);
    assert.equal(found.length, 1, `${index}: ${JSON.stringify(found)}`);
    assert.match(found[0]!.message, expected);
  }
});
