// The names ALTER TABLE declares, references and uses: added, changed, renamed and dropped
// columns, keys and foreign keys, on managed tables and on the placeholder of a relation another
// document declares, with atomic refusal and the fail-closed rules of an ambiguous target.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import { completionCandidates, referenceAt, renameSpans } from "@uncutsql/core";
import type { SchemaCompletion, SchemaReference } from "@uncutsql/core";

import { toDatabaseSchema } from "../src/database.ts";
import { schema } from "../src/grammar.ts";
import { languageService } from "../src/language-service.ts";
import { trivia } from "../src/tokens.ts";

const { analyze } = languageService;
const parser = document(schema, trivia);

const text = (source: string, span: { end: number; start: number }) =>
  source.slice(span.start, span.end);

/** Occurrences as [start, end, span text, key] tuples, in document order. */
const occ = (source: string, occurrences: readonly SchemaReference[] | undefined) =>
  (occurrences ?? []).map((occurrence) => [
    occurrence.start,
    occurrence.end,
    text(source, occurrence),
    occurrence.key,
  ]);

/** The replayed schema of a source, for subject cross-checks. */
const replayed = (source: string) => {
  const parsed = Effect.runSync(Effect.result(parser.decodeWithSourceMap(source)));
  assert.equal(parsed._tag, "Success");
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parsed.success.value)));
  assert.equal(result._tag, "Success");
  return result.success;
};

test("ADD COLUMN declares the added column with its subject; target and AFTER column are occurrences", () => {
  const source = "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT AFTER a;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(occ(source, analysis.occurrences), [
    [36, 37, "t", '[null,null,"t"]'],
    [61, 62, "a", '[null,null,"t","a"]'],
  ]);
  const added = analysis.declarations[2]!;
  assert.deepEqual(added, {
    key: '[null,null,"t","b"]',
    kind: "column",
    nameKey: '["foldAscii","b"]',
    scope: '[null,null,"t"]',
    selection: { end: 50, start: 49 },
    subject: { column: { key: "b", table: { name: "t" } } },
    text: "b",
  });
  // Core rename grouping sees the ALTER target with the table declaration and the AFTER column
  // with its declaration.
  assert.deepEqual(
    renameSpans('[null,null,"t"]', analysis).map((span) => [span.start, span.end]),
    [
      [13, 14],
      [36, 37],
    ],
  );
  assert.deepEqual(
    renameSpans('[null,null,"t","a"]', analysis).map((span) => [span.start, span.end]),
    [
      [16, 17],
      [61, 62],
    ],
  );
  // The subject matches the replayed schema: toDatabaseSchema applies the ALTER and holds column
  // b on table t, the identity the subject claims.
  const schema = replayed(source);
  const table = schema.tables.find((candidate) => candidate.identity.name === "t")!;
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ["a", "b"],
  );
  assert.deepEqual(added.subject, { column: { key: "b", table: { name: "t" } } });
});

test("ADD COLUMN with FIRST names no AFTER column; a qualified target keeps the qualifier out of the span", () => {
  const first = analyze("CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT FIRST;");
  assert.deepEqual(first.diagnostics, []);
  assert.deepEqual(
    occ("CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT FIRST;", first.occurrences).map(
      ([, , span]) => span,
    ),
    ["t"],
  );

  const source = "CREATE TABLE db.t (a INT); ALTER TABLE db.t ADD COLUMN b INT;";
  const qualified = analyze(source);
  assert.deepEqual(qualified.diagnostics, []);
  // The occurrence span is the final token only; the qualifier db is never part of it.
  assert.deepEqual(occ(source, qualified.occurrences), [[42, 43, "t", '[null,"db","t"]']]);
  const added = qualified.declarations[2]!;
  assert.equal(added.key, '[null,"db","t","b"]');
  assert.equal(added.scope, '[null,"db","t"]');
  assert.deepEqual(added.subject, { column: { key: "b", table: { name: "t", schema: "db" } } });
});

test("ADD COLUMN is atomic and left-to-right within the statement", () => {
  // A duplicate column refuses the whole statement: no occurrence, no declaration from it.
  const duplicateSource =
    "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT, ADD COLUMN b INT;";
  const duplicate = analyze(duplicateSource);
  assert.equal(duplicate.diagnostics.length, 1);
  assert.match(duplicate.diagnostics[0]!.message, /column b already exists/);
  assert.equal(duplicate.occurrences, undefined);
  assert.deepEqual(
    duplicate.declarations.map((declaration) => text(duplicateSource, declaration.selection)),
    ["t", "a"],
  );

  // Left to right: a later action's key list reads the column an earlier action declared.
  const source = "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT, ADD PRIMARY KEY (b);";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const added = analysis.declarations[2]!;
  assert.equal(text(source, added.selection), "b");
  assert.deepEqual(occ(source, analysis.occurrences), [
    [36, 37, "t", '[null,null,"t"]'],
    [73, 74, "b", added.key],
  ]);
  assert.deepEqual(
    renameSpans(added.key, analysis).map((span) => [span.start, span.end]),
    [
      [49, 50],
      [73, 74],
    ],
  );

  // AFTER reads the column the same statement declared earlier.
  const multiSource =
    "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT, ADD COLUMN c INT AFTER b;";
  const multi = analyze(multiSource);
  assert.deepEqual(multi.diagnostics, []);
  const b = multi.declarations[2]!;
  assert.deepEqual(occ(multiSource, multi.occurrences), [
    [36, 37, "t", '[null,null,"t"]'],
    [79, 80, "b", b.key],
  ]);
});

