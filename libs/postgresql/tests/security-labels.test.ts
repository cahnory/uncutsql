// ADR 0073 Decision 13: SECURITY LABEL parsed, replayed into `securityLabels` and written back.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));

const diagnosticsOf = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items))),
  );
  assert.ok(Result.isFailure(result), sql);
  assert.ok(result.failure._tag === "SchemaDiffError", result.failure.message);
  return result.failure.diagnostics;
};

const fixedPoint = (sql: string, expected = sql): void => {
  const once = format(sql);
  assert.equal(once, `${expected};`, sql);
  assert.equal(format(once), once);
  assert.deepEqual(parse(once), parse(sql));
};

const written = (model: DatabaseSchema) =>
  Effect.runSync(schemaDocument.encode(Effect.runSync(fromDatabaseSchema(model))));

const roundTrips = (model: DatabaseSchema) => {
  assert.deepEqual(
    Effect.runSync(
      Effect.flatMap(schemaDocument.decode(written(model)), (items) => toDatabaseSchema(items)),
    ),
    model,
  );
};

test("every kind parses to a typed target and encodes canonically", () => {
  const forms: readonly (readonly [string, string?])[] = [
    ["TABLE app.t"],
    ["COLUMN app.t.a"],
    ["AGGREGATE ag(INTEGER)"],
    ["AGGREGATE agstar(*)"],
    ["DATABASE db"],
    ["DOMAIN d"],
    ["EVENT TRIGGER ev"],
    ["FOREIGN TABLE ft"],
    ["FUNCTION f(INTEGER)"],
    ["LARGE OBJECT 42"],
    ["MATERIALIZED VIEW m"],
    ["LANGUAGE plpgsql"],
    ["PROCEDURAL LANGUAGE plpgsql", "LANGUAGE plpgsql"],
    ["PROCEDURE p(INTEGER)"],
    ["PUBLICATION pub"],
    ["ROLE r"],
    ["ROUTINE rt(INTEGER)"],
    ["SCHEMA app"],
    ["SEQUENCE s"],
    ["SUBSCRIPTION sub"],
    ["TABLESPACE ts"],
    ["TYPE app.ty"],
    ["VIEW v"],
  ];
  for (const [target, canonical = target] of forms) {
    fixedPoint(`SECURITY LABEL ON ${target} IS 'x'`, `SECURITY LABEL ON ${canonical} IS 'x'`);
    fixedPoint(`SECURITY LABEL ON ${target} IS NULL`, `SECURITY LABEL ON ${canonical} IS NULL`);
    assert.equal(parse(`SECURITY LABEL ON ${target} IS 'x'`)[0]?._tag, "SecurityLabel");
  }
});

test("the provider is a word or a string, written as a string", () => {
  fixedPoint(
    "SECURITY LABEL FOR sepgsql ON TABLE t IS 'x'",
    "SECURITY LABEL FOR 'sepgsql' ON TABLE t IS 'x'",
  );
  fixedPoint("SECURITY LABEL FOR 'My Provider' ON TABLE t IS 'x'");
  fixedPoint(
    'SECURITY LABEL FOR "Quoted" ON TABLE t IS NULL',
    "SECURITY LABEL FOR 'Quoted' ON TABLE t IS NULL",
  );
  fixedPoint(
    "SECURITY LABEL FOR left ON TABLE t IS 'x'",
    "SECURITY LABEL FOR 'left' ON TABLE t IS 'x'",
  );
  const [statement] = parse("SECURITY LABEL FOR dummy ON TABLE t IS 'x'");
  assert.deepEqual(statement, {
    _tag: "SecurityLabel",
    label: "x",
    provider: "dummy",
    target: { kind: "TABLE", name: "t" },
  });
  assert.equal("provider" in parse("SECURITY LABEL ON TABLE t IS 'x'")[0]!, false);
});

test("an empty label is a label, only NULL removes", () => {
  const [statement] = parse("SECURITY LABEL ON TABLE t IS ''");
  assert.equal((statement as { label?: string }).label, "");
  fixedPoint("SECURITY LABEL ON TABLE t IS ''");
});

