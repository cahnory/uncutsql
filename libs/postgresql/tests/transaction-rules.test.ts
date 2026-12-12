// Statements that cannot run in the migration's transaction (ADR 0045 Decision 4.3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import type { DiffDiagnostic } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

const replay = (text: string) => Effect.flatMap(dialect.parse(text), dialect.toDatabaseSchema);

const diagnostics = (text: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(replay(text)));
  if (result._tag === "Success") {
    return [];
  }
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  return result.failure.diagnostics;
};

const codes = (text: string) =>
  diagnostics(text).map(({ code, statement }) => `${code}@${statement}`);

const table = "CREATE TABLE public.t (a integer, b text);";
const enumType = "CREATE TYPE public.s AS ENUM ('a');";

test("CONCURRENTLY between BEGIN and COMMIT is diagnosed at its statement", () => {
  const sql = `BEGIN;\n${table}\nCREATE INDEX CONCURRENTLY i ON public.t (a);\nDROP INDEX CONCURRENTLY public.i;\nCOMMIT;`;
  assert.deepEqual(codes(sql), ["ConcurrentlyInTransaction@2", "ConcurrentlyInTransaction@3"]);
  assert.match(diagnostics(sql)[0]!.message, /CONCURRENTLY cannot run inside a transaction/);
});

test("CONCURRENTLY after COMMIT, as generated, is accepted", () => {
  const sql = `BEGIN;\n${table}\nCOMMIT;\nCREATE UNIQUE INDEX CONCURRENTLY i ON public.t (a);`;
  assert.deepEqual(codes(sql), []);
});

test("CONCURRENTLY in a document without an envelope is accepted", () => {
  assert.deepEqual(codes(`${table}\nCREATE INDEX CONCURRENTLY i ON public.t (a);`), []);
});

test("a data statement after COMMIT is diagnosed", () => {
  const sql = `BEGIN;\n${table}\nCOMMIT;\nINSERT INTO public.t (a) SELECT 1;\nLOCK TABLE public.t IN ACCESS EXCLUSIVE MODE;`;
  assert.deepEqual(codes(sql), ["DataStatementAfterCommit@3", "DataStatementAfterCommit@4"]);
});

test("a data statement between BEGIN and COMMIT, or without an envelope, is accepted", () => {
  assert.deepEqual(codes(`${table}\nBEGIN;\nINSERT INTO public.t (a) SELECT 1;\nCOMMIT;`), []);
  assert.deepEqual(codes(`${table}\nINSERT INTO public.t (a) SELECT 1;`), []);
});

test("a label added in the transaction and used by an INSERT names the rebuild and two migrations", () => {
  const sql = `${enumType}\nCREATE TABLE public.t (a public.s);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\nINSERT INTO public.t (a) SELECT 'b';\nCOMMIT;`;
  assert.deepEqual(codes(sql), ["NewEnumValueUsed@4"]);
  const { message } = diagnostics(sql)[0]!;
  assert.match(message, /'b'/);
  assert.match(message, /Rebuild the type/);
  assert.match(message, /two migrations/);
});

test("a cast and a comparison with an added label are diagnosed; an old label is not", () => {
  const head = `${enumType}\nCREATE TABLE public.t (a public.s);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\n`;
  assert.deepEqual(
    codes(
      `${head}INSERT INTO public.t (a) SELECT x.a FROM public.t AS x WHERE x.a = 'b';\nCOMMIT;`,
    ),
    ["NewEnumValueUsed@4"],
  );
  assert.deepEqual(
    codes(`${head}INSERT INTO public.t (a) SELECT CAST('b' AS public.s);\nCOMMIT;`),
    ["NewEnumValueUsed@4"],
  );
  assert.deepEqual(codes(`${head}INSERT INTO public.t (a) SELECT 'a';\nCOMMIT;`), []);
});

test("RETURNING reads an added label of the old and new rows", () => {
  const head = `${enumType}\nCREATE TABLE public.t (a public.s);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\n`;
  for (const written of [
    "DELETE FROM public.t RETURNING old.a = 'b'",
    "UPDATE public.t SET a = 'a' RETURNING WITH (NEW AS n) n.a = 'b'",
    "INSERT INTO public.t DEFAULT VALUES RETURNING a = 'b'",
  ]) {
    assert.deepEqual(codes(`${head}${written};\nCOMMIT;`), ["NewEnumValueUsed@4"], written);
  }
});
