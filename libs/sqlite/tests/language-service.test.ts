import assert from "node:assert/strict";
import { test } from "node:test";

import { definitions, referenceAt } from "@uncutsql/core";

import { languageService } from "../src/index.ts";
import { languageService as subpathService } from "../src/language-service.ts";

const { analyze } = languageService;

test("is exported from the package entry and the language-service subpath", () => {
  assert.equal(languageService, subpathService);
});

test("locates schema-qualified declarations and composite foreign key targets", () => {
  const target = 'CREATE TABLE main."User Data" ("First" TEXT, second INTEGER);';
  const from =
    "CREATE TABLE child (a,b, FOREIGN KEY(a,b) REFERENCES [user data] (`first`, second) MATCH simple);";
  const parsed = analyze(from);
  for (const [token, declaration] of [
    ["[user data]", '"User Data"'],
    ["`first`", '"First"'],
    ["second", "second"],
  ] as const) {
    const ref = referenceAt(parsed, from.indexOf(token))!;
    const [span] = definitions(ref, analyze(target));
    assert.equal(target.slice(span!.start, span!.end), declaration);
  }
  assert.equal(referenceAt(parsed, from.indexOf("simple")), undefined);
});

test("reports the parser offset at EOF and outlines explicit view columns", () => {
  const sql = "CREATE TABLE t (";
  assert.equal(analyze(sql).diagnostics[0]?.start, sql.length);
  const [view] = analyze("CREATE VIEW v (a,b) AS SELECT x,y FROM t;").symbols;
  assert.deepEqual(
    view?.children.map((c) => c.name),
    ["a", "b"],
  );
});

test("resolves single-quoted foreign keys to their original declaration spans", () => {
  const source = "CREATE TABLE 'parent' ('it''s id' PRIMARY KEY);";
  const target = analyze(source);
  const sql = "CREATE TABLE child ('key', FOREIGN KEY ('key') REFERENCES 'parent' ('it''s id'));";
  const child = analyze(sql);
  assert.deepEqual(child.diagnostics, []);
  for (const token of ["'parent'", "'it''s id'"]) {
    const reference = referenceAt(child, sql.indexOf(token) + 1)!;
    const [span] = definitions(reference, target);
    assert.equal(source.slice(span!.start, span!.end), token);
  }
});

test("outlines contextual column names and resolves contextual foreign keys", () => {
  const source = "CREATE TABLE Plan (Generated PRIMARY KEY); CREATE VIEW v (Window) AS SELECT 1;";
  const target = analyze(source);
  assert.deepEqual(
    target.symbols.map((symbol) => symbol.children[0]?.name),
    ["Generated", "Window"],
  );
  const sql = "CREATE TABLE child (x REFERENCES plan(generated));";
  const child = analyze(sql);
  for (const name of ["Plan", "Generated"]) {
    const ref = referenceAt(child, sql.indexOf(name.toLowerCase()))!;
    const [span] = definitions(ref, target);
    assert.equal(source.slice(span!.start, span!.end), name);
  }
});

test("maps every statement kind to a neutral kind without detail", () => {
  const sql = [
    "CREATE TABLE t (a INTEGER);",
    "CREATE TABLE s AS SELECT 1 AS x;",
    "CREATE INDEX i ON t (a);",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;",
    "CREATE VIEW v (c) AS SELECT a FROM t;",
  ].join("\n");
  const analysis = analyze(sql);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.symbols.map((symbol) => [symbol.kind, symbol.name, symbol.detail]),
    [
      ["table", "t", undefined],
      ["table", "s", undefined],
      ["index", "i", undefined],
      ["trigger", "g", undefined],
      ["view", "v", undefined],
    ],
  );
  assert.deepEqual(
    analysis.symbols.flatMap((symbol) => symbol.children.map((child) => [child.kind, child.name])),
    [
      ["column", "a"],
      ["column", "c"],
    ],
  );
  // Tables and their columns are targets; views, indexes and triggers are not.
  assert.deepEqual(
    analysis.declarations.map((declaration) => JSON.parse(declaration.key)),
    [
      ["MAIN", "T"],
      ["MAIN", "T", "A"],
      ["MAIN", "S"],
    ],
  );
});

test("keys fold ASCII case and keep temp and main apart", () => {
  const target = [
    "CREATE TABLE Accounts (Id INTEGER PRIMARY KEY);",
    "CREATE TEMP TABLE accounts (ID INTEGER PRIMARY KEY);",
    "CREATE TABLE Ärger (Ö INTEGER);",
  ].join("\n");
  const declarations = analyze(target).declarations;
  assert.deepEqual(
    declarations.map((declaration) => JSON.parse(declaration.key)),
    [
      ["MAIN", "ACCOUNTS"],
      ["MAIN", "ACCOUNTS", "ID"],
      ["TEMP", "ACCOUNTS"],
      ["TEMP", "ACCOUNTS", "ID"],
      ["MAIN", "ÄRGER"],
      ["MAIN", "ÄRGER", "Ö"],
    ],
  );
  const lines = target.split("\n");
  const offsets = lines.map((_, index) => lines.slice(0, index).join("\n").length + (index && 1));
  const line = (span: { start: number }) => offsets.findLastIndex((offset) => offset <= span.start);

  const main = "CREATE TABLE orders (account REFERENCES aCcOuNtS (iD));";
  const temp = "CREATE TEMP TABLE orders (account REFERENCES ACCOUNTS (id));";
  for (const [sql, expected] of [
    [main, 0],
    [temp, 1],
  ] as const) {
    const analysis = analyze(sql);
    for (const token of ["CcOuNtS", "CCOUNTS", "iD", "id"]) {
      const index = sql.indexOf(token);
      if (index === -1) {
        continue;
      }
      const reference = referenceAt(analysis, index)!;
      const spans = definitions(reference, analyze(target));
      assert.deepEqual(
        spans.map((span) => line(span)),
        [expected],
        `${token} in ${sql}`,
      );
    }
  }
  // Non-ASCII letters are not folded, as in SQLite.
  const other = analyze("CREATE TABLE x (y REFERENCES ärger (ö));");
  for (const reference of other.references) {
    assert.deepEqual(definitions(reference, analyze(target)), []);
  }
});

test("analyze is total on empty, lone-semicolon and random input", () => {
  let seed = 42;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed;
  };
  // An empty document and a lone `;` are valid schemas with no statements, as before the
  // contract (diagnostics are unchanged): the analysis is empty, and nothing throws.
  for (const input of ["", ";"]) {
    assert.deepEqual(analyze(input), {
      declarations: [],
      diagnostics: [],
      references: [],
      symbols: [],
    });
  }
  // Random bytes always start with a non-whitespace, non-letter byte, so they never parse.
  const inputs = Array.from(
    { length: 50 },
    () =>
      "\u0001" +
      String.fromCharCode(...Array.from({ length: random() % 64 }, () => random() % 256)),
  );
  for (const input of inputs) {
    const analysis = analyze(input);
    assert.equal(analysis.diagnostics.length, 1, JSON.stringify(input));
    for (const diagnostic of analysis.diagnostics) {
      assert.ok(0 <= diagnostic.start && diagnostic.start <= diagnostic.end);
      assert.ok(diagnostic.end <= input.length);
    }
  }
});
