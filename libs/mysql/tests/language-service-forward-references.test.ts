// Characterization of the MYF-02 forward-reference resolution fix (legacy review item 2): a
// reference may name a relation a LATER statement declares — the model accepts a forward
// foreign-key parent — so the reference keys and the scopes derived from them defer their
// `names.relations.at` lookup to assembly, once every lifetime is known, instead of capturing the
// walk-time result. Read post-walk, `at` finds the running lifetime, else the next one born, so a
// forward parent binds the very key its declaration carries — ended suffix and final relation name
// included — and go-to-definition, rename grouping and the completion scope see it. Backward
// references read the same lifetime either way and keep byte-identical keys; a name the document
// never declares keeps the plain written keys; the walk-time external drop decision, the CREATE
// INDEX occurrence keys, the statement-time ALTER/DROP/RENAME lookups and the replay gates are
// unchanged. The exact suffixed-key assertions below fail against the pre-fix eager lookup
// (verified by an A/B probe against a copy with the deferral reverted); the no-RENAME, backward
// and nowhere-declared controls pass either way and pin the no-regression contract.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  completionCandidates,
  definitions,
  referenceAt,
  renameSiteAt,
  renameSpans,
} from "@uncutsql/core";
import type { SchemaCompletion, SchemaContext } from "@uncutsql/core";

import { languageService } from "../src/language-service.ts";

const { analyze, complete } = languageService;

const text = (source: string, span: { end: number; start: number }) =>
  source.slice(span.start, span.end);

/** The cursor offset of a marked source and the source without its `▮` marker. */
const marked = (input: string) => {
  const offset = input.indexOf("▮");
  assert.ok(offset >= 0, input);
  return { offset, source: input.slice(0, offset) + input.slice(offset + 1) };
};

/** The completion at `▮`, or `undefined` where no site is known. */
const completeAt = (input: string, context?: SchemaContext): SchemaCompletion | undefined => {
  const { offset, source } = marked(input);
  return complete!(source, offset, context);
};

/**
 * The candidate texts at `▮`: from the completion's own declarations and, as the extension adds
 * them, from the analysis of the document without the typed statement.
 */
const candidates = (input: string): string[] => {
  const { offset, source } = marked(input);
  const completion = complete!(source, offset);
  assert.ok(completion, input);
  const own = { declarations: completion.declarations ?? [] };
  const start = source.lastIndexOf(";", offset - 1) + 1;
  const end = source.indexOf(";", offset);
  const rest = source.slice(0, start) + (end === -1 ? "" : source.slice(end + 1));
  return completionCandidates(completion, [own, analyze(rest)]).map((candidate) => candidate.text);
};

