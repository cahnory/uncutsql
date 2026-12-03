import assert from "node:assert/strict";
import { test } from "node:test";

import {
  completionCandidates,
  definitions,
  referenceAt,
  referencesTo,
  renameSiteAt,
  renameSpans,
} from "@uncutsql/core";
import type { SchemaAnalysis, SourceSpan } from "@uncutsql/core";

import { languageService } from "../src/index.ts";

const { analyze } = languageService;

const text = (source: string, span: SourceSpan) => source.slice(span.start, span.end);

const declarations = [
  "CREATE SCHEMA app;",
  "CREATE TABLE app.t (a integer, b integer);",
  "CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS 'x';",
  "CREATE FUNCTION positive(v integer) RETURNS boolean LANGUAGE sql AS 'x';",
  "DECLARE EXTERNAL FUNCTION ext.audit() RETURNS trigger;",
  "DECLARE EXTERNAL FUNCTION ext.check_it(v integer) RETURNS boolean;",
].join("\n");

const triggers = [
  "CREATE TRIGGER Stamp BEFORE UPDATE OF a, B ON App.T FOR EACH ROW",
  "  WHEN (OLD.a IS DISTINCT FROM New.b AND positive(new.a) AND ext.check_it(old.b))",
  "  EXECUTE FUNCTION app.touch();",
  'CREATE TRIGGER "Audit" AFTER INSERT ON app.t REFERENCING NEW TABLE AS fresh',
  "  EXECUTE FUNCTION ext.audit('a', 12);",
].join("\n");

const source = `${declarations}\n${triggers}`;
const analysis = analyze(source);

/** The key parts and written text of the references inside the trigger statements. */
const uses = (sql: string, found: SchemaAnalysis) =>
  found.references
    .toSorted((a, b) => a.start - b.start)
    .map((reference) => [JSON.parse(reference.key), text(sql, reference)]);

test("trigger names are references of the relation, its columns and the functions", () => {
  const found = analyze(triggers);
  assert.deepEqual(found.diagnostics, []);
  assert.deepEqual(uses(triggers, found), [
    [["app", "t", "a"], "a"],
    [["app", "t", "b"], "B"],
    [["app", "t"], "App.T"],
    [["app", "t", "a"], "a"],
    [["app", "t", "b"], "b"],
    [["app", "t", "a"], "a"],
    [["app", "t", "b"], "b"],
    [["app", "t"], "app.t"],
  ]);
  // Calls are references only in a document that declares the function.
  assert.deepEqual(
    uses(source, analysis).map(([key, written]) => [(key as string[]).join("."), written]),
    [
      ["app.t.a", "a"],
      ["app.t.b", "B"],
      ["app.t", "App.T"],
      ["app.t.a", "a"],
      ["app.t.b", "b"],
      ["pg_proc.public.positive", "positive"],
      ["app.t.a", "a"],
      ["pg_proc.ext.check_it", "ext.check_it"],
      ["app.t.b", "b"],
      ["pg_proc.app.touch", "app.touch"],
      ["app.t", "app.t"],
      ["pg_proc.ext.audit", "ext.audit"],
    ],
  );
});

test("definitions and references link trigger names and their declarations", () => {
  const declared = analyze(declarations);
  const at = (token: string) => {
    const reference = referenceAt(analysis, source.indexOf(token, declarations.length));
    assert.ok(reference, `no reference at ${token}`);
    return definitions(reference, declared).map((span) => [text(declarations, span), span.start]);
  };
  const declaration = (before: string, name: string) => [
    [name, declarations.indexOf(before) + before.length],
  ];
  assert.deepEqual(at("App.T"), declaration("CREATE TABLE app.", "t"));
  assert.deepEqual(at("a, B"), declaration("app.t (", "a"));
  assert.deepEqual(at("B ON"), declaration("a integer, ", "b"));
  assert.deepEqual(at("a IS DISTINCT"), declaration("app.t (", "a"));
  assert.deepEqual(at("b AND positive"), declaration("a integer, ", "b"));
  assert.deepEqual(at("positive("), declaration("'x';\nCREATE FUNCTION ", "positive"));
  assert.deepEqual(
    at("check_it("),
    declaration(
      "FUNCTION ext.audit() RETURNS trigger;\nDECLARE EXTERNAL FUNCTION ext.",
      "check_it",
    ),
  );
  assert.deepEqual(at("touch()"), declaration("CREATE FUNCTION app.", "touch"));
  assert.deepEqual(at("ext.audit("), declaration("DECLARE EXTERNAL FUNCTION ext.", "audit"));
  // The `OLD` and `NEW` qualifiers name nothing.
  for (const qualifier of ["OLD.a", "New.b", "new.a", "old.b"]) {
    assert.equal(renameSiteAt(analysis, source.indexOf(qualifier)), undefined, qualifier);
  }
  assert.equal(referencesTo('["app","t","a"]', analysis, false).length, 3);
});