test("kinds that PostgreSQL does not label are rejected", () => {
  for (const sql of [
    "SECURITY LABEL ON CAST (int AS text) IS 'x'",
    "SECURITY LABEL ON INDEX i IS 'x'",
    "SECURITY LABEL ON EXTENSION e IS 'x'",
    "SECURITY LABEL ON TABLE t",
  ]) {
    const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
    assert.ok(Result.isFailure(result) && result.failure instanceof ParseError, sql);
  }
});

const setup = `
CREATE SCHEMA app;
CREATE TABLE app.t (a int, b int);
CREATE VIEW app.v AS SELECT a, b FROM app.t;
CREATE MATERIALIZED VIEW app.m AS SELECT a FROM app.t;
CREATE SEQUENCE app.s;
CREATE TYPE app.mood AS ENUM ('a');
CREATE TYPE app.pair AS (x int, y int);
CREATE DOMAIN app.d AS int;
CREATE FUNCTION app.f(a int) RETURNS int LANGUAGE sql AS 'SELECT 1';
CREATE PROCEDURE app.p(a int) LANGUAGE sql AS 'SELECT 1';
CREATE AGGREGATE app.ag(int) (SFUNC = int4pl, STYPE = int);
CREATE FUNCTION app.evf() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE EVENT TRIGGER ev ON ddl_command_end EXECUTE FUNCTION app.evf();
CREATE PUBLICATION pub;
`;

const labelsOf = (model: DatabaseSchema) =>
  (model.securityLabels ?? []).map(
    (item) => `${item.target.kind}:${item.provider ?? ""}:${item.label}`,
  );

test("a label is recorded per target and provider and folds to its core target", () => {
  const model = modelOf(`${setup}
SECURITY LABEL ON SCHEMA app IS 'schema';
SECURITY LABEL ON TABLE app.t IS 'table';
SECURITY LABEL FOR p1 ON TABLE app.t IS 'table p1';
SECURITY LABEL ON COLUMN app.t.a IS 'column';
SECURITY LABEL ON COLUMN app.v.b IS 'view column';
SECURITY LABEL ON VIEW app.v IS 'view';
SECURITY LABEL ON MATERIALIZED VIEW app.m IS 'mv';
SECURITY LABEL ON SEQUENCE app.s IS 'sequence';
SECURITY LABEL ON TYPE app.mood IS 'enum';
SECURITY LABEL ON TYPE app.pair IS 'composite';
SECURITY LABEL ON DOMAIN app.d IS 'domain';
SECURITY LABEL ON FUNCTION app.f(int) IS 'function';
SECURITY LABEL ON PROCEDURE app.p(int) IS 'procedure';
SECURITY LABEL ON AGGREGATE app.ag(int) IS 'aggregate';
SECURITY LABEL ON EVENT TRIGGER ev IS 'event trigger';
SECURITY LABEL ON PUBLICATION pub IS 'publication';
`);
  const kinds = Object.fromEntries(
    (model.securityLabels ?? []).map((item) => [item.label, item.target.kind]),
  );
  assert.deepEqual(kinds, {
    aggregate: "function",
    column: "column",
    composite: "type",
    domain: "domain",
    enum: "enum",
    "event trigger": "eventTrigger",
    function: "function",
    mv: "view",
    procedure: "function",
    publication: "publication",
    schema: "namespace",
    sequence: "sequence",
    table: "table",
    "table p1": "table",
    view: "view",
    "view column": "viewColumn",
  });
  assert.equal(model.securityLabels!.find((item) => item.label === "table p1")?.provider, "p1");
  assert.equal("provider" in model.securityLabels!.find((item) => item.label === "table")!, false);
  roundTrips(model);
});

test("a domain is labelled ON TYPE too", () => {
  const model = modelOf(`${setup}SECURITY LABEL ON TYPE app.d IS 'domain';`);
  assert.deepEqual(labelsOf(model), ["domain::domain"]);
});

