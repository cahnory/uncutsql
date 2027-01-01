// Script-level characterization of the bounded FIRST MySQL language-service slice (ADR 0036
// Decision 6, MYF-02b): cross-document definitions through equal opaque keys, context.documents
// diagnostics through the core followingDiagnostics frame, drop/recreate and multi-pair rename
// lifetimes through the script-lifetimes adapter, and replay visibility through the
// script-diagnostics adapter.
import assert from "node:assert/strict";
import { test } from "node:test";

import { definitions, referenceAt } from "@uncutsql/core";
import type { SourceSpan } from "@uncutsql/core";

import { languageService } from "../src/language-service.ts";

const { analyze } = languageService;

const text = (source: string, span: SourceSpan) => source.slice(span.start, span.end);

test("cross-document definitions work through equal opaque keys", () => {
  const targetSource = "CREATE TABLE p (id INT);";
  const target = analyze(targetSource);
  const source = "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id));";
  // Without the context document the absence is external and suppressed; with it, replay applies.
  assert.deepEqual(analyze(source).diagnostics, []);
  const analysis = analyze(source, { documents: [targetSource] });
  assert.deepEqual(analysis.diagnostics, []);
  const parent = referenceAt(analysis, source.indexOf("REFERENCES p") + "REFERENCES ".length);
  assert.ok(parent);
  // The reference key is the plain key of the written name, equal to the other document's
  // declaration key, so definitions resolve across documents.
  assert.equal(parent.key, target.declarations[0]!.key);
  assert.deepEqual(
    definitions(parent, target).map((span) => text(targetSource, span)),
    ["p"],
  );
  const column = referenceAt(analysis, source.indexOf("p (id)") + "p (".length);
  assert.ok(column);
  assert.equal(column.key, target.declarations[1]!.key);
  assert.deepEqual(
    definitions(column, target).map((span) => text(targetSource, span)),
    ["id"],
  );
});

test("context.documents diagnostics are those of the document applied after its documents", () => {
  const source = "DROP TABLE t; DROP TABLE t;";
  // Alone, both drops miss a table the document never declares: external, suppressed.
  assert.deepEqual(analyze(source).diagnostics, []);
  // After a document that declares t, the first drop applies and the second fails, shown at its
  // own statement.
  const following = analyze(source, { documents: ["CREATE TABLE t (a INT);"] });
  assert.deepEqual(
    following.diagnostics.map((diagnostic) => text(source, diagnostic)),
    ["DROP TABLE t;"],
  );
  assert.equal(following.diagnostics[0]!.start, source.lastIndexOf("DROP"));
  // A collision with a context document is shown at the analyzed document's statement.
  const collision = analyze("CREATE TABLE t (a INT);", { documents: ["CREATE TABLE t (b INT);"] });
  assert.deepEqual(
    collision.diagnostics.map((diagnostic) => text("CREATE TABLE t (a INT);", diagnostic)),
    ["CREATE TABLE t (a INT);"],
  );
  assert.match(collision.diagnostics[0]!.message, /declared twice/);
  // A context document that does not parse leaves the document's own diagnostics in place.
  const own = analyze("CREATE TABLE t (a INT, a INT);", { documents: ["CREATE TABLE ("] });
  assert.equal(own.diagnostics.length, 1);
  assert.match(own.diagnostics[0]!.message, /Duplicate column/);
});