test("ADD PRIMARY KEY and ADD INDEX read bare key columns only, with exact spans and no completion site", () => {
  const pkSource = "CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD PRIMARY KEY (a, b(4) DESC);";
  const pk = analyze(pkSource);
  assert.deepEqual(pk.diagnostics, []);
  // Prefix length (4) and order DESC are outside the spans.
  assert.deepEqual(occ(pkSource, pk.occurrences), [
    [43, 44, "t", '[null,null,"t"]'],
    [62, 63, "a", '[null,null,"t","a"]'],
    [65, 66, "b", '[null,null,"t","b"]'],
  ]);

  const indexSource =
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD INDEX ix (a, (b + 1)), ADD UNIQUE INDEX uq (b);";
  const index = analyze(indexSource);
  assert.deepEqual(index.diagnostics, []);
  // The functional term (b + 1) and the index names ix/uq name no occurrence.
  assert.deepEqual(occ(indexSource, index.occurrences), [
    [43, 44, "t", '[null,null,"t"]'],
    [59, 60, "a", '[null,null,"t","a"]'],
    [93, 94, "b", '[null,null,"t","b"]'],
  ]);
  // No completion site: ALTER outlines nothing, so no index symbol appears.
  assert.deepEqual(
    index.symbols.map((symbol) => symbol.kind),
    ["table"],
  );

  // Atomic refusal: a duplicate key or index name in the statement converts nothing.
  const dupPk = analyze(
    "CREATE TABLE t (a INT); ALTER TABLE t ADD PRIMARY KEY (a), ADD PRIMARY KEY (a);",
  );
  assert.equal(dupPk.diagnostics.length, 1);
  assert.equal(dupPk.occurrences, undefined);
  const dupIndex = analyze(
    "CREATE TABLE t (a INT); ALTER TABLE t ADD INDEX ix (a), ADD INDEX ix (a);",
  );
  assert.equal(dupIndex.diagnostics.length, 1);
  assert.match(dupIndex.diagnostics[0]!.message, /Index name ix is used twice/);
  assert.equal(dupIndex.occurrences, undefined);
});

test("ADD FOREIGN KEY reads local columns as occurrences and the parent as references", () => {
  const source =
    "CREATE TABLE p (id INT, PRIMARY KEY (id)); CREATE TABLE t (a INT); ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id);";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(occ(source, analysis.occurrences), [
    [37, 39, "id", '[null,null,"p","id"]'], // p's own PRIMARY KEY, from CREATE TABLE
    [79, 80, "t", '[null,null,"t"]'], // the ALTER target
    [112, 113, "a", '[null,null,"t","a"]'], // the local foreign key column
  ]);
  // The parent and the referenced column are references, not occurrences.
  assert.deepEqual(
    analysis.references.map((reference) => [
      reference.start,
      reference.end,
      text(source, reference),
      reference.key,
      reference.selection && text(source, reference.selection),
    ]),
    [
      [126, 127, "p", '[null,null,"p"]', "p"],
      [129, 131, "id", '[null,null,"p","id"]', undefined],
    ],
  );
  assert.equal(referenceAt(analysis, 112), undefined); // local column: occurrence only
  assert.equal(referenceAt(analysis, 129)?.key, '[null,null,"p","id"]'); // referenced: reference only
  assert.deepEqual(
    renameSpans('[null,null,"t","a"]', analysis).map((span) => [span.start, span.end]),
    [
      [59, 60],
      [112, 113],
    ],
  );

  // A parent without a required key refuses the statement visibly: nothing from the ALTER.
  const refusedSource =
    "CREATE TABLE p (id INT); CREATE TABLE t (a INT); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p (id);";
  const refused = analyze(refusedSource);
  assert.equal(refused.diagnostics.length, 1);
  assert.match(refused.diagnostics[0]!.message, /has no primary key or unique index/);
  assert.equal(refused.occurrences, undefined);
  assert.deepEqual(refused.references, []);
});

/** The spans a rename of `key` edits, as their texts and offsets. */
const renamed = (source: string, key: string) =>
  renameSpans(key, analyze(source)).map((span) => [text(source, span), span.start]);

/** The offsets of every whole-word `name` in `source`. */
const offsets = (source: string, name: string) =>
  [...source.matchAll(new RegExp(`\\b${name}\\b`, "g"))].map((match) => [name, match.index]);

/** The declarations of the columns named `name`, in document order. */
const columnsNamed = (source: string, name: string) =>
  analyze(source).declarations.filter(
    (declaration) => text(source, declaration.selection) === name,
  );

test("MODIFY COLUMN and the default actions are occurrences of the column, AFTER too", () => {
  const source =
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t MODIFY COLUMN a BIGINT AFTER b; ALTER TABLE t ALTER COLUMN a SET DEFAULT 1, ALTER COLUMN b DROP DEFAULT; CREATE INDEX i ON t (a);";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.equal(analysis.declarations.length, 3);
  const [, a, b] = analysis.declarations;
  assert.deepEqual(renamed(source, a!.key), offsets(source, "a"));
  assert.deepEqual(renamed(source, b!.key), offsets(source, "b"));
  assert.deepEqual(a!.subject, { column: { key: "a", table: { name: "t" } } });
});

