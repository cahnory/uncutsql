// `ALTER EXTENSION … ADD | DROP` of every modelled member kind (ADR 0061 Decisions 13.3, 13.6 and
// 13.7, PGO-11-3): the key `postgresql:memberOf`, the checks, what drops and moves with the
// extension, and the write-back. The messages are those of PostgreSQL 18.7, checked natively in
// `tests/native/extension-members.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { memberOfKey } from "../src/model/identity.ts";
import { trivia } from "../src/tokens.ts";
import {
  catalogBase,
  catalogCases,
  memberBase,
  memberCases,
} from "./fixtures/extension-member-cases.ts";

const documentCodec = document(schema, trivia);

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(dialect.toDatabaseSchema(Effect.runSync(dialect.parse(sql))));

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(
    Effect.result(dialect.toDatabaseSchema(Effect.runSync(dialect.parse(sql)))),
  );
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

/** The last statement of `sql`, and only it, fails with `code`. */
const fails = (sql: string, code: string, message: RegExp) => {
  const found = diagnosticsOf(sql);
  assert.deepEqual(
    found.map((item) => [item.code, item.statement]),
    [[code, Effect.runSync(dialect.parse(sql)).length - 1]],
    `${sql}: ${found.map((item) => item.message).join("; ")}`,
  );
  assert.match(found[0]!.message, message);
};

const equal = (script: string, declared: string) => {
  const diff = Effect.runSync(diffStructures(dialect, model(declared), model(script)));
  assert.deepEqual(diff.changes, [], script);
};

const base = memberBase;
const kinds = memberCases.map(({ holder, member }) => [member, holder] as const);

test("each modelled kind records and clears postgresql:memberOf", () => {
  for (const [member, holder] of kinds) {
    const added = model(`${base}ALTER EXTENSION citext ADD ${member};`);
    assert.equal(holder(added)?.[memberOfKey], "citext", member);
    const dropped = model(
      `${base}ALTER EXTENSION citext ADD ${member}; ALTER EXTENSION citext DROP ${member};`,
    );
    assert.equal(holder(dropped)?.[memberOfKey], undefined, member);
    // Clearing the key leaves the model as it was.
    assert.deepEqual(dropped, model(base), member);
  }
});

test("the members are written after their objects and read back as they were", () => {
  const script = `${base}${kinds
    .filter(([member]) => !/^(ROUTINE|TYPE dm)/.test(member))
    .map(([member], at) => `ALTER EXTENSION ${at % 2 === 0 ? "citext" : "hstore"} ADD ${member};`)
    .join("\n")}`;
  const original = model(script);
  const written = Effect.runSync(
    fromDatabaseSchema(JSON.parse(JSON.stringify(original))).pipe(
      Effect.flatMap(documentCodec.encode),
    ),
  );
  for (const member of [
    "SCHEMA o",
    "TABLE public.t",
    "VIEW public.v",
    "MATERIALIZED VIEW public.mv",
    "SEQUENCE public.q",
    "FUNCTION public.f(INTEGER)",
    "PROCEDURE public.pr(INTEGER)",
    "AGGREGATE public.ag(INTEGER)",
    "TYPE public.ty",
    "TYPE public.comp",
    "DOMAIN public.dm",
    "COLLATION public.co",
    "EVENT TRIGGER et",
  ]) {
    assert.ok(
      new RegExp(`ALTER EXTENSION \\w+ ADD ${member.replaceAll(/[()]/g, "\\$&")};`).test(written),
      member,
    );
  }
  // Each ADD follows the object and the extension it names.
  assert.ok(written.indexOf("ADD EVENT TRIGGER") > written.indexOf("CREATE EVENT TRIGGER"));
  assert.ok(written.indexOf("ADD TABLE") > written.indexOf("CREATE EXTENSION hstore"));
  const again = Effect.runSync(
    dialect.toDatabaseSchema(Effect.runSync(dialect.parse(written)), "after"),
  );
  assert.deepEqual(
    again,
    Effect.runSync(dialect.toDatabaseSchema(Effect.runSync(dialect.parse(script)), "after")),
  );
});

test("a member of an extension the model does not declare is not written", () => {
  const original = model(`${base}ALTER EXTENSION citext ADD TABLE t;`);
  const orphan = { ...original, extensions: [] };
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(orphan)));
  assert.ok(Result.isFailure(result));
  assert.match(String(result.failure), /member of extension citext, which it does not declare/);
});

