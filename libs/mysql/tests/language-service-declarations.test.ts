// Characterization of the MYF-02 internal declaration-metadata slice: managed table and column
// declarations carry `kind`, `scope`, conditional-backtick `text`, a self-describing family
// `nameKey` (`preserve` for relations, `foldAscii` for columns) and — only when a named database
// can qualify it — `qualifiedText`. Ended lifetimes keep their tagged `nameKey` for future rename
// context but lose `kind` and `subject`, so they are never completion candidates; views stay
// base-only. FAIL CLOSED on semantic-name validity (the language-service-name rules): a
// parser-accepted invalid name — over 64 code points, NUL, surrogate or non-BMP — keeps its base
// key and selection but receives no nameKey and no completion-candidate metadata, validated per
// declaration part (column, owning relation, owning database) both at declaration time and, for
// live declarations that travel across renames, again at assembly time against the FINAL owner.
// The metadata is additive:
// diagnostics, references, symbols, AST and encoded bytes are unchanged (the pre-existing files
// pin them, and an A/B probe over 248 analyses diffs empty outside invalid-name declarations).
// No completion, name wiring, occurrences, unresolved names or package export.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { completionCandidates } from "@uncutsql/core";
import type { SchemaCompletion, SchemaDeclaration, SourceSpan } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { name } from "../src/language-service-name.ts";
import { languageService } from "../src/language-service.ts";
import { databaseScope } from "../src/script-lifetimes.ts";

const { analyze } = languageService;

const text = (source: string, span: SourceSpan) => source.slice(span.start, span.end);

/** A declaration as a plain object, with its selection read as source text. */
const shape = (source: string, declaration: SchemaDeclaration) => ({
  ...declaration,
  selection: text(source, declaration.selection),
});

/** A table completion site in the connection database, with optional extras. */
const tableSite = (extra: Partial<SchemaCompletion> = {}): SchemaCompletion => ({
  expected: "table",
  scope: "[null,null]",
  span: { end: 0, start: 0 },
  ...extra,
});

test("managed tables carry kind, scope, text, nameKey and qualifiedText only when a database is named", () => {
  const named = analyze("CREATE TABLE db.t (a INT);").declarations[0]!;
  assert.deepEqual(named, {
    key: '[null,"db","t"]',
    kind: "table",
    nameKey: '["preserve","t"]',
    qualifiedText: "db.t",
    scope: '[null,"db"]',
    selection: { end: 17, start: 16 },
    subject: { table: { name: "t", schema: "db" } },
    text: "t",
  });
  const unnamed = analyze("CREATE TABLE t (a INT);").declarations[0]!;
  assert.deepEqual(unnamed, {
    key: '[null,null,"t"]',
    kind: "table",
    nameKey: '["preserve","t"]',
    scope: "[null,null]",
    selection: { end: 14, start: 13 },
    subject: { table: { name: "t" } },
    text: "t",
  });
  // The unnamed connection database never invents a qualifier.
  assert.equal("qualifiedText" in unnamed, false);
});

test("managed columns carry kind, the table scope, text and the foldAscii nameKey", () => {
  const source = "CREATE TABLE db.t (MyCol INT, `my col` INT);";
  const [table, mixed, spaced] = analyze(source).declarations.map((declaration) =>
    shape(source, declaration),
  );
  assert.equal(table!.kind, "table");
  // The key folds ASCII letters; the text keeps the declared spelling, bare when allowed.
  assert.deepEqual(mixed, {
    key: '[null,"db","t","mycol"]',
    kind: "column",
    nameKey: '["foldAscii","mycol"]',
    scope: '[null,"db","t"]',
    selection: "MyCol",
    subject: { column: { key: "mycol", table: { name: "t", schema: "db" } } },
    text: "MyCol",
  });
  assert.deepEqual(spaced, {
    key: '[null,"db","t","my col"]',
    kind: "column",
    nameKey: '["foldAscii","my col"]',
    scope: '[null,"db","t"]',
    selection: "`my col`",
    subject: { column: { key: "my col", table: { name: "t", schema: "db" } } },
    text: "`my col`",
  });
});

