// ADR 0061 Decisions 14.1 and 15: COMMENT ON for routines of every kind, event triggers, rules,
// policies, statistics, domains, collations and the constraints of domains.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { catalog, catalogComments } from "./fixtures/catalog-comments.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const setup = `
CREATE TABLE t (a int, b int);
CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql AS 'SELECT 1';
CREATE PROCEDURE p(a int) LANGUAGE sql AS 'SELECT 1';
CREATE AGGREGATE ag(int) (SFUNC = int4pl, STYPE = int);
CREATE AGGREGATE agstar(*) (SFUNC = int4inc, STYPE = int, INITCOND = '0');
CREATE FUNCTION evf() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE EVENT TRIGGER ev ON ddl_command_end EXECUTE FUNCTION evf();
CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING;
CREATE POLICY pol ON t USING (true);
CREATE STATISTICS st ON a, b FROM t;
CREATE DOMAIN d AS int CONSTRAINT d_c CHECK (VALUE > 0) NOT NULL;
CREATE COLLATION c FROM "C";
`;

const diagnosticsOf = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items))),
  );
  assert.ok(Result.isFailure(result), sql);
  assert.ok(result.failure._tag === "SchemaDiffError", result.failure.message);
  return result.failure.diagnostics;
};

const named = <T extends { readonly name: string }>(
  items: readonly T[] | undefined,
  name: string,
) => items!.find((item) => item.name === name)!;

const comments = (model: DatabaseSchema) => ({
  aggregate: model.functions!.find((item) => item.name === "ag")?.comment,
  collation: named(model.collations, "c").comment,
  domain: named(model.domains, "d").comment,
  eventTrigger: named(model.eventTriggers, "ev").comment,
  function: model.functions!.find((item) => item.name === "f")?.comment,
  policy: named(model.policies, "pol").comment,
  procedure: model.functions!.find((item) => item.name === "p")?.comment,
  rule: named(model.rules, "r").comment,
  statistics: named(model.statistics, "st").comment,
});

const all = `${setup}
COMMENT ON FUNCTION f IS 'function';
COMMENT ON PROCEDURE p(int) IS 'procedure';
COMMENT ON ROUTINE ag(int) IS 'aggregate';
COMMENT ON AGGREGATE agstar(*) IS 'star';
COMMENT ON EVENT TRIGGER ev IS 'event trigger';
COMMENT ON RULE r ON t IS 'rule';
COMMENT ON POLICY pol ON t IS 'policy';
COMMENT ON STATISTICS st IS 'statistics';
COMMENT ON DOMAIN d IS 'domain';
COMMENT ON COLLATION c IS 'collation';
COMMENT ON CONSTRAINT d_c ON DOMAIN d IS 'check';
COMMENT ON CONSTRAINT d_not_null ON DOMAIN d IS 'not null';
`;

test("each kind sets the comment of its object", () => {
  const model = modelOf(all);
  assert.deepEqual(comments(model), {
    aggregate: "aggregate",
    collation: "collation",
    domain: "domain",
    eventTrigger: "event trigger",
    function: "function",
    policy: "policy",
    procedure: "procedure",
    rule: "rule",
    statistics: "statistics",
  });
  assert.equal(named(model.functions, "agstar").comment, "star");
  const domain = named(model.domains, "d");
  assert.deepEqual(
    JSON.parse(JSON.stringify(domain.definition["postgresql:checks"])).map(
      (item: { comment?: string }) => item.comment,
    ),
    ["check"],
  );
  assert.equal(
    (domain.definition["postgresql:notNull"] as { comment?: string }).comment,
    "not null",
  );
});

test("IS NULL removes the comment", () => {
  const model = modelOf(
    `${all}
COMMENT ON FUNCTION f IS NULL; COMMENT ON PROCEDURE p IS NULL; COMMENT ON AGGREGATE ag(int) IS NULL;
COMMENT ON EVENT TRIGGER ev IS NULL; COMMENT ON RULE r ON t IS NULL; COMMENT ON POLICY pol ON t IS NULL;
COMMENT ON STATISTICS st IS NULL; COMMENT ON DOMAIN d IS NULL; COMMENT ON COLLATION c IS NULL;
COMMENT ON CONSTRAINT d_c ON DOMAIN d IS NULL; COMMENT ON CONSTRAINT d_not_null ON DOMAIN d IS NULL;`,
  );
  assert.deepEqual(Object.values(comments(model)), Array(9).fill(undefined));
  const domain = named(model.domains, "d");
  assert.equal(JSON.stringify(domain.definition).includes("comment"), false);
});

test("comments follow renames and moves and go with a dropped object", () => {
  const model = modelOf(
    `${all}
