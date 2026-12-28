// The cost items of each statement (ADR 0049 Decision 7).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { costPreview } from "@uncutsql/core";
import type { CostItem } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));

const label = (item: CostItem) => {
  const on = "table" in item && item.table ? item.table.name : "";
  switch (item._tag) {
    case "Lock":
      return `lock ${item.mode} ${on}`;
    case "Scan":
      return `scan ${item.reason} ${on}`;
    case "IndexBuild":
      return `index ${item.index} ${on}`;
    case "Rewrite":
      return `rewrite ${on}`;
    case "TriggersFire":
      return `triggers ${item.triggers.join(",")} ${on}`;
  }
};

/** The costs of the statements of `sql` after those of `before`. */
const costs = (before: string, sql: string) =>
  flows(`${before};\n${sql}`)
    .slice(Effect.runSync(dialect.parse(before)).length)
    .map((flow) => (flow.costs ?? []).map(label));

const exclusive = "lock ACCESS EXCLUSIVE t";

const touch = `CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`;

test("an expand, fill and contract draft states its locks, triggers, scans and builds", () => {
  const before = `CREATE TABLE t (id integer, full_name text); ${touch};
    CREATE TRIGGER seen BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION touch()`;
  const draft = `ALTER TABLE t ADD COLUMN first_name text;
    UPDATE t SET first_name = full_name;
    ALTER TABLE t DROP COLUMN full_name;
    ALTER TABLE t ALTER COLUMN first_name SET NOT NULL;
    CREATE TRIGGER later BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION touch();
    CREATE UNIQUE INDEX t_name ON t (first_name);
    ALTER TABLE t ADD PRIMARY KEY (id)`;
  assert.deepEqual(costs(before, draft), [
    [exclusive],
    ["triggers seen t"],
    [exclusive],
    [exclusive, "scan not null t"],
    ["lock SHARE ROW EXCLUSIVE t"],
    ["lock SHARE t", "index t_name t", "scan unique t"],
    [exclusive, "index t_pkey t", "scan unique t"],
  ]);
  const lines = costPreview(flows(`${before};\n${draft}`).slice(3));
  assert.equal(
    lines[0]!.text,
    "ACCESS EXCLUSIVE lock: reads and writes of public.t wait until commit, through statement 5",
  );
});

test("a retype rewrites unless the stored values are kept", () => {
  const before = "CREATE TABLE t (a integer, b varchar(5), c text)";
  const rewritten = [exclusive, "rewrite t"];
  assert.deepEqual(
    costs(
      before,
      `ALTER TABLE t ALTER COLUMN a TYPE bigint USING a::bigint;
       ALTER TABLE t ALTER COLUMN b TYPE varchar(9);
       ALTER TABLE t ALTER COLUMN b TYPE text;
       ALTER TABLE t ALTER COLUMN c TYPE varchar;
       ALTER TABLE t ALTER COLUMN c TYPE text USING lower(c);
       ALTER TABLE t ALTER COLUMN c TYPE varchar(3)`,
    ),
    [rewritten, [exclusive], [exclusive], [exclusive], rewritten, rewritten],
  );
});

test("ADD COLUMN IF NOT EXISTS after a DROP COLUMN of the same name costs the add", () => {
  assert.deepEqual(
    costs(
      "CREATE TABLE t (a integer, b integer)",
      "ALTER TABLE t DROP COLUMN b, ADD COLUMN IF NOT EXISTS b integer NOT NULL",
    ),
    [["lock ACCESS EXCLUSIVE t", "scan not null t"]],
  );
});

test("an added column rewrites only when each row needs its own value", () => {
  const added = (definition: string) =>
    costs("CREATE TABLE t (a integer)", `ALTER TABLE t ADD COLUMN ${definition}`)[0]!.slice(1);
  for (const definition of [
    "b double precision DEFAULT random()",
    "b uuid DEFAULT gen_random_uuid()",
    "b serial",
    "b integer GENERATED ALWAYS AS IDENTITY",
    "b integer GENERATED ALWAYS AS (a) STORED",
  ]) {
    assert.deepEqual(added(definition), ["rewrite t"], definition);
  }
  for (const definition of [
    "b integer DEFAULT 1 NOT NULL",
    "b timestamptz DEFAULT now()",
    "b integer GENERATED ALWAYS AS (a) VIRTUAL",
  ]) {
    assert.deepEqual(added(definition), [], definition);
  }
  assert.deepEqual(added("b integer NOT NULL"), ["scan not null t"]);
  assert.deepEqual(added("b integer UNIQUE CHECK (b > 0)"), [
    "index t_b_key t",
    "scan unique t",
    "scan check t",
  ]);
});