test("a later label replaces the earlier one and IS NULL removes it", () => {
  const replaced = modelOf(`${setup}
SECURITY LABEL ON TABLE app.t IS 'one';
SECURITY LABEL ON TABLE app.t IS 'two';
SECURITY LABEL FOR p ON TABLE app.t IS 'other';`);
  assert.deepEqual(labelsOf(replaced), ["table:p:other", "table::two"]);
  const removed = modelOf(`${setup}
SECURITY LABEL ON TABLE app.t IS 'one';
SECURITY LABEL FOR p ON TABLE app.t IS 'other';
SECURITY LABEL ON TABLE app.t IS NULL;`);
  assert.deepEqual(labelsOf(removed), ["table:p:other"]);
  const none = modelOf(`${setup}
SECURITY LABEL ON TABLE app.t IS 'one';
SECURITY LABEL ON TABLE app.t IS NULL;`);
  assert.equal("securityLabels" in none, false);
  assert.equal("securityLabels" in modelOf(setup), false);
});

test("a target that is not found is refused with the comment codes", () => {
  const code = (sql: string) => {
    const [first] = diagnosticsOf(`${setup}${sql}`);
    return [first!.code, first!.message] as const;
  };
  const [missing, message] = code("SECURITY LABEL ON TABLE app.nope IS 'x';");
  assert.equal(missing, "UndeclaredTable");
  assert.ok(message.startsWith("SECURITY LABEL ON TABLE app.nope:"), message);
  assert.equal(code("SECURITY LABEL ON COLUMN app.t.z IS 'x';")[0], "UndeclaredColumn");
  assert.equal(code("SECURITY LABEL ON FUNCTION app.nope(int) IS 'x';")[0], "UndeclaredFunction");
  assert.equal(code("SECURITY LABEL ON SCHEMA nope IS 'x';")[0], "UndeclaredNamespace");
  assert.equal(code("SECURITY LABEL ON PUBLICATION nope IS 'x';")[0], "UndeclaredPublication");
  assert.equal(code("SECURITY LABEL ON DOMAIN app.mood IS 'x';")[0], "WrongObjectKind");
  assert.equal(code("SECURITY LABEL ON TYPE int4 IS 'x';")[0], "InvalidCommentTarget");
  assert.ok(code("SECURITY LABEL ON TYPE int4 IS 'x';")[1].startsWith("SECURITY LABEL ON TYPE"));
});

test("labels on databases, tablespaces and large objects are not modelled yet", () => {
  for (const target of ["DATABASE db", "TABLESPACE ts", "LARGE OBJECT 42"]) {
    const [first] = diagnosticsOf(`SECURITY LABEL ON ${target} IS 'x';`);
    assert.equal(first!.code, "NotModelledYet", target);
    assert.ok(first!.message.startsWith(`SECURITY LABEL ON ${target}:`), first!.message);
  }
});

test("an object that a declared extension provides takes a label", () => {
  const model = modelOf(`
CREATE EXTENSION citext;
SECURITY LABEL ON LANGUAGE plpgsql IS 'language';
SECURITY LABEL ON PROCEDURAL LANGUAGE plpgsql IS 'again';
SECURITY LABEL ON TYPE citext IS 'type';
SECURITY LABEL ON FUNCTION citext_eq(citext, citext) IS 'function';`);
  assert.deepEqual(labelsOf(model).toSorted(), [
    "function::function",
    "language::again",
    "type::type",
  ]);
  roundTrips(model);
  assert.match(written(model), /SECURITY LABEL ON TYPE public\.citext/);
  // Without the extension the object is not there.
  assert.equal(diagnosticsOf("SECURITY LABEL ON TYPE citext IS 'x';")[0]!.code, "UndeclaredType");
});

test("a label goes with DROP EXTENSION", () => {
  const model = modelOf(`
CREATE EXTENSION citext;
SECURITY LABEL ON TYPE citext IS 'type';
SECURITY LABEL ON LANGUAGE plpgsql IS 'language';
DROP EXTENSION citext;`);
  assert.deepEqual(labelsOf(model), ["language::language"]);
  const again = modelOf(`
CREATE EXTENSION citext;
SECURITY LABEL ON TYPE citext IS 'type';
DROP EXTENSION citext;
CREATE EXTENSION citext;`);
  assert.equal("securityLabels" in again, false);
});