CREATE SCHEMA other;
ALTER EVENT TRIGGER ev RENAME TO ev2;
ALTER POLICY pol ON t RENAME TO pol2;
ALTER RULE r ON t RENAME TO r2;
ALTER STATISTICS st RENAME TO st2;
ALTER STATISTICS st2 SET SCHEMA other;
ALTER DOMAIN d RENAME CONSTRAINT d_c TO d_c2;
ALTER DOMAIN d RENAME CONSTRAINT d_not_null TO d_nn2;
ALTER DOMAIN d SET SCHEMA other;
ALTER COLLATION c SET SCHEMA other;
ALTER TABLE t RENAME TO t2;
ALTER FUNCTION f RENAME TO f2;`,
  );
  assert.equal(named(model.eventTriggers, "ev2").comment, "event trigger");
  assert.equal(named(model.policies, "pol2").comment, "policy");
  assert.equal(named(model.rules, "r2").comment, "rule");
  assert.equal(named(model.statistics, "st2").comment, "statistics");
  assert.equal(named(model.domains, "d").comment, "domain");
  assert.equal(named(model.collations, "c").comment, "collation");
  assert.equal(named(model.functions, "f2").comment, "function");
  const domain = named(model.domains, "d");
  assert.equal(
    (domain.definition["postgresql:checks"] as readonly { comment?: string }[])[0]!.comment,
    "check",
  );
  assert.equal(
    (domain.definition["postgresql:notNull"] as { comment?: string }).comment,
    "not null",
  );

  const again = modelOf(
    `${all}
DROP EVENT TRIGGER ev; DROP RULE r ON t; DROP POLICY pol ON t; DROP STATISTICS st;
DROP COLLATION c; DROP DOMAIN d; DROP PROCEDURE p;
CREATE EVENT TRIGGER ev ON ddl_command_end EXECUTE FUNCTION evf();
CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING; CREATE POLICY pol ON t USING (true);
CREATE STATISTICS st ON a, b FROM t; CREATE COLLATION c FROM "C";
CREATE DOMAIN d AS int CONSTRAINT d_c CHECK (VALUE > 0) NOT NULL;
CREATE PROCEDURE p(a int) LANGUAGE sql AS 'SELECT 1';`,
  );
  assert.equal(JSON.stringify(named(again.domains, "d").definition).includes("comment"), false);
  assert.equal(named(again.eventTriggers, "ev").comment, undefined);
  assert.equal(named(again.rules, "r").comment, undefined);
  assert.equal(named(again.functions, "p").comment, undefined);
});

test("a rule replaced keeps its comment", () => {
  const model = modelOf(
    `${all}
CREATE OR REPLACE RULE r AS ON INSERT TO t DO ALSO NOTHING;`,
  );
  assert.equal(named(model.rules, "r").comment, "rule");
});

test("wrong kinds, ambiguous names and missing targets", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    [`COMMENT ON PROCEDURE f(int) IS 'x'`, "WrongObjectKind", "is not a procedure"],
    [`COMMENT ON FUNCTION p(int) IS 'x'`, "WrongObjectKind", "is not a function"],
    [`COMMENT ON AGGREGATE f(int) IS 'x'`, "WrongObjectKind", "is not an aggregate"],
    [`COMMENT ON FUNCTION nope IS 'x'`, "UndeclaredFunction", "nope"],
    [`COMMENT ON FUNCTION f(text) IS 'x'`, "UndeclaredFunction", "f(text)"],
    [`COMMENT ON EVENT TRIGGER nope IS 'x'`, "UndeclaredEventTrigger", "nope"],
    [`COMMENT ON RULE nope ON t IS 'x'`, "UndeclaredRule", `rule "nope" for relation "t"`],
    [`COMMENT ON POLICY nope ON t IS 'x'`, "UndeclaredPolicy", `policy "nope" for table "t"`],
    [`COMMENT ON STATISTICS nope IS 'x'`, "UndeclaredStatistics", "nope"],
    [`COMMENT ON COLLATION nope IS 'x'`, "UndeclaredCollation", "nope"],
    [`COMMENT ON DOMAIN nope IS 'x'`, "UndeclaredType", `type "nope"`],
    [`COMMENT ON DOMAIN t IS 'x'`, "WrongObjectKind", "t is not a domain"],
    [
      `COMMENT ON CONSTRAINT nope ON DOMAIN d IS 'x'`,
      "UndeclaredConstraint",
      `"nope" for domain d`,
    ],
    [`COMMENT ON RULE r ON nope IS 'x'`, "UndeclaredTable", "nope"],
  ];
  for (const [sql, code, text] of cases) {
    const found = diagnosticsOf(`${setup}\n${sql};`).filter((item) => item.code === code);
    assert.equal(found.length, 1, sql);
    assert.ok(found[0]!.message.includes(text), `${sql}: ${found[0]!.message}`);
  }
  const ambiguous = diagnosticsOf(
    `${setup}
