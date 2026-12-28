// ADR 0073 Decision 17.3 (PGC-11-4): ALTER PUBLICATION ADD | DROP | SET TABLE on an external
// publication replays into `publicationMembers`, with dependencies, replica identity checks, uses
// and write-back. Native messages: the managed ones, checked in publications.test.ts and native.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, ExternalUse } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";
import { modelOf } from "./workflow.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const diagnosticsOf = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
  if (Result.isSuccess(result)) {
    return [];
  }
  assert.ok(result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics.map((item) => [item.code, item.message]);
};
const base = `DECLARE EXTERNAL PUBLICATION supabase_realtime;
CREATE TABLE t (a int PRIMARY KEY, b int, c text); CREATE TABLE u (a int);
CREATE VIEW vw AS SELECT 1 AS a; CREATE TABLE par (a int); CREATE TABLE chi (x int) INHERITS (par);
CREATE SCHEMA s2; CREATE TABLE s2.w (a int);
`;
const members = (sql: string) =>
  (modelOf(`${base}${sql}`).publicationMembers ?? []).map(
    (item) =>
      `${item.publication}:${item.table.schema}.${item.table.name}${JSON.stringify(item.definition) === "{}" ? "" : JSON.stringify(item.definition)}`,
  );
const refused = (sql: string, code: string, text: string) => {
  const [first, ...rest] = diagnosticsOf(`${base}${sql}`);
  assert.equal(rest.length, 0, sql);
  assert.equal(first?.[0], code, sql);
  assert.ok(first?.[1]?.includes(text), `${sql}: ${first?.[1]}`);
};

test("ADD, SET and DROP TABLE replay into the model's members", () => {
  assert.deepEqual(members("ALTER PUBLICATION supabase_realtime ADD TABLE t, ONLY u;"), [
    "supabase_realtime:public.t",
    "supabase_realtime:public.u",
  ]);
  assert.deepEqual(members("ALTER PUBLICATION supabase_realtime ADD TABLE par;"), [
    "supabase_realtime:public.chi",
    "supabase_realtime:public.par",
  ]);
  assert.deepEqual(
    members(
      "ALTER PUBLICATION supabase_realtime ADD TABLE t (c, a) WHERE (a > 0); ALTER PUBLICATION supabase_realtime ADD TABLE u;",
    ).map((item) => item.replace(/"postgresql:where":.*}/, '"where"}')),
    [
      'supabase_realtime:public.t{"postgresql:columns":["a","c"],"where"}',
      "supabase_realtime:public.u",
    ],
  );
  assert.deepEqual(
    members(
      "ALTER PUBLICATION supabase_realtime ADD TABLE t, u; ALTER PUBLICATION supabase_realtime SET TABLE s2.w;",
    ),
    ["supabase_realtime:s2.w"],
  );
  assert.deepEqual(
    members(
      "ALTER PUBLICATION supabase_realtime ADD TABLE t, u; ALTER PUBLICATION supabase_realtime DROP TABLE t;",
    ),
    ["supabase_realtime:public.u"],
  );
  assert.deepEqual(
    members(
      "ALTER PUBLICATION supabase_realtime ADD TABLE t; ALTER PUBLICATION supabase_realtime DROP TABLE t;",
    ),
    [],
  );
});

test("the checks and messages are the managed publication's", () => {
  const p = "ALTER PUBLICATION supabase_realtime";
  refused(
    `${p} ADD TABLE t; ${p} ADD TABLE t;`,
    "IncompatibleChange",
    'relation "t" is already member of publication "supabase_realtime"',
  );
  refused(
    `${p} DROP TABLE t;`,
    "IncompatibleChange",
    'relation "t" is not part of the publication',
  );
  refused(`${p} ADD TABLE vw;`, "IncompatibleChange", "This operation is not supported for views.");
  refused(
    `${p} ADD TABLE t (zz);`,
    "UndeclaredColumn",
    'column "zz" of relation "t" does not exist',
  );
  refused(
    `${p} ADD TABLE t, t (a);`,
    "IncompatibleChange",
    'conflicting or redundant column lists for table "t"',
  );
  refused(`${p} ADD TABLE nosuch;`, "UndeclaredTable", 'relation "nosuch" does not exist');
  refused(
    `${p} ADD TABLE t WHERE (a IN (SELECT 1));`,
    "IncompatibleChange",
    "invalid publication WHERE expression",
  );
});