test("context-only replay failures gate the current document's mutations", () => {
  // Local duplicate: the second CREATE is refused locally and gated, with no context involved.
  const localSource = "CREATE TABLE t (a INT); CREATE TABLE t (b INT);";
  assert.deepEqual(
    analyze(localSource).declarations.map((declaration) =>
      text(localSource, declaration.selection),
    ),
    ["t", "a"],
  );

  // Context duplicate CREATE: the current CREATE collides only after the context document, so it
  // must not emit declarations or surviving subjects merely because the earlier declaration is
  // contextual. Its independent Outline symbol is retained and the collision is shown at its own
  // statement.
  const source = "CREATE TABLE t (b INT);";
  const analysis = analyze(source, { documents: ["CREATE TABLE t (a INT);"] });
  assert.deepEqual(analysis.declarations, []);
  assert.deepEqual(analysis.references, []);
  assert.deepEqual(
    analysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.children.map((child) => child.name),
    ]),
    [["table", "t", ["b"]]],
  );
  assert.deepEqual(
    analysis.diagnostics.map((diagnostic) => text(source, diagnostic)),
    [source],
  );
  assert.match(analysis.diagnostics[0]!.message, /declared twice/);

  // A failure located only in a context document gates no current index: replay continues past
  // it and the current CREATE applies, declaring with surviving subjects. The context-document
  // failure is still reported, at the analyzed document's start (core followingDiagnostics
  // behavior, unchanged).
  const current = "CREATE TABLE u (c INT);";
  const previousOnly = analyze(current, {
    documents: ["CREATE TABLE t (a INT); CREATE TABLE t (b INT);"],
  });
  assert.deepEqual(
    previousOnly.declarations.map((declaration) => [
      declaration.key,
      declaration.subject !== undefined,
    ]),
    [
      ['[null,null,"u"]', true],
      ['[null,null,"u","c"]', true],
    ],
  );
  assert.deepEqual(
    previousOnly.diagnostics.map((diagnostic) => [diagnostic.start, diagnostic.end]),
    [[0, 1]],
  );

  // documents=[]: the combined AST is a single document, so a diagnostic's absent `document`
  // defaults to 0 === documents.length and the raw replay gates the current statements —
  // including an absence the local adapter suppresses as external when no context is given.
  const unqualified = "CREATE TABLE db.t (a INT);";
  assert.equal(analyze(unqualified).declarations.length, 2);
  const emptyDocuments = analyze(unqualified, { documents: [] });
  assert.deepEqual(emptyDocuments.declarations, []);
  assert.equal(emptyDocuments.diagnostics.length, 1);
  assert.match(emptyDocuments.diagnostics[0]!.message, /no earlier CREATE DATABASE declares/);

  // A valid contextual declaration is not newly refused: the context declares the database and
  // the combined replay applies the current CREATE cleanly.
  const valid = analyze("CREATE TABLE db.t (a INT);", { documents: ["CREATE DATABASE db;"] });
  assert.deepEqual(valid.diagnostics, []);
  assert.deepEqual(
    valid.declarations.map((declaration) => [declaration.key, declaration.subject !== undefined]),
    [
      ['[null,"db","t"]', true],
      ['[null,"db","t","a"]', true],
    ],
  );

  // Context duplicate VIEW: the current view collides only after the context document, so it
  // registers no lifetime, declaration or FROM reference, while its Outline symbol is retained.
  const viewSource = "CREATE VIEW v AS SELECT t.a AS a FROM t;";
  const viewAnalysis = analyze(viewSource, {
    documents: ["CREATE TABLE t (a INT); CREATE VIEW v AS SELECT t.a AS a FROM t;"],
  });
  assert.deepEqual(viewAnalysis.declarations, []);
  assert.deepEqual(viewAnalysis.references, []);
  assert.deepEqual(
    viewAnalysis.symbols.map((symbol) => [symbol.kind, symbol.name]),
    [["view", "v"]],
  );
  assert.equal(viewAnalysis.diagnostics.length, 1);
  assert.match(viewAnalysis.diagnostics[0]!.message, /name of a table or view/);
});

