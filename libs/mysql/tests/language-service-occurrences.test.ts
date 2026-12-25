// Characterization of the bounded MYF-02 CREATE/DROP/RENAME occurrences slice (ADR 0018
// Decision 2, ADR 0036): local PRIMARY KEY/UNIQUE/FOREIGN KEY columns and bare index key
// columns in CREATE TABLE, CREATE INDEX targets and bare terms, DROP TABLE/DROP VIEW targets
// and RENAME TABLE sources are occurrences — one exact identifier token each, never a
// qualifier, prefix, order, functional expression or alias — keyed exactly as declarations
// build theirs, so core rename grouping (renameSiteAt/renameSpans) can find them while
// reference readers (referenceAt/referencesTo/definitions) keep reading references only.
// Additive only: declarations, references, symbols, diagnostics, AST and bytes are
// unchanged. No unresolvedNames, expression/view/trigger-body coverage, complete, name()
// wiring or package exports. Whitelisted ALTER occurrences are pinned in
// language-service-alter.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { referenceAt, renameSiteAt, renameSpans } from "@uncutsql/core";
import type { SchemaReference } from "@uncutsql/core";

import { languageService } from "../src/language-service.ts";

const { analyze } = languageService;

const text = (source: string, span: { end: number; start: number }) =>
  source.slice(span.start, span.end);

/** Occurrences as [span text, key] pairs, in document order. */
const occ = (source: string, occurrences: readonly SchemaReference[] | undefined) =>
  (occurrences ?? []).map((occurrence) => [text(source, occurrence), occurrence.key]);

test("local key and foreign key columns in CREATE TABLE are occurrences with exact token spans", () => {
  const source =
    "CREATE TABLE t (a INT, b INT, PRIMARY KEY (a), UNIQUE KEY uq (b(4) DESC), INDEX ix (a, (b + 1)), CONSTRAINT fk FOREIGN KEY (b) REFERENCES p (id)); CREATE TABLE p (id INT);";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(occ(source, analysis.occurrences), [
    ["a", '[null,null,"t","a"]'], // PRIMARY KEY (a)
    ["b", '[null,null,"t","b"]'], // UNIQUE KEY uq (b(4) DESC): prefix and order outside the span
    ["a", '[null,null,"t","a"]'], // INDEX ix (a, …): the functional term names no column
    ["b", '[null,null,"t","b"]'], // FOREIGN KEY (b): the local ConstraintColumns list
  ]);
  assert.deepEqual(
    (analysis.occurrences ?? []).map((occurrence) => [occurrence.start, occurrence.end]),
    [
      [43, 44],
      [62, 63],
      [84, 85],
      [124, 125],
    ],
  );
  // Every occurrence is exactly {start, end, key}: no selection, no nameKey — an occurrence
  // alone confers no rename eligibility (renameTarget still needs a declaration nameKey).
  for (const occurrence of analysis.occurrences ?? []) {
    assert.deepEqual(Object.keys(occurrence).sort(), ["end", "key", "start"]);
  }
});

test("referenced columns and the foreign key parent stay references, not occurrences", () => {
  const source =
    "CREATE TABLE t (a INT, b INT, PRIMARY KEY (a), UNIQUE KEY uq (b(4) DESC), INDEX ix (a, (b + 1)), CONSTRAINT fk FOREIGN KEY (b) REFERENCES p (id)); CREATE TABLE p (id INT);";
  const analysis = analyze(source);
  // The referenced side is references only, spanning the qualified parent with a selection.
  assert.deepEqual(
    analysis.references.map((reference) => [
      text(source, reference),
      reference.key,
      reference.selection && text(source, reference.selection),
    ]),
    [
      ["p", '[null,null,"p"]', "p"],
      ["id", '[null,null,"p","id"]', undefined],
    ],
  );
  // Core reference readers ignore occurrences; rename site reading includes them.
  assert.equal(referenceAt(analysis, 43), undefined);
  assert.equal(referenceAt(analysis, 138)?.key, '[null,null,"p"]');
  assert.deepEqual(renameSiteAt(analysis, 43), {
    key: '[null,null,"t","a"]',
    span: { end: 44, start: 43 },
  });
  // Rename edits group the declaration selection with every occurrence of the column key.
  assert.deepEqual(renameSpans('[null,null,"t","a"]', analysis), [
    { end: 17, start: 16 },
    { end: 44, start: 43 },
    { end: 85, start: 84 },
  ]);
});