test("an external table or an unmanaged schema is refused", () => {
  const sql = `DECLARE EXTERNAL PUBLICATION p; DECLARE EXTERNAL TABLE other.ext (a int);
ALTER PUBLICATION p ADD TABLE other.ext;`;
  const [first] = diagnosticsOf(sql);
  assert.equal(first?.[0], "UndeclaredTable");
  assert.ok(first?.[1]?.includes('relation "ext" does not exist'), first?.[1]);
});

test("TABLES IN SCHEMA forms, alone or mixed, are refused", () => {
  const text = `ALTER PUBLICATION supabase_realtime: publication "supabase_realtime" is external, which another tool owns; only its TABLE members among managed tables are managed`;
  for (const form of [
    "ADD TABLES IN SCHEMA s2",
    "SET TABLES IN SCHEMA s2",
    "DROP TABLES IN SCHEMA s2",
    "ADD TABLE t, TABLES IN SCHEMA s2",
  ]) {
    assert.deepEqual(
      diagnosticsOf(`${base}ALTER PUBLICATION supabase_realtime ${form};`),
      [["UndeclaredPublication", text]],
      form,
    );
  }
});

test("a dropped table, a dropped schema, renames and SET SCHEMA act on members", () => {
  const p = "ALTER PUBLICATION supabase_realtime";
  assert.deepEqual(members(`${p} ADD TABLE t, u; DROP TABLE u;`), ["supabase_realtime:public.t"]);
  assert.deepEqual(members(`${p} ADD TABLE t, s2.w; DROP SCHEMA s2 CASCADE;`), [
    "supabase_realtime:public.t",
  ]);
  assert.deepEqual(members(`${p} ADD TABLE t (a, c); ALTER TABLE t RENAME COLUMN c TO cc;`), [
    'supabase_realtime:public.t{"postgresql:columns":["a","cc"]}',
  ]);
  assert.deepEqual(members(`${p} ADD TABLE t; ALTER TABLE t RENAME TO t2;`), [
    "supabase_realtime:public.t2",
  ]);
  assert.deepEqual(members(`${p} ADD TABLE u; ALTER TABLE u SET SCHEMA s2;`), [
    "supabase_realtime:s2.u",
  ]);
  const filtered = modelOf(
    `${base}${p} ADD TABLE t WHERE (b > 0); ALTER TABLE t RENAME COLUMN b TO bb;`,
  ).publicationMembers![0]!;
  assert.match(JSON.stringify(filtered.definition), /"bb"/);
});

test("a column a member uses is dropped with CASCADE, which removes the member", () => {
  const p = "ALTER PUBLICATION supabase_realtime";
  refused(
    `${p} ADD TABLE t (a, c); ALTER TABLE t DROP COLUMN c;`,
    "DependentObject",
    "publication of table t in publication supabase_realtime depends on column c",
  );
  refused(
    `${p} ADD TABLE t WHERE (b > 0); ALTER TABLE t DROP COLUMN b;`,
    "DependentObject",
    "publication of table t in publication supabase_realtime depends on column b",
  );
  assert.deepEqual(members(`${p} ADD TABLE t (a, c); ALTER TABLE t DROP COLUMN c CASCADE;`), []);
  assert.deepEqual(members(`${p} ADD TABLE t (a, c); ALTER TABLE t DROP COLUMN b;`), [
    'supabase_realtime:public.t{"postgresql:columns":["a","c"]}',
  ]);
});

test("a member without a usable replica identity refuses UPDATE, DELETE, MERGE and ON CONFLICT", () => {
  const p = `${base}ALTER PUBLICATION supabase_realtime ADD TABLE u, t;`;
  const noIdentity = (verb: string) =>
    `${verb} table "u" because it does not have a replica identity and publishes ${verb === "cannot update" ? "updates" : "deletes"}`;
  const reasons = (sql: string) => diagnosticsOf(`${p}${sql}`).map(([, message]) => message);
  assert.ok(reasons("UPDATE u SET a = 1;")[0]?.includes(noIdentity("cannot update")));
  assert.ok(reasons("DELETE FROM u;")[0]?.includes('cannot delete from table "u"'));
  assert.ok(
    reasons("MERGE INTO u USING t ON u.a = t.a WHEN MATCHED THEN UPDATE SET a = 2;")[0]?.includes(
      'cannot update table "u"',
    ),
  );
  assert.ok(
    reasons(
      "CREATE UNIQUE INDEX u_a ON u (a); INSERT INTO u VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 3;",
    )[0]?.includes('cannot update table "u"'),
  );
  // Through a view, a rule, a CTE and a BEGIN ATOMIC body.
  assert.ok(
    reasons("CREATE VIEW v2 AS SELECT a FROM u; UPDATE v2 SET a = 1;")[0]?.includes('table "u"'),
  );
  assert.ok(
    reasons("WITH x AS (DELETE FROM u RETURNING a) SELECT * FROM x;")[0]?.includes('table "u"'),
  );
  assert.ok(
    reasons(
      "CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC DELETE FROM u; END; SELECT f();",
    )[0]?.includes('table "u"'),
  );
  // A usable replica identity, or a table that is not a member, passes; so do inserts.
  assert.deepEqual(
    diagnosticsOf(`${p}UPDATE t SET b = 1; DELETE FROM t; INSERT INTO u VALUES (1);`),
    [],
  );
  assert.deepEqual(diagnosticsOf(`${base}UPDATE u SET a = 1;`), []);
  assert.deepEqual(
    diagnosticsOf(`${p}ALTER TABLE u REPLICA IDENTITY FULL; UPDATE u SET a = 1;`),
    [],
  );
});

