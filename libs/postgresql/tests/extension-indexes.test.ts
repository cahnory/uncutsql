// ADR 0026 Decision 3, index access methods and operator classes: the syntax, the declarations an
// index needs, extension default classes and the written form. Native checks of the
// `valid-external/extension-indexes*.sql` fixtures and of the default classes are in
// native.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic, SchemaValue } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  extensionCatalog,
  fromDatabaseSchema,
  operatorClasses,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

const format = (sql: string): string => Effect.runSync(schemaDocument.encode(parse(sql)));

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics;
};

const problems = (sql: string) => diagnosticsOf(sql).map(({ code, message }) => [code, message]);

const written = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (statements) =>
      schemaDocument.encode(statements),
    ),
  );

const indexes = (model: DatabaseSchema) => model.tables[0]!.indexes!;

const classes = (model: DatabaseSchema): readonly SchemaValue[] =>
  indexes(model).flatMap((index) =>
    index.terms.map((term) => {
      const { expression: _expression, ...rest } = term as { readonly [key: string]: SchemaValue };
      return rest;
    }),
  );

const table =
  "CREATE TABLE t (id integer, title text, name character varying(9), v vector(3), a integer[]);";
const vector = `CREATE EXTENSION vector; ${table}`;
const posts = "CREATE TABLE t (id integer, title text, name character varying(9));";

test("built-in and extension class names never share an access method", () => {
  for (const { method, name } of extensionCatalog.flatMap((entry) => entry.operatorClasses)) {
    assert.ok(
      !Object.hasOwn((operatorClasses as Record<string, object>)[method] ?? {}, name),
      name,
    );
  }
});

test("a trigram class is accepted unqualified or qualified by public, as one model", () => {
  const base = `CREATE EXTENSION pg_trgm; ${posts}`;
  const unqualified = modelOf(`${base} CREATE INDEX i ON t USING gin (title gin_trgm_ops)`);
  const qualified = modelOf(`${base} CREATE INDEX i ON t USING gin (title public.gin_trgm_ops)`);
  assert.deepEqual(qualified, unqualified);
  assert.deepEqual(classes(unqualified), [{ opclass: "gin_trgm_ops" }]);
  assert.deepEqual(indexes(unqualified)[0]!.options, { "postgresql:method": "gin" });
  assert.match(written(qualified), /USING gin \(title gin_trgm_ops\)/);
});

test("a class of an extension outside public keeps its qualifier", () => {
  const model = modelOf(
    `DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA extensions; ${posts}
    CREATE INDEX i ON t USING gin (title extensions.gin_trgm_ops)`,
  );
  assert.deepEqual(classes(model), [{ opclass: "gin_trgm_ops", opclassSchema: "extensions" }]);
  assert.match(written(model), /USING gin \(title extensions\.gin_trgm_ops\)/);
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.deepEqual(indexes(canonical)[0]!.terms, [
    { column: "title", opclass: "gin_trgm_ops", opclassSchema: "extensions" },
  ]);
});

test("hnsw and ivfflat need vector; its default class is not stored", () => {
  const model = modelOf(
    `${vector} CREATE INDEX h ON t USING hnsw (v public.vector_cosine_ops);
    CREATE INDEX f ON t USING ivfflat (v vector_l2_ops)`,
  );
  assert.deepEqual(classes(model), [{ opclass: "vector_cosine_ops" }, {}]);
  assert.deepEqual(indexes(model)[0]!.options, { "postgresql:method": "hnsw" });
  assert.match(written(model), /USING hnsw \(v vector_cosine_ops\)/);
  assert.deepEqual(problems("CREATE TABLE t (id integer); CREATE INDEX i ON t USING hnsw (id)"), [
    [
      "UndeclaredIndexMethod",
      "USING hnsw requires extension vector; declare it with CREATE EXTENSION vector",
    ],
  ]);
  assert.deepEqual(
    problems(
      "CREATE TABLE t (id integer); CREATE INDEX i ON t USING ivfflat (id); CREATE EXTENSION vector",
    ),
    [
      [
        "UndeclaredIndexMethod",
        "USING ivfflat requires extension vector, which is declared later; declare an extension before the statements that use its index methods",
      ],
    ],
  );
});

test("the default classes of declared extensions are accepted and not stored", () => {
  const model = modelOf(`CREATE EXTENSION btree_gist; CREATE EXTENSION btree_gin; ${posts}
    CREATE INDEX a ON t USING gist (id, name);
    CREATE INDEX b ON t USING gist (id gist_int4_ops, name gist_text_ops);
    CREATE INDEX c ON t USING gin (id int4_ops, name varchar_ops);
    CREATE INDEX d ON t USING gist ((lower(title)) gist_text_ops);
    CREATE INDEX e ON t USING gin ((lower(title)) text_ops, name text_ops)`);
  assert.deepEqual(classes(model), [
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    // Ambiguous on an expression, and not the default of a character varying column.
    { opclass: "text_ops" },
    { opclass: "text_ops" },
  ]);
});