CREATE FUNCTION f(a text) RETURNS int LANGUAGE sql AS 'SELECT 1';
COMMENT ON FUNCTION f IS 'x';`,
  ).filter((item) => item.code === "AmbiguousFunctionCall");
  assert.equal(ambiguous.length, 1);
  assert.ok(ambiguous[0]!.message.includes("is not unique"));
});

const foreignComment = (model: DatabaseSchema, kind: "foreignDataWrapper" | "server") =>
  (model.foreignData!.find((item) => item.kind === kind) as { comment?: string }).comment;

const catalogOf = (model: DatabaseSchema) => ({
  accessMethod: named(model.accessMethods, "obj_am").comment,
  cast: model.casts![0]!.comment,
  class: model.operatorFamilies!.find((item) => item.identity.name === "obj_opc")!.classes![0]!
    .comment,
  configuration: model.textSearch!.find((item) => item.identity.name === "obj_cfg")!.comment,
  conversion: named(model.conversions, "obj_conv").comment,
  dictionary: model.textSearch!.find((item) => item.identity.name === "obj_dict")!.comment,
  family: model.operatorFamilies!.find((item) => item.identity.name === "obj_opf")!.comment,
  foreignColumn: named(model.tables.find((item) => item.name === "obj_ft")!.columns, "a").comment,
  foreignTable: model.tables.find((item) => item.name === "obj_ft")!.comment,
  language: named(model.languages, "obj_lang").comment,
  operator: model.operators![0]!.comment,
  parser: model.textSearch!.find((item) => item.identity.name === "obj_prs")!.comment,
  server: foreignComment(model, "server"),
  template: model.textSearch!.find((item) => item.identity.name === "obj_tmpl")!.comment,
  transform: model.transforms![0]!.comment,
  wrapper: foreignComment(model, "foreignDataWrapper"),
});

test("the catalog kinds set the comment of their object and IS NULL removes it", () => {
  const model = modelOf(catalogComments);
  assert.deepEqual(catalogOf(model), {
    accessMethod: "access method",
    cast: "cast",
    class: "class",
    configuration: "configuration",
    conversion: "conversion",
    dictionary: "dictionary",
    family: "family",
    foreignColumn: "foreign column",
    foreignTable: "foreign table",
    language: "language",
    operator: "operator",
    parser: "parser",
    server: "server",
    template: "template",
    transform: "transform",
    wrapper: "wrapper",
  });
  const removed = modelOf(`${catalogComments}
COMMENT ON ACCESS METHOD obj_am IS NULL; COMMENT ON CAST (obj_enum AS int) IS NULL;
COMMENT ON CONVERSION obj_conv IS NULL; COMMENT ON FOREIGN DATA WRAPPER obj_fdw IS NULL;
COMMENT ON FOREIGN TABLE obj_ft IS NULL; COMMENT ON OPERATOR ===(int, int) IS NULL;
COMMENT ON OPERATOR CLASS obj_opc USING btree IS NULL; COMMENT ON OPERATOR FAMILY obj_opf USING btree IS NULL;
COMMENT ON LANGUAGE obj_lang IS NULL; COMMENT ON SERVER obj_srv IS NULL;
COMMENT ON TEXT SEARCH CONFIGURATION obj_cfg IS NULL; COMMENT ON TEXT SEARCH DICTIONARY obj_dict IS NULL;
COMMENT ON TEXT SEARCH PARSER obj_prs IS NULL; COMMENT ON TEXT SEARCH TEMPLATE obj_tmpl IS NULL;
COMMENT ON TRANSFORM FOR int LANGUAGE plpgsql IS NULL;`);
  assert.deepEqual(
    Object.entries(catalogOf(removed)).filter(([, value]) => value !== undefined),
    [["foreignColumn", "foreign column"]],
  );
});

test("a catalog comment follows renames and moves and goes with a dropped object", () => {
  const model = modelOf(`${catalogComments}