test("quoted identifiers read as one semantic name with exact token spans", () => {
  const source =
    "CREATE TABLE `my db`.`my``table` (`select` INT, `a``b` INT, PRIMARY KEY (`select`), UNIQUE KEY `u``q` (`a``b`), INDEX `i``x` (`select`(3) DESC, (`a``b` + 1)), FOREIGN KEY (`a``b`) REFERENCES `my db`.`my``table` (`select`));";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(occ(source, analysis.occurrences), [
    ["`select`", '[null,"my db","my`table","select"]'],
    ["`a``b`", '[null,"my db","my`table","a`b"]'],
    ["`select`", '[null,"my db","my`table","select"]'], // INDEX: prefix (3) and DESC outside
    ["`a``b`", '[null,"my db","my`table","a`b"]'], // FOREIGN KEY local list
  ]);
  assert.deepEqual(
    (analysis.occurrences ?? []).map((occurrence) => [occurrence.start, occurrence.end]),
    [
      [73, 81],
      [103, 109],
      [126, 134],
      [172, 178],
    ],
  );
  // The referenced side is still references: the parent spans the whole qualified name.
  assert.deepEqual(
    analysis.references.map((reference) => [text(source, reference), reference.key]),
    [
      ["`my db`.`my``table`", '[null,"my db","my`table"]'],
      ["`select`", '[null,"my db","my`table","select"]'],
    ],
  );
});

test("CREATE INDEX target and bare terms are occurrences; functional terms are not", () => {
  const source =
    "CREATE TABLE db.t (a INT, b INT, c INT); CREATE INDEX ci ON db.t (a, (b + 1), c(8) DESC); CREATE UNIQUE INDEX uq ON t (b) USING BTREE;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(occ(source, analysis.occurrences), [
    ["t", '[null,"db","t"]'], // ON db.t: the qualifier is never in the span
    ["a", '[null,"db","t","a"]'],
    ["c", '[null,"db","t","c"]'], // c(8) DESC: prefix and order outside the span
    ["t", '[null,null,"t"]'], // ON t: unqualified, connection database
    ["b", '[null,null,"t","b"]'],
  ]);
  assert.deepEqual(
    (analysis.occurrences ?? []).map((occurrence) => [occurrence.start, occurrence.end]),
    [
      [63, 64],
      [66, 67],
      [78, 79],
      [116, 117],
      [119, 120],
    ],
  );
  // The functional term (b + 1), the index names ci/uq and the qualifier db name no
  // occurrence: the exact span list above already excludes them, asserted directly here.
  for (const occurrence of analysis.occurrences ?? []) {
    assert.ok(!["(b + 1)", "ci", "uq", "db", "db.t"].includes(text(source, occurrence)));
  }
  assert.deepEqual(analysis.references, []);
});