test("the combined replay's current-document failures alone gate mutations when outcomes diverge", () => {
  // Divergence regression: the context's table b blocks the RENAME only in the combined replay,
  // so a still exists there and the VIEW applies, while the local replay applies the RENAME and
  // then refuses the VIEW (local failure at statement 2). Gating by the combined failures alone
  // keeps the RENAME gated and the VIEW converting; unioning the local failures would wrongly
  // gate the VIEW.
  const source =
    "CREATE TABLE a (x INT); RENAME TABLE a TO b; CREATE VIEW v AS SELECT a.x AS x FROM a;";
  const analysis = analyze(source, { documents: ["CREATE TABLE b (y INT);"] });
  // The combined replay refuses only the RENAME, shown at its own statement.
  assert.deepEqual(
    analysis.diagnostics.map((diagnostic) => text(source, diagnostic)),
    ["RENAME TABLE a TO b;"],
  );
  assert.match(
    analysis.diagnostics[0]!.message,
    /name of a table or view of its database is taken/,
  );
  // The RENAME is not applied: a and a.x keep their plain keys and surviving subjects, and the
  // view declares a base-only relation.
  assert.deepEqual(
    analysis.declarations.map((declaration) => ({
      fields: Object.keys(declaration).sort(),
      key: declaration.key,
      selection: text(source, declaration.selection),
      subject: declaration.subject,
    })),
    [
      {
        fields: ["key", "kind", "nameKey", "scope", "selection", "subject", "text"],
        key: '[null,null,"a"]',
        selection: "a",
        subject: { table: { name: "a" } },
      },
      {
        fields: ["key", "kind", "nameKey", "scope", "selection", "subject", "text"],
        key: '[null,null,"a","x"]',
        selection: "x",
        subject: { column: { key: "x", table: { name: "a" } } },
      },
      {
        fields: ["key", "selection"],
        key: '[null,null,"v"]',
        selection: "v",
        subject: undefined,
      },
    ],
  );
  // The view's FROM reference to a is retained and navigates to a's declaration.
  const reference = referenceAt(analysis, source.indexOf("FROM a;") + "FROM ".length);
  assert.ok(reference);
  assert.equal(reference.key, '[null,null,"a"]');
  assert.deepEqual(
    definitions(reference, analysis).map((span) => text(source, span)),
    ["a"],
  );
  // Outline symbols are independent of the gates.
  assert.deepEqual(
    analysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.children.map((child) => child.name),
    ]),
    [
      ["table", "a", ["x"]],
      ["view", "v", []],
    ],
  );

  // The opposite divergence: the FK to the context's parent is valid only in the combined replay
  // and converts with its references, while the later duplicate of the context's table applies in
  // the local replay but the combined replay refuses it — so the combined failures alone gate it
  // (gating by the local failures alone would wrongly convert the duplicate).
  const parentSource =
    "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id)); CREATE TABLE p (z INT);";
  const parentAnalysis = analyze(parentSource, { documents: ["CREATE TABLE p (id INT);"] });
  assert.deepEqual(
    parentAnalysis.diagnostics.map((diagnostic) => text(parentSource, diagnostic)),
    ["CREATE TABLE p (z INT);"],
  );
  // The duplicate is gated: no p or z declarations.
  assert.deepEqual(
    parentAnalysis.declarations.map((declaration) => [
      declaration.key,
      text(parentSource, declaration.selection),
      declaration.subject !== undefined,
    ]),
    [
      ['[null,null,"c"]', "c", true],
      ['[null,null,"c","x"]', "x", true],
    ],
  );
  // The valid contextual parent references convert with the plain keys of the written names.
  assert.deepEqual(
    parentAnalysis.references.map((reference) => [reference.key, text(parentSource, reference)]),
    [
      ['[null,null,"p"]', "p"],
      ['[null,null,"p","id"]', "id"],
    ],
  );
  // The gated duplicate keeps its independent Outline symbol.
  assert.deepEqual(
    parentAnalysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.children.map((child) => child.name),
    ]),
    [
      ["table", "c", ["x"]],
      ["table", "p", ["z"]],
    ],
  );
});