CREATE SCHEMA other;
ALTER FOREIGN DATA WRAPPER obj_fdw RENAME TO obj_fdw2;
ALTER SERVER obj_srv RENAME TO obj_srv2;
ALTER LANGUAGE obj_lang RENAME TO obj_lang2;
ALTER CONVERSION obj_conv SET SCHEMA other;
ALTER OPERATOR FAMILY obj_opf USING btree RENAME TO obj_opf2;
ALTER OPERATOR CLASS obj_opc USING btree SET SCHEMA other;
ALTER TEXT SEARCH DICTIONARY obj_dict RENAME TO obj_dict2;
ALTER TABLE obj_ft RENAME TO obj_ft2;`);
  assert.equal(named(model.languages, "obj_lang2").comment, "language");
  assert.equal(named(model.conversions, "obj_conv").comment, "conversion");
  assert.deepEqual(
    model.foreignData!.map((item) =>
      item.kind === "userMapping" ? "" : `${item.name}=${item.comment}`,
    ),
    ["obj_fdw2=wrapper", "obj_srv2=server"],
  );
  assert.equal(
    model.operatorFamilies!.find((item) => item.identity.name === "obj_opf2")!.comment,
    "family",
  );
  const classOwner = model.operatorFamilies!.find((item) => item.classes?.length)!;
  assert.equal(classOwner.classes![0]!.comment, "class");
  assert.equal(
    model.textSearch!.find((item) => item.identity.name === "obj_dict2")!.comment,
    "dictionary",
  );
  assert.equal(model.tables.find((item) => item.name === "obj_ft2")!.comment, "foreign table");

  const again = modelOf(`${catalogComments}
