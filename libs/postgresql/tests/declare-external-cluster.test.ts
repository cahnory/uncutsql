// ADR 0074 Decisions 3.1, 8.1, 8.2: DECLARE EXTERNAL ROLE, DATABASE and TABLESPACE: syntax, replay,
// reserved names, seeded externals, write-back and the language service.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseExternals } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { languageService } from "../src/language-service.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const parseFailure = (sql: string): string => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};
const diagnosticsOf = (
  sql: string,
  externals?: DatabaseExternals,
): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(
    Effect.result(
      Effect.flatMap(schemaDocument.decode(sql), (items) =>
        toDatabaseSchema(items, "after", externals === undefined ? {} : { externals }),
      ),
    ),
  );
  if (Result.isSuccess(result)) {
    return [];
  }
  assert.ok(result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics.map((item) => [item.code, item.message]);
};

test("the declarations parse to typed nodes and format as a fixed point", () => {
  for (const [sql, expected, tag, name] of [
    ["DECLARE EXTERNAL ROLE app", "DECLARE EXTERNAL ROLE app;", "DeclareExternalRole", "app"],
    [
      'declare external role "Mixed Role"',
      'DECLARE EXTERNAL ROLE "Mixed Role";',
      "DeclareExternalRole",
      "Mixed Role",
    ],
    [
      "DECLARE EXTERNAL DATABASE Main",
      "DECLARE EXTERNAL DATABASE main;",
      "DeclareExternalDatabase",
      "main",
    ],
    [
      "declare external  tablespace\nfast",
      "DECLARE EXTERNAL TABLESPACE fast;",
      "DeclareExternalTablespace",
      "fast",
    ],
  ] as const) {
    const once = format(sql);
    assert.equal(once, expected);
    assert.equal(format(once), once);
    assert.deepEqual(parse(sql), [{ _tag: tag, name }]);
  }
});

test("every clause a declaration cannot carry is rejected by name", () => {
  const rejected: readonly [string, string][] = [
    ["DECLARE EXTERNAL ROLE IF NOT EXISTS r", "IF NOT EXISTS"],
    ["DECLARE EXTERNAL ROLE r WITH LOGIN", "WITH"],
    ["DECLARE EXTERNAL ROLE r IN ROLE a", "IN ROLE"],
    ["DECLARE EXTERNAL ROLE r IN GROUP a", "IN GROUP"],
    ["DECLARE EXTERNAL ROLE r LOGIN", "LOGIN"],
    ["DECLARE EXTERNAL ROLE r PASSWORD 'x'", "PASSWORD"],
    ["DECLARE EXTERNAL DATABASE IF NOT EXISTS d", "IF NOT EXISTS"],
    ["DECLARE EXTERNAL DATABASE d WITH OWNER o", "WITH"],
    ["DECLARE EXTERNAL DATABASE d OWNER o", "OWNER"],
    ["DECLARE EXTERNAL DATABASE d TEMPLATE t", "TEMPLATE"],
    ["DECLARE EXTERNAL DATABASE d ENCODING 'UTF8'", "ENCODING"],
    ["DECLARE EXTERNAL TABLESPACE IF NOT EXISTS t", "IF NOT EXISTS"],
    ["DECLARE EXTERNAL TABLESPACE t OWNER o", "OWNER"],
    ["DECLARE EXTERNAL TABLESPACE t LOCATION '/x'", "LOCATION"],
    ["DECLARE EXTERNAL TABLESPACE t WITH (random_page_cost = 1)", "WITH"],
  ];
  for (const [sql, what] of rejected) {
    assert.match(
      parseFailure(sql),
      new RegExp(`${what} in an external declaration is not supported yet`),
      sql,
    );
  }
});

test("declarations enter the model's externals, declared twice is DuplicateExternal", () => {
  const model = modelOf(
    "DECLARE EXTERNAL ROLE b; DECLARE EXTERNAL ROLE a; DECLARE EXTERNAL DATABASE d; DECLARE EXTERNAL TABLESPACE t;",
  );
  assert.deepEqual(model.externals?.roles, [{ name: "b" }, { name: "a" }]);
  assert.deepEqual(model.externals?.databases, [{ name: "d" }]);
  assert.deepEqual(model.externals?.tablespaces, [{ name: "t" }]);
  for (const kind of ["ROLE", "DATABASE", "TABLESPACE"]) {
    assert.deepEqual(
      diagnosticsOf(`DECLARE EXTERNAL ${kind} x; DECLARE EXTERNAL ${kind} x;`).map(
        ([code]) => code,
      ),
      ["DuplicateExternal"],
      kind,
    );
  }
});