test("text and qualifiedText use conditional backticks only when required", () => {
  const source = "CREATE TABLE db.`select` (`my col` INT, MyCol INT);";
  const [table, spaced, mixed] = analyze(source).declarations.map((declaration) =>
    shape(source, declaration),
  );
  assert.deepEqual(table, {
    key: '[null,"db","select"]',
    kind: "table",
    nameKey: '["preserve","select"]',
    qualifiedText: "db.`select`",
    scope: '[null,"db"]',
    selection: "`select`",
    subject: { table: { name: "select", schema: "db" } },
    text: "`select`",
  });
  assert.equal(spaced!.text, "`my col`");
  assert.equal(mixed!.text, "MyCol");
  assert.equal(mixed!.nameKey, '["foldAscii","mycol"]');
});

test("the unnamed connection database never invents a name or a qualifier", () => {
  assert.equal(databaseScope("db"), '[null,"db"]');
  assert.equal(databaseScope(undefined), "[null,null]");
  assert.notEqual(databaseScope(undefined), databaseScope("main"));
  assert.notEqual(databaseScope(undefined), databaseScope("public"));
  const declaration = analyze("CREATE TABLE t (a INT);").declarations[0]!;
  assert.equal(declaration.scope, "[null,null]");
  assert.equal("qualifiedText" in declaration, false);
});

test("ended lifetimes keep their tagged nameKey but lose kind and subject", () => {
  const source = "CREATE TABLE t (a INT); DROP TABLE t;";
  const [table, column] = analyze(source).declarations.map((declaration) =>
    shape(source, declaration),
  );
  // The dropped table: nameKey, text and scope kept; kind and subject absent, not undefined.
  assert.equal("kind" in table!, false);
  assert.equal("subject" in table!, false);
  assert.equal(table!.nameKey, '["preserve","t"]');
  assert.equal(table!.text, "t");
  assert.equal(table!.scope, "[null,null]");
  assert.ok(table!.key.startsWith('[null,null,"t"]#'));
  // The dropped column's scope carries the relation's ended suffix.
  assert.equal("kind" in column!, false);
  assert.equal("subject" in column!, false);
  assert.equal(column!.nameKey, '["foldAscii","a"]');
  assert.equal(column!.text, "a");
  assert.ok(column!.key.startsWith('[null,null,"t","a"]#'));
  assert.ok(column!.scope!.startsWith('[null,null,"t"]#'));
});

test("drop and recreate separate ended scopes from live ones; rename destinations declare in full", () => {
  const recreated = analyze(
    "CREATE TABLE t (a INT); DROP TABLE t; CREATE TABLE t (b INT);",
  ).declarations;
  const [oldTable, oldColumn, newTable, newColumn] = recreated;
  assert.equal(oldTable!.kind, undefined);
  assert.equal(newTable!.kind, "table");
  assert.ok(oldColumn!.scope!.includes("#"));
  assert.equal(newColumn!.scope, '[null,null,"t"]');
  assert.notEqual(oldColumn!.scope, newColumn!.scope);
  assert.equal(newColumn!.key, '[null,null,"t","b"]');

  const source = "CREATE TABLE db1.a (x INT); RENAME TABLE db1.a TO db2.b;";
  const [oldName, travelling, destination] = analyze(source).declarations.map((declaration) =>
    shape(source, declaration),
  );
  // The ended source keeps its nameKey, text, qualifiedText and scope, without kind or subject.
  assert.equal("kind" in oldName!, false);
  assert.equal("subject" in oldName!, false);
  assert.equal(oldName!.nameKey, '["preserve","a"]');
  assert.equal(oldName!.text, "a");
  assert.equal(oldName!.qualifiedText, "db1.a");
  assert.equal(oldName!.scope, '[null,"db1"]');
  assert.ok(oldName!.key.startsWith('[null,"db1","a"]#'));
  // The destination declares the name its pair created, in full, under its final identity.
  assert.deepEqual(destination, {
    key: '[null,"db2","b"]',
    kind: "table",
    nameKey: '["preserve","b"]',
    qualifiedText: "db2.b",
    scope: '[null,"db2"]',
    selection: "b",
    subject: { table: { name: "b", schema: "db2" } },
    text: "b",
  });
  // The column lifetime travels with the relation under the final name and database.
  assert.equal(travelling!.key, '[null,"db2","b","x"]');
  assert.equal(travelling!.scope, '[null,"db2","b"]');
  assert.equal(travelling!.kind, "column");
});

