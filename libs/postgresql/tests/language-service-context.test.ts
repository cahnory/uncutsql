// A down analyzed after the documents that precede it (ADR 0046 Decision 6).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { completionCandidates } from "@uncutsql/core";
import type { SchemaContext } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";

const context: SchemaContext = {
  documents: [
    "CREATE TABLE accounts (id integer PRIMARY KEY, legacy text);",
    "ALTER TABLE accounts DROP COLUMN legacy; ALTER TABLE accounts ADD COLUMN email text;\nALTER TABLE accounts RENAME TO users",
  ],
};

const diagnostics = (source: string, given = context) =>
  languageService
    .analyze(source, given)
    .diagnostics.map(({ end, start }) => source.slice(start, end));

const texts = (marked: string) => {
  const offset = marked.indexOf("▮");
  const completion = languageService.complete!(marked.replace("▮", ""), offset, context);
  return (
    completion &&
    completionCandidates(completion, [{ declarations: completion.declarations! }])
      .map(({ text }) => text)
      .toSorted()
  );
};

test("a down is checked against the schema after the preceding documents", () => {
  assert.deepEqual(diagnostics("ALTER TABLE users DROP COLUMN email;"), []);
  assert.deepEqual(
    diagnostics("ALTER TABLE users ADD COLUMN age integer;\nALTER TABLE users DROP COLUMN legacy;"),
    ["ALTER TABLE users DROP COLUMN legacy;"],
  );
  assert.deepEqual(diagnostics("DROP TABLE accounts;"), ["DROP TABLE accounts;"]);
  assert.equal(diagnostics("DROP TABLE").length, 1);
});

test("externals of the context seed the replay of a down", async () => {
  const { externals } = await Effect.runPromise(
    Effect.flatMap(
      dialect.parse("DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY);"),
      (statements) => dialect.toDatabaseSchema(statements),
    ),
  );
  const source = "CREATE TABLE logins (who integer REFERENCES auth.users (id));";
  assert.deepEqual(diagnostics(source, { ...context, externals }), []);
  assert.equal(diagnostics(source).length > 0, true);
});

test("completion in a down offers what the preceding documents leave", () => {
  for (const source of ["CREATE INDEX i ON users (▮", "ALTER TABLE users ALTER COLUMN ▮"]) {
    assert.deepEqual(texts(source), ["email", "id"], source);
  }
  assert.deepEqual(texts("CREATE INDEX i ON ▮"), ["users"]);
});
