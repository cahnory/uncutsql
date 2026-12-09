// A down analyzed after the documents that precede it (ADR 0046 Decision 6).
import assert from "node:assert/strict";
import { test } from "node:test";

import { completionCandidates } from "@uncutsql/core";
import type { SchemaContext } from "@uncutsql/core";

import { languageService } from "../src/language-service.ts";

const context: SchemaContext = {
  documents: [
    "CREATE TABLE accounts (id INTEGER PRIMARY KEY); CREATE TABLE legacy (id INTEGER);",
    // No trailing semicolon: documents are never joined into one text to parse.
    "DROP TABLE legacy; ALTER TABLE accounts ADD COLUMN email TEXT;\nALTER TABLE accounts RENAME TO users",
  ],
};

const diagnostics = (source: string) =>
  languageService
    .analyze(source, context)
    .diagnostics.map(({ end, start }) => source.slice(start, end));

const offered = (marked: string) => {
  const offset = marked.indexOf("▮");
  const completion = languageService.complete!(marked.replace("▮", ""), offset, context);
  return (
    completion && completionCandidates(completion, [{ declarations: completion.declarations! }])
  );
};

const texts = (marked: string) =>
  offered(marked)
    ?.map(({ text }) => text)
    .toSorted();

test("a down is checked against the schema after the preceding documents", () => {
  assert.deepEqual(diagnostics("CREATE INDEX i ON users (email);"), []);
  assert.deepEqual(diagnostics("UPDATE users SET email = NULL;"), []);
  assert.deepEqual(diagnostics("SELECT 1;\nUPDATE users SET email = nope;"), [
    "UPDATE users SET email = nope;",
  ]);
  assert.deepEqual(diagnostics("UPDATE users SET nope = 1;"), ["UPDATE users SET nope = 1;"]);
  assert.deepEqual(diagnostics("DROP TABLE accounts;"), ["DROP TABLE accounts;"]);
  assert.equal(diagnostics("DROP TABLE").length, 1);
});

test("completion in a down offers what the preceding documents leave", () => {
  assert.deepEqual(texts("CREATE INDEX i ON users (▮"), ["email", "id"]);
  assert.deepEqual(texts("CREATE INDEX i ON users (em▮);\nSELECT 1;"), ["email", "id"]);
  assert.deepEqual(texts("CREATE INDEX i ON ▮"), ["users"]);
  assert.deepEqual(texts("ALTER TABLE users RENAME TO members; CREATE INDEX i ON ▮"), ["members"]);
  const completion = languageService.complete!("CREATE INDEX i ON users (", 25, context)!;
  assert.deepEqual(
    completion.declarations!.map(({ document, selection, text }) => [
      text,
      context.documents[document!]!.slice(selection.start, selection.end),
    ]),
    [
      ["id", "id"],
      ["email", "email"],
      ["users", "users"],
    ],
  );
});
