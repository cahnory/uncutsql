// Statements that cannot run in the migration's transaction (ADR 0045 Decision 4.3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, toDatabaseSchema } from "../src/index.ts";

const codes = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(dialect.parse(sql)))),
  );
  return result._tag === "Success"
    ? []
    : (result.failure as SchemaDiffError).diagnostics.map(
        ({ code, statement }) => `${code}@${statement}`,
      );
};

const table = "CREATE TABLE t (a, b);";

test("PRAGMA foreign_keys inside the envelope is diagnosed at its statement", () => {
  assert.deepEqual(codes(`BEGIN;\n${table}\nPRAGMA foreign_keys = ON;\nCOMMIT;`), [
    "PragmaInTransaction@2",
  ]);
});

test("PRAGMA foreign_keys around the envelope, as generated, is accepted", () => {
  assert.deepEqual(
    codes(`PRAGMA foreign_keys = OFF;\nBEGIN;\n${table}\nCOMMIT;\nPRAGMA foreign_keys = ON;`),
    [],
  );
});

test("a data statement outside the envelope is diagnosed", () => {
  assert.deepEqual(
    codes(`${table}\nINSERT INTO t (a) SELECT 1;\nBEGIN;\nCOMMIT;\nUPDATE t SET a = 2;`),
    ["DataStatementOutsideTransaction@1", "DataStatementOutsideTransaction@4"],
  );
  assert.match(
    Effect.runSync(
      Effect.flip(
        toDatabaseSchema(Effect.runSync(dialect.parse(`${table}\nBEGIN;\nCOMMIT;\nSELECT 1;`))),
      ),
    ).message,
    /outside the migration's transaction/,
  );
});

test("a data statement inside the envelope is accepted", () => {
  assert.deepEqual(codes(`${table}\nBEGIN;\nINSERT INTO t (a) SELECT 1;\nCOMMIT;`), []);
});

test("a script without an envelope is unaffected", () => {
  assert.deepEqual(
    codes(`PRAGMA foreign_keys = ON;\n${table}\nINSERT INTO t (a) SELECT 1;\nSELECT * FROM t;`),
    [],
  );
});