test("a changed generation rewrites", () => {
  assert.deepEqual(
    costs(
      "CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (a) STORED)",
      "ALTER TABLE t ALTER COLUMN b SET EXPRESSION AS (a + 1)",
    ),
    [[exclusive, "rewrite t"]],
  );
});

test("constraints, foreign keys and drops lock the tables they touch", () => {
  const before = "CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE t (p integer)";
  assert.deepEqual(
    costs(
      before,
      `ALTER TABLE t ADD CHECK (p > 0);
       ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (p) REFERENCES p (id);
       ALTER TABLE t DROP CONSTRAINT fk;
       CREATE TABLE c (p integer REFERENCES p (id));
       DROP TABLE c;
       CREATE INDEX t_p ON t (p);
       DROP INDEX t_p`,
    ),
    [
      [exclusive, "scan check t"],
      ["lock SHARE ROW EXCLUSIVE t", "lock SHARE ROW EXCLUSIVE p", "scan foreign key t"],
      [exclusive, "lock ACCESS EXCLUSIVE p"],
      ["lock SHARE ROW EXCLUSIVE p"],
      ["lock ACCESS EXCLUSIVE c", "lock ACCESS EXCLUSIVE p"],
      ["lock SHARE t", "index t_p t"],
      [exclusive],
    ],
  );
});

test("the generated lock and guard of a drop are a lock and a scan", () => {
  const found = costs(
    "BEGIN; CREATE TABLE t (a integer)",
    `CREATE TEMPORARY TABLE __uncutsql_drop_guard (reason text, violation integer CHECK (violation = 0)) ON COMMIT DROP;
     LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE;
     INSERT INTO pg_temp.__uncutsql_drop_guard (reason, violation) SELECT 'drop_if_empty: public.t contains data', 1 FROM public.t LIMIT 1;
     DROP TABLE public.t`,
  );
  assert.deepEqual(found, [[], [exclusive], ["scan guard t"], [exclusive]]);
});

test("triggers of referencing tables fire through actions, but not for TRUNCATE", () => {
  const before = `CREATE TABLE p (id integer PRIMARY KEY);
    CREATE TABLE t (p integer REFERENCES p (id) ON DELETE CASCADE); ${touch};
    CREATE TRIGGER gone AFTER DELETE ON t FOR EACH ROW EXECUTE FUNCTION touch();
    CREATE TRIGGER wiped AFTER DELETE ON p FOR EACH ROW EXECUTE FUNCTION touch()`;
  assert.deepEqual(costs(before, "DELETE FROM p; TRUNCATE p, t"), [
    ["triggers wiped p", "triggers gone t"],
    [],
    [],
  ]);
});

test("the actions of one statement share their costs: one rewrite, no scan of a rewritten table", () => {
  const before = "CREATE TABLE t (a integer, b integer, c text)";
  assert.deepEqual(
    costs(
      before,
      `ALTER TABLE t ALTER a TYPE bigint USING a::bigint, ALTER b TYPE text USING b::text, ALTER c SET NOT NULL, ADD CHECK (a > 0)`,
    ),
    [[exclusive, "rewrite t"]],
  );
  assert.deepEqual(
    costs(before, "ALTER TABLE t ALTER c SET NOT NULL, ADD CHECK (a > 0), ADD UNIQUE (b)"),
    [[exclusive, "scan not null t", "index t_b_key t", "scan unique t", "scan check t"]],
  );
  assert.deepEqual(costs(before, "ALTER TABLE IF EXISTS missing ALTER c SET NOT NULL, DROP b"), [
    [],
  ]);
});