test("CHANGE COLUMN under the same name declares nothing new", () => {
  // MySQL compares column names case-insensitively.
  for (const next of ["a", "A"]) {
    const source = `CREATE TABLE t (a INT); ALTER TABLE t CHANGE COLUMN a ${next} BIGINT;`;
    const analysis = analyze(source);
    assert.deepEqual(analysis.diagnostics, [], next);
    assert.equal(analysis.declarations.length, 2, next);
    const key = analysis.declarations[1]!.key;
    assert.equal(key, '[null,null,"t","a"]');
    assert.deepEqual(
      (analysis.occurrences ?? []).slice(1).map((occurrence) => occurrence.key),
      [key, key],
      next,
    );
  }
});

test("CHANGE COLUMN and RENAME COLUMN end the old lifetime and declare the new name", () => {
  for (const action of ["CHANGE COLUMN a c BIGINT AFTER b", "RENAME COLUMN a TO c"]) {
    const source = `CREATE TABLE p (x INT, PRIMARY KEY (x)); CREATE TABLE t (a INT, b INT); ALTER TABLE t ${action}; CREATE INDEX i ON t (c); ALTER TABLE t ADD FOREIGN KEY (c) REFERENCES p (x);`;
    const analysis = analyze(source);
    assert.deepEqual(analysis.diagnostics, [], action);
    const [old] = columnsNamed(source, "a");
    const [added] = columnsNamed(source, "c");
    assert.ok(old!.key.startsWith('[null,null,"t","a"]#'), action);
    assert.equal("kind" in old!, false);
    assert.equal("subject" in old!, false);
    assert.deepEqual(
      added,
      {
        key: '[null,null,"t","c"]',
        kind: "column",
        nameKey: '["foldAscii","c"]',
        scope: '[null,null,"t"]',
        selection: added!.selection,
        subject: { column: { key: "c", table: { name: "t" } } },
        text: "c",
      },
      action,
    );
    // The old name's spans keep the ended key; the new name's include the later uses.
    assert.deepEqual(renamed(source, old!.key), offsets(source, "a"), action);
    assert.deepEqual(renamed(source, added!.key), offsets(source, "c"), action);
  }
});

test("DROP COLUMN ends the lifetime, and a later column of the name is a new one", () => {
  const source =
    "CREATE TABLE t (a INT, b INT); CREATE INDEX i ON t (a); ALTER TABLE t DROP COLUMN a; ALTER TABLE t ADD COLUMN a INT; CREATE INDEX j ON t (a);";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const [first, second] = columnsNamed(source, "a");
  assert.ok(first!.key.startsWith('[null,null,"t","a"]#'));
  assert.equal("kind" in first!, false);
  assert.equal("subject" in first!, false);
  assert.equal(second!.key, '[null,null,"t","a"]');
  assert.deepEqual(second!.subject, { column: { key: "a", table: { name: "t" } } });
  const all = offsets(source, "a");
  assert.deepEqual(renamed(source, first!.key), all.slice(0, 3));
  assert.deepEqual(renamed(source, second!.key), all.slice(3));
});

test("one statement swaps names and reuses a dropped one, as the table was before it", () => {
  const source =
    "CREATE TABLE t (a INT, b INT, c INT); ALTER TABLE t RENAME COLUMN a TO b, RENAME COLUMN b TO a, DROP COLUMN c, ADD COLUMN c INT; CREATE INDEX i ON t (a, b, c);";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  for (const name of ["a", "b", "c"]) {
    const [first, second] = columnsNamed(source, name);
    const all = offsets(source, name);
    const before = renamed(source, first!.key).map(([, at]) => at);
    const after = renamed(source, second!.key).map(([, at]) => at);
    assert.notEqual(first!.key, second!.key, name);
    assert.deepEqual(
      [...before, ...after].sort((x, y) => Number(x) - Number(y)),
      all.map(([, at]) => at),
      name,
    );
    assert.equal(after.length, 2, name);
  }
});

test("a context-declared target's renamed column declares without a managed subject", () => {
  const context = { documents: ["CREATE TABLE t (a INT, z INT);"] };
  const source = "ALTER TABLE t RENAME COLUMN a TO c; ALTER TABLE t DROP COLUMN c;";
  const analysis = analyze(source, context);
  assert.deepEqual(analysis.diagnostics, []);
  const [added] = analysis.declarations;
  assert.equal(analysis.declarations.length, 1);
  assert.ok(added!.key.startsWith('[null,null,"t","c"]#'));
  assert.equal("subject" in added!, false);
  assert.equal(analysis.occurrences![1]!.key, '[null,null,"t","a"]');
});

test("actions on indexes, constraints and the charset keep the document's graph", () => {
  for (const action of [
    "ADD CONSTRAINT ch CHECK (a > 0)",
    "DROP CHECK ck",
    "DROP PRIMARY KEY",
    "DROP INDEX ix",
    "DROP FOREIGN KEY fk",
    "RENAME INDEX ix TO iy",
    "DEFAULT CHARACTER SET utf8mb4",
  ]) {
    const source = `CREATE TABLE p (id INT, PRIMARY KEY (id)); CREATE TABLE t (a INT, CONSTRAINT ck CHECK (a > 0), PRIMARY KEY (a), INDEX ix (a), CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id)); ALTER TABLE t ADD COLUMN b INT, ${action}, MODIFY COLUMN a INT NOT NULL;`;
    const analysis = analyze(source);
    assert.deepEqual(analysis.diagnostics, [], action);
    assert.equal(analysis.declarations.length, 5, action);
    assert.equal(analysis.references.length, 2, action);
    // The target and the modified column; the action itself adds no use.
    assert.deepEqual(
      occ(source, analysis.occurrences)
        .filter(([start]) => Number(start) > source.indexOf("ALTER TABLE"))
        .map(([, , written]) => written),
      ["t", "a"],
      action,
    );
  }
});

