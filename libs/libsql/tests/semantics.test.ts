// libSQL's semantic resolver (ADR 0017 Decision 4): vector columns declare the binary domain.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { SemanticColumn } from "@uncutsql/core";
import { dialect as sqlite } from "@uncutsql/sqlite";

import { dialect, resolveSemanticSchema } from "../src/index.ts";

const source = `CREATE TABLE v (
  id INTEGER PRIMARY KEY,
  e FLOAT32(3),
  b F32_BLOB(3),
  s float1bit ( 8 ),
  r FLOAT32,
  n REAL,
  t TEXT
);
CREATE VIEW w AS SELECT * FROM v;`;

const model = Effect.runSync(
  Effect.flatMap(dialect.parse(source), (ast) => dialect.toDatabaseSchema(ast)),
);

const columns = (resolution: Effect.Success<ReturnType<typeof resolveSemanticSchema>>) => {
  const relation = resolution.schema.relations.find((item) => item.kind === "table");
  assert.ok(relation && relation.status === "resolved");
  return new Map<string, SemanticColumn>(relation.columns.map((column) => [column.name, column]));
};

test("vector columns declare binary, and keep SQLite's possible values and enforcement", () => {
  const libsql = Effect.runSync(resolveSemanticSchema(model));
  const base = Effect.runSync(sqlite.resolveSemanticSchema(model));
  const resolved = columns(libsql);
  const original = columns(base);
  for (const name of ["e", "b", "s"]) {
    const column = resolved.get(name)!;
    assert.deepEqual(column.type.declared, { status: "known", value: { kind: "binary" } }, name);
    assert.deepEqual(column.type.possibleValues, original.get(name)!.type.possibleValues, name);
    assert.deepEqual(column.type.enforcement, original.get(name)!.type.enforcement, name);
    assert.deepEqual({ ...column, type: undefined }, { ...original.get(name)!, type: undefined });
  }
  // FLOAT32(3) has REAL affinity in SQLite: the change is libSQL's.
  assert.notDeepEqual(original.get("e")!.type.declared, resolved.get("e")!.type.declared);
  for (const name of ["id", "r", "n", "t"]) {
    assert.deepEqual(resolved.get(name), original.get(name), name);
  }
  assert.deepEqual(libsql.diagnostics, base.diagnostics);
  assert.deepEqual(
    libsql.schema.relations.find((item) => item.kind === "view"),
    base.schema.relations.find((item) => item.kind === "view"),
  );
});

test("the dialect record resolves with libSQL's resolver", () => {
  assert.equal(dialect.resolveSemanticSchema, resolveSemanticSchema);
});

test("virtual tables have SQLite's facts", () => {
  const virtual = Effect.runSync(
    Effect.flatMap(dialect.parse("CREATE VIRTUAL TABLE v USING fts5(a);"), (ast) =>
      dialect.toDatabaseSchema(ast),
    ),
  );
  const resolved = Effect.runSync(resolveSemanticSchema(virtual)).schema.relations;
  assert.equal(resolved[0]?.kind, "virtualTable");
  assert.deepEqual(
    resolved,
    Effect.runSync(sqlite.resolveSemanticSchema(virtual)).schema.relations,
  );
});