test("ADD and DROP check the extension, the object and the membership", () => {
  const add = (member: string) => `${base}ALTER EXTENSION citext ADD ${member}`;
  fails(add("TABLE t").replace("citext ADD", "nope ADD"), "UndeclaredExtension", /not declared/);
  fails(
    `${base}DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA ext; ALTER EXTENSION pg_trgm ADD TABLE t`,
    "UndeclaredExtension",
    /is external/,
  );
  for (const [member, code] of [
    ["TABLE nope", "UndeclaredTable"],
    ["VIEW nope", "UndeclaredView"],
    ["MATERIALIZED VIEW nope", "UndeclaredView"],
    ["SEQUENCE nope", "UndeclaredSequence"],
    ["FUNCTION nope()", "UndeclaredFunction"],
    ["TYPE nope", "UndeclaredType"],
    ["DOMAIN nope", "UndeclaredType"],
    ["COLLATION nope", "UndeclaredCollation"],
    ["EVENT TRIGGER nope", "UndeclaredEventTrigger"],
    ["SCHEMA nope", "UndeclaredNamespace"],
  ] as const) {
    fails(add(member), code, /does not exist, or no earlier statement declares it/);
  }
  fails(add("VIEW t"), "WrongObjectKind", /"t" is not a view/);
  fails(add("TABLE v"), "WrongObjectKind", /"v" is not a table/);
  fails(add("MATERIALIZED VIEW v"), "WrongObjectKind", /"v" is not a materialized view/);
  fails(add("SEQUENCE t"), "WrongObjectKind", /"t" is not a sequence/);
  fails(add("DOMAIN ty"), "WrongObjectKind", /"ty" is not a domain/);
  fails(add("PROCEDURE f(int)"), "WrongObjectKind", /./);
  fails(
    `DECLARE EXTERNAL TABLE auth.u (id int); ${add("TABLE auth.u")}`,
    "UndeclaredTable",
    /external/,
  );
  // 55000: a member of an extension already, or no member of this one.
  fails(
    `${add("TABLE t")}; ALTER EXTENSION hstore ADD TABLE t`,
    "IncompatibleChange",
    /^ALTER EXTENSION hstore: table t is already a member of extension "citext"$/,
  );
  fails(
    `${add("TABLE t")}; ALTER EXTENSION citext ADD TABLE t`,
    "IncompatibleChange",
    /table t is already a member of extension "citext"/,
  );
  fails(
    `${base}ALTER EXTENSION citext DROP TABLE t`,
    "IncompatibleChange",
    /^ALTER EXTENSION citext: table t is not a member of extension "citext"$/,
  );
  fails(
    `${add("TABLE t")}; ALTER EXTENSION hstore DROP TABLE t`,
    "IncompatibleChange",
    /table t is not a member of extension "hstore"/,
  );
  fails(
    `${add("SCHEMA o")}; ALTER EXTENSION hstore ADD SCHEMA o`,
    "IncompatibleChange",
    /schema o is already a member of extension "citext"/,
  );
  // The schema that contains the extension cannot be its member.
  fails(
    add("SCHEMA public"),
    "IncompatibleChange",
    /cannot add schema "public" to extension "citext" because the schema contains the extension/,
  );
  fails(
    `${base}CREATE EXTENSION pg_trgm SCHEMA s; ALTER EXTENSION pg_trgm ADD SCHEMA s`,
    "IncompatibleChange",
    /cannot add schema "s" to extension "pg_trgm" because the schema contains the extension/,
  );
  // The catalog's objects belong to their extension.
  fails(
    add("TYPE citext"),
    "IncompatibleChange",
    /type citext is already a member of extension "citext"/,
  );
  fails(
    `${base}ALTER EXTENSION hstore ADD TYPE citext`,
    "IncompatibleChange",
    /already a member of extension "citext"/,
  );
  fails(
    `${base}ALTER EXTENSION hstore ADD FUNCTION citext_cmp(citext, citext)`,
    "IncompatibleChange",
    /already a member of extension "citext"/,
  );
  fails(
    `${base}ALTER EXTENSION citext DROP TYPE citext`,
    "NotModelledYet",
    /dropping a catalog member is a limit of the model .* not a PostgreSQL refusal/,
  );
});