test("DROP INDEX locks the table of each index, and CONCURRENTLY none", () => {
  const before =
    "CREATE TABLE t (a integer, b integer); CREATE TABLE u (a integer); CREATE INDEX i ON t (a); CREATE INDEX j ON t (b); CREATE INDEX k ON u (a)";
  assert.deepEqual(costs(before, "DROP INDEX i, j, k"), [[exclusive, "lock ACCESS EXCLUSIVE u"]]);
  assert.deepEqual(costs(before, "DROP INDEX IF EXISTS nope, i"), [[exclusive]]);
  assert.deepEqual(costs(before, "DROP INDEX CONCURRENTLY IF EXISTS i"), [[]]);
});

test("CASCADE also locks the tables whose foreign keys it drops", () => {
  const before =
    "CREATE TABLE p (id integer PRIMARY KEY, code integer); CREATE UNIQUE INDEX p_code ON p (code); CREATE TABLE c (p integer REFERENCES p (id), q integer REFERENCES p (code)); CREATE TABLE t (a integer)";
  const locksOf = (sql: string) => costs(before, sql)[0]!.toSorted();
  assert.deepEqual(locksOf("DROP TABLE p CASCADE"), [
    "lock ACCESS EXCLUSIVE c",
    "lock ACCESS EXCLUSIVE p",
  ]);
  assert.deepEqual(locksOf("DROP TABLE t CASCADE"), ["lock ACCESS EXCLUSIVE t"]);
  assert.deepEqual(locksOf("DROP INDEX p_code CASCADE"), [
    "lock ACCESS EXCLUSIVE c",
    "lock ACCESS EXCLUSIVE p",
  ]);
  assert.deepEqual(locksOf("ALTER TABLE p DROP COLUMN code CASCADE"), [
    "lock ACCESS EXCLUSIVE c",
    "lock ACCESS EXCLUSIVE p",
  ]);
  assert.deepEqual(locksOf("ALTER TABLE p DROP CONSTRAINT p_pkey CASCADE"), [
    "lock ACCESS EXCLUSIVE c",
    "lock ACCESS EXCLUSIVE p",
  ]);
});

test("ALTER DOMAIN scans each table with a column of the domain type (ADR 0057 Decision 7.5)", () => {
  const before = `CREATE DOMAIN pos AS integer; CREATE DOMAIN big AS pos;
    CREATE TYPE pair AS (a pos, b integer);
    CREATE TABLE t (p pos); CREATE TABLE u (b big[]); CREATE TABLE v (c pair); CREATE TABLE w (x integer)`;
  const scans = (statement: string) => costs(before, statement);
  const every = [
    "lock SHARE t",
    "lock SHARE u",
    "lock SHARE v",
    "scan check t",
    "scan check u",
    "scan check v",
  ];
  assert.deepEqual(scans("ALTER DOMAIN pos ADD CHECK (VALUE > 0)"), [every]);
  assert.deepEqual(scans("ALTER DOMAIN pos ADD CHECK (VALUE > 0) NOT VALID"), [[]]);
  assert.deepEqual(scans("ALTER DOMAIN big ADD CHECK (VALUE > 0)"), [
    ["lock SHARE u", "scan check u"],
  ]);
  const notNull = every.map((item) => item.replace("check", "not null"));
  assert.deepEqual(scans("ALTER DOMAIN pos SET NOT NULL"), [notNull]);
  assert.deepEqual(scans("ALTER DOMAIN pos ADD NOT NULL"), [notNull]);
  assert.deepEqual(
    costs(`${before}; ALTER DOMAIN pos SET NOT NULL`, "ALTER DOMAIN pos SET NOT NULL"),
    [[]],
  );
  assert.deepEqual(scans("ALTER DOMAIN pos DROP NOT NULL"), [[]]);
  const pending = `${before}; ALTER DOMAIN pos ADD CONSTRAINT p CHECK (VALUE > 0) NOT VALID`;
  assert.deepEqual(costs(pending, "ALTER DOMAIN pos VALIDATE CONSTRAINT p"), [every]);
  assert.deepEqual(
    costs(
      `${pending}; ALTER DOMAIN pos VALIDATE CONSTRAINT p`,
      "ALTER DOMAIN pos VALIDATE CONSTRAINT p",
    ),
    [[]],
  );
  assert.deepEqual(costs("CREATE DOMAIN d AS integer", "ALTER DOMAIN d ADD CHECK (VALUE > 0)"), [
    [],
  ]);
});