test("previous-document-only, parse-fallback and no-context controls pin the gating mode", () => {
  // Previous-document-only: the combined replay ran and failed, but only in a context document,
  // so no current index is gated and every current statement converts.
  const current = "CREATE TABLE u (c INT); CREATE VIEW w AS SELECT u.c AS c FROM u;";
  const previousOnly = analyze(current, {
    documents: ["CREATE TABLE t (a INT); DROP TABLE t; DROP TABLE t;"],
  });
  assert.deepEqual(
    previousOnly.declarations.map((declaration) => [
      declaration.key,
      text(current, declaration.selection),
      declaration.subject !== undefined,
    ]),
    [
      ['[null,null,"u"]', "u", true],
      ['[null,null,"u","c"]', "c", true],
      ['[null,null,"w"]', "w", false],
    ],
  );
  assert.deepEqual(
    previousOnly.references.map((reference) => [reference.key, text(current, reference)]),
    [['[null,null,"u"]', "u"]],
  );
  // The context-document failure is reported at the analyzed document's start, unchanged.
  assert.deepEqual(
    previousOnly.diagnostics.map((diagnostic) => [diagnostic.start, diagnostic.end]),
    [[0, 1]],
  );

  // Parse fallback and no context gate by the local failures alone: the same source as the
  // divergence regression takes the opposite outcome — the RENAME applies and the VIEW is gated —
  // and parse fallback reads exactly as no context does.
  const source =
    "CREATE TABLE a (x INT); RENAME TABLE a TO b; CREATE VIEW v AS SELECT a.x AS x FROM a;";
  const alone = analyze(source);
  const fallback = analyze(source, { documents: ["CREATE TABLE b (y INT);", "CREATE TABLE ("] });
  assert.deepEqual(fallback, alone);
  assert.deepEqual(
    alone.diagnostics.map((diagnostic) => text(source, diagnostic)),
    ["CREATE VIEW v AS SELECT a.x AS x FROM a;"],
  );
  assert.match(alone.diagnostics[0]!.message, /no earlier CREATE TABLE or CREATE VIEW declares/);
  // The RENAME applied: a ended (suffixed key, no subject), the destination and the column that
  // travelled with it declare under the final name with surviving subjects; the VIEW converted
  // nothing.
  assert.deepEqual(
    alone.declarations.map((declaration) => [
      declaration.key,
      text(source, declaration.selection),
      declaration.subject !== undefined,
    ]),
    [
      [alone.declarations[0]!.key, "a", false],
      ['[null,null,"b","x"]', "x", true],
      ['[null,null,"b"]', "b", true],
    ],
  );
  assert.ok(alone.declarations[0]!.key.startsWith('[null,null,"a"]#'));
  assert.deepEqual(alone.references, []);
});

test("drop and recreate suffix the ended keys with the source hash and keep the new ones plain", () => {
  const source = "CREATE TABLE t (a INT); DROP TABLE t; CREATE TABLE t (b INT);";
  const analysis = analyze(source);
  const [first, firstColumn, second, secondColumn] = analysis.declarations;
  assert.ok(first!.key.startsWith('[null,null,"t"]#'), first!.key);
  assert.ok(firstColumn!.key.startsWith('[null,null,"t","a"]#'), firstColumn!.key);
  assert.equal(second!.key, '[null,null,"t"]');
  assert.equal(secondColumn!.key, '[null,null,"t","b"]');
  assert.deepEqual(
    [first!.subject, firstColumn!.subject, second!.subject, secondColumn!.subject],
    [
      undefined,
      undefined,
      { table: { name: "t" } },
      { column: { key: "b", table: { name: "t" } } },
    ],
  );
  // The suffix hashes the source: the same shape over a different source ends differently, and
  // the same source reads the same suffix.
  const other = analyze("CREATE TABLE t (z INT); DROP TABLE t;");
  assert.notEqual(other.declarations[0]!.key, first!.key);
  assert.equal(analyze(source).declarations[0]!.key, first!.key);
});