test("views stay base-only and are never completion candidates", () => {
  const source = "CREATE TABLE t (a INT); CREATE VIEW db.v (a) AS SELECT t.a AS a FROM t;";
  const analysis = analyze(source);
  const view = analysis.declarations.find((declaration) => declaration.key === '[null,"db","v"]')!;
  assert.deepEqual(Object.keys(view).sort(), ["key", "selection"]);
  assert.equal(text(source, view.selection), "v");
  // Core's own selector never reads a view as a table candidate, with or without qualify.
  assert.deepEqual(
    completionCandidates(tableSite(), [analysis]).map((candidate) => [
      candidate.key,
      candidate.text,
    ]),
    [['[null,null,"t"]', "t"]],
  );
  assert.deepEqual(
    completionCandidates(tableSite({ qualify: true }), [analysis]).map((candidate) => [
      candidate.key,
      candidate.text,
    ]),
    [['[null,null,"t"]', "t"]],
  );
  const viewOnly = analyze("CREATE VIEW v AS SELECT 1 AS a;");
  assert.deepEqual(completionCandidates(tableSite(), [viewOnly]), []);
  assert.deepEqual(completionCandidates(tableSite({ qualify: true }), [viewOnly]), []);
});

test("core's completion selector reads text in scope, qualifiedText across scopes and columns in the table scope", () => {
  const analysis = analyze("CREATE TABLE db.t (a INT); CREATE TABLE u (b INT);");
  assert.deepEqual(
    completionCandidates(tableSite(), [analysis]).map((candidate) => [
      candidate.key,
      candidate.text,
    ]),
    [['[null,null,"u"]', "u"]],
  );
  assert.deepEqual(
    completionCandidates(tableSite({ qualify: true }), [analysis]).map((candidate) => [
      candidate.key,
      candidate.text,
    ]),
    [
      ['[null,"db","t"]', "db.t"],
      ['[null,null,"u"]', "u"],
    ],
  );
  const columnSite: SchemaCompletion = {
    expected: "column",
    scope: '[null,"db","t"]',
    span: { end: 0, start: 0 },
  };
  assert.deepEqual(
    completionCandidates(columnSite, [analysis]).map((candidate) => [
      candidate.key,
      candidate.text,
    ]),
    [['[null,"db","t","a"]', "a"]],
  );
  // Ended lifetimes are not candidates: kind was removed.
  const dropped = analyze("CREATE TABLE t (a INT); DROP TABLE t;");
  assert.deepEqual(completionCandidates(tableSite(), [dropped]), []);
  assert.deepEqual(
    completionCandidates({ expected: "column", scope: "[null,null]", span: { end: 0, start: 0 } }, [
      dropped,
    ]),
    [],
  );
});

test("the minted nameKeys are consumable by the name module in the same family", () => {
  const [table, column] = analyze("CREATE TABLE db.t (MyCol INT);").declarations;
  assert.deepEqual(name("orders", table!.nameKey), {
    nameKey: '["preserve","orders"]',
    text: "orders",
  });
  assert.deepEqual(name("X", column!.nameKey), { nameKey: '["foldAscii","x"]', text: "X" });
  // A missing context still fails closed.
  assert.equal(name("orders"), undefined);
});

test("non-BMP names never reach the analyzer; a 64-code-point name mints metadata", () => {
  const nonBmp = analyze("CREATE TABLE t (😀 INT);");
  assert.equal(nonBmp.declarations.length, 0);
  assert.equal(nonBmp.ast, undefined);
  assert.equal(nonBmp.diagnostics.length, 1);
  const longName = "a".repeat(64);
  assert.equal([...longName].length, 64);
  const source = `CREATE TABLE t (${longName} INT);`;
  const column = analyze(source).declarations[1]!;
  assert.equal(column.text, longName);
  assert.equal(column.nameKey, `["foldAscii","${longName}"]`);
  assert.equal(column.kind, "column");
});

