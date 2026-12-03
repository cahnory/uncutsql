// ADR 0028 Decision 6: enum columns in the semantic resolver.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SemanticSchemaResolution, SemanticValueDomain } from "@uncutsql/core";

import { resolveSemanticSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { resolveColumnType } from "../src/semantic/column-type.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const model = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));
const resolveModel = (value: DatabaseSchema): SemanticSchemaResolution =>
  Effect.runSync(resolveSemanticSchema(value));
const columnsOf = (resolution: SemanticSchemaResolution) => {
  const [relation] = resolution.schema.relations;
  assert.ok(relation && "columns" in relation);
  return relation.columns;
};

const known = <T>(value: T) => ({ status: "known", value }) as const;
const enforced = (domain: SemanticValueDomain) => ({
  declared: known(domain),
  enforcement: known("enforced"),
  possibleValues: known([domain]),
});
const text = (...values: readonly string[]): SemanticValueDomain => ({ kind: "text", values });

const sql = `DECLARE EXTERNAL TYPE auth.level AS ENUM ('low', 'high');
  CREATE TYPE plan AS ENUM ('pro', 'team');
  ALTER TYPE plan ADD VALUE 'free' BEFORE 'pro';
  CREATE SCHEMA app;
  CREATE TYPE app.plan AS ENUM ();
  CREATE TABLE t (a plan, b auth.level, c app.plan, d plan[], e auth.level[][])`;

test("managed and external enums are text with their labels in sort order", () => {
  const value = model(sql);
  for (const input of [value, JSON.parse(JSON.stringify(value)) as DatabaseSchema]) {
    const resolution = resolveModel(input);
    const types = columnsOf(resolution).map((column) => column.type);
    assert.deepEqual(types.slice(0, 3), [
      enforced(text("free", "pro", "team")),
      enforced(text("low", "high")),
      enforced(text()),
    ]);
    assert.deepEqual(types.slice(3), [enforced({ kind: "opaque" }), enforced({ kind: "opaque" })]);
    assert.deepEqual(
      resolution.diagnostics.map(({ code, message }) => [code, message.split(" has ")[0]]),
      [
        ["postgresql.type.opaque", "Column type public.plan[]"],
        ["postgresql.type.opaque", "Column type auth.level[][]"],
      ],
    );
  }
});

test("an enum that the model does not hold is opaque", () => {
  const reference = { kind: "enum", name: "s", schema: "public" };
  const identity = { name: "s", schema: "public" };
  for (const enums of [[], [{ identity, name: "s", values: null as never }]]) {
    const resolution = resolveColumnType(reference, enums);
    assert.deepEqual(resolution.type, enforced({ kind: "opaque" }));
    assert.equal(resolution.diagnostics[0]?.code, "postgresql.type.opaque");
  }
  assert.deepEqual(
    resolveColumnType(reference, [{ identity, name: "s", values: ["a", "b", "a"] }]).type,
    enforced(text("a", "b")),
  );
});

test("a string literal or a cast to the column's enum is a usable default", () => {
  const value = model(`CREATE TYPE plan AS ENUM ('free');
    DECLARE EXTERNAL TYPE s.boolean AS ENUM ('true');
    CREATE TABLE t (
      a plan NOT NULL DEFAULT 'free',
      b plan NOT NULL DEFAULT 'free'::plan,
      c plan NOT NULL DEFAULT CAST('free' AS public.plan),
      d s.boolean NOT NULL DEFAULT 'true'::s.boolean,
      e s.boolean NOT NULL DEFAULT true,
      f s.boolean NOT NULL DEFAULT true::s.boolean,
      g plan NOT NULL DEFAULT lower('FREE')::plan
    )`);
  for (const input of [value, JSON.parse(JSON.stringify(value)) as DatabaseSchema]) {
    assert.deepEqual(
      columnsOf(resolveModel(input)).map((column) => column.insert.omission.status),
      ["known", "known", "known", "known", "conditional", "conditional", "conditional"],
    );
  }
});