test("a label follows renames and moves", () => {
  const model = modelOf(`${setup}
CREATE SCHEMA other;
SECURITY LABEL ON TABLE app.t IS 'table';
SECURITY LABEL ON COLUMN app.t.a IS 'column';
SECURITY LABEL ON FUNCTION app.f(int) IS 'function';
SECURITY LABEL ON TYPE app.mood IS 'enum';
SECURITY LABEL ON DOMAIN app.d IS 'domain';
SECURITY LABEL ON EVENT TRIGGER ev IS 'event trigger';
SECURITY LABEL ON PUBLICATION pub IS 'publication';
ALTER TABLE app.t RENAME TO t2;
ALTER TABLE app.t2 RENAME COLUMN a TO a2;
ALTER FUNCTION app.f(int) RENAME TO f2;
ALTER TYPE app.mood SET SCHEMA other;
ALTER DOMAIN app.d RENAME TO d2;
ALTER EVENT TRIGGER ev RENAME TO ev2;
ALTER PUBLICATION pub RENAME TO pub2;
ALTER SCHEMA app RENAME TO app2;`);
  const text = written(model);
  assert.equal(model.securityLabels!.length, 7);
  assert.match(text, /SECURITY LABEL ON TABLE app2\.t2 IS 'table'/);
  assert.match(text, /SECURITY LABEL ON COLUMN app2\.t2\.a2 IS 'column'/);
  assert.match(text, /SECURITY LABEL ON FUNCTION app2\.f2\(INTEGER\) IS 'function'/);
  assert.match(text, /SECURITY LABEL ON TYPE other\.mood IS 'enum'/);
  assert.match(text, /SECURITY LABEL ON DOMAIN app2\.d2 IS 'domain'/);
  assert.match(text, /SECURITY LABEL ON EVENT TRIGGER ev2 IS 'event trigger'/);
  assert.match(text, /SECURITY LABEL ON PUBLICATION pub2 IS 'publication'/);
  roundTrips(model);
});

test("a label goes with its object", () => {
  const model = modelOf(`${setup}
SECURITY LABEL ON TABLE app.t IS 'table';
SECURITY LABEL ON COLUMN app.t.b IS 'column';
SECURITY LABEL ON TYPE app.mood IS 'enum';
SECURITY LABEL ON DOMAIN app.d IS 'domain';
SECURITY LABEL ON FUNCTION app.f(int) IS 'function';
SECURITY LABEL ON EVENT TRIGGER ev IS 'event trigger';
SECURITY LABEL ON PUBLICATION pub IS 'publication';
SECURITY LABEL ON SEQUENCE app.s IS 'sequence';
SECURITY LABEL ON VIEW app.v IS 'view';
DROP VIEW app.v;
ALTER TABLE app.t DROP COLUMN b;
DROP TYPE app.mood;
DROP DOMAIN app.d;
DROP FUNCTION app.f(int);
DROP EVENT TRIGGER ev;
DROP PUBLICATION pub;
DROP SEQUENCE app.s;`);
  assert.deepEqual(labelsOf(model), ["table::table"]);
  // A new object of the same name has no label.
  const recreated = modelOf(`${setup}
SECURITY LABEL ON DOMAIN app.d IS 'domain';
SECURITY LABEL ON PUBLICATION pub IS 'publication';
DROP DOMAIN app.d;
DROP PUBLICATION pub;
CREATE DOMAIN app.d AS int;
CREATE PUBLICATION pub;`);
  assert.equal("securityLabels" in recreated, false);
  const cascaded = modelOf(`${setup}
SECURITY LABEL ON TABLE app.t IS 'table';
SECURITY LABEL ON DOMAIN app.d IS 'domain';
DROP SCHEMA app CASCADE;`);
  assert.equal("securityLabels" in cascaded, false);
  assert.equal(
    "securityLabels" in
      modelOf(`${setup}SECURITY LABEL ON TABLE app.t IS 'x'; DROP TABLE app.t CASCADE;`),
    false,
  );
});

test("a label on a provided object follows ALTER EXTENSION SET SCHEMA", () => {
  const model = modelOf(`
CREATE SCHEMA other;
CREATE EXTENSION citext;
SECURITY LABEL ON TYPE citext IS 'type';
SECURITY LABEL ON FUNCTION citext_eq(citext, citext) IS 'function';
ALTER EXTENSION citext SET SCHEMA other;`);
  const text = written(model);
  assert.match(text, /SECURITY LABEL ON TYPE other\.citext IS 'type'/);
  assert.match(text, /SECURITY LABEL ON ROUTINE other\.citext_eq\(/);
  roundTrips(model);
});