test("a member cannot be dropped but with its extension", () => {
  for (const [member, drop, noun] of [
    ["SCHEMA o", "DROP SCHEMA o CASCADE", "schema o"],
    ["TABLE o.x", "DROP TABLE o.x", "table o.x"],
    ["TABLE o.x", "DROP TABLE o.x CASCADE", "table o.x"],
    ["VIEW v", "DROP VIEW v", "view v"],
    ["MATERIALIZED VIEW mv", "DROP MATERIALIZED VIEW mv", "materialized view mv"],
    ["SEQUENCE q", "DROP SEQUENCE q", "sequence q"],
    ["FUNCTION f(int)", "DROP FUNCTION f(int)", "function f(integer)"],
    ["PROCEDURE pr(int)", "DROP PROCEDURE pr(int)", "function pr(integer)"],
    ["AGGREGATE ag(int)", "DROP AGGREGATE ag(int)", "function ag(integer)"],
    ["TYPE ty", "DROP TYPE ty", "type ty"],
    ["DOMAIN dm", "DROP DOMAIN dm", "type dm"],
    ["COLLATION co", "DROP COLLATION co", "collation co"],
    ["EVENT TRIGGER et", "DROP EVENT TRIGGER et", "event trigger et"],
  ] as const) {
    fails(
      `${base}ALTER EXTENSION citext ADD ${member}; ${drop}`,
      "DependentObject",
      new RegExp(
        `^cannot drop ${noun.replaceAll(/[()]/g, "\\$&")} because extension citext requires it$`,
      ),
    );
  }
  // A cascade that reaches a member drops its extension, with the other members (PostgreSQL 18.7).
  const cascaded = model(
    `${base}ALTER EXTENSION citext ADD VIEW v; ALTER EXTENSION citext ADD TABLE o.x; DROP TABLE t CASCADE`,
  );
  assert.deepEqual(
    cascaded.extensions?.map((item) => item.name),
    ["plpgsql", "hstore"],
  );
  assert.deepEqual(cascaded.tables ?? [], []);
  assert.deepEqual(cascaded.views ?? [], []);
  // Dropping the membership first frees the object.
  equal(
    `${base}ALTER EXTENSION citext ADD TABLE o.x; ALTER EXTENSION citext DROP TABLE o.x; DROP TABLE o.x`,
    base.replace("CREATE TABLE t (a int); CREATE TABLE o.x (a int);", "CREATE TABLE t (a int);"),
  );
});

test("a rename or a move of a member keeps the key", () => {
  const holds = (sql: string, find: (db: DatabaseSchema) => unknown) =>
    assert.equal(
      (find(model(`${base}${sql}`)) as Record<string, unknown> | undefined)?.[memberOfKey],
      "citext",
      sql,
    );
  holds(
    "ALTER EXTENSION citext ADD TABLE t; ALTER TABLE t RENAME TO t2",
    (db) => db.tables.find((item) => item.name === "t2")?.options,
  );
  holds(
    "ALTER EXTENSION citext ADD TABLE t; ALTER TABLE t SET SCHEMA s",
    (db) => db.tables.find((item) => item.identity.schema === "s")?.options,
  );
  holds(
    "ALTER EXTENSION citext ADD TYPE ty; ALTER TYPE ty RENAME TO ty2",
    (db) => db.enums?.find((item) => item.name === "ty2")?.options,
  );
  holds(
    "ALTER EXTENSION citext ADD FUNCTION f(int); ALTER FUNCTION f(int) SET SCHEMA s",
    (db) => db.functions?.find((item) => item.identity.schema === "s")?.definition,
  );
  holds(
    "ALTER EXTENSION citext ADD SEQUENCE q; ALTER SEQUENCE q RENAME TO q2",
    (db) => db.sequences?.find((item) => item.name === "q2")?.definition,
  );
  holds(
    "ALTER EXTENSION citext ADD SCHEMA o; ALTER SCHEMA o RENAME TO o2",
    (db) => db.namespaces?.find((item) => item.name === "o2")?.options,
  );
});

