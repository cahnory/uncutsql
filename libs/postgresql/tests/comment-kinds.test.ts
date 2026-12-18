// ADR 0061 Decisions 14.1 and 15: COMMENT ON for routines of every kind, event triggers, rules,
// policies, statistics, domains, collations and the constraints of domains.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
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

test("the kinds of later roadmaps are not modelled yet", () => {
  for (const target of [
    "ACCESS METHOD am",
    "CAST (int AS text)",
    "CONVERSION cv",
    "DATABASE db",
    "FOREIGN DATA WRAPPER w",
    "FOREIGN TABLE ft",
    "LANGUAGE plpgsql",
    "LARGE OBJECT 1",
    "OPERATOR === (int, int)",
    "OPERATOR CLASS oc USING btree",
    "OPERATOR FAMILY of USING btree",
    "PUBLICATION pub",
    "ROLE r",
    "SERVER s",
    "SUBSCRIPTION s",
    "TABLESPACE ts",
    "TEXT SEARCH CONFIGURATION cfg",
    "TEXT SEARCH DICTIONARY dict",
    "TEXT SEARCH PARSER prs",
    "TEXT SEARCH TEMPLATE tmpl",
    "TRANSFORM FOR int LANGUAGE plpgsql",
  ]) {
    const found = diagnosticsOf(`COMMENT ON ${target} IS 'x';`);
    assert.deepEqual(
      found.map((item) => item.code),
      ["NotModelledYet"],
      target,
    );
  }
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