test("a reference resolves to the lifetime running at its statement", () => {
  // Before the drop, the view's FROM reference names the running lifetime, so it navigates to the
  // declaration that the drop later ends: both read the same suffixed key.
  const before = "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT t.a AS a FROM t; DROP TABLE t;";
  const beforeAnalysis = analyze(before);
  const beforeReference = referenceAt(beforeAnalysis, before.indexOf("FROM t") + "FROM ".length);
  assert.ok(beforeReference);
  assert.deepEqual(
    definitions(beforeReference, beforeAnalysis).map((span) => text(before, span)),
    ["t"],
  );
  // After a drop and recreate, the reference resolves to the new lifetime: the plain key navigates
  // to the new declaration, while the ended one keeps its suffixed key.
  const recreated =
    "CREATE TABLE t (a INT); DROP TABLE t; CREATE TABLE t (b INT); CREATE VIEW v AS SELECT t.b AS b FROM t;";
  const recreatedAnalysis = analyze(recreated);
  const reference = referenceAt(recreatedAnalysis, recreated.indexOf("FROM t;") + "FROM ".length);
  assert.ok(reference);
  assert.equal(reference.key, '[null,null,"t"]');
  const [definition] = definitions(reference, recreatedAnalysis);
  assert.ok(definition!.start > recreated.indexOf("DROP TABLE"), "the recreated declaration");
  // A read of a dropped name is refused by replay, so its statement converts nothing and emits no
  // reference at all (the failed-statement gate), while its Outline symbol is retained.
  const after = "CREATE TABLE t (a INT); DROP TABLE t; CREATE VIEW v AS SELECT t.a AS a FROM t;";
  const afterAnalysis = analyze(after);
  assert.match(
    afterAnalysis.diagnostics[0]!.message,
    /no earlier CREATE TABLE or CREATE VIEW declares/,
  );
  assert.equal(referenceAt(afterAnalysis, after.indexOf("FROM t") + "FROM ".length), undefined);
  assert.deepEqual(
    afterAnalysis.symbols.map((symbol) => [symbol.kind, symbol.name]),
    [
      ["table", "t"],
      ["view", "v"],
    ],
  );
});

test("views enter the relation lifetimes: chained references and drop/recreate resolve through them", () => {
  // Chained views: each FROM reference resolves through the view lifetimes, view to view, and each
  // view declares a base-only relation (key and selection, no subject in this bounded slice).
  const chained =
    "CREATE TABLE t (a INT); CREATE VIEW v1 AS SELECT t.a AS a FROM t; CREATE VIEW v2 AS SELECT v1.a AS a FROM v1; CREATE VIEW v3 AS SELECT v2.a AS a FROM v2;";
  const chainedAnalysis = analyze(chained);
  assert.deepEqual(chainedAnalysis.diagnostics, []);
  assert.deepEqual(
    chainedAnalysis.declarations.map((declaration) => [
      declaration.key,
      Object.keys(declaration).sort(),
    ]),
    [
      ['[null,null,"t"]', ["key", "kind", "nameKey", "scope", "selection", "subject", "text"]],
      ['[null,null,"t","a"]', ["key", "kind", "nameKey", "scope", "selection", "subject", "text"]],
      ['[null,null,"v1"]', ["key", "selection"]],
      ['[null,null,"v2"]', ["key", "selection"]],
      ['[null,null,"v3"]', ["key", "selection"]],
    ],
  );
  const toV1 = referenceAt(chainedAnalysis, chained.indexOf("FROM v1") + "FROM ".length);
  assert.ok(toV1);
  assert.deepEqual(
    definitions(toV1, chainedAnalysis).map((span) => text(chained, span)),
    ["v1"],
  );
  const toV2 = referenceAt(chainedAnalysis, chained.indexOf("FROM v2") + "FROM ".length);
  assert.ok(toV2);
  assert.deepEqual(
    definitions(toV2, chainedAnalysis).map((span) => text(chained, span)),
    ["v2"],
  );

  // Drop/recreate: the old view keeps its suffixed key; a later reference resolves to the new
  // lifetime's plain key and navigates to the new declaration.
  const recreated =
    "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT t.a AS a FROM t; DROP VIEW v; CREATE VIEW v AS SELECT t.a AS a FROM t; CREATE VIEW w AS SELECT v.a AS a FROM v;";
  const recreatedAnalysis = analyze(recreated);
  assert.deepEqual(recreatedAnalysis.diagnostics, []);
  const views = recreatedAnalysis.declarations.filter(
    (declaration) => text(recreated, declaration.selection) === "v",
  );
  assert.equal(views.length, 2);
  assert.ok(views[0]!.key.startsWith('[null,null,"v"]#'), views[0]!.key);
  assert.equal(views[1]!.key, '[null,null,"v"]');
  const toV = referenceAt(recreatedAnalysis, recreated.indexOf("FROM v;") + "FROM ".length);
  assert.ok(toV);
  assert.equal(toV.key, '[null,null,"v"]');
  const [definition] = definitions(toV, recreatedAnalysis);
  assert.equal(definition!.start, views[1]!.selection.start);
});