test("DROP EXTENSION drops its members and what depends on them", () => {
  const everything = kinds
    .filter(([member]) => !/^(ROUTINE|TYPE dm|SCHEMA)/.test(member))
    .map(([member]) => `ALTER EXTENSION citext ADD ${member};`)
    .join(" ");
  const none = `CREATE SCHEMA s; CREATE SCHEMA o; CREATE EXTENSION hstore; CREATE TABLE o.x (a int);`;
  equal(`${none} CREATE EXTENSION citext; DROP EXTENSION citext`, none);
  // Members go together, whatever uses another member.
  const standalone = `CREATE SCHEMA o; CREATE EXTENSION citext; CREATE TABLE t (a int);
    CREATE VIEW v AS SELECT a FROM t; CREATE SEQUENCE q;
    CREATE FUNCTION f(x int) RETURNS int LANGUAGE sql AS 'select 1';
    CREATE TYPE ty AS ENUM ('a'); CREATE DOMAIN dm AS int; CREATE TYPE comp AS (a int);
    CREATE COLLATION co (provider = libc, locale = 'C');
    ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD VIEW v;
    ALTER EXTENSION citext ADD SEQUENCE q; ALTER EXTENSION citext ADD FUNCTION f(int);
    ALTER EXTENSION citext ADD TYPE ty; ALTER EXTENSION citext ADD DOMAIN dm;
    ALTER EXTENSION citext ADD TYPE comp; ALTER EXTENSION citext ADD COLLATION co;`;
  equal(`${standalone} DROP EXTENSION citext`, "CREATE SCHEMA o;");
  assert.ok(everything.length > 0);
  // An object that is no member and depends on one refuses the drop, or goes with CASCADE.
  const used = `${base}ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD VIEW v; ALTER EXTENSION citext ADD MATERIALIZED VIEW mv;`;
  const without = model(`${used} DROP EXTENSION citext`);
  assert.deepEqual(
    without.tables.map((item) => item.name),
    ["x"],
  );
  assert.deepEqual(without.views ?? [], []);
  assert.deepEqual(
    without.extensions?.map((item) => item.name),
    ["plpgsql", "hstore"],
  );
  fails(
    `${base}ALTER EXTENSION citext ADD TABLE t; DROP EXTENSION citext`,
    "DependentObject",
    /^DROP EXTENSION citext: view public\.v depends on table public\.t$/,
  );
  const dependents = `${base}ALTER EXTENSION citext ADD TABLE t; DROP EXTENSION citext CASCADE`;
  const after = model(dependents);
  assert.deepEqual(
    after.tables.map((item) => item.name),
    ["x"],
  );
  assert.deepEqual(after.views ?? [], []);
  // A member in a schema that holds other objects refuses the schema's drop without CASCADE.
  fails(
    `${base}ALTER EXTENSION citext ADD SCHEMA o; DROP EXTENSION citext`,
    "DependentObject",
    /table public\.x|table o\.x depends on schema o/,
  );
  // The extension of a schema goes with the schema, members and all.
  const inSchema = `CREATE SCHEMA e; CREATE EXTENSION citext SCHEMA e; CREATE TABLE e.m (a int); CREATE TABLE t (a int); ALTER EXTENSION citext ADD TABLE e.m; ALTER EXTENSION citext ADD TABLE t;`;
  const gone = model(`${inSchema} DROP SCHEMA e CASCADE`);
  assert.deepEqual(gone.tables, []);
  assert.deepEqual(gone.extensions, [{ name: "plpgsql" }]);
  fails(`${inSchema} DROP SCHEMA e`, "DependentObject", /depends on schema e/);
});

test("SET SCHEMA moves the members in the old schema", () => {
  const moved = model(
    `${base}ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD FUNCTION f(int); ALTER EXTENSION citext ADD TYPE ty; ALTER EXTENSION citext ADD DOMAIN dm; ALTER EXTENSION citext ADD COLLATION co; ALTER EXTENSION citext ADD SEQUENCE q; ALTER EXTENSION citext ADD SCHEMA o; ALTER EXTENSION citext ADD EVENT TRIGGER et; ALTER EXTENSION citext ADD MATERIALIZED VIEW mv; ALTER EXTENSION citext ADD VIEW v;
     ALTER EXTENSION citext SET SCHEMA s`,
  );
  const inSchema = (
    items:
      | readonly { readonly identity: { readonly schema?: string }; readonly name: string }[]
      | undefined,
    name: string,
  ) => items?.find((item) => item.name === name)?.identity.schema;
  assert.equal(inSchema(moved.tables, "t"), "s");
  assert.equal(inSchema(moved.views, "v"), "s");
  assert.equal(inSchema(moved.views, "mv"), "s");
  assert.equal(inSchema(moved.sequences, "q"), "s");
  assert.equal(inSchema(moved.functions, "f"), "s");
  assert.equal(inSchema(moved.enums, "ty"), "s");
  assert.equal(inSchema(moved.domains, "dm"), "s");
  assert.equal(inSchema(moved.collations, "co"), "s");
  // The objects that read a member follow it, and a member of another schema stays.
  assert.deepEqual(
    moved.tables.map((item) => `${item.identity.schema}.${item.name}`),
    ["s.t", "o.x"],
  );
  assert.equal(moved.extensions?.find((item) => item.name === "citext")?.schema, "s");
  assert.equal(
    moved.namespaces?.find((item) => item.name === "o")?.options?.[memberOfKey],
    "citext",
  );
  // A member elsewhere refuses the move, and so does a member that is the target schema.
  fails(
    `${base}ALTER EXTENSION citext ADD TABLE o.x; ALTER EXTENSION citext SET SCHEMA s`,
    "IncompatibleChange",
    /^ALTER EXTENSION citext: extension "citext" does not support SET SCHEMA: table o\.x is not in the extension's schema "public"$/,
  );
  fails(
    `${base}ALTER EXTENSION citext ADD SCHEMA s; ALTER EXTENSION citext SET SCHEMA s`,
    "IncompatibleChange",
    /cannot move extension "citext" into schema "s" because the extension contains the schema/,
  );
  // A name taken in the new schema refuses it, and nothing moves.
  fails(
    `${base}CREATE TABLE s.t (a int); ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext SET SCHEMA s`,
    "RelationNameCollision",
    /relation "t" already exists in schema "s"/,
  );
});