test("a column list or row filter outside the replica identity is refused with 42P10", () => {
  const p = `${base}ALTER PUBLICATION supabase_realtime`;
  const rf = "Column used in the publication WHERE expression is not part of the replica identity.";
  const cols = "Column list used by the publication does not cover the replica identity.";
  assert.deepEqual(diagnosticsOf(`${p} ADD TABLE t WHERE (b > 0); UPDATE t SET a = 1;`), [
    ["IncompatibleChange", `UPDATE public.t: cannot update table "t". ${rf}`],
  ]);
  assert.deepEqual(diagnosticsOf(`${p} ADD TABLE t (b); DELETE FROM t;`), [
    ["IncompatibleChange", `DELETE FROM public.t: cannot delete from table "t". ${cols}`],
  ]);
  assert.deepEqual(diagnosticsOf(`${p} ADD TABLE t (a); UPDATE t SET b = 1;`), []);
});

test("an external publication's other forms stay refused", () => {
  assert.deepEqual(diagnosticsOf(`${base}ALTER PUBLICATION supabase_realtime OWNER TO u;`), [
    [
      "UndeclaredPublication",
      'ALTER PUBLICATION supabase_realtime: publication "supabase_realtime" is external, which another tool owns',
    ],
  ]);
});

test("the table forms report the external publication as a use", () => {
  const uses: ExternalUse[] = [];
  Effect.runSync(
    toDatabaseSchema(
      parse(withRoles(`${base}ALTER PUBLICATION supabase_realtime ADD TABLE t;`)),
      "after",
      {
        onExternalUse: (use) => uses.push(use),
      },
    ),
  );
  assert.deepEqual(
    uses.map((use) => use.externals),
    [{ publications: [{ definition: {}, name: "supabase_realtime" }] }],
  );
});

test("members are written back after the tables and round trip", () => {
  const sql = `DECLARE EXTERNAL PUBLICATION supabase_realtime;
CREATE TABLE messages (id int PRIMARY KEY, body text, kind text);
CREATE TABLE par (a int); CREATE TABLE chi (x int) INHERITS (par);
ALTER PUBLICATION supabase_realtime ADD TABLE messages (body, id) WHERE (id > 0), ONLY par;`;
  const model = modelOf(sql);
  assert.equal(model.publicationMembers?.length, 2);
  const text = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(model), (statements) => documents.encode(statements)),
  );
  assert.ok(
    text.includes(
      "ALTER PUBLICATION supabase_realtime ADD TABLE public.messages (id, body) WHERE (id > 0);",
    ),
    text,
  );
  assert.ok(text.includes("ALTER PUBLICATION supabase_realtime ADD TABLE ONLY public.par;"), text);
  assert.ok(text.indexOf("CREATE TABLE messages") < text.indexOf("ALTER PUBLICATION"), text);
  const again: DatabaseSchema = modelOf(text);
  assert.deepEqual(again.publicationMembers, model.publicationMembers);
  // `verify`-style: replaying the written statements gives the model back.
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.deepEqual(
    Effect.runSync(canonicalDatabaseSchema(again)).publicationMembers,
    canonical.publicationMembers,
  );
  assert.deepEqual(canonical.publicationMembers?.[0]?.definition, {
    "postgresql:columns": ["body", "id"],
    "postgresql:where": true,
  });
});

test("a schema without an external publication is unchanged", () => {
  const model = modelOf("CREATE TABLE t (a int PRIMARY KEY); UPDATE t SET a = 1;");
  assert.equal(model.publicationMembers, undefined);
});