test("a dropped view's old references navigate to the old view declaration, not a later table of the same name", () => {
  // The reviewer reproduction: old view v is dropped and a table v is created afterwards. The
  // reference made while the view ran must keep the old view's suffixed key.
  const source =
    "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT t.a AS a FROM t; CREATE VIEW w AS SELECT v.a AS a FROM v; DROP VIEW v; CREATE TABLE v (a INT);";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const reference = referenceAt(analysis, source.indexOf("FROM v;") + "FROM ".length);
  assert.ok(reference);
  assert.ok(reference.key.startsWith('[null,null,"v"]#'), reference.key);
  const [definition] = definitions(reference, analysis);
  assert.equal(text(source, definition!), "v");
  assert.ok(definition!.start < source.indexOf("DROP VIEW"), "the old view declaration");
  // The later table v keeps the plain key and its own table subject.
  const table = analysis.declarations.find((declaration) => declaration.key === '[null,null,"v"]');
  assert.ok(table);
  assert.deepEqual(table.subject, { table: { name: "v" } });
  assert.ok(table.selection.start > source.indexOf("DROP VIEW"));
});

test("DROP DATABASE ends the view relations of its database too", () => {
  const source =
    "CREATE DATABASE db; CREATE TABLE db.t (a INT); CREATE VIEW db.v AS SELECT db.t.a AS a FROM db.t; CREATE TABLE other.u (b INT); DROP DATABASE db;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const view = analysis.declarations.find(
    (declaration) => text(source, declaration.selection) === "v",
  );
  assert.ok(view);
  assert.ok(view.key.startsWith('[null,"db","v"]#'), view.key);
  assert.equal(view.subject, undefined);
  // The view's FROM reference, made while db.t ran, keeps the finalized suffixed key and navigates
  // to the ended table declaration.
  const reference = referenceAt(analysis, source.indexOf("FROM db.t") + "FROM ".length);
  assert.ok(reference);
  assert.ok(reference.key.startsWith('[null,"db","t"]#'), reference.key);
  assert.deepEqual(
    definitions(reference, analysis).map((span) => text(source, span)),
    ["t"],
  );
  // The other database is untouched.
  assert.deepEqual(
    analysis.declarations
      .filter((declaration) => declaration.key.includes('"other"'))
      .map((declaration) => declaration.subject !== undefined),
    [true, true],
  );
});

test("RENAME TABLE applies pairs left to right, so a swap through a third name works", () => {
  const source =
    "CREATE TABLE a (id INT); CREATE TABLE b (id INT); RENAME TABLE a TO tmp, b TO a, tmp TO b;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const declarations = analysis.declarations.map((declaration) => ({
    key: declaration.key,
    selection: text(source, declaration.selection),
    subject: declaration.subject,
  }));
  assert.equal(declarations.length, 7);
  // The ended lifetimes — both original names and the intermediate one — keep suffixed keys and
  // no subject.
  for (const index of [0, 2, 4]) {
    assert.ok(declarations[index]!.key.includes("#"), declarations[index]!.key);
    assert.equal(declarations[index]!.subject, undefined);
  }
  assert.deepEqual(
    declarations.map((declaration) => declaration.selection),
    ["a", "id", "b", "id", "tmp", "a", "b"],
  );
  // The column lifetimes travelled with their relations under the final names.
  assert.deepEqual(declarations[1], {
    key: '[null,null,"b","id"]',
    selection: "id",
    subject: { column: { key: "id", table: { name: "b" } } },
  });
  assert.deepEqual(declarations[3], {
    key: '[null,null,"a","id"]',
    selection: "id",
    subject: { column: { key: "id", table: { name: "a" } } },
  });
  // The final names read plain keys with the final identities.
  assert.deepEqual(declarations[5], {
    key: '[null,null,"a"]',
    selection: "a",
    subject: { table: { name: "a" } },
  });
  assert.deepEqual(declarations[6], {
    key: '[null,null,"b"]',
    selection: "b",
    subject: { table: { name: "b" } },
  });
});