test("a forward foreign-key parent binds the lifetime a later statement declares across a final RENAME", () => {
  const source =
    "CREATE TABLE child (pid INT, FOREIGN KEY (pid) REFERENCES parent(id)); CREATE TABLE parent (id INT PRIMARY KEY); RENAME TABLE parent TO p2;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  // The declarations are unchanged: the parent lifetime ends at the RENAME and keeps its ended
  // key, the destination declares p2, and the column travels to the final relation name.
  assert.deepEqual(
    analysis.declarations.map((declaration) => [
      declaration.key,
      declaration.kind ?? null,
      text(source, declaration.selection),
    ]),
    [
      ['[null,null,"child"]', "table", "child"],
      ['[null,null,"child","pid"]', "column", "pid"],
      ['[null,null,"parent"]#1pcnan9.5', null, "parent"],
      ['[null,null,"p2","id"]', "column", "id"],
      ['[null,null,"p2"]', "table", "p2"],
    ],
  );
  // The forward parent reference binds the ended lifetime's key — exactly the key its declaration
  // carries — and the referenced column reads through the parent's declared column lifetimes to
  // the final relation name, exactly as a backward reference does.
  const parentOffset = source.indexOf("REFERENCES parent") + "REFERENCES ".length;
  const parent = referenceAt(analysis, parentOffset);
  assert.ok(parent);
  assert.equal(parent.key, '[null,null,"parent"]#1pcnan9.5');
  assert.deepEqual({ end: parent.end, start: parent.start }, { end: 64, start: 58 });
  const columnOffset = source.indexOf("parent(id)") + "parent(".length;
  const column = referenceAt(analysis, columnOffset);
  assert.ok(column);
  assert.equal(column.key, '[null,null,"p2","id"]');
  assert.deepEqual(
    analysis.references.map((reference) => reference.key),
    [parent.key, column.key],
  );
  // Go-to-definition now finds the declarations: the parent token resolves to the CREATE TABLE
  // parent declaration the RENAME ended, not to the p2 destination, and the column token to the
  // traveled id declaration.
  assert.deepEqual(
    definitions(parent, analysis).map((span) => [text(source, span), span.start, span.end]),
    [["parent", 84, 90]],
  );
  assert.deepEqual(
    definitions(column, analysis).map((span) => [text(source, span), span.start, span.end]),
    [["id", 92, 94]],
  );
  // Rename grouping sees the reference beside its declaration and the RENAME source occurrence.
  assert.deepEqual(renameSiteAt(analysis, parentOffset), {
    key: parent.key,
    span: { end: 64, start: 58 },
  });
  assert.deepEqual(
    renameSpans(parent.key, analysis).map((span) => [text(source, span), span.start, span.end]),
    [
      ["parent", 58, 64],
      ["parent", 84, 90],
      ["parent", 126, 132],
    ],
  );
  assert.deepEqual(
    renameSpans(column.key, analysis).map((span) => [text(source, span), span.start, span.end]),
    [
      ["id", 65, 67],
      ["id", 92, 94],
    ],
  );
  // The occurrences are unchanged: the local column and the RENAME source.
  assert.deepEqual(
    (analysis.occurrences ?? []).map((occurrence) => [
      occurrence.key,
      text(source, occurrence),
      occurrence.start,
      occurrence.end,
    ]),
    [
      ['[null,null,"child","pid"]', "pid", 42, 45],
      ['[null,null,"parent"]#1pcnan9.5', "parent", 126, 132],
    ],
  );
});

test("a forward foreign-key parent without a final RENAME keeps its plain keys", () => {
  const source =
    "CREATE TABLE child (pid INT, FOREIGN KEY (pid) REFERENCES parent(id)); CREATE TABLE parent (id INT PRIMARY KEY);";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.references.map((reference) => [reference.key, text(source, reference)]),
    [
      ['[null,null,"parent"]', "parent"],
      ['[null,null,"parent","id"]', "id"],
    ],
  );
  // Each reference key equals its declaration's key, so definitions resolve either way.
  const parent = referenceAt(analysis, source.indexOf("REFERENCES parent") + "REFERENCES ".length);
  assert.ok(parent);
  const column = referenceAt(analysis, source.indexOf("parent(id)") + "parent(".length);
  assert.ok(column);
  assert.deepEqual(
    definitions(parent, analysis).map((span) => text(source, span)),
    ["parent"],
  );
  assert.deepEqual(
    definitions(column, analysis).map((span) => text(source, span)),
    ["id"],
  );
});

test("a forward foreign-key parent under DROP TABLE keeps the replay gate and binds the ended lifetime when the drop applies", () => {
  // The replay refuses to drop a parent a foreign key references, so the graph stays live and the
  // plain keys keep matching the live declarations.
  const refused =
    "CREATE TABLE child (pid INT, FOREIGN KEY (pid) REFERENCES parent(id)); CREATE TABLE parent (id INT PRIMARY KEY); DROP TABLE parent;";
  const refusedAnalysis = analyze(refused);
  assert.deepEqual(
    refusedAnalysis.diagnostics.map((diagnostic) => diagnostic.message),
    ["DROP TABLE parent: a foreign key of table child references it"],
  );
  assert.deepEqual(
    refusedAnalysis.references.map((reference) => reference.key),
    ['[null,null,"parent"]', '[null,null,"parent","id"]'],
  );
  const live = referenceAt(
    refusedAnalysis,
    refused.indexOf("REFERENCES parent") + "REFERENCES ".length,
  );
  assert.ok(live);
  assert.deepEqual(
    definitions(live, refusedAnalysis).map((span) => text(refused, span)),
    ["parent"],
  );

  // Once the referencing child is gone the drop applies, and the forward references bind the ended
  // lifetimes exactly as the declarations key them.
  const source =
    "CREATE TABLE child (pid INT, FOREIGN KEY (pid) REFERENCES parent(id)); CREATE TABLE parent (id INT PRIMARY KEY); DROP TABLE child; DROP TABLE parent;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.references.map((reference) => [reference.key, text(source, reference)]),
    [
      ['[null,null,"parent"]#sfg8ht.5', "parent"],
      ['[null,null,"parent","id"]#sfg8ht.6', "id"],
    ],
  );
  const keys = analysis.declarations.map((declaration) => declaration.key);
  assert.ok(keys.includes('[null,null,"parent"]#sfg8ht.5'));
  assert.ok(keys.includes('[null,null,"parent","id"]#sfg8ht.6'));
  const parent = referenceAt(analysis, source.indexOf("REFERENCES parent") + "REFERENCES ".length);
  assert.ok(parent);
  const column = referenceAt(analysis, source.indexOf("parent(id)") + "parent(".length);
  assert.ok(column);
  assert.deepEqual(
    definitions(parent, analysis).map((span) => [text(source, span), span.start, span.end]),
    [["parent", 84, 90]],
  );
  assert.deepEqual(
    definitions(column, analysis).map((span) => [text(source, span), span.start, span.end]),
    [["id", 92, 94]],
  );
  // Rename grouping: the reference, the ended declaration and the DROP target occurrence share
  // the key, in document order.
  assert.deepEqual(
    renameSpans(parent.key, analysis).map((span) => [text(source, span), span.start, span.end]),
    [
      ["parent", 58, 64],
      ["parent", 84, 90],
      ["parent", 142, 148],
    ],
  );
});