DROP CAST (obj_enum AS int); DROP TRANSFORM FOR int LANGUAGE plpgsql; DROP OPERATOR ===(int, int);
DROP OPERATOR FAMILY obj_opf USING btree; DROP FOREIGN TABLE obj_ft; DROP SERVER obj_srv;
DROP LANGUAGE obj_lang; DROP TEXT SEARCH CONFIGURATION obj_cfg;
CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler;
CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw;
CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv;
CREATE TEXT SEARCH CONFIGURATION obj_cfg (PARSER = default);`);
  assert.equal(named(again.languages, "obj_lang").comment, undefined);
  assert.equal(foreignComment(again, "server"), undefined);
  assert.equal(again.tables.find((item) => item.name === "obj_ft")!.comment, undefined);
  assert.equal(
    again.textSearch!.find((item) => item.identity.name === "obj_cfg")!.comment,
    undefined,
  );
  assert.equal(again.casts, undefined);
});

test("catalog comments refuse missing, built-in, extension-owned, external and mismatched targets", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    [`COMMENT ON ACCESS METHOD nope IS 'x'`, "UndeclaredAccessMethod", `access method "nope"`],
    [
      `COMMENT ON ACCESS METHOD btree IS 'x'`,
      "InvalidCommentTarget",
      "btree is built in, which no schema file declares",
    ],
    [
      `COMMENT ON ACCESS METHOD heap IS 'x'`,
      "InvalidCommentTarget",
      "heap is built in, which no schema file declares",
    ],
    [
      `COMMENT ON CAST (obj_enum AS text) IS 'x'`,
      "UndeclaredCast",
      "cast from type obj_enum to type text",
    ],
    [
      `COMMENT ON CAST (int AS bigint) IS 'x'`,
      "InvalidCommentTarget",
      "is built in, which no schema file declares",
    ],
    [`COMMENT ON CONVERSION nope IS 'x'`, "UndeclaredConversion", `conversion "nope"`],
    [
      `COMMENT ON CONVERSION utf8_to_iso_8859_1 IS 'x'`,
      "InvalidCommentTarget",
      "is built in, which no schema file declares",
    ],
    [
      `COMMENT ON FOREIGN DATA WRAPPER nope IS 'x'`,
      "UndeclaredForeignDataWrapper",
      `foreign-data wrapper "nope"`,
    ],
    [
      `COMMENT ON FOREIGN TABLE nope IS 'x'`,
      "UndeclaredTable",
      "no earlier CREATE FOREIGN TABLE declares public.nope",
    ],
    [
      `COMMENT ON FOREIGN TABLE t IS 'x'`,
      "InvalidCommentTarget",
      "public.t is a table, not a foreign table",
    ],
    [
      `COMMENT ON TABLE obj_ft IS 'x'`,
      "InvalidCommentTarget",
      "public.obj_ft is a foreign table, not a table",
    ],
    [
      `COMMENT ON FOREIGN TABLE ghost.x IS 'x'`,
      "ExternalObjectComment",
      "schema ghost is unmanaged",
    ],
    [`COMMENT ON LANGUAGE nope IS 'x'`, "UndeclaredLanguage", `language "nope"`],
    [
      `COMMENT ON LANGUAGE sql IS 'x'`,
      "InvalidCommentTarget",
      "sql is built in, which no schema file declares",
    ],
    [`COMMENT ON LANGUAGE internal IS 'x'`, "InvalidCommentTarget", "internal is built in"],
    [`COMMENT ON PROCEDURAL LANGUAGE c IS 'x'`, "InvalidCommentTarget", "c is built in"],
    [`COMMENT ON LANGUAGE plpgsql IS 'x'`, "ExtensionObjectComment", "extension plpgsql"],
    [
      `COMMENT ON OPERATOR ===(int, text) IS 'x'`,
      "UndeclaredOperator",
      "operator does not exist: integer === text",
    ],
    [
      `COMMENT ON OPERATOR +(int, int) IS 'x'`,
      "InvalidCommentTarget",
      "is built in, which no schema file declares",
    ],
    [
      `COMMENT ON OPERATOR ghost.+(int, int) IS 'x'`,
      "ExternalObjectComment",
      "schema ghost is unmanaged",
    ],
    [
      `COMMENT ON OPERATOR CLASS nope USING btree IS 'x'`,
      "UndeclaredOperatorClass",
      `operator class "nope" does not exist for access method "btree"`,
    ],
    [
      `COMMENT ON OPERATOR CLASS obj_opc USING hash IS 'x'`,
      "UndeclaredOperatorClass",
      `for access method "hash"`,
    ],
    [
      `COMMENT ON OPERATOR CLASS int4_ops USING btree IS 'x'`,
      "InvalidCommentTarget",
      "is built in, which no schema file declares",
    ],
    [
      `COMMENT ON OPERATOR FAMILY nope USING btree IS 'x'`,
      "UndeclaredOperatorFamily",
      `operator family "nope"`,
    ],
    [
      `COMMENT ON OPERATOR FAMILY integer_ops USING btree IS 'x'`,
      "InvalidCommentTarget",
      "is built in",
    ],
    [
      `COMMENT ON OPERATOR FAMILY obj_opf USING nope IS 'x'`,
      "UndeclaredAccessMethod",
      `access method "nope"`,
    ],
    [`COMMENT ON SERVER nope IS 'x'`, "UndeclaredServer", `server "nope"`],
    [
      `COMMENT ON TEXT SEARCH CONFIGURATION nope IS 'x'`,
      "UndeclaredTextSearchConfiguration",
      `text search configuration "nope"`,
    ],
    [
      `COMMENT ON TEXT SEARCH CONFIGURATION english IS 'x'`,
      "InvalidCommentTarget",
      "english is built in",
    ],
    [
      `COMMENT ON TEXT SEARCH DICTIONARY nope IS 'x'`,
      "UndeclaredTextSearchDictionary",
      `text search dictionary "nope"`,
    ],
    [
      `COMMENT ON TEXT SEARCH DICTIONARY simple IS 'x'`,
      "InvalidCommentTarget",
      "simple is built in",
    ],
    [
      `COMMENT ON TEXT SEARCH PARSER nope IS 'x'`,
      "UndeclaredTextSearchParser",
      `text search parser "nope"`,
    ],
    [
      `COMMENT ON TEXT SEARCH PARSER "default" IS 'x'`,
      "InvalidCommentTarget",
      "default is built in",
    ],
    [
      `COMMENT ON TEXT SEARCH TEMPLATE nope IS 'x'`,
      "UndeclaredTextSearchTemplate",
      `text search template "nope"`,
    ],
    [
      `COMMENT ON TEXT SEARCH TEMPLATE snowball IS 'x'`,
      "InvalidCommentTarget",
      "snowball is built in",
    ],
    [
      `COMMENT ON TRANSFORM FOR text LANGUAGE plpgsql IS 'x'`,
      "UndeclaredTransform",
      `transform for type text language "plpgsql"`,
    ],
    [`COMMENT ON TRANSFORM FOR int LANGUAGE nope IS 'x'`, "UndeclaredLanguage", `language "nope"`],
  ];
  for (const [sql, code, text] of cases) {
    const found = diagnosticsOf(`CREATE TABLE t (a int);\n${catalog}\n${sql};`).filter(
      (item) => item.code === code,
    );
    assert.equal(found.length, 1, sql);
    assert.ok(found[0]!.message.includes(text), `${sql}: ${found[0]!.message}`);
  }
  // A catalog extension's objects are not the schema's.
  for (const [sql, text] of [
    [`COMMENT ON OPERATOR CLASS gin_trgm_ops USING gin IS 'x'`, "extension pg_trgm"],
    [`COMMENT ON ACCESS METHOD hnsw IS 'x'`, "extension vector"],
  ] as const) {
    const found = diagnosticsOf(
      `CREATE EXTENSION ${sql.includes("trgm") ? "pg_trgm" : "vector"};\n${sql};`,
    );
    assert.deepEqual(
      found.map((item) => item.code),
      ["ExtensionObjectComment"],
      sql,
    );
    assert.ok(found[0]!.message.includes(text), found[0]!.message);
  }
});

test("a catalog comment on an object declared later is reported as declared later", () => {
  const found = diagnosticsOf(`COMMENT ON SERVER later IS 'x';