test("a trigger declares a key in its relation and is outlined after it", () => {
  assert.deepEqual(
    analysis.declarations
      .filter((declaration) => declaration.kind === "trigger")
      .map(({ key, selection, ...rest }) => [JSON.parse(key), text(source, selection), rest]),
    [
      [
        ["pg_trigger", "app", "t", "stamp"],
        "Stamp",
        { kind: "trigger", nameKey: "stamp", scope: '["app","t"]', text: "stamp" },
      ],
      [
        ["pg_trigger", "app", "t", "Audit"],
        '"Audit"',
        { kind: "trigger", nameKey: "Audit", scope: '["app","t"]', text: '"Audit"' },
      ],
    ],
  );
  assert.deepEqual(
    analysis.symbols.map(({ detail, kind, name }) => [kind, name, detail]),
    [
      ["namespace", "app", undefined],
      ["table", "t", "app"],
      ["function", "touch", "app"],
      ["function", "positive", undefined],
      ["function", "audit", "external function in ext"],
      ["function", "check_it", "external function in ext"],
      ["trigger", "stamp", "on app.t"],
      ["trigger", "Audit", "on app.t"],
    ],
  );
  const symbol = analysis.symbols.at(-1)!;
  assert.deepEqual(symbol.children, []);
  assert.equal(text(source, symbol.selection), '"Audit"');
  assert.match(text(source, symbol.range), /^\s*CREATE TRIGGER "Audit" .*;$/s);
  const unqualified = analyze("CREATE TRIGGER x AFTER DELETE ON t EXECUTE FUNCTION f();");
  assert.equal(unqualified.symbols[0]?.detail, "on public.t");
});

/** The text after replacing every rename site of the name at `token` with `name`. */
const renamed = (sql: string, token: string, name: string) => {
  const found = analyze(sql);
  const site = renameSiteAt(found, sql.indexOf(token));
  assert.ok(site, `no rename site at ${token}`);
  return renameSpans(site.key, found)
    .toReversed()
    .reduce((result, span) => result.slice(0, span.start) + name + result.slice(span.end), sql);
};

test("table and column renames update the trigger text", () => {
  const sql = [
    "CREATE TABLE t (a integer, b integer);",
    "CREATE TRIGGER x BEFORE UPDATE OF a ON public.t FOR EACH ROW",
    "  WHEN (old.a <> new.a) EXECUTE FUNCTION f();",
  ].join("\n");
  assert.equal(
    renamed(sql, "t (", "u"),
    sql.replace("TABLE t", "TABLE u").replace("public.t", "public.u"),
  );
  assert.equal(
    renamed(sql, "a integer", "c"),
    [
      "CREATE TABLE t (c integer, b integer);",
      "CREATE TRIGGER x BEFORE UPDATE OF c ON public.t FOR EACH ROW",
      "  WHEN (old.c <> new.c) EXECUTE FUNCTION f();",
    ].join("\n"),
  );
  // Neither rename is blocked: the trigger leaves no name unresolved.
  assert.equal(analyze(sql).unresolvedNames, undefined);
  // From the trigger, too.
  assert.equal(renamed(sql, "a ON", "c"), renamed(sql, "a integer", "c"));
});

test("a trigger rename changes only its declaration", () => {
  const sql = [
    "CREATE TABLE x (x integer);",
    "CREATE TRIGGER x AFTER UPDATE OF x ON x EXECUTE FUNCTION x();",
  ].join("\n");
  assert.equal(renamed(sql, "x AFTER", "y"), sql.replace("TRIGGER x", "TRIGGER y"));
});

test("names a trigger does not resolve are reported with context 'trigger'", () => {
  const sql = [
    "CREATE TRIGGER x BEFORE UPDATE ON t REFERENCING NEW TABLE AS fresh FOR EACH ROW",
    '  WHEN (plain > 0 AND other.col > 0 AND app.new.deep > 0 AND "OLD".c > 0)',
    "  EXECUTE FUNCTION tsvector_update_trigger(tsv, 'pg_catalog.english', \"Title\", 3);",
  ].join("\n");
  const found = analyze(sql);
  assert.deepEqual(found.diagnostics, []);
  // Rename refuses a declaration whose `nameKey` any of these has.
  assert.deepEqual(
    found.unresolvedNames?.map(({ context, nameKey }) => [context, nameKey]),
    ["plain", "other", "col", "app", "new", "deep", "OLD", "c", "tsv", "Title"].map((name) => [
      "trigger",
      name,
    ]),
  );
});

test("a trigger is never a completion candidate and offers no completion", () => {
  assert.equal(
    completionCandidates({ expected: "table", scope: '["public"]', span: { end: 0, start: 0 } }, [
      analyze("CREATE TRIGGER x AFTER DELETE ON t EXECUTE FUNCTION f();"),
    ]).length,
    0,
  );
  const table = "CREATE TABLE t (a integer);\n";
  for (const sql of [
    "CREATE TRIGGER x AFTER DELETE ON ▮",
    "CREATE TRIGGER x AFTER UPDATE OF ▮",
    "CREATE TRIGGER x AFTER UPDATE OF a ON ▮",
    "CREATE TRIGGER x AFTER UPDATE ON t FOR EACH ROW WHEN (new.▮",
    "CREATE TRIGGER x AFTER UPDATE ON t FOR EACH ROW EXECUTE FUNCTION ▮",
  ]) {
    const typed = table + sql;
    const offset = typed.indexOf("▮");
    assert.equal(languageService.complete!(typed.replace("▮", ""), offset), undefined, sql);
  }
});