test("the metadata is additive: diagnostics, references, symbols, AST and declaration identities are unchanged", () => {
  const fk =
    "CREATE TABLE db.c (x INT, FOREIGN KEY (x) REFERENCES db.p (id)); CREATE TABLE db.p (id INT);";
  const fkAnalysis = analyze(fk);
  assert.deepEqual(fkAnalysis.diagnostics, []);
  assert.deepEqual(fkAnalysis.references, [
    { end: 57, key: '[null,"db","p"]', selection: { end: 57, start: 56 }, start: 53 },
    { end: 61, key: '[null,"db","p","id"]', start: 59 },
  ]);
  assert.deepEqual(
    fkAnalysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.children.map((child) => child.name),
    ]),
    [
      ["table", "c", ["x"]],
      ["table", "p", ["id"]],
    ],
  );
  // Declaration identities — keys, selections, subjects — are exactly the pre-metadata values.
  assert.deepEqual(
    fkAnalysis.declarations.map((declaration) => ({
      key: declaration.key,
      selection: declaration.selection,
      subject: declaration.subject,
    })),
    [
      {
        key: '[null,"db","c"]',
        selection: { end: 17, start: 16 },
        subject: { table: { name: "c", schema: "db" } },
      },
      {
        key: '[null,"db","c","x"]',
        selection: { end: 20, start: 19 },
        subject: { column: { key: "x", table: { name: "c", schema: "db" } } },
      },
      {
        key: '[null,"db","p"]',
        selection: { end: 82, start: 81 },
        subject: { table: { name: "p", schema: "db" } },
      },
      {
        key: '[null,"db","p","id"]',
        selection: { end: 86, start: 84 },
        subject: { column: { key: "id", table: { name: "p", schema: "db" } } },
      },
    ],
  );
  assert.deepEqual(fkAnalysis.ast, Effect.runSync(dialect.parse(fk)));

  const rename = "CREATE TABLE a (x INT); RENAME TABLE a TO b;";
  const renameAnalysis = analyze(rename);
  assert.deepEqual(renameAnalysis.diagnostics, []);
  assert.deepEqual(renameAnalysis.references, []);
  assert.deepEqual(
    renameAnalysis.symbols.map((symbol) => [symbol.kind, symbol.name]),
    [["table", "a"]],
  );
  const [oldName, travelling, destination] = renameAnalysis.declarations;
  assert.ok(oldName!.key.startsWith('[null,null,"a"]#'));
  assert.equal(oldName!.subject, undefined);
  assert.deepEqual(
    { key: travelling!.key, subject: travelling!.subject },
    { key: '[null,null,"b","x"]', subject: { column: { key: "x", table: { name: "b" } } } },
  );
  assert.deepEqual(
    { key: destination!.key, subject: destination!.subject },
    { key: '[null,null,"b"]', subject: { table: { name: "b" } } },
  );

  const drop = analyze("CREATE TABLE t (a INT); DROP TABLE t;");
  assert.deepEqual(drop.diagnostics, []);
  assert.deepEqual(drop.references, []);
  assert.equal(drop.declarations.length, 2);
  for (const declaration of drop.declarations) {
    assert.ok(declaration.key.includes("#"));
    assert.equal(declaration.subject, undefined);
  }
});