test("a default class needs the extension that provides it", () => {
  assert.deepEqual(problems(`${posts} CREATE INDEX i ON t USING gist (id)`), [
    [
      "UndeclaredOperatorClass",
      "Column id of type integer has no built-in default operator class for access method gist; extension btree_gist provides gist_int4_ops; declare it with CREATE EXTENSION btree_gist",
    ],
  ]);
  assert.match(
    problems(`${posts} CREATE INDEX i ON t USING gin (name); CREATE EXTENSION btree_gin`)[0]![1]!,
    /provides varchar_ops, which is declared later/,
  );
  // Built-in defaults need nothing, and a type without any default is left to the server.
  modelOf(`CREATE TABLE t (a integer[], j jsonb); CREATE INDEX i ON t USING gin (a, j);
    CREATE INDEX k ON t USING gist (j)`);
});

test("an operator class follows the declaration, qualifier and method rules", () => {
  const index = (clause: string) => `${posts} CREATE INDEX i ON t USING ${clause}`;
  const cases: readonly (readonly [string, string])[] = [
    [
      index("gin (title gin_trgm_ops)"),
      "Operator class gin_trgm_ops is provided by extension pg_trgm, which no CREATE EXTENSION or DECLARE EXTERNAL EXTENSION declares",
    ],
    [
      `${index("gin (title gin_trgm_ops)")}; CREATE EXTENSION pg_trgm`,
      "Operator class gin_trgm_ops is provided by extension pg_trgm, which is declared later; declare an extension before the statements that use its operator classes",
    ],
    [
      `CREATE EXTENSION pg_trgm; ${index("gin (title extensions.gin_trgm_ops)")}`,
      "Operator class extensions.gin_trgm_ops: extension pg_trgm is in schema public; write gin_trgm_ops",
    ],
    [
      `DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA extensions; ${index("gin (title gin_trgm_ops)")}`,
      "Operator class gin_trgm_ops: extension pg_trgm is in schema extensions; write extensions.gin_trgm_ops",
    ],
    [
      `CREATE EXTENSION pg_trgm; ${index("gist (title gin_trgm_ops)")}`,
      "Operator class gin_trgm_ops is for access method gin, not gist",
    ],
    [
      index("btree (title public.text_ops)"),
      "Operator class public.text_ops is for access method gin, not btree",
    ],
  ];
  for (const [sql, message] of cases) {
    assert.deepEqual(problems(sql), [["UndeclaredOperatorClass", message]], sql);
  }
});

test("unknown names parse and replay refuses them", () => {
  const result = Effect.runSync(
    Effect.result(
      schemaDocument.decode("CREATE INDEX i ON t USING gin (title public.gin_other_ops)"),
    ),
  );
  assert.ok(Result.isSuccess(result));
  assert.deepEqual(
    problems(`${posts} CREATE INDEX i ON t USING gin (title public.gin_other_ops)`),
    [
      [
        "UndeclaredOperatorClass",
        'operator class "public.gin_other_ops" does not exist for access method "gin"',
      ],
    ],
  );
  assert.deepEqual(problems(`${posts} CREATE INDEX i ON t (title nope)`), [
    ["UndeclaredOperatorClass", 'operator class "nope" does not exist for access method "btree"'],
  ]);
  // A method no statement declares parses and is refused by replay (ADR 0073 Decision 6.3).
  assert.deepEqual(problems(`${posts} CREATE INDEX i ON t USING rum (title)`), [
    ["UndeclaredIndexMethod", 'CREATE INDEX public.i: access method "rum" does not exist'],
  ]);
});

test("a model with an unknown method or class qualifier is not written", () => {
  const model = modelOf(`CREATE EXTENSION pg_trgm; ${posts}
    CREATE INDEX i ON t USING gin (title gin_trgm_ops)`);
  const changed = (change: object): DatabaseSchema => ({
    ...model,
    tables: model.tables.map((item) => ({
      ...item,
      indexes: item.indexes!.map((index) => ({ ...index, ...change })),
    })),
  });
  const column = { _tag: "ColumnReference", column: "title" };
  for (const change of [
    { options: { "postgresql:method": "rum" } },
    { terms: [{ expression: column, opclass: "gin_trgm_ops", opclassSchema: "public" }] },
    { terms: [{ expression: column, opclassSchema: "extensions" }] },
  ]) {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema(changed(change))));
    assert.ok(Result.isFailure(result), JSON.stringify(change));
  }
});

test("formatting the index fixtures is a fixed point and keeps the model", () => {
  for (const name of ["extension-indexes.sql", "extension-indexes-external.sql"]) {
    const text = readFileSync(
      new URL(`./fixtures/schema/valid-external/${name}`, import.meta.url),
      "utf8",
    );
    const formatted = format(text);
    assert.equal(format(formatted), formatted, name);
    const model = modelOf(text);
    assert.deepEqual(modelOf(formatted), model, name);
    const rewritten = written(model);
    assert.equal(format(rewritten), rewritten, name);
    assert.deepEqual(modelOf(rewritten), model, name);
  }
});