test("a refused statement changes no column", () => {
  const source =
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t DROP COLUMN a, DROP COLUMN z; CREATE INDEX i ON t (a);";
  const analysis = analyze(source);
  assert.equal(analysis.diagnostics.length, 1);
  assert.equal(analysis.declarations[1]!.key, '[null,null,"t","a"]');
  assert.deepEqual(
    renamed(source, '[null,null,"t","a"]'),
    offsets(source, "a").slice(0, 1).concat(offsets(source, "a").slice(2)),
  );
});

test("local create, alter, drop and rename sequences group through ended and traveling lifetimes", () => {
  // Create, alter, drop: the ALTER target and DROP target occurrences carry the ended key, equal
  // to the ended table declaration; the added column's declaration ends with it.
  const source = "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT; DROP TABLE t;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const [table, , added] = analysis.declarations;
  assert.ok(table!.key.startsWith('[null,null,"t"]#'));
  assert.deepEqual(occ(source, analysis.occurrences), [
    [36, 37, "t", table!.key],
    [67, 68, "t", table!.key],
  ]);
  assert.ok(added!.key.startsWith('[null,null,"t","b"]#'));
  assert.equal("kind" in added!, false);
  assert.equal("subject" in added!, false);

  // Rename destination: the ALTER on the new name declares into the traveling relation.
  const renamedSource =
    "CREATE TABLE t (a INT); RENAME TABLE t TO u; ALTER TABLE u ADD COLUMN b INT;";
  const renamed = analyze(renamedSource);
  assert.deepEqual(renamed.diagnostics, []);
  const destination = renamed.declarations.find(
    (declaration) => declaration.key === '[null,null,"u"]',
  )!;
  const addedUnderU = renamed.declarations[3]!;
  assert.equal(addedUnderU.key, '[null,null,"u","b"]');
  assert.deepEqual(addedUnderU.subject, { column: { key: "b", table: { name: "u" } } });
  assert.deepEqual(occ(renamedSource, renamed.occurrences), [
    [37, 38, "t", renamed.declarations[0]!.key],
    [57, 58, "u", destination.key],
  ]);

  // Renamed away and dropped targets are visible local failures: nothing from the ALTER.
  for (const refusedSource of [
    "CREATE TABLE t (a INT); RENAME TABLE t TO u; ALTER TABLE t ADD COLUMN b INT;",
    "CREATE TABLE t (a INT); DROP TABLE t; ALTER TABLE t ADD COLUMN b INT;",
  ]) {
    const refused = analyze(refusedSource);
    assert.equal(refused.diagnostics.length, 1, refusedSource);
    assert.equal(
      (refused.occurrences ?? []).some((o) => o.start >= refusedSource.indexOf("ALTER")),
      false,
    );
    assert.equal(
      refused.declarations.some(
        (declaration) => text(refusedSource, declaration.selection) === "b",
      ),
      false,
    );
  }
});

test("context-declared targets use the external placeholder: plain keys, no managed subject", () => {
  const context = { documents: ["CREATE TABLE t (a INT);"] };
  const source = "ALTER TABLE t ADD COLUMN b INT AFTER a;";
  const analysis = analyze(source, context);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(occ(source, analysis.occurrences), [
    [12, 13, "t", '[null,null,"t"]'],
    [37, 38, "a", '[null,null,"t","a"]'],
  ]);
  // Exactly one declaration: the added column, with metadata but no managed subject.
  assert.equal(analysis.declarations.length, 1);
  const added = analysis.declarations[0]!;
  assert.deepEqual(added, {
    key: '[null,null,"t","b"]',
    kind: "column",
    nameKey: '["foldAscii","b"]',
    scope: '[null,null,"t"]',
    selection: { end: 26, start: 25 },
    text: "b",
  });
  assert.equal("subject" in added, false);
  // Equal opaque keys across documents: the ALTER's uses carry the very keys the context
  // document's declarations build.
  const contextAnalysis = analyze("CREATE TABLE t (a INT);");
  assert.deepEqual(
    contextAnalysis.declarations.map((declaration) => declaration.key),
    ['[null,null,"t"]', '[null,null,"t","a"]'],
  );
  assert.equal(analysis.occurrences![0]!.key, contextAnalysis.declarations[0]!.key);
  assert.equal(analysis.occurrences![1]!.key, contextAnalysis.declarations[1]!.key);

  // Two ALTERs on the context relation group through the shared placeholder.
  const twoSource = "ALTER TABLE t ADD COLUMN b INT; ALTER TABLE t ADD INDEX ix (b);";
  const two = analyze(twoSource, context);
  assert.deepEqual(two.diagnostics, []);
  assert.equal(two.declarations.length, 1);
  assert.deepEqual(occ(twoSource, two.occurrences), [
    [12, 13, "t", '[null,null,"t"]'],
    [44, 45, "t", '[null,null,"t"]'],
    [60, 61, "b", two.declarations[0]!.key],
  ]);

  // A rename of the placeholder declares its destination and columns, without managed subjects.
  const renameSource = "ALTER TABLE t ADD COLUMN b INT; RENAME TABLE t TO u;";
  const renamed = analyze(renameSource, context);
  assert.deepEqual(renamed.diagnostics, []);
  assert.deepEqual(
    renamed.declarations.map((declaration) => [
      declaration.key,
      declaration.kind,
      "subject" in declaration,
    ]),
    [
      ['[null,null,"u","b"]', "column", false],
      ['[null,null,"u"]', "table", false],
    ],
  );
  // The source token still names the context relation, so a rename of it edits both.
  assert.deepEqual(occ(renameSource, renamed.occurrences), [
    [12, 13, "t", '[null,null,"t"]'],
    [45, 46, "t", '[null,null,"t"]'],
  ]);

  // Dropping the context relation ends the placeholder's declarations with the ended suffix.
  const dropSource = "ALTER TABLE t ADD COLUMN b INT; DROP TABLE t;";
  const dropped = analyze(dropSource, context);
  assert.deepEqual(dropped.diagnostics, []);
  const ended = dropped.declarations[0]!;
  assert.ok(ended.key.startsWith('[null,null,"t","b"]#'));
  assert.equal("kind" in ended, false);
  assert.equal("subject" in ended, false);
});