CREATE FOREIGN DATA WRAPPER w;
CREATE SERVER later FOREIGN DATA WRAPPER w;`);
  assert.deepEqual(
    found.map((item) => item.code),
    ["UndeclaredServer"],
  );
  assert.ok(found[0]!.message.endsWith("later is declared later"), found[0]!.message);
});

test("a comment on a large object is refused: large objects are data", () => {
  const found = diagnosticsOf("COMMENT ON LARGE OBJECT 1 IS 'x';");
  assert.deepEqual(
    found.map((item) => [item.code, item.message]),
    [
      [
        "OpaqueStatement",
        "COMMENT ON LARGE OBJECT 1: large objects are data: change them from the application, not from a migration",
      ],
    ],
  );
});

test("fromDatabaseSchema writes every catalog comment back and reads it again", () => {
  const model = modelOf(catalogComments);
  const text = Effect.runSync(schemaDocument.encode(Effect.runSync(fromDatabaseSchema(model))));
  for (const comment of [
    "COMMENT ON ACCESS METHOD obj_am IS 'access method'",
    "COMMENT ON FOREIGN TABLE public.obj_ft IS 'foreign table'",
    "COMMENT ON COLUMN public.obj_ft.a IS 'foreign column'",
    "COMMENT ON OPERATOR FAMILY public.obj_opf USING btree IS 'family'",
    "COMMENT ON OPERATOR CLASS public.obj_opc USING btree IS 'class'",
    "COMMENT ON SERVER obj_srv IS 'server'",
    "COMMENT ON FOREIGN DATA WRAPPER obj_fdw IS 'wrapper'",
    "COMMENT ON TEXT SEARCH PARSER public.obj_prs IS 'parser'",
    "COMMENT ON TRANSFORM FOR INTEGER LANGUAGE plpgsql IS 'transform'",
  ]) {
    assert.ok(text.includes(comment), `${comment}\n${text}`);
  }
  assert.equal(text.includes("COMMENT ON TABLE public.obj_ft"), false);
  assert.deepEqual(modelOf(text), model);
});

test("fromDatabaseSchema writes every comment back and reads it again", () => {
  const model = modelOf(all);
  const statements = Effect.runSync(fromDatabaseSchema(model));
  const text = Effect.runSync(schemaDocument.encode(statements));
  for (const comment of [
    "COMMENT ON FUNCTION app.f",
    "COMMENT ON PROCEDURE public.p(INTEGER) IS 'procedure'",
    "COMMENT ON AGGREGATE public.ag(INTEGER) IS 'aggregate'",
    "COMMENT ON EVENT TRIGGER ev IS 'event trigger'",
    "COMMENT ON RULE r ON public.t IS 'rule'",
    "COMMENT ON POLICY pol ON public.t IS 'policy'",
    "COMMENT ON STATISTICS public.st IS 'statistics'",
    "COMMENT ON DOMAIN public.d IS 'domain'",
    "COMMENT ON COLLATION public.c IS 'collation'",
    "COMMENT ON CONSTRAINT d_c ON DOMAIN public.d IS 'check'",
    "COMMENT ON CONSTRAINT d_not_null ON DOMAIN public.d IS 'not null'",
  ].filter((item) => item !== "COMMENT ON FUNCTION app.f")) {
    assert.ok(text.includes(comment), `${comment}\n${text}`);
  }
  assert.deepEqual(modelOf(text), model);
});