test("a parser-accepted overlong name receives no metadata in any part, with 64-point controls", () => {
  const long65 = "a".repeat(65);
  const long64 = "a".repeat(64);

  // 65-code-point table: base key and selection only — and its column is suppressed with it,
  // because the owning relation is invalid.
  const tableSource = `CREATE TABLE ${long65} (a INT);`;
  const tableAnalysis = analyze(tableSource);
  assert.equal(tableAnalysis.diagnostics.length, 0);
  const [invalidTable, invalidTableColumn] = tableAnalysis.declarations;
  assert.equal(invalidTable!.key, JSON.stringify([null, null, long65]));
  assert.deepEqual(Object.keys(invalidTable!).sort(), ["key", "selection"]);
  assert.deepEqual(Object.keys(invalidTableColumn!).sort(), ["key", "selection"]);

  // 65-code-point column: only that column is suppressed; the table and its valid sibling keep
  // their metadata.
  const columnSource = `CREATE TABLE t (${long65} INT, b INT);`;
  const [okTable, invalidColumn, okColumn] = analyze(columnSource).declarations;
  assert.equal(okTable!.kind, "table");
  assert.deepEqual(Object.keys(invalidColumn!).sort(), ["key", "selection"]);
  assert.equal(invalidColumn!.key, JSON.stringify([null, null, "t", long65]));
  assert.equal(okColumn!.kind, "column");
  assert.equal(okColumn!.nameKey, '["foldAscii","b"]');

  // 65-code-point database: the table and its column are both suppressed (owning database).
  const databaseSource = `CREATE TABLE ${long65}.t (a INT);`;
  const databaseAnalysis = analyze(databaseSource);
  const [invalidDbTable, invalidDbColumn] = databaseAnalysis.declarations;
  assert.deepEqual(Object.keys(invalidDbTable!).sort(), ["key", "selection"]);
  assert.deepEqual(Object.keys(invalidDbColumn!).sort(), ["key", "selection"]);
  assert.equal(invalidDbTable!.key, JSON.stringify([null, long65, "t"]));

  // 64-code-point controls keep full metadata, qualifiedText included.
  const [controlTable] = analyze(`CREATE TABLE ${long64} (a INT);`).declarations;
  assert.equal(controlTable!.kind, "table");
  assert.equal(controlTable!.nameKey, `["preserve","${long64}"]`);
  assert.equal(controlTable!.text, long64);
  assert.equal(controlTable!.scope, "[null,null]");
  const [controlDbTable, controlDbColumn] = analyze(
    `CREATE TABLE ${long64}.t (${long64} INT);`,
  ).declarations;
  assert.equal(controlDbTable!.qualifiedText, `${long64}.t`);
  assert.equal(controlDbTable!.scope, JSON.stringify([null, long64]));
  assert.equal(controlDbColumn!.kind, "column");
  assert.equal(controlDbColumn!.nameKey, `["foldAscii","${long64}"]`);

  // Core's completionCandidates cannot select an invalid declaration, in either expected kind.
  assert.deepEqual(completionCandidates(tableSite(), [tableAnalysis]), []);
  assert.deepEqual(completionCandidates(tableSite({ qualify: true }), [tableAnalysis]), []);
  assert.deepEqual(
    completionCandidates(
      {
        expected: "column",
        scope: JSON.stringify([null, null, long65]),
        span: { end: 0, start: 0 },
      },
      [tableAnalysis],
    ),
    [],
  );
  assert.deepEqual(
    completionCandidates(
      { expected: "table", scope: JSON.stringify([null, long65]), span: { end: 0, start: 0 } },
      [databaseAnalysis],
    ),
    [],
  );

  // The rename target flow (apps/vscode/src/rename.ts) selects only declarations carrying a
  // nameKey and then reads name(input, nameKey): invalid declarations have no nameKey, so they
  // are refused before name() is called — and name() still refuses an overlong previous key.
  assert.equal("nameKey" in invalidTable!, false);
  assert.equal("nameKey" in invalidColumn!, false);
  assert.equal(name("x", JSON.stringify(["preserve", long65])), undefined);
  assert.equal(name("x", JSON.stringify(["foldAscii", long65])), undefined);
  // Valid controls remain consumable in the same family.
  assert.deepEqual(name("orders", controlTable!.nameKey), {
    nameKey: '["preserve","orders"]',
    text: "orders",
  });
});

test("an invalid ended declaration retains no usable nameKey", () => {
  const long65 = "a".repeat(65);

  // Dropped: both declarations are ended and invalid — base identity only, no nameKey.
  const dropped = analyze(`CREATE TABLE ${long65} (a INT); DROP TABLE ${long65};`);
  assert.equal(dropped.diagnostics.length, 0);
  assert.equal(dropped.declarations.length, 2);
  for (const declaration of dropped.declarations) {
    assert.deepEqual(Object.keys(declaration).sort(), ["key", "selection"]);
    assert.ok(declaration.key.includes("#"));
  }

  // Renamed away: the invalid ended source and its column (owning relation invalid at
  // declaration) keep no nameKey; the valid destination declares in full.
  const renamed = analyze(`CREATE TABLE ${long65} (a INT); RENAME TABLE ${long65} TO u;`);
  const [endedSource, travelling, destination] = renamed.declarations;
  assert.deepEqual(Object.keys(endedSource!).sort(), ["key", "selection"]);
  assert.ok(endedSource!.key.includes("#"));
  assert.deepEqual(Object.keys(travelling!).sort(), ["key", "selection"]);
  assert.equal(destination!.kind, "table");
  assert.equal(destination!.nameKey, '["preserve","u"]');

  // A rename destination with an invalid name is suppressed too.
  const renamedTo = analyze(`CREATE TABLE t (a INT); RENAME TABLE t TO ${long65};`);
  const invalidDestination = renamedTo.declarations[2]!;
  assert.deepEqual(Object.keys(invalidDestination).sort(), ["key", "selection"]);

  // A valid ended declaration still keeps its usable nameKey (the ended-lifetime rule).
  const validEnded = analyze("CREATE TABLE t (a INT); DROP TABLE t;").declarations[0]!;
  assert.equal(validEnded.nameKey, '["preserve","t"]');
  assert.deepEqual(name("orders", validEnded.nameKey), {
    nameKey: '["preserve","orders"]',
    text: "orders",
  });
});