test("members of other kinds keep the key through the writer", () => {
  const script = `CREATE SCHEMA s; CREATE EXTENSION citext;
    CREATE TYPE r AS RANGE (subtype = int);
    CREATE TYPE sh;
    ALTER EXTENSION citext ADD TYPE r; ALTER EXTENSION citext ADD TYPE sh;`;
  const original = model(script);
  const written = Effect.runSync(
    fromDatabaseSchema(JSON.parse(JSON.stringify(original))).pipe(
      Effect.flatMap(documentCodec.encode),
    ),
  );
  assert.match(written, /ADD TYPE public\.r;/);
  assert.match(written, /ADD TYPE public\.sh;/);
});

test("CREATE OR REPLACE of a member keeps its membership, the extension and the other members", () => {
  const head = "CREATE EXTENSION pg_trgm; CREATE TABLE ledger (id int); ";
  const cases: readonly [string, string, string, (db: DatabaseSchema) => unknown][] = [
    [
      "function",
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1'; ALTER EXTENSION pg_trgm ADD FUNCTION f();",
      "CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 2'",
      (db) => db.functions?.find((item) => item.name === "f")?.definition,
    ],
    [
      "procedure",
      "CREATE PROCEDURE p() LANGUAGE sql AS 'SELECT 1'; ALTER EXTENSION pg_trgm ADD PROCEDURE p();",
      "CREATE OR REPLACE PROCEDURE p() LANGUAGE sql AS 'SELECT 2'",
      (db) => db.functions?.find((item) => item.name === "p")?.definition,
    ],
    [
      "aggregate",
      "CREATE AGGREGATE a(int) (sfunc = int4pl, stype = int); ALTER EXTENSION pg_trgm ADD AGGREGATE a(int);",
      "CREATE OR REPLACE AGGREGATE a(int) (sfunc = int4pl, stype = int, initcond = '0')",
      (db) => db.functions?.find((item) => item.name === "a")?.definition,
    ],
    [
      "view",
      "CREATE VIEW v AS SELECT 1 AS x; ALTER EXTENSION pg_trgm ADD VIEW v;",
      "CREATE OR REPLACE VIEW v AS SELECT 2 AS x",
      (db) => db.views?.find((item) => item.name === "v")?.options,
    ],
  ];
  for (const [kind, create, replace, find] of cases) {
    const db = model(`${head}${create} ALTER EXTENSION pg_trgm ADD TABLE ledger; ${replace}`);
    assert.deepEqual(
      db.extensions?.map((item) => item.name),
      ["plpgsql", "pg_trgm"],
      kind,
    );
    assert.equal(db.tables.length, 1, kind);
    assert.equal((find(db) as Record<string, unknown> | undefined)?.[memberOfKey], "pg_trgm", kind);
  }
});

test("a cascade that removes a member still drops its extension", () => {
  const db = model(
    "CREATE EXTENSION pg_trgm; CREATE TABLE t (a int PRIMARY KEY); CREATE VIEW v AS SELECT a FROM t; ALTER EXTENSION pg_trgm ADD VIEW v; DROP TABLE t CASCADE",
  );
  assert.deepEqual(
    db.extensions?.map((item) => item.name),
    ["plpgsql"],
  );
  assert.deepEqual([db.tables, db.views ?? []], [[], []]);
});

// The catalog kinds (ADR 0073 Decision 2.7, PGC-09-5). The labels are PostgreSQL 18.7's
// `getObjectDescription`, checked natively in `tests/native/extension-members.ts`.
const catalog = catalogBase;
const escaped = (text: string) => text.replaceAll(/[()]/g, (found) => `\\${found}`);
const addCatalog = (member: string, tail = "") =>
  `${catalog}ALTER EXTENSION citext ADD ${member};${tail}`;

test("each catalog kind records and clears postgresql:memberOf", () => {
  for (const { holder, member } of catalogCases) {
    const added = model(addCatalog(member));
    assert.equal(holder(added)?.[memberOfKey], "citext", member);
    const dropped = model(addCatalog(member, ` ALTER EXTENSION citext DROP ${member};`));
    assert.equal(holder(dropped)?.[memberOfKey], undefined, member);
    assert.deepEqual(dropped, model(catalog), member);
  }
});