/** Each declaration as [span text, key, kind, has a subject]. */
const rows = (source: string) =>
  analyze(source).declarations.map((declaration) => [
    text(source, declaration.selection),
    declaration.key,
    declaration.kind,
    "subject" in declaration,
  ]);

test("without a context, CHANGE and RENAME COLUMN of another document's table declare the name", () => {
  for (const action of ["CHANGE COLUMN a c BIGINT", "RENAME COLUMN a TO c"]) {
    const source = `ALTER TABLE t ${action};`;
    assert.deepEqual(rows(source), [["c", '[null,null,"t","c"]', "column", false]], action);
  }
});

test("RENAME TABLE of a table declared nowhere declares the destination without subjects", () => {
  const source = "RENAME TABLE t TO u; ALTER TABLE u ADD COLUMN b INT;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(rows(source), [
    ["u", '[null,null,"u"]', "table", false],
    ["b", '[null,null,"u","b"]', "column", false],
  ]);
  assert.deepEqual(occ(source, analysis.occurrences), [
    [13, 14, "t", analysis.occurrences![0]!.key],
    [33, 34, "u", '[null,null,"u"]'],
  ]);
  assert.equal(analysis.occurrences![0]!.key, '[null,null,"t"]');
});

test("rename of a column of a table another document declares", () => {
  const source = "ALTER TABLE t ADD COLUMN c INT; CREATE INDEX i ON t (c); RENAME TABLE t TO u;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    renamed(source, analysis.declarations[0]!.key).map(([, at]) => at),
    offsets(source, "c").map(([, at]) => at),
  );
  assert.deepEqual(
    analysis.declarations.filter((item) => item.kind !== undefined).map((item) => item.key),
    ['[null,null,"u","c"]', '[null,null,"u"]'],
  );
});

test("one RENAME TABLE gives a subject to the local destination only", () => {
  const source = "CREATE TABLE a (x INT); RENAME TABLE a TO b, t TO u;";
  assert.deepEqual(
    rows(source).filter(([name]) => name === "b" || name === "u"),
    [
      ["b", '[null,null,"b"]', "table", true],
      ["u", '[null,null,"u"]', "table", false],
    ],
  );
});

test("nowhere-declared targets declare on a placeholder; the selected mode gate decides", () => {
  const source = "ALTER TABLE t ADD COLUMN b INT AFTER a;";
  // No context: the local diagnostics suppress the absence (another document may declare t), so
  // the statement declares on a placeholder, with plain keys and no subject.
  const local = analyze(source);
  assert.deepEqual(local.diagnostics, []);
  assert.deepEqual(occ(source, local.occurrences), [
    [12, 13, "t", '[null,null,"t"]'],
    [37, 38, "a", '[null,null,"t","a"]'],
  ]);
  assert.deepEqual(rows(source), [["b", '[null,null,"t","b"]', "column", false]]);
  assert.deepEqual(local.references, []);

  // Explicit documents: [] runs the raw combined replay: the absence is a visible diagnostic and
  // gates the statement — no use at all.
  const raw = analyze(source, { documents: [] });
  assert.equal(raw.diagnostics.length, 1);
  assert.match(raw.diagnostics[0]!.message, /not declared by an earlier statement/);
  assert.equal(raw.occurrences, undefined);
  assert.deepEqual(raw.declarations, []);

  // A forward reference is a visible local failure: nothing from the ALTER, and the later CREATE
  // still converts because the graph is open.
  const forwardSource = "ALTER TABLE t ADD COLUMN b INT; CREATE TABLE t (a INT);";
  const forward = analyze(forwardSource);
  assert.equal(forward.diagnostics.length, 1);
  assert.equal(forward.occurrences, undefined);
  assert.deepEqual(
    forward.declarations.map((declaration) => text(forwardSource, declaration.selection)),
    ["t", "a"],
  );
});