test("a live traveling column is revalidated against its final owner at assembly", () => {
  const long65 = "a".repeat(65);

  // Reviewer reproduction: a valid relation renamed to an overlong name. The destination is
  // base-only (declaration-time rule), and the traveling LIVE column must now be base-only too.
  const relationSource = `CREATE TABLE t (a INT); RENAME TABLE t TO ${long65};`;
  const relationAnalysis = analyze(relationSource);
  assert.equal(relationAnalysis.diagnostics.length, 0);
  const [endedSource, traveling, destination] = relationAnalysis.declarations;
  // The ended historical source keeps its valid ended-lifetime metadata (never revalidated).
  assert.equal(endedSource!.nameKey, '["preserve","t"]');
  assert.equal(endedSource!.kind, undefined);
  assert.equal(endedSource!.text, "t");
  // The traveling live column exposes only its base key and selection.
  assert.deepEqual(Object.keys(traveling!).sort(), ["key", "selection"]);
  assert.equal(traveling!.key, JSON.stringify([null, null, long65, "a"]));
  assert.equal("nameKey" in traveling!, false);
  assert.deepEqual(Object.keys(destination!).sort(), ["key", "selection"]);
  // Completion and rename selection refuse the traveling column: no candidate in its final
  // table's scope, and no nameKey for the rename target flow to select.
  assert.deepEqual(
    completionCandidates(
      {
        expected: "column",
        scope: JSON.stringify([null, null, long65]),
        span: { end: 0, start: 0 },
      },
      [relationAnalysis],
    ),
    [],
  );
  assert.deepEqual(completionCandidates(tableSite({ qualify: true }), [relationAnalysis]), []);

  // Same with an invalid destination database.
  const databaseSource = `CREATE TABLE db1.t (a INT); RENAME TABLE db1.t TO ${long65}.u;`;
  const databaseAnalysis = analyze(databaseSource);
  assert.equal(databaseAnalysis.diagnostics.length, 0);
  const [, travelingDb, destinationDb] = databaseAnalysis.declarations;
  assert.deepEqual(Object.keys(travelingDb!).sort(), ["key", "selection"]);
  assert.equal(travelingDb!.key, JSON.stringify([null, long65, "u", "a"]));
  assert.deepEqual(Object.keys(destinationDb!).sort(), ["key", "selection"]);
  assert.deepEqual(
    completionCandidates(
      {
        expected: "column",
        scope: JSON.stringify([null, long65, "u"]),
        span: { end: 0, start: 0 },
      },
      [databaseAnalysis],
    ),
    [],
  );

  // A chained rename to an invalid final name strips the traveling column as well.
  const chained = analyze(
    `CREATE TABLE t (a INT); RENAME TABLE t TO u; RENAME TABLE u TO ${long65};`,
  );
  const [, chainedTraveling] = chained.declarations;
  assert.deepEqual(Object.keys(chainedTraveling!).sort(), ["key", "selection"]);

  // Valid→valid controls: the traveling column keeps its full metadata and stays selectable.
  const validAnalysis = analyze("CREATE TABLE t (a INT); RENAME TABLE t TO u;");
  const [, validTraveling] = validAnalysis.declarations;
  assert.equal(validTraveling!.kind, "column");
  assert.equal(validTraveling!.nameKey, '["foldAscii","a"]');
  assert.equal(validTraveling!.scope, '[null,null,"u"]');
  assert.ok(validTraveling!.subject !== undefined);
  assert.deepEqual(
    completionCandidates(
      { expected: "column", scope: '[null,null,"u"]', span: { end: 0, start: 0 } },
      [validAnalysis],
    ).map((candidate) => [candidate.key, candidate.text]),
    [['[null,null,"u","a"]', "a"]],
  );
  // The rename target flow still completes for it: name() reads a valid replacement from its key.
  assert.deepEqual(name("b", validTraveling!.nameKey), {
    nameKey: '["foldAscii","b"]',
    text: "b",
  });

  const validDbAnalysis = analyze("CREATE TABLE db1.t (a INT); RENAME TABLE db1.t TO db2.u;");
  const [, validDbTraveling] = validDbAnalysis.declarations;
  assert.equal(validDbTraveling!.kind, "column");
  assert.equal(validDbTraveling!.scope, '[null,"db2","u"]');
});