test("the catalog members are written after their objects and read back as they were", () => {
  const script = `${catalog}${catalogCases
    .filter(({ member }) => !member.startsWith("PROCEDURAL"))
    .map(({ member }, at) => `ALTER EXTENSION ${at % 2 === 0 ? "citext" : "hstore"} ADD ${member};`)
    .join("\n")}`;
  const original = model(script);
  const written = Effect.runSync(
    fromDatabaseSchema(JSON.parse(JSON.stringify(original))).pipe(
      Effect.flatMap(documentCodec.encode),
    ),
  );
  for (const member of [
    "ACCESS METHOD obj_am",
    "CAST \\(public.obj_enum AS INTEGER\\)",
    "CONVERSION public.obj_conv",
    "FOREIGN DATA WRAPPER obj_fdw",
    "FOREIGN TABLE public.obj_ft",
    "OPERATOR public.=== \\(INTEGER, INTEGER\\)",
    "OPERATOR CLASS public.obj_opc USING btree",
    "OPERATOR FAMILY public.obj_opf USING btree",
    "LANGUAGE obj_lang",
    "SERVER obj_srv",
    "TEXT SEARCH CONFIGURATION public.obj_cfg",
    "TEXT SEARCH DICTIONARY public.obj_dict",
    "TEXT SEARCH PARSER public.obj_prs",
    "TEXT SEARCH TEMPLATE public.obj_tmpl",
    "TRANSFORM FOR INTEGER LANGUAGE plpgsql",
  ]) {
    assert.ok(new RegExp(`ALTER EXTENSION \\w+ ADD ${member};`, "i").test(written), member);
  }
  assert.ok(written.indexOf("ADD FOREIGN TABLE") > written.indexOf("CREATE FOREIGN TABLE"));
  const again = Effect.runSync(
    dialect.toDatabaseSchema(Effect.runSync(dialect.parse(written)), "after"),
  );
  assert.deepEqual(
    again,
    Effect.runSync(dialect.toDatabaseSchema(Effect.runSync(dialect.parse(script)), "after")),
  );
});

test("ADD and DROP of a catalog kind check the object and the membership", () => {
  for (const [member, code] of [
    ["ACCESS METHOD nope", "UndeclaredAccessMethod"],
    ["CAST (obj_enum AS text)", "UndeclaredCast"],
    ["CONVERSION nope", "UndeclaredConversion"],
    ["FOREIGN DATA WRAPPER nope", "UndeclaredForeignDataWrapper"],
    ["FOREIGN TABLE nope", "UndeclaredTable"],
    ["OPERATOR ==== (int, int)", "UndeclaredOperator"],
    ["OPERATOR CLASS nope USING btree", "UndeclaredOperatorClass"],
    ["OPERATOR FAMILY nope USING btree", "UndeclaredOperatorFamily"],
    ["LANGUAGE nope", "UndeclaredLanguage"],
    ["SERVER nope", "UndeclaredServer"],
    ["TEXT SEARCH CONFIGURATION nope", "UndeclaredTextSearchConfiguration"],
    ["TEXT SEARCH DICTIONARY nope", "UndeclaredTextSearchDictionary"],
    ["TEXT SEARCH PARSER nope", "UndeclaredTextSearchParser"],
    ["TEXT SEARCH TEMPLATE nope", "UndeclaredTextSearchTemplate"],
    ["TRANSFORM FOR text LANGUAGE plpgsql", "UndeclaredTransform"],
  ] as const) {
    fails(addCatalog(member).replace(/;$/, ""), code, /does not exist/);
  }
  // A built-in object is no object of a schema file (Decision 14.4).
  fails(
    addCatalog("ACCESS METHOD btree").replace(/;$/, ""),
    "UndeclaredAccessMethod",
    /is built in, which no schema file declares/,
  );
  fails(
    addCatalog("TEXT SEARCH CONFIGURATION english").replace(/;$/, ""),
    "UndeclaredTextSearchConfiguration",
    /is built in, which no schema file declares/,
  );
  fails(
    addCatalog("CONVERSION utf8_to_iso_8859_1").replace(/;$/, ""),
    "UndeclaredConversion",
    /is built in, which no schema file declares/,
  );
  // The relation kinds tell a foreign table from a table.
  fails(
    addCatalog("TABLE obj_ft").replace(/;$/, ""),
    "WrongObjectKind",
    /"obj_ft" is not a table$/,
  );
  fails(
    `${catalog}CREATE TABLE t (a int); ALTER EXTENSION citext ADD FOREIGN TABLE t`,
    "WrongObjectKind",
    /"t" is not a foreign table$/,
  );
  // An object that a declared catalog extension provides is a member of it.
  fails(
    `${catalog}CREATE EXTENSION plperl; ALTER EXTENSION citext ADD LANGUAGE plperl`,
    "IncompatibleChange",
    /already a member of extension "plperl"/,
  );
  fails(
    `${catalog}ALTER EXTENSION citext ADD LANGUAGE plpgsql`,
    "IncompatibleChange",
    /already a member of extension "plpgsql"/,
  );
  fails(
    `${catalog}ALTER EXTENSION citext DROP LANGUAGE plpgsql`,
    "NotModelledYet",
    /dropping a catalog member is a limit of the model/,
  );
  // Membership: the labels are PostgreSQL's.
  for (const { label, member } of catalogCases) {
    fails(
      `${catalog}ALTER EXTENSION citext ADD ${member}; ALTER EXTENSION hstore ADD ${member}`,
      "IncompatibleChange",
      new RegExp(`${escaped(label)} is already a member of extension "citext"$`),
    );
    fails(
      `${catalog}ALTER EXTENSION citext DROP ${member}`,
      "IncompatibleChange",
      new RegExp(`${escaped(label)} is not a member of extension "citext"$`),
    );
  }
});