test("a refused or invalid RENAME TABLE changes no lifetime", () => {
  // A destination that is live, a direct swap, and an external source all apply nothing:
  // every declaration keeps its plain key and its subject.
  const cases: [string, [string, boolean][]][] = [
    [
      "CREATE TABLE a (x INT); CREATE TABLE b (y INT); RENAME TABLE a TO b;",
      [
        ['[null,null,"a"]', true],
        ['[null,null,"a","x"]', true],
        ['[null,null,"b"]', true],
        ['[null,null,"b","y"]', true],
      ],
    ],
    [
      "CREATE TABLE a (x INT); CREATE TABLE b (y INT); RENAME TABLE a TO b, b TO a;",
      [
        ['[null,null,"a"]', true],
        ['[null,null,"a","x"]', true],
        ['[null,null,"b"]', true],
        ['[null,null,"b","y"]', true],
      ],
    ],
    [
      "DECLARE EXTERNAL TABLE e (id INT); CREATE TABLE a (x INT); RENAME TABLE a TO b, e TO c;",
      [
        ['[null,null,"a"]', true],
        ['[null,null,"a","x"]', true],
      ],
    ],
  ];
  for (const [source, expected] of cases) {
    assert.deepEqual(
      analyze(source).declarations.map((declaration) => [
        declaration.key,
        declaration.subject !== undefined,
      ]),
      expected,
      source,
    );
  }
  // The destination-taken rename is a local failure, shown at its statement.
  const taken = "CREATE TABLE a (x INT); CREATE TABLE b (y INT); RENAME TABLE a TO b;";
  assert.deepEqual(
    analyze(taken).diagnostics.map((diagnostic) => text(taken, diagnostic)),
    ["RENAME TABLE a TO b;"],
  );
});

test("a rename moves a relation across databases, columns and subjects following", () => {
  const source = "CREATE TABLE one.t (a INT); RENAME TABLE one.t TO two.t;";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.declarations.map((declaration) => [declaration.key, declaration.subject]),
    [
      [analysis.declarations[0]!.key, undefined],
      ['[null,"two","t","a"]', { column: { key: "a", table: { name: "t", schema: "two" } } }],
      ['[null,"two","t"]', { table: { name: "t", schema: "two" } }],
    ],
  );
  assert.ok(analysis.declarations[0]!.key.startsWith('[null,"one","t"]#'));
});

test("DROP DATABASE ends the subjects of its database's relations only", () => {
  const source = "CREATE TABLE db.t (a INT); CREATE TABLE other.u (b INT); DROP DATABASE db;";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.declarations.map((declaration) => [
      declaration.key,
      declaration.subject !== undefined,
    ]),
    [
      [analysis.declarations[0]!.key, false],
      [analysis.declarations[1]!.key, false],
      ['[null,"other","u"]', true],
      ['[null,"other","u","b"]', true],
    ],
  );
  assert.ok(analysis.declarations[0]!.key.startsWith('[null,"db","t"]#'));
  assert.ok(analysis.declarations[1]!.key.startsWith('[null,"db","t","a"]#'));
});

test("a second DROP of a dropped table is a local failure, shown at its statement", () => {
  const source = "CREATE TABLE t (a INT); DROP TABLE t; DROP TABLE t;";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.diagnostics.map((diagnostic) => text(source, diagnostic)),
    ["DROP TABLE t;"],
  );
  assert.equal(analysis.diagnostics[0]!.start, source.lastIndexOf("DROP"));
  // The first drop applied; the refused second one ended nothing further.
  assert.deepEqual(
    analysis.declarations.map((declaration) => declaration.subject),
    [undefined, undefined],
  );
});