test("view FROM references keep their replay gate, their backward keys and their cross-document keys", () => {
  // A view reading a relation no earlier statement declares is refused by the replay, so the
  // shared relationUse path never sees a forward lifetime inside one document.
  const forward =
    "CREATE VIEW v AS SELECT parent.id FROM parent; CREATE TABLE parent (id INT PRIMARY KEY); RENAME TABLE parent TO p2;";
  const forwardAnalysis = analyze(forward);
  assert.deepEqual(
    forwardAnalysis.diagnostics.map((diagnostic) => diagnostic.message),
    ["View v reads parent, which no earlier CREATE TABLE or CREATE VIEW declares"],
  );
  assert.deepEqual(forwardAnalysis.references, []);
  assert.ok(
    !forwardAnalysis.declarations.some((declaration) => declaration.key === '[null,null,"v"]'),
  );

  // Backward, the FROM reference already read the running lifetime and keeps its ended key.
  const backward =
    "CREATE TABLE parent (id INT PRIMARY KEY); CREATE VIEW v AS SELECT parent.id FROM parent; RENAME TABLE parent TO p2;";
  const backwardAnalysis = analyze(backward);
  assert.deepEqual(backwardAnalysis.diagnostics, []);
  const from = referenceAt(backwardAnalysis, backward.indexOf("FROM parent") + "FROM ".length);
  assert.ok(from);
  assert.equal(from.key, '[null,null,"parent"]#1rcen3l.2');
  assert.deepEqual(
    definitions(from, backwardAnalysis).map((span) => text(backward, span)),
    ["parent"],
  );

  // A context document's declaration still matches through equal opaque keys.
  const context: SchemaContext = { documents: ["CREATE TABLE parent (id INT PRIMARY KEY);"] };
  const source = "CREATE VIEW v AS SELECT parent.id FROM parent;";
  const analysis = analyze(source, context);
  assert.deepEqual(analysis.diagnostics, []);
  const reference = referenceAt(analysis, source.indexOf("FROM parent") + "FROM ".length);
  assert.ok(reference);
  assert.equal(reference.key, '[null,null,"parent"]');
  const contextual = analyze(context.documents[0]!);
  assert.ok(contextual.declarations.some((declaration) => declaration.key === reference.key));
});