test("a catalog member cannot be dropped but with its extension", () => {
  for (const { drop, label, member } of catalogCases) {
    fails(
      addCatalog(member, ` ${drop}`).replace(/;$/, ""),
      "DependentObject",
      new RegExp(`cannot drop ${escaped(label)} because extension citext requires it$`),
    );
  }
  // A cascade that only reaches a member drops the extension.
  const reached = model(
    `${catalog}CREATE TEXT SEARCH TEMPLATE t2 (LEXIZE = dsimple_lexize);
      CREATE TEXT SEARCH DICTIONARY d2 (TEMPLATE = t2);
      ALTER EXTENSION citext ADD TEXT SEARCH DICTIONARY d2; DROP TEXT SEARCH TEMPLATE t2 CASCADE;`,
  );
  assert.deepEqual(
    reached.extensions?.map((item) => item.name),
    ["plpgsql", "hstore"],
  );
  assert.deepEqual(reached.textSearch?.map((item) => item.identity.name).toSorted(), [
    "obj_cfg",
    "obj_dict",
    "obj_prs",
    "obj_tmpl",
  ]);
});

test("renames and replacements of catalog members keep the key", () => {
  const renamed = model(
    addCatalog("CONVERSION obj_conv", " ALTER CONVERSION obj_conv RENAME TO obj_conv2;"),
  );
  assert.equal(
    renamed.conversions?.find((item) => item.name === "obj_conv2")?.definition[memberOfKey],
    "citext",
  );
  const language = model(
    addCatalog(
      "LANGUAGE obj_lang",
      " CREATE OR REPLACE LANGUAGE obj_lang HANDLER plpgsql_call_handler;",
    ),
  );
  assert.equal(language.languages?.[0]?.definition[memberOfKey], "citext");
  const transform = model(
    addCatalog(
      "TRANSFORM FOR int LANGUAGE plpgsql",
      " CREATE OR REPLACE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal), TO SQL WITH FUNCTION obj_to_sql(internal));",
    ),
  );
  assert.equal(transform.transforms?.[0]?.definition[memberOfKey], "citext");
});

