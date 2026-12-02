import assert from "node:assert/strict";
import { test } from "node:test";

import { classify, keywordForm, unsupportedForm } from "../src/classify.ts";

const sql = (text: string) => ({ kind: "sql" as const, text });

test("uses the normalized name of an unsupported clause", () => {
  const message =
    'Expected supported syntax (a  three-part\n name is not supported) at 1:14, found "c"';
  assert.equal(unsupportedForm(message), "three-part name");
  assert.deepEqual(classify(sql("CREATE TABLE a.b.c (id int);"), message), {
    category: "schema",
    key: "three-part name",
  });
  assert.equal(unsupportedForm("Expected ( at 1:1"), undefined);
});

test("keys a rejected type by its name, and a quoted spelling by the quoting", () => {
  assert.equal(
    unsupportedForm("Expected built-in type name (type inet is not supported yet) at 1:19"),
    "inet",
  );
  assert.equal(
    unsupportedForm(
      'Expected type name (the quoted spelling "int4" of a built-in or extension type is not supported yet) at 1:19',
    ),
    "quoted built-in type names",
  );
});

test("uses plural unsupported names but not the generic statement list", () => {
  // Messages produced by pg_dump column types such as `public.citext` and `CREATE SEQUENCE`.
  const qualified =
    'Expected built-in type name (schema-qualified names are not supported) at 3:14, found "public.citext"';
  assert.equal(unsupportedForm(qualified), "schema-qualified names");
  assert.deepEqual(classify(sql("CREATE TABLE t (email public.citext);"), qualified), {
    category: "schema",
    key: "schema-qualified names",
  });
  const otherStatements =
    'Expected INDEX, SCHEMA, TABLE or VIEW (other statements are not supported) at 1:8, found "SEQUENCE"';
  assert.equal(unsupportedForm(otherStatements), undefined);
  assert.deepEqual(classify(sql("CREATE SEQUENCE s;"), otherStatements), {
    category: "schema",
    key: "CREATE SEQUENCE",
  });
});

test("classifies rejected statements by leading keywords", () => {
  const cases: [string, string][] = [
    [
      "CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql;",
      "CREATE FUNCTION",
    ],
    [
      "CREATE CONSTRAINT TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f();",
      "CREATE TRIGGER",
    ],
    ["CREATE SEQUENCE public.s START WITH 1;", "CREATE SEQUENCE"],
    ["CREATE TYPE public.mood AS ENUM ('a', 'b');", "CREATE TYPE … AS ENUM"],
    ["CREATE TYPE pair AS (a int, b int);", "CREATE TYPE … AS (composite)"],
    ["CREATE EXTENSION IF NOT EXISTS pgcrypto;", "CREATE EXTENSION"],
    ["CREATE DOMAIN d AS text;", "CREATE DOMAIN"],
    ["CREATE POLICY p ON t USING (true);", "CREATE POLICY"],
    ["CREATE MATERIALIZED VIEW v AS SELECT 1;", "CREATE MATERIALIZED VIEW"],
    [
      "ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id);",
      "ALTER TABLE … ADD CONSTRAINT",
    ],
    [
      'ALTER TABLE "s"."t" ALTER COLUMN id SET DEFAULT nextval(\'s\');',
      "ALTER TABLE … ALTER COLUMN … SET DEFAULT",
    ],
    ["ALTER TABLE t ADD COLUMN x int;", "ALTER TABLE … ADD COLUMN"],
    ["ALTER SEQUENCE public.s OWNED BY public.t.id;", "ALTER SEQUENCE … OWNED BY"],
    ["COMMENT ON COLUMN t.id IS 'x';", "COMMENT ON"],
    ["DROP INDEX i;", "DROP INDEX"],
  ];
  for (const [text, key] of cases) {
    assert.deepEqual(keywordForm(sql(text)), { category: "schema", key }, text);
    assert.deepEqual(classify(sql(text), "Expected ( at 1:1"), { category: "schema", key }, text);
  }
});

// Regression: on the corpus, these keys carried a table, CTE or type name and split one form
// into many (`other: UPDATE ARTIFACT`, `ALTER COLUMN … TYPE VARCHAR`).
test("keys data statements and column actions without their operands", () => {
  const cases: [string, string][] = [
    ["UPDATE artifact SET size = 0;", "UPDATE"],
    ['UPDATE "Session" SET x = 1;', "UPDATE"],
    ["WITH ordered AS (SELECT 1) UPDATE t SET x = 1;", "WITH"],
    ["INSERT INTO t VALUES (1);", "INSERT"],
    ["DELETE FROM t;", "DELETE"],
    ["DO $$ BEGIN NULL; END $$;", "DO"],
    ["DO LANGUAGE plpgsql $$ BEGIN NULL; END $$;", "DO"],
    ["BEGIN;", "BEGIN"],
    ["COMMIT;", "COMMIT"],
    ["ALTER TABLE t ALTER COLUMN c TYPE varchar(10);", "ALTER TABLE … ALTER COLUMN … TYPE"],
    ['ALTER TABLE t ALTER COLUMN "c" TYPE "x";', "ALTER TABLE … ALTER COLUMN … TYPE"],
    [
      "ALTER TABLE t ALTER COLUMN c SET DATA TYPE text;",
      "ALTER TABLE … ALTER COLUMN … SET DATA TYPE",
    ],
    ["ALTER TABLE t ALTER COLUMN c SET NOT NULL;", "ALTER TABLE … ALTER COLUMN … SET NOT NULL"],
    ["ALTER TABLE t ALTER c DROP NOT NULL;", "ALTER TABLE … ALTER COLUMN … DROP NOT NULL"],
    ["ALTER TABLE t ALTER COLUMN c DROP DEFAULT;", "ALTER TABLE … ALTER COLUMN … DROP DEFAULT"],
  ];
  for (const [text, key] of cases) {
    assert.deepEqual(keywordForm(sql(text)), { category: "schema", key }, text);
  }
});

test("falls back to the first two keywords for an unknown statement", () => {
  assert.deepEqual(keywordForm(sql("VACUUM ANALYZE t;")), {
    category: "schema",
    key: "other: VACUUM ANALYZE",
  });
  assert.deepEqual(keywordForm(sql("CREATE WIDGET w;")), {
    category: "schema",
    key: "other: CREATE WIDGET",
  });
});

test("marks session and ownership forms as environment", () => {
  const cases: [Parameters<typeof keywordForm>[0], string][] = [
    [sql("SET search_path = public;"), "SET"],
    [
      sql("SELECT pg_catalog.set_config('search_path', '', false);"),
      "SELECT pg_catalog.set_config",
    ],
    [sql("ALTER TABLE public.t OWNER TO app;"), "ALTER TABLE … OWNER TO"],
    [sql("ALTER FUNCTION f() OWNER TO app;"), "ALTER FUNCTION … OWNER TO"],
    [sql("GRANT ALL ON TABLE t TO app;"), "GRANT"],
    [sql("REVOKE ALL ON SCHEMA public FROM PUBLIC;"), "REVOKE"],
    [{ kind: "meta", text: "\\connect db" }, "psql meta-command"],
  ];
  for (const [statement, key] of cases) {
    assert.deepEqual(
      classify(statement, "Expected supported syntax (x is not supported)"),
      { category: "environment", key },
      statement.text,
    );
  }
});