test("reserved names are refused with PostgreSQL's messages", () => {
  assert.deepEqual(diagnosticsOf("DECLARE EXTERNAL ROLE public"), [
    ["IncompatibleChange", 'DECLARE EXTERNAL ROLE public: role name "public" is reserved'],
  ]);
  assert.deepEqual(diagnosticsOf("DECLARE EXTERNAL ROLE none"), [
    ["IncompatibleChange", 'DECLARE EXTERNAL ROLE none: role name "none" is reserved'],
  ]);
  assert.deepEqual(diagnosticsOf("DECLARE EXTERNAL ROLE pg_x"), [
    [
      "IncompatibleChange",
      'DECLARE EXTERNAL ROLE pg_x: role name "pg_x" is reserved. Role names starting with "pg_" are reserved.',
    ],
  ]);
  assert.deepEqual(diagnosticsOf("DECLARE EXTERNAL TABLESPACE pg_x"), [
    [
      "IncompatibleChange",
      'DECLARE EXTERNAL TABLESPACE pg_x: unacceptable tablespace name "pg_x". The prefix "pg_" is reserved for system tablespaces.',
    ],
  ]);
  // A database has no reserved form.
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL DATABASE pg_x; DECLARE EXTERNAL DATABASE public;"),
    [],
  );
});

test("seeded externals count and a document declaration of the name replaces them", () => {
  const seed: DatabaseExternals = {
    databases: [{ name: "d" }],
    roles: [{ name: "r" }, { name: "s" }],
    tablespaces: [{ name: "t" }],
  };
  const seeded = Effect.runSync(toDatabaseSchema([], "after", { externals: seed }));
  assert.deepEqual(seeded.externals?.roles, [{ name: "r" }, { name: "s" }]);
  assert.deepEqual(seeded.externals?.databases, [{ name: "d" }]);
  assert.deepEqual(seeded.externals?.tablespaces, [{ name: "t" }]);
  const declared = Effect.runSync(
    Effect.flatMap(
      schemaDocument.decode(
        "DECLARE EXTERNAL ROLE r; DECLARE EXTERNAL DATABASE d; DECLARE EXTERNAL TABLESPACE t;",
      ),
      (items) => toDatabaseSchema(items, "after", { externals: seed }),
    ),
  );
  assert.deepEqual(declared.externals?.roles, [{ name: "s" }, { name: "r" }]);
  assert.deepEqual(declared.externals?.databases, [{ name: "d" }]);
  assert.deepEqual(declared.externals?.tablespaces, [{ name: "t" }]);
  assert.deepEqual(diagnosticsOf("DECLARE EXTERNAL ROLE r", seed), []);
});

test("write-back puts roles, then databases, then tablespaces, by name, after the other externals", () => {
  const model = modelOf(`DECLARE EXTERNAL TABLESPACE tb;
DECLARE EXTERNAL DATABASE db2;
DECLARE EXTERNAL DATABASE db1;
DECLARE EXTERNAL ROLE r2;
DECLARE EXTERNAL ROLE r1;
DECLARE EXTERNAL PUBLICATION p;
DECLARE EXTERNAL SERVER s;`);
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (statements) =>
      schemaDocument.encode(statements),
    ),
  );
  assert.ok(
    written.includes(`DECLARE EXTERNAL SERVER s;
DECLARE EXTERNAL PUBLICATION p;
DECLARE EXTERNAL ROLE r1;
DECLARE EXTERNAL ROLE r2;
DECLARE EXTERNAL DATABASE db1;
DECLARE EXTERNAL DATABASE db2;
DECLARE EXTERNAL TABLESPACE tb;`),
    written,
  );
  assert.deepEqual(
    modelOf(written)
      .externals?.roles?.map((item) => item.name)
      .toSorted(),
    ["r1", "r2"],
  );
  assert.equal(Effect.runSync(canonicalDatabaseSchema(model)).externals, undefined);
});

test("the language service accepts the declarations and outlines nothing for them", () => {
  const source =
    "DECLARE EXTERNAL ROLE r;\nDECLARE EXTERNAL DATABASE d;\nDECLARE EXTERNAL TABLESPACE t;\nCREATE TABLE a (x int);";
  const analysis = languageService.analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.symbols.map((symbol) => symbol.name),
    ["a"],
  );
  const written = `${source}\nCREATE TABLE b (y int REFERENCES `;
  const completion = languageService.complete!(written, written.length);
  assert.ok(completion !== undefined);
  assert.equal(completion.expected, "table");
});