test("DROP TABLE and DROP VIEW targets are occurrences grouped with their declarations", () => {
  const source = "CREATE TABLE db.t (a INT); CREATE TABLE u (b INT); DROP TABLE db.t, u;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const [tTable, , uTable] = analysis.declarations;
  // Occurrence keys equal the ended declaration keys (source-hash suffix included): no
  // hardcoded hashes, grouping proven by opaque-key equality.
  assert.deepEqual(occ(source, analysis.occurrences), [
    ["t", tTable?.key],
    ["u", uTable?.key],
  ]);
  assert.match(tTable?.key ?? "", /#/);
  assert.deepEqual(
    (analysis.occurrences ?? []).map((occurrence) => [occurrence.start, occurrence.end]),
    [
      [65, 66],
      [68, 69],
    ],
  );

  const viewSource =
    "CREATE TABLE t (a INT); CREATE VIEW v1 AS SELECT t.a FROM t; CREATE VIEW db.v2 AS SELECT t.a FROM t; DROP VIEW v1, db.v2;";
  const viewAnalysis = analyze(viewSource);
  const viewDeclarations = viewAnalysis.declarations;
  assert.deepEqual(occ(viewSource, viewAnalysis.occurrences), [
    ["v1", viewDeclarations[2]?.key],
    ["v2", viewDeclarations[3]?.key],
  ]);
  // View FROM items remain references, unchanged by the occurrences slice.
  assert.deepEqual(
    viewAnalysis.references.map((reference) => text(viewSource, reference)),
    ["t", "t"],
  );
});

test("RENAME TABLE sources are occurrences and destinations declarations, atomically", () => {
  const source = "CREATE TABLE a (x INT); CREATE TABLE c (y INT); RENAME TABLE a TO b, c TO d;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const [aTable, , cTable, , bTable, dTable] = analysis.declarations;
  assert.deepEqual(occ(source, analysis.occurrences), [
    ["a", aTable?.key],
    ["c", cTable?.key],
  ]);
  assert.deepEqual(
    (analysis.occurrences ?? []).map((occurrence) => [occurrence.start, occurrence.end]),
    [
      [61, 62],
      [69, 70],
    ],
  );
  // Destinations are declarations, never occurrences.
  assert.equal(bTable?.kind, "table");
  assert.equal(dTable?.kind, "table");

  // A refused multi-pair rename is atomic: no source occurrences at all.
  const refused = analyze(
    "CREATE TABLE a (x INT); CREATE TABLE b (y INT); RENAME TABLE a TO b, b TO a;",
  );
  assert.equal(refused.occurrences, undefined);

  // A swap through a third name applies atomically: every source is an occurrence.
  const swapSource =
    "CREATE TABLE a (x INT); CREATE TABLE b (y INT); RENAME TABLE a TO tmp, b TO a, tmp TO b;";
  const swap = analyze(swapSource);
  assert.deepEqual(
    occ(swapSource, swap.occurrences).map(([span]) => span),
    ["a", "b", "tmp"],
  );
});

test("occurrences stay out of closed, refused and external statements", () => {
  // An ALTER action outside the minimal whitelist keeps the accepted document-wide closure,
  // which suppresses occurrences too; whitelisted ALTER occurrences are pinned in
  // language-service-alter.test.ts.
  const closed = analyze(
    "CREATE TABLE t (a INT, PRIMARY KEY (a)); ALTER TABLE t MODIFY COLUMN a BIGINT; CREATE INDEX ci ON t (a); DROP TABLE t;",
  );
  assert.equal(closed.occurrences, undefined);

  // Refused statements convert nothing: the duplicate index emits nothing, the first does.
  const refusedSource =
    "CREATE TABLE t (a INT); CREATE INDEX ci ON t (a); CREATE INDEX ci ON t (a);";
  const refused = analyze(refusedSource);
  assert.equal(refused.diagnostics.length, 1);
  assert.deepEqual(occ(refusedSource, refused.occurrences), [
    ["t", '[null,null,"t"]'],
    ["a", '[null,null,"t","a"]'],
  ]);

  // External binding stays closed: no occurrence binds a DECLARE EXTERNAL TABLE name.
  const external = analyze(
    "DECLARE EXTERNAL TABLE db.e (id INT); CREATE INDEX ci ON db.e (id); DROP TABLE db.e;",
  );
  assert.equal(external.occurrences, undefined);
});

test("invalid declarations keep fail-closed rules and occurrences confer no eligibility", () => {
  const long65 = "a".repeat(65);
  const source = `CREATE TABLE ${long65} (a INT, PRIMARY KEY (a));`;
  const analysis = analyze(source);
  // Declarations stay base-only (the existing push-time rule), unchanged by occurrences.
  assert.deepEqual(
    analysis.declarations.map((declaration) => Object.keys(declaration).sort()),
    [
      ["key", "selection"],
      ["key", "selection"],
    ],
  );
  // The occurrence is keyed consistently with the declaration but carries only
  // {start, end, key}: no nameKey, so renameTarget cannot select it.
  assert.deepEqual(occ(source, analysis.occurrences), [
    ["a", JSON.stringify([null, null, long65, "a"])],
  ]);
  for (const occurrence of analysis.occurrences ?? []) {
    assert.deepEqual(Object.keys(occurrence).sort(), ["end", "key", "start"]);
  }
});

test("occurrence keys are equal opaque keys across context documents", () => {
  const source = "CREATE INDEX ci ON t (a);";
  const analysis = analyze(source, { documents: ["CREATE TABLE t (a INT);"] });
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(occ(source, analysis.occurrences), [
    ["t", '[null,null,"t"]'],
    ["a", '[null,null,"t","a"]'],
  ]);
  // The context document's own declarations build the same keys, so core grouping works
  // across documents through equal opaque keys.
  const context = analyze("CREATE TABLE t (a INT);");
  assert.deepEqual(
    context.declarations.map((declaration) => declaration.key),
    ['[null,null,"t"]', '[null,null,"t","a"]'],
  );
});

test("key-first key lists group with their column declarations through later renames", () => {
  // The key list is walked BEFORE the column declaration in source order. The occurrence key
  // defers its whole lifetime lookup to assembly, so it still reads the traveling column
  // declaration's final key — the walk-order regression this suite pins.
  const cases = [
    {
      column: 1,
      source: "CREATE TABLE t (PRIMARY KEY (a), a INT); RENAME TABLE t TO u;",
      span: [29, 30],
    },
    {
      column: 1,
      source: "CREATE TABLE t (UNIQUE KEY uq (a), a INT); RENAME TABLE t TO u;",
      span: [31, 32],
    },
    {
      column: 1,
      source: "CREATE TABLE t (INDEX ix (a), a INT); RENAME TABLE t TO u;",
      span: [26, 27],
    },
    {
      column: 3,
      source:
        "CREATE TABLE p (id INT, PRIMARY KEY (id)); CREATE TABLE t (FOREIGN KEY (a) REFERENCES p (id), a INT); RENAME TABLE t TO u;",
      span: [72, 73],
    },
  ] as const;
  for (const { column, source, span } of cases) {
    const analysis = analyze(source);
    assert.deepEqual(analysis.diagnostics, []);
    const occurrence = (analysis.occurrences ?? []).find(
      (candidate) => candidate.start === span[0] && candidate.end === span[1],
    );
    assert.ok(occurrence, `occurrence at ${span} in ${source}`);
    assert.equal(text(source, occurrence), "a");
    const declaration = analysis.declarations[column]!;
    // Opaque-key equality with the traveling column declaration: the live final key, no suffix.
    assert.equal(occurrence.key, '[null,null,"u","a"]');
    assert.equal(occurrence.key, declaration.key);
    // Core rename grouping sees both the key-list token and the declaration selection.
    assert.deepEqual(
      renameSpans(declaration.key, analysis).map((span2) => [span2.start, span2.end]),
      [
        [span[0], span[1]],
        [declaration.selection.start, declaration.selection.end],
      ],
    );
  }
});

test("key-first key lists carry their declarations' ended suffix through drops", () => {
  const cases = [
    {
      column: 1,
      source: "CREATE TABLE t (PRIMARY KEY (a), a INT); DROP TABLE t;",
      span: [29, 30],
    },
    {
      column: 1,
      source: "CREATE TABLE t (INDEX ix (a), a INT); DROP TABLE t;",
      span: [26, 27],
    },
    {
      column: 3,
      source:
        "CREATE TABLE p (id INT, PRIMARY KEY (id)); CREATE TABLE t (FOREIGN KEY (a) REFERENCES p (id), a INT); DROP TABLE t;",
      span: [72, 73],
    },
  ] as const;
  for (const { column, source, span } of cases) {
    const analysis = analyze(source);
    assert.deepEqual(analysis.diagnostics, []);
    const occurrence = (analysis.occurrences ?? []).find(
      (candidate) => candidate.start === span[0] && candidate.end === span[1],
    );
    assert.ok(occurrence, `occurrence at ${span} in ${source}`);
    const declaration = analysis.declarations[column]!;
    // The ended key, source-hash suffix included, equals the ended declaration's key.
    assert.ok(occurrence.key.startsWith('[null,null,"t","a"]#'));
    assert.equal(occurrence.key, declaration.key);
    assert.deepEqual(
      renameSpans(declaration.key, analysis).map((span2) => [span2.start, span2.end]),
      [
        [span[0], span[1]],
        [declaration.selection.start, declaration.selection.end],
      ],
    );
  }
});

test("column-first controls and plain key-first grouping are unchanged", () => {
  // Column-first already read the declared lifetime at walk time; the deferral must not change it.
  const renamed = analyze("CREATE TABLE t (a INT, PRIMARY KEY (a)); RENAME TABLE t TO u;");
  assert.deepEqual(renamed.diagnostics, []);
  const renamedOccurrence = renamed.occurrences!.find((o) => o.start === 36)!;
  assert.equal(renamedOccurrence.key, '[null,null,"u","a"]');
  assert.equal(renamedOccurrence.key, renamed.declarations[1]!.key);
  assert.deepEqual(
    renameSpans(renamed.declarations[1]!.key, renamed).map((span) => [span.start, span.end]),
    [
      [16, 17],
      [36, 37],
    ],
  );

  const dropped = analyze("CREATE TABLE t (a INT, PRIMARY KEY (a)); DROP TABLE t;");
  const droppedOccurrence = dropped.occurrences!.find((o) => o.start === 36)!;
  assert.equal(droppedOccurrence.key, dropped.declarations[1]!.key);
  assert.ok(droppedOccurrence.key.startsWith('[null,null,"t","a"]#'));
  assert.deepEqual(
    renameSpans(dropped.declarations[1]!.key, dropped).map((span) => [span.start, span.end]),
    [
      [16, 17],
      [36, 37],
    ],
  );

  // Key-first with no later rename or drop: the plain key already equaled the live declaration.
  const plain = analyze("CREATE TABLE t (PRIMARY KEY (a), a INT);");
  const plainOccurrence = plain.occurrences!.find((o) => o.start === 29)!;
  assert.equal(plainOccurrence.key, '[null,null,"t","a"]');
  assert.equal(plainOccurrence.key, plain.declarations[1]!.key);
  assert.deepEqual(
    renameSpans(plain.declarations[1]!.key, plain).map((span) => [span.start, span.end]),
    [
      [29, 30],
      [33, 34],
    ],
  );
});

test("occurrence gating follows the selected diagnostic mode, not raw replay", () => {
  const source = "CREATE INDEX ci ON t (a);";
  // No context: the local script diagnostics SUPPRESS an absence whose target the document
  // nowhere declares (another document may declare it), so the statement converts and the
  // occurrences keep their plain written keys.
  const local = analyze(source);
  assert.deepEqual(local.diagnostics, []);
  assert.deepEqual(occ(source, local.occurrences), [
    ["t", '[null,null,"t"]'],
    ["a", '[null,null,"t","a"]'],
  ]);
  // Explicit documents: [] runs the RAW combined replay: the same absence is a visible
  // current-document diagnostic and gates the statement — no occurrence.
  const raw = analyze(source, { documents: [] });
  assert.equal(raw.diagnostics.length, 1);
  assert.match(raw.diagnostics[0]!.message, /no earlier CREATE TABLE declares the table/);
  assert.equal(raw.occurrences, undefined);
  // A real context declares t, so the combined replay applies the statement: the same
  // plain-key occurrences, grouping with the context document's declaration keys (pinned in
  // the cross-document test above).
  const contextual = analyze(source, { documents: ["CREATE TABLE t (a INT);"] });
  assert.deepEqual(contextual.diagnostics, []);
  assert.deepEqual(occ(source, contextual.occurrences), [
    ["t", '[null,null,"t"]'],
    ["a", '[null,null,"t","a"]'],
  ]);

  // Visible failures still suppress occurrences in no-context mode: the gate is neither
  // tightened to raw local replay nor loosened.
  const forward = analyze("CREATE INDEX ci ON t (a); CREATE TABLE t (a INT);");
  assert.equal(forward.diagnostics.length, 1);
  assert.equal(forward.occurrences, undefined);

  const caseVariant = analyze("CREATE TABLE T (a INT); CREATE INDEX ci ON t (a);");
  assert.equal(caseVariant.diagnostics.length, 1);
  assert.match(caseVariant.diagnostics[0]!.message, /spellings differ only by case/);
  assert.equal(caseVariant.occurrences, undefined);

  const postDropSource = "CREATE TABLE t (a INT); DROP TABLE t; CREATE INDEX ci ON t (a);";
  const postDrop = analyze(postDropSource);
  assert.equal(postDrop.diagnostics.length, 1);
  // Only the applied DROP target occurrence survives; the post-drop CREATE INDEX converts
  // nothing, and the drop occurrence still groups with its ended declaration.
  assert.deepEqual(
    (postDrop.occurrences ?? []).map((occurrence) => [occurrence.start, occurrence.end]),
    [[35, 36]],
  );
  assert.deepEqual(occ(postDropSource, postDrop.occurrences), [
    ["t", postDrop.declarations[0]!.key],
  ]);
});