test("external, seeded, case and ambiguity targets are refused", () => {
  // An explicit DECLARE EXTERNAL TABLE target binds nothing.
  const externalSource = "DECLARE EXTERNAL TABLE db.t (id INT); ALTER TABLE db.t ADD COLUMN b INT;";
  const external = analyze(externalSource);
  assert.equal(external.occurrences, undefined);
  assert.deepEqual(external.declarations, []);
  assert.deepEqual(external.references, []);

  // A seeded external target behaves as one another document declares.
  const seededSource = "ALTER TABLE db.t ADD COLUMN b INT;";
  const declaring = "DECLARE EXTERNAL TABLE db.t (id INT NOT NULL, PRIMARY KEY (id));";
  const seeded = analyze(seededSource, {
    documents: [],
    externals: Effect.runSync(toDatabaseSchema(Effect.runSync(parser.decode(declaring))))
      .externals!,
  });
  const declared = analyze(seededSource, { documents: [declaring] });
  assert.equal(seeded.diagnostics.length, 1);
  assert.deepEqual(seeded, declared);
  assert.equal(seeded.occurrences, undefined);
  assert.deepEqual(seeded.declarations, []);

  // A live case variant fails visibly and gates the statement.
  const caseSource = "CREATE TABLE T (a INT); ALTER TABLE t ADD COLUMN b INT;";
  const caseVariant = analyze(caseSource);
  assert.equal(caseVariant.diagnostics.length, 1);
  assert.match(caseVariant.diagnostics[0]!.message, /spellings differ only by case/);
  assert.equal(caseVariant.occurrences, undefined);

  // A dropped case variant suppresses the absence diagnostic, yet the folded-name ambiguity
  // check still refuses the target: no use, no declaration, no phantom subject.
  const droppedCaseSource = "CREATE TABLE T (a INT); DROP TABLE T; ALTER TABLE t ADD COLUMN b INT;";
  const droppedCase = analyze(droppedCaseSource);
  assert.deepEqual(droppedCase.diagnostics, []);
  assert.deepEqual(
    occ(droppedCaseSource, droppedCase.occurrences).map(([, , span]) => span),
    ["T"], // only the DROP target occurrence survives
  );
  assert.equal(
    droppedCase.declarations.some(
      (declaration) => text(droppedCaseSource, declaration.selection) === "b",
    ),
    false,
  );

  // A target the document itself declares later reads as a local name (ADR 0036 Decision 6), not
  // another document's relation: refused even when the combined replay applied the statement.
  const laterSource = "ALTER TABLE t ADD COLUMN b INT; DROP TABLE t; CREATE TABLE t (a INT);";
  const later = analyze(laterSource, { documents: ["CREATE TABLE t (a INT);"] });
  assert.equal(
    later.occurrences?.some((o) => o.start < laterSource.indexOf("DROP")),
    false,
  );
  assert.equal(
    later.declarations.some((declaration) => text(laterSource, declaration.selection) === "b"),
    false,
  );
});

test("fail-closed metadata and view targets are preserved", () => {
  // A parser-accepted 65-code-point column keeps only its base key and selection.
  const long65 = "b".repeat(65);
  const source = `CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN ${long65} INT;`;
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const added = analysis.declarations[2]!;
  assert.deepEqual(Object.keys(added).sort(), ["key", "selection"]);
  assert.equal(added.key, JSON.stringify([null, null, "t", long65]));
  assert.deepEqual(occ(source, analysis.occurrences), [[36, 37, "t", '[null,null,"t"]']]);

  // A view target is refused by the replay visibly: nothing from the ALTER.
  const viewSource = "CREATE VIEW v AS SELECT 1 AS a; ALTER TABLE v ADD COLUMN b INT;";
  const view = analyze(viewSource);
  assert.equal(view.diagnostics.length, 1);
  assert.match(view.diagnostics[0]!.message, /v is a view/);
  assert.equal(view.occurrences, undefined);
  assert.deepEqual(
    view.declarations.map((declaration) => Object.keys(declaration).sort()),
    [["key", "selection"]],
  );
});

test("placeholder origin is preserved: every placeholder declaration stays subject-free", () => {
  const context = { documents: ["CREATE TABLE t (a INT);"] };
  // Consecutive ADD COLUMN: the second ALTER resolves the first's placeholder and must not gain
  // a managed subject (origin loss regression).
  const consecutiveSource = "ALTER TABLE t ADD COLUMN b INT; ALTER TABLE t ADD COLUMN c INT;";
  const consecutive = analyze(consecutiveSource, context);
  assert.deepEqual(consecutive.diagnostics, []);
  assert.deepEqual(
    consecutive.declarations.map((declaration) => declaration.key),
    ['[null,null,"t","b"]', '[null,null,"t","c"]'],
  );
  for (const declaration of consecutive.declarations) {
    assert.equal(declaration.kind, "column", declaration.key);
    assert.equal("subject" in declaration, false, declaration.key);
  }

  // ADD INDEX then ADD COLUMN: the index action creates the placeholder, and the column action
  // resolving it must not gain a subject either.
  const indexFirstSource = "ALTER TABLE t ADD INDEX ix (a); ALTER TABLE t ADD COLUMN b INT;";
  const indexFirst = analyze(indexFirstSource, context);
  assert.deepEqual(indexFirst.diagnostics, []);
  assert.equal(indexFirst.declarations.length, 1);
  assert.equal(indexFirst.declarations[0]!.key, '[null,null,"t","b"]');
  assert.equal(indexFirst.declarations[0]!.kind, "column");
  assert.equal("subject" in indexFirst.declarations[0]!, false);

  // Control: a managed target still declares with its subject.
  const managed = analyze(
    "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT; ALTER TABLE t ADD COLUMN c INT;",
  );
  assert.deepEqual(
    managed.declarations.map((declaration) => "subject" in declaration),
    [true, true, true, true],
  );
});