test("DROP EXTENSION drops the catalog members, their comments and what depends on them", () => {
  const every = catalogCases
    .filter(({ member }) => !member.startsWith("PROCEDURAL"))
    .map(({ member }) => `ALTER EXTENSION citext ADD ${member};`)
    .join(" ");
  const comments = [
    "COMMENT ON ACCESS METHOD obj_am IS 'c';",
    "COMMENT ON LANGUAGE obj_lang IS 'c';",
    "COMMENT ON SERVER obj_srv IS 'c';",
    "COMMENT ON TEXT SEARCH DICTIONARY obj_dict IS 'c';",
  ].join(" ");
  const bare = model("CREATE SCHEMA s; CREATE EXTENSION hstore;");
  const gone = model(`${catalog}${comments} ${every} DROP EXTENSION citext`);
  // The functions of the transform are no members, and stay.
  assert.deepEqual(
    gone.functions?.map((item) => item.name),
    ["obj_from_sql", "obj_to_sql"],
  );
  assert.deepEqual(
    gone.enums?.map((item) => item.name),
    ["obj_enum"],
  );
  for (const list of [
    "accessMethods",
    "casts",
    "conversions",
    "foreignData",
    "languages",
    "operators",
    "operatorFamilies",
    "textSearch",
    "transforms",
  ] as const) {
    assert.deepEqual(gone[list] ?? [], [], list);
  }
  assert.deepEqual(gone.tables, []);
  assert.deepEqual(bare.tables, []);
  // A non-member that depends on a member refuses the drop, or goes with CASCADE.
  const used = `${catalog}CREATE TABLE u (a int); CREATE INDEX ON u (a obj_opc);
    ALTER EXTENSION citext ADD OPERATOR CLASS obj_opc USING btree;`;
  fails(
    `${used} DROP EXTENSION citext`,
    "DependentObject",
    /index u_a_idx depends on operator class obj_opc/,
  );
  const cascaded = model(`${used} DROP EXTENSION citext CASCADE`);
  assert.equal(cascaded.operatorFamilies?.[0]?.classes?.length ?? 0, 0);
  assert.deepEqual(
    cascaded.tables.map((item) => item.name),
    ["obj_ft", "u"],
  );
  fails(
    `${catalog}CREATE SERVER other FOREIGN DATA WRAPPER obj_fdw; ALTER EXTENSION citext ADD FOREIGN DATA WRAPPER obj_fdw; DROP EXTENSION citext`,
    "DependentObject",
    /server \w+ depends on foreign-data wrapper obj_fdw/,
  );
  const cascadeServers = model(
    `${catalog}CREATE SERVER other FOREIGN DATA WRAPPER obj_fdw; ALTER EXTENSION citext ADD FOREIGN DATA WRAPPER obj_fdw; DROP EXTENSION citext CASCADE`,
  );
  assert.deepEqual(
    (cascadeServers.foreignData ?? []).map((item) => item.kind),
    [],
  );
  // The foreign tables of a dropped member server go with it.
  fails(
    `${catalog}ALTER EXTENSION citext ADD SERVER obj_srv; DROP EXTENSION citext`,
    "DependentObject",
    /foreign table obj_ft depends on server obj_srv/,
  );
});

test("the comments and labels of a dropped member do not come back with the object", () => {
  const again =
    model(`${catalog}COMMENT ON LANGUAGE obj_lang IS 'c'; COMMENT ON ACCESS METHOD obj_am IS 'c';
    SECURITY LABEL ON LANGUAGE obj_lang IS 'l';
    ALTER EXTENSION citext ADD LANGUAGE obj_lang; ALTER EXTENSION citext ADD ACCESS METHOD obj_am;
    DROP EXTENSION citext; CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler;
    CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler;`);
  assert.equal(again.languages?.[0]?.comment, undefined);
  assert.equal(again.accessMethods?.[0]?.comment, undefined);
  assert.deepEqual(again.securityLabels ?? [], []);
});

test("SET SCHEMA moves the schema-qualified catalog members", () => {
  const moved = model(
    addCatalog(
      "CONVERSION obj_conv",
      ` ALTER EXTENSION citext ADD OPERATOR === (int, int);
        ALTER EXTENSION citext ADD OPERATOR FAMILY obj_opf USING btree;
        ALTER EXTENSION citext ADD OPERATOR CLASS obj_opc USING btree;
        ALTER EXTENSION citext ADD TEXT SEARCH CONFIGURATION obj_cfg;
        ALTER EXTENSION citext ADD TEXT SEARCH DICTIONARY obj_dict;
        ALTER EXTENSION citext ADD TEXT SEARCH PARSER obj_prs;
        ALTER EXTENSION citext ADD TEXT SEARCH TEMPLATE obj_tmpl;
        ALTER EXTENSION citext ADD FOREIGN TABLE obj_ft;
        ALTER EXTENSION citext ADD LANGUAGE obj_lang;
        ALTER EXTENSION citext SET SCHEMA s`,
    ),
  );
  assert.equal(moved.conversions?.[0]?.identity.schema, "s");
  assert.equal(moved.operators?.[0]?.identity.schema, "s");
  assert.equal(moved.operatorFamilies?.[0]?.identity.schema, "s");
  assert.equal(moved.operatorFamilies?.[0]?.classes?.[0]?.identity.schema, "s");
  assert.deepEqual(
    moved.textSearch?.map((item) => item.identity.schema),
    ["s", "s", "s", "s"],
  );
  assert.equal(moved.tables.find((item) => item.name === "obj_ft")?.identity.schema, "s");
  // The dictionary still names its template, and the configuration its parser.
  assert.equal(
    moved.languages?.find((item) => item.name === "obj_lang")?.definition[memberOfKey],
    "citext",
  );
  // A member in another schema refuses the move.
  fails(
    `${catalog}CREATE SCHEMA o; CREATE CONVERSION o.oc FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8; ALTER EXTENSION citext ADD CONVERSION o.oc; ALTER EXTENSION citext SET SCHEMA s`,
    "IncompatibleChange",
    /conversion o\.oc is not in the extension's schema "public"/,
  );
});