test("CREATE INDEX and ALTER ADD FOREIGN KEY keep their replay gates and their backward keys", () => {
  // Forward targets are refused by the replay, so their walk-time lookups never miss a lifetime
  // the post-walk lookup would find.
  const index = analyze("CREATE INDEX i ON parent (id); CREATE TABLE parent (id INT);");
  assert.deepEqual(
    index.diagnostics.map((diagnostic) => diagnostic.message),
    ["Index i on parent: no earlier CREATE TABLE declares the table"],
  );
  assert.deepEqual(index.references, []);
  assert.deepEqual(index.occurrences ?? [], []);

  const alter = analyze(
    "CREATE TABLE child (pid INT); ALTER TABLE child ADD FOREIGN KEY (pid) REFERENCES parent(id); CREATE TABLE parent (id INT PRIMARY KEY);",
  );
  assert.deepEqual(
    alter.diagnostics.map((diagnostic) => diagnostic.message),
    ["ALTER TABLE child ADD FOREIGN KEY: table parent is not declared by an earlier statement"],
  );
  assert.deepEqual(alter.references, []);

  // Backward keys are unchanged: the CREATE INDEX occurrence path keeps its statement-time key,
  // and the ALTER ADD FOREIGN KEY references share the deferred foreignKey path.
  const indexSource =
    "CREATE TABLE parent (id INT); CREATE INDEX i ON parent (id); RENAME TABLE parent TO p2;";
  const indexAnalysis = analyze(indexSource);
  assert.deepEqual(indexAnalysis.diagnostics, []);
  assert.deepEqual(
    (indexAnalysis.occurrences ?? []).map((occurrence) => [
      occurrence.key,
      text(indexSource, occurrence),
    ]),
    [
      ['[null,null,"parent"]#3d4e6k.2', "parent"],
      ['[null,null,"p2","id"]', "id"],
      ['[null,null,"parent"]#3d4e6k.2', "parent"],
    ],
  );

  const alterSource =
    "CREATE TABLE parent (id INT PRIMARY KEY); CREATE TABLE child (pid INT); ALTER TABLE child ADD FOREIGN KEY (pid) REFERENCES parent(id); RENAME TABLE parent TO p2;";
  const alterAnalysis = analyze(alterSource);
  assert.deepEqual(alterAnalysis.diagnostics, []);
  assert.deepEqual(
    alterAnalysis.references.map((reference) => [reference.key, text(alterSource, reference)]),
    [
      ['[null,null,"parent"]#m0zpmz.2', "parent"],
      ['[null,null,"p2","id"]', "id"],
    ],
  );
});

test("completion at a forward referenced-column site reads the parent's final scope", () => {
  // Without a final RENAME the plain scope matches either way.
  const plain =
    "CREATE TABLE child (pid INT, FOREIGN KEY (pid) REFERENCES parent (▮)); CREATE TABLE parent (id INT PRIMARY KEY);";
  const plainCompletion = completeAt(plain);
  assert.ok(plainCompletion);
  assert.equal(plainCompletion.scope, '[null,null,"parent"]');
  assert.deepEqual(candidates(plain), ["id"]);

  // Across a final RENAME the deferred scope reads the parent's final relation name, so the site
  // offers the traveled column — where the walk-time scope matched no declaration.
  const renamed =
    "CREATE TABLE child (pid INT, FOREIGN KEY (pid) REFERENCES parent (▮)); CREATE TABLE parent (id INT PRIMARY KEY); RENAME TABLE parent TO p2;";
  const renamedCompletion = completeAt(renamed);
  assert.ok(renamedCompletion);
  assert.equal(renamedCompletion.expected, "column");
  assert.equal(renamedCompletion.scope, '[null,null,"p2"]');
  assert.deepEqual(candidates(renamed), ["id"]);

  // The backward control reads the same final scope through the same deferred post-walk lookup.
  const backward =
    "CREATE TABLE parent (id INT PRIMARY KEY); CREATE TABLE child (pid INT, FOREIGN KEY (pid) REFERENCES parent (▮)); RENAME TABLE parent TO p2;";
  const backwardCompletion = completeAt(backward);
  assert.ok(backwardCompletion);
  assert.equal(backwardCompletion.scope, '[null,null,"p2"]');
  assert.deepEqual(candidates(backward), ["id"]);

  // The parent site itself is unchanged: a table of the connection database, qualifying.
  const parentSite =
    "CREATE TABLE child (pid INT, FOREIGN KEY (pid) REFERENCES ▮ (id)); CREATE TABLE parent (id INT PRIMARY KEY); RENAME TABLE parent TO p2;";
  const parentCompletion = completeAt(parentSite);
  assert.ok(parentCompletion);
  assert.equal(parentCompletion.expected, "table");
  assert.equal(parentCompletion.scope, "[null,null]");
  assert.equal(parentCompletion.qualify, true);
  assert.deepEqual(candidates(parentSite), ["child", "p2"]);
});