test("placeholder creation is refused unless the combined replay proves target uniqueness", () => {
  const source = "ALTER TABLE t ADD COLUMN b INT;";
  // Duplicate exact: two context documents declare t. The RelationNameCollision lands in a
  // PRECEDING document, so it gates no current statement — yet no placeholder may be minted.
  const duplicate = analyze(source, {
    documents: ["CREATE TABLE t (a INT);", "CREATE TABLE t (x INT);"],
  });
  assert.equal(duplicate.diagnostics.length, 1);
  assert.match(duplicate.diagnostics[0]!.message, /declared twice/);
  assert.equal(duplicate.occurrences, undefined);
  assert.deepEqual(duplicate.declarations, []);
  assert.deepEqual(duplicate.references, []);

  // Case-variant context: the documents declare t and T; the CaseCollision also lands in a
  // preceding document and disproves uniqueness just the same.
  const caseVariant = analyze(source, {
    documents: ["CREATE TABLE t (a INT);", "CREATE TABLE T (x INT);"],
  });
  assert.equal(caseVariant.diagnostics.length, 1);
  assert.match(caseVariant.diagnostics[0]!.message, /differ only by case/);
  assert.equal(caseVariant.occurrences, undefined);
  assert.deepEqual(caseVariant.declarations, []);

  // Qualified duplicate: the collision names db.t in a preceding document.
  const qualified = analyze("ALTER TABLE db.t ADD COLUMN b INT;", {
    documents: ["CREATE DATABASE db; CREATE TABLE db.t (a INT);", "CREATE TABLE db.t (x INT);"],
  });
  assert.equal(qualified.diagnostics.length, 1);
  assert.match(qualified.diagnostics[0]!.message, /db\.t is declared twice/);
  assert.equal(qualified.occurrences, undefined);
  assert.deepEqual(qualified.declarations, []);

  // Control: one context document proves uniqueness, and the placeholder is still minted.
  const control = analyze(source, { documents: ["CREATE TABLE t (a INT);"] });
  assert.deepEqual(control.diagnostics, []);
  assert.equal(control.declarations.length, 1);
  assert.equal(control.declarations[0]!.key, '[null,null,"t","b"]');
  assert.equal("subject" in control.declarations[0]!, false);
  assert.deepEqual(occ(source, control.occurrences), [[12, 13, "t", '[null,null,"t"]']]);
});

test("an applied DROP DATABASE ends placeholders with ended suffixes and no live candidate", () => {
  const context = { documents: ["CREATE DATABASE db; CREATE TABLE db.t (a INT);"] };
  const columnSite = {
    expected: "column",
    scope: '[null,"db","t"]',
    span: { end: 0, start: 0 },
  } satisfies SchemaCompletion;

  // Before the drop the placeholder column is a live completion candidate.
  const live = analyze("ALTER TABLE db.t ADD COLUMN b INT;", context);
  assert.deepEqual(
    completionCandidates(columnSite, [live]).map((candidate) => candidate.text),
    ["b"],
  );

  // The applied DROP DATABASE ends the placeholder like DROP TABLE does: suffixed key and scope,
  // no kind, no subject, and core's selector no longer offers the column.
  const source = "ALTER TABLE db.t ADD COLUMN b INT; DROP DATABASE db;";
  const analysis = analyze(source, context);
  assert.deepEqual(analysis.diagnostics, []);
  const added = analysis.declarations[0]!;
  assert.ok(added.key.startsWith('[null,"db","t","b"]#'), added.key);
  assert.ok((added.scope ?? "").startsWith('[null,"db","t"]#'), added.scope);
  assert.equal("kind" in added, false);
  assert.equal("subject" in added, false);
  assert.deepEqual(completionCandidates(columnSite, [analysis]), []);

  // Control: DROP TABLE ends the placeholder the same way.
  const dropTable = analyze("ALTER TABLE db.t ADD COLUMN b INT; DROP TABLE db.t;", context);
  const dropTableAdded = dropTable.declarations[0]!;
  assert.ok(dropTableAdded.key.startsWith('[null,"db","t","b"]#'));
  assert.equal("kind" in dropTableAdded, false);
  assert.deepEqual(completionCandidates(columnSite, [dropTable]), []);

  // Control: a managed DROP DATABASE is unchanged — every managed declaration ends with suffixes.
  const managedSource =
    "CREATE DATABASE db; CREATE TABLE db.t (a INT); ALTER TABLE db.t ADD COLUMN b INT; DROP DATABASE db;";
  const managed = analyze(managedSource);
  assert.deepEqual(managed.diagnostics, []);
  assert.equal(managed.declarations.length, 3);
  for (const declaration of managed.declarations) {
    assert.ok(declaration.key.includes("#"), declaration.key);
    assert.equal("kind" in declaration, false);
    assert.equal("subject" in declaration, false);
  }

  // Control: a document without placeholders is unchanged by the DROP DATABASE placeholder loop.
  const plain = analyze("CREATE DATABASE db; CREATE TABLE db.t (a INT); DROP DATABASE db;");
  assert.deepEqual(plain.diagnostics, []);
  assert.deepEqual(
    plain.declarations.map((declaration) => [declaration.key.includes("#"), "kind" in declaration]),
    [
      [true, false],
      [true, false],
    ],
  );
});

test("database case diagnostics classify into ambiguousDatabases and refuse qualified targets", () => {
  // Database CaseCollision: the ambiguity is the DATABASE db/DB, not a relation — diagnostic.table
  // names {name:"DB"} and must not be read as a relation. The qualified target db.t is refused.
  const collisionSource = "ALTER TABLE db.t ADD COLUMN b INT;";
  const collision = analyze(collisionSource, {
    documents: ["CREATE DATABASE db; CREATE TABLE db.t (a INT);", "CREATE DATABASE DB;"],
  });
  assert.equal(collision.diagnostics.length, 1);
  assert.match(collision.diagnostics[0]!.message, /Databases db and DB differ only by case/);
  assert.equal(collision.occurrences, undefined);
  assert.deepEqual(collision.declarations, []);

  // Control: the database ambiguity is narrow — a connection-database target is unaffected.
  const connectionSource = "ALTER TABLE u ADD COLUMN b INT;";
  const connection = analyze(connectionSource, {
    documents: [
      "CREATE DATABASE db; CREATE TABLE db.t (a INT); CREATE TABLE u (y INT);",
      "CREATE DATABASE DB;",
    ],
  });
  assert.equal(connection.diagnostics.length, 1);
  assert.deepEqual(occ(connectionSource, connection.occurrences), [
    [12, 13, "u", '[null,null,"u"]'],
  ]);
  assert.equal(connection.declarations.length, 1);
  assert.equal(connection.declarations[0]!.key, '[null,null,"u","b"]');
  assert.equal("subject" in connection.declarations[0]!, false);

  // Database CaseMismatch on a qualified CREATE TABLE: diagnostic.table names the relation DB.u,
  // but the ambiguous name is the database qualifier DB — the db.t placeholder is still refused.
  const mismatchSource = "ALTER TABLE db.t ADD COLUMN b INT;";
  const mismatch = analyze(mismatchSource, {
    documents: ["CREATE DATABASE db; CREATE TABLE db.t (a INT);", "CREATE TABLE DB.u (x INT);"],
  });
  assert.equal(mismatch.diagnostics.length, 1);
  assert.match(mismatch.diagnostics[0]!.message, /refers to database DB, declared as db/);
  assert.equal(mismatch.occurrences, undefined);
  assert.deepEqual(mismatch.declarations, []);

  // DuplicateNamespace remains refused.
  const namespace = analyze(mismatchSource, {
    documents: [
      "CREATE DATABASE db; CREATE TABLE db.t (a INT);",
      "CREATE DATABASE db; CREATE TABLE db.t (x INT);",
    ],
  });
  assert.equal(namespace.diagnostics.length, 2);
  assert.match(namespace.diagnostics[0]!.message, /Database db is created twice/);
  assert.equal(namespace.occurrences, undefined);
  assert.deepEqual(namespace.declarations, []);
});

test("owner-based case diagnostics read the statement, never diagnostic.table", () => {
  // The preceding view's body reads T, a case variant of the declared t. The CaseMismatch is owned
  // by the view (diagnostic.table = v), but the ambiguous relation is T from the body — extracted
  // statement-aware via the query, so the subsequent ALTER on t is refused, not minted.
  const source = "ALTER TABLE t ADD COLUMN b INT;";
  const owner = analyze(source, {
    documents: ["CREATE TABLE t (a INT); CREATE VIEW v AS SELECT T.a FROM T;"],
  });
  assert.equal(owner.diagnostics.length, 1);
  assert.match(owner.diagnostics[0]!.message, /View v reads T, declared as t/);
  assert.equal(owner.occurrences, undefined);
  assert.deepEqual(owner.declarations, []);

  // Control: a view body reading the exact name produces no ambiguity, and the placeholder is
  // minted — proving the refusal above comes from the T ambiguity, not the view's existence.
  const exact = analyze(source, {
    documents: ["CREATE TABLE t (a INT); CREATE VIEW v AS SELECT t.a FROM t;"],
  });
  assert.deepEqual(exact.diagnostics, []);
  assert.deepEqual(occ(source, exact.occurrences), [[12, 13, "t", '[null,null,"t"]']]);
  assert.equal(exact.declarations.length, 1);
  assert.equal(exact.declarations[0]!.key, '[null,null,"t","b"]');
  assert.equal("subject" in exact.declarations[0]!, false);
});

test("unmapped ambiguities refuse placeholder creation document-wide; mapped ones stay narrow", () => {
  // Mapped ambiguity stays per-name narrow: the collision names t only, so the unique target u
  // still mints its placeholder.
  const narrowSource = "ALTER TABLE u ADD COLUMN b INT;";
  const narrow = analyze(narrowSource, {
    documents: ["CREATE TABLE t (a INT);", "CREATE TABLE t (x INT);", "CREATE TABLE u (y INT);"],
  });
  assert.equal(narrow.diagnostics.length, 1);
  assert.match(narrow.diagnostics[0]!.message, /Table t is declared twice/);
  assert.deepEqual(occ(narrowSource, narrow.occurrences), [[12, 13, "u", '[null,null,"u"]']]);
  assert.equal(narrow.declarations.length, 1);
  assert.equal(narrow.declarations[0]!.key, '[null,null,"u","b"]');
  assert.equal("subject" in narrow.declarations[0]!, false);

  // Unmapped fallback: a CaseMismatch located at a preceding ALTER TABLE (a statement shape the
  // extractor does not map) refuses placeholder creation document-wide — even for the unique
  // target u — rather than guessing from diagnostic.table or the message.
  const fallbackSource = "ALTER TABLE u ADD COLUMN b INT;";
  const fallback = analyze(fallbackSource, {
    documents: [
      "CREATE TABLE T (a INT);",
      "ALTER TABLE t ADD COLUMN c INT;",
      "CREATE TABLE u (y INT);",
    ],
  });
  assert.equal(fallback.diagnostics.length, 1);
  assert.match(fallback.diagnostics[0]!.message, /table t is declared as T/);
  assert.equal(fallback.occurrences, undefined);
  assert.deepEqual(fallback.declarations, []);
});
