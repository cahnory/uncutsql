// Statement-scoped analysis inside one document (ADR 0036 Decision 6).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  completionCandidates,
  definitions,
  referenceAt,
  renameSiteAt,
  renameSpans,
} from "@uncutsql/core";
import type { SchemaAnalysis, SourceSpan } from "@uncutsql/core";

import { languageService } from "../src/index.ts";

const { analyze } = languageService;

/** The offset of the `n`th occurrence (1-based) of `token`. */
const nth = (source: string, token: string, n = 1) => {
  let at = -1;
  for (let count = 0; count < n; count += 1) {
    at = source.indexOf(token, at + 1);
    assert.ok(at >= 0, `${token} #${n} in ${source}`);
  }
  return at;
};

const failures = (source: string) =>
  analyze(source).diagnostics.map((item) => [source.slice(item.start, item.end), item.message]);

const keys = (analysis: SchemaAnalysis) => analysis.declarations.map((item) => item.key);

test("shows each precondition failure at its statement", () => {
  const source = [
    "CREATE TABLE t (a int);",
    "ALTER TABLE t ADD COLUMN a int;",
    "CREATE TABLE u (a int);",
    "DROP TABLE u;",
    "DROP TABLE u;",
    "ALTER TABLE t DROP COLUMN zz;",
    "CREATE TYPE m AS ENUM ('a');",
    "ALTER TYPE m RENAME VALUE 'b' TO 'c';",
    "CREATE SEQUENCE s;",
    "CREATE SEQUENCE s;",
    "CREATE VIEW v AS SELECT a FROM t;",
    "ALTER TABLE t DROP COLUMN a;",
  ].join("\n");
  assert.deepEqual(
    failures(source).map(([text]) => text),
    [
      "ALTER TABLE t ADD COLUMN a int;",
      "DROP TABLE u;",
      "ALTER TABLE t DROP COLUMN zz;",
      "ALTER TYPE m RENAME VALUE 'b' TO 'c';",
      "CREATE SEQUENCE s;",
      "ALTER TABLE t DROP COLUMN a;",
    ],
  );
  assert.equal(analyze(source).diagnostics[1]!.start, source.lastIndexOf("DROP TABLE"));
});

test("reports nothing on INSERT … OVERRIDING … VALUE", () => {
  const table = "CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY);";
  for (const kind of ["SYSTEM", "USER"]) {
    assert.deepEqual(
      failures(`${table}\nINSERT INTO t (a) OVERRIDING ${kind} VALUE VALUES (1);`),
      [],
    );
  }
});

test("does not report statements on objects the document never declares", () => {
  for (const source of [
    "CREATE INDEX i ON t (a);",
    "ALTER TABLE t ADD COLUMN b int;",
    "ALTER TABLE t RENAME TO u;",
    "ALTER TABLE t RENAME COLUMN a TO b; ALTER TABLE t DROP COLUMN c;",
    "DROP TABLE t; DROP INDEX i; DROP VIEW v; DROP TRIGGER g ON t; DROP TYPE m;",
    "DROP SEQUENCE s RESTRICT; DROP SCHEMA app; DROP EXTENSION citext; DROP FUNCTION f() RESTRICT;",
    "ALTER TYPE m ADD VALUE 'a';",
    "COMMENT ON TABLE t IS 'x'; COMMENT ON COLUMN t.c IS 'x'; COMMENT ON SCHEMA app IS 'x';",
    "CREATE TABLE app.t (a int);",
    "CREATE TABLE t (a app.m, b citext, c int REFERENCES p (id));",
    "CREATE TABLE t (a int DEFAULT nextval('s'));",
    "CREATE TABLE t (a int); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p;",
    "CREATE VIEW v AS SELECT * FROM t;",
    "CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();",
    "CREATE TABLE c (x int); ALTER SEQUENCE s OWNED BY c.x;",
  ]) {
    assert.deepEqual(failures(source), [], source);
  }
});

test("reports an object that the document declares only later", () => {
  for (const [source, statement] of [
    ["CREATE INDEX i ON t (a); CREATE TABLE t (a int);", "CREATE INDEX i ON t (a);"],
    ["DROP TABLE t; CREATE TABLE t (a int);", "DROP TABLE t;"],
    ["CREATE TABLE app.t (a int); CREATE SCHEMA app;", "CREATE TABLE app.t (a int);"],
    ["CREATE TABLE t (a m); CREATE TYPE m AS ENUM ();", "CREATE TABLE t (a m);"],
    ["CREATE TABLE t (a citext); CREATE EXTENSION citext;", "CREATE TABLE t (a citext);"],
  ] as const) {
    assert.deepEqual(
      failures(source).map(([text]) => text),
      [statement],
      source,
    );
  }
});

test("keeps today's keys without DROP or rename, and for lifetimes that reach the end", () => {
  assert.deepEqual(keys(analyze("CREATE TABLE t (a int); ALTER TABLE t ADD COLUMN b int;")), [
    '["public","t"]',
    '["public","t","a"]',
    '["public","t","b"]',
  ]);
  const analysis = analyze("CREATE TABLE t (a int); DROP TABLE t; CREATE TABLE t (a int);");
  const [first, column, last, lastColumn] = keys(analysis);
  assert.ok(first!.startsWith('["public","t"]#'), first);
  assert.ok(column!.startsWith('["public","t","a"]#'), column);
  assert.deepEqual([last, lastColumn], ['["public","t"]', '["public","t","a"]']);
  assert.deepEqual(
    analysis.declarations.map((item) => item.kind),
    [undefined, undefined, "table", "column"],
  );
  assert.notEqual(
    keys(analyze("CREATE TABLE t (z int); DROP TABLE t;"))[0],
    keys(analyze("CREATE TABLE t (y int); DROP TABLE t;"))[0],
  );
});

/** The offsets of the declarations that the reference at `offset` goes to. */
const goesTo = (source: string, offset: number) => {
  const analysis = analyze(source);
  const reference = referenceAt(analysis, offset);
  assert.ok(reference, source);
  return definitions(reference, analysis).map((span: SourceSpan) => span.start);
};

test("go-to-definition follows table, column and type lifetimes", () => {
  const source = [
    "CREATE TABLE a (id int PRIMARY KEY);",
    "CREATE TABLE early (x int REFERENCES a (id));",
    "ALTER TABLE a RENAME TO b;",
    "ALTER TABLE b RENAME COLUMN id TO key;",
    "CREATE TABLE late (z int REFERENCES b (key));",
    "CREATE TABLE a (id int PRIMARY KEY);",
    "CREATE TABLE last (w int REFERENCES a (id));",
    "CREATE TYPE m AS ENUM ();",
    "CREATE TABLE one (v m);",
    "ALTER TYPE m RENAME TO n;",
    "CREATE TABLE two (v n);",
  ].join("\n");
  assert.deepEqual(failures(source), []);
  assert.deepEqual(goesTo(source, nth(source, "a (id)")), [nth(source, "a (")]);
  assert.deepEqual(goesTo(source, nth(source, "(id)") + 1), [nth(source, "id")]);
  assert.deepEqual(goesTo(source, nth(source, "b (key)")), [nth(source, "b;")]);
  assert.deepEqual(goesTo(source, nth(source, "(key)") + 1), [nth(source, "key;")]);
  assert.deepEqual(goesTo(source, source.lastIndexOf("a (id)")), [nth(source, "a (id int", 2)]);
  assert.deepEqual(goesTo(source, nth(source, "m);")), [nth(source, "m AS")]);
  assert.deepEqual(goesTo(source, nth(source, "n);")), [nth(source, "n;")]);
});

test("a forward foreign key and a function call keep their later declaration", () => {
  const source = "CREATE TABLE c (x int REFERENCES p (k)); CREATE TABLE p (k int PRIMARY KEY);";
  assert.deepEqual(failures(source), []);
  assert.deepEqual(goesTo(source, nth(source, "p (k)")), [nth(source, "p (k int")]);
  assert.deepEqual(goesTo(source, nth(source, "(k)") + 1), [nth(source, "k int")]);
});

test("triggers, functions and extensions end with DROP", () => {
  const source = [
    "CREATE TABLE t (a int);",
    "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'x';",
    "CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();",
    "DROP TRIGGER g ON t;",
    "CREATE TRIGGER g AFTER DELETE ON t FOR EACH ROW EXECUTE FUNCTION f();",
    "COMMENT ON TRIGGER g ON t IS 'x';",
    "CREATE EXTENSION citext;",
    "DROP EXTENSION citext;",
    "CREATE EXTENSION citext;",
    "CREATE TABLE u (v citext);",
  ].join("\n");
  assert.deepEqual(failures(source), []);
  assert.deepEqual(goesTo(source, nth(source, "g ON t IS")), [nth(source, "g AFTER", 2)]);
  assert.deepEqual(goesTo(source, nth(source, "citext);")), [nth(source, "citext;", 3)]);
  const ended = analyze(source).declarations.filter((item) => item.key.includes("#"));
  assert.deepEqual(
    ended.map((item) => source.slice(item.selection.start, item.selection.end)),
    ["g", "citext"],
  );
});

const renamed = (source: string, offset: number, text: string) => {
  const analysis = analyze(source);
  const site = renameSiteAt(analysis, offset);
  assert.ok(site, source);
  let result = source;
  for (const span of renameSpans(site.key, analysis).toReversed()) {
    result = result.slice(0, span.start) + text + result.slice(span.end);
  }
  return result;
};

test("rename edits one table lifetime, with the source of the rename that ends it", () => {
  const source =
    "CREATE TABLE a (id int); CREATE INDEX i ON a (id); ALTER TABLE a RENAME TO b; CREATE INDEX j ON b (id); DROP TABLE b;";
  assert.equal(
    renamed(source, nth(source, "a ("), "n"),
    "CREATE TABLE n (id int); CREATE INDEX i ON n (id); ALTER TABLE n RENAME TO b; CREATE INDEX j ON b (id); DROP TABLE b;",
  );
  assert.equal(
    renamed(source, nth(source, "b;"), "n"),
    "CREATE TABLE a (id int); CREATE INDEX i ON a (id); ALTER TABLE a RENAME TO n; CREATE INDEX j ON n (id); DROP TABLE n;",
  );
  assert.equal(
    renamed(source, nth(source, "id"), "n"),
    "CREATE TABLE a (n int); CREATE INDEX i ON a (n); ALTER TABLE a RENAME TO b; CREATE INDEX j ON b (n); DROP TABLE b;",
  );
});

test("rename edits one column or type lifetime", () => {
  const column =
    "CREATE TABLE t (a int); CREATE INDEX i ON t (a); ALTER TABLE t RENAME COLUMN a TO b; ALTER TABLE t ALTER COLUMN b SET NOT NULL; ALTER TABLE t DROP COLUMN b;";
  assert.equal(
    renamed(column, nth(column, "a int"), "n"),
    "CREATE TABLE t (n int); CREATE INDEX i ON t (n); ALTER TABLE t RENAME COLUMN n TO b; ALTER TABLE t ALTER COLUMN b SET NOT NULL; ALTER TABLE t DROP COLUMN b;",
  );
  assert.equal(
    renamed(column, nth(column, "b;"), "n"),
    "CREATE TABLE t (a int); CREATE INDEX i ON t (a); ALTER TABLE t RENAME COLUMN a TO n; ALTER TABLE t ALTER COLUMN n SET NOT NULL; ALTER TABLE t DROP COLUMN n;",
  );
  const type =
    "CREATE TYPE m AS ENUM (); ALTER TYPE m ADD VALUE 'a'; ALTER TYPE m RENAME TO n; DROP TYPE n;";
  assert.equal(
    renamed(type, nth(type, "m AS"), "z"),
    "CREATE TYPE z AS ENUM (); ALTER TYPE z ADD VALUE 'a'; ALTER TYPE z RENAME TO n; DROP TYPE n;",
  );
  assert.equal(
    renamed(type, nth(type, "n;"), "z"),
    "CREATE TYPE m AS ENUM (); ALTER TYPE m ADD VALUE 'a'; ALTER TYPE m RENAME TO z; DROP TYPE z;",
  );
});

test("rename of a column of a table another document declares", () => {
  const source =
    "ALTER TABLE t ADD COLUMN c int; CREATE INDEX i ON t (c); ALTER TABLE t RENAME TO u;";
  assert.equal(
    renamed(source, nth(source, "c int"), "n"),
    "ALTER TABLE t ADD COLUMN n int; CREATE INDEX i ON t (n); ALTER TABLE t RENAME TO u;",
  );
  const analysis = analyze(source);
  assert.ok(analysis.occurrences?.some((item) => item.key === '["public","t"]'));
  assert.deepEqual(
    analysis.declarations.filter((item) => item.kind !== undefined).map((item) => item.key),
    ['["public","u","c"]', '["public","u"]'],
  );
});

test("refuses the names of other relations in a script that drops or renames", () => {
  const source = [
    "CREATE TABLE t (a int, CONSTRAINT k UNIQUE (a));",
    "CREATE VIEW v AS SELECT 1;",
    "CREATE SEQUENCE s;",
    "CREATE INDEX i ON t (a);",
    "ALTER SEQUENCE s RENAME TO s2;",
  ].join("\n");
  const analysis = analyze(source);
  const table = analysis.declarations[0]!;
  assert.deepEqual(
    analysis.declarations
      .filter((item) => item.scope === table.scope && item.kind === undefined)
      .map((item) => item.nameKey),
    ["k", "v", "s", "i", "s2"],
  );
  assert.equal(renameSiteAt(analysis, 0), undefined);
  assert.equal(
    analyze("CREATE TABLE t (a int); CREATE VIEW v AS SELECT 1;").declarations.length,
    2,
  );
});

/**
 * The candidates at `▮` from the completion's declarations and, with `merged`, as the extension
 * adds them, from the analysis of the document without the typed statement.
 */
const candidates = (marked: string, merged = true) => {
  const offset = marked.indexOf("▮");
  const source = marked.slice(0, offset) + marked.slice(offset + 1);
  const completion = languageService.complete!(source, offset);
  assert.ok(completion, marked);
  const start = source.lastIndexOf(";", offset - 1) + 1;
  const end = source.indexOf(";", offset);
  const rest = source.slice(0, start) + (end === -1 ? "" : source.slice(end + 1));
  return completionCandidates(completion, [
    { declarations: completion.declarations ?? [] },
    ...(merged ? [analyze(rest)] : []),
  ]).map((item) => item.text);
};

test("completes the target, the source and subquery tables inside MERGE", () => {
  const head = "CREATE TABLE a (x int);\nCREATE TABLE b (y int);\n";
  const on = "MERGE INTO a USING b ON a.x = b.y";
  for (const typed of [
    "MERGE INTO ▮",
    "MERGE INTO a USING ▮",
    "MERGE INTO a USING b ON EXISTS (SELECT 1 FROM ▮",
    `${on} WHEN MATCHED AND EXISTS (SELECT 1 FROM ▮`,
    `${on} WHEN MATCHED THEN UPDATE SET x = (SELECT y FROM ▮`,
    `${on} WHEN MATCHED THEN DELETE RETURNING (SELECT 1 FROM ▮`,
  ]) {
    assert.deepEqual(candidates(head + typed), ["a", "b"], typed);
  }
});

test("offers added columns after ADD COLUMN, at index and foreign key sites", () => {
  const head = "CREATE TABLE a (x int);\nALTER TABLE a ADD COLUMN b int;\n";
  assert.deepEqual(candidates(`${head}CREATE INDEX i ON a (▮`), ["x", "b"]);
  assert.deepEqual(candidates(`${head}CREATE TABLE c (y int REFERENCES a (▮`), ["x", "b"]);
  assert.deepEqual(candidates("ALTER TABLE e ADD COLUMN b int;\nCREATE INDEX i ON e (▮"), ["b"]);
  assert.deepEqual(candidates(`${head}ALTER TABLE a ADD COLUMN c int REFERENCES a (▮`), [
    "x",
    "b",
    "c",
  ]);
});

test("offers the structure as of the statement", () => {
  const dropped = "CREATE TABLE a (x int);\nDROP TABLE a;\n";
  assert.deepEqual(candidates(`${dropped}CREATE INDEX i ON a (▮`), []);
  assert.deepEqual(candidates(`${dropped}CREATE INDEX i ON ▮`), []);
  assert.deepEqual(candidates(`${dropped}CREATE TABLE a (y int);\nCREATE INDEX i ON a (▮`), ["y"]);
  const columns = "CREATE TABLE a (x int, y int);\nALTER TABLE a DROP COLUMN x;\n";
  assert.deepEqual(candidates(`${columns}CREATE INDEX i ON a (▮`), ["y"]);
  assert.deepEqual(
    candidates(
      "CREATE TABLE a (x int);\nCREATE INDEX i ON a (▮);\nALTER TABLE a RENAME COLUMN x TO z;",
      false,
    ),
    ["x"],
  );
  const later = "\nALTER TABLE a RENAME TO b;";
  assert.deepEqual(candidates(`CREATE TABLE a (x int);\nCREATE INDEX i ON ▮;${later}`, false), [
    "a",
  ]);
  assert.deepEqual(candidates(`CREATE TABLE a (x int);${later}\nCREATE INDEX i ON ▮`), ["b"]);
});

test("adds no completion site to DROP and RENAME", () => {
  for (const marked of [
    "CREATE TABLE a (x int); DROP TABLE ▮",
    "CREATE TABLE a (x int); ALTER TABLE a DROP COLUMN ▮",
  ]) {
    const offset = marked.indexOf("▮");
    assert.equal(languageService.complete!(marked.replace("▮", ""), offset), undefined, marked);
  }
});

test("maps returned declarations to offsets of the document", () => {
  const marked =
    "CREATE TABLE a (x int);\nCREATE TABLE c (y int REFERENCES ▮);\nALTER TABLE a RENAME TO bb;";
  const offset = marked.indexOf("▮");
  const source = marked.replace("▮", "");
  const completion = languageService.complete!(source, offset)!;
  assert.deepEqual(
    completion.declarations
      ?.map(({ selection }) => source.slice(selection.start, selection.end))
      .toSorted(),
    ["a", "c", "x", "y"],
  );
});

test("a temporary table does not end the table it shadows", () => {
  const source =
    "CREATE TABLE t (a int); CREATE TEMPORARY TABLE t (b int); DROP TABLE t; CREATE INDEX i ON t (a);";
  assert.deepEqual(failures(source), []);
  assert.deepEqual(
    analyze(source)
      .declarations.filter((item) => item.kind !== undefined)
      .map((item) => item.key),
    ['["public","t"]', '["public","t","a"]'],
  );
});

test("PREPARE reads its statement's tables as references and declares nothing", () => {
  const source = "CREATE TABLE t (a int); PREPARE p (int) AS SELECT a FROM t WHERE a = $1;";
  assert.deepEqual(failures(source), []);
  assert.deepEqual(goesTo(source, source.indexOf("FROM t") + 5), [
    source.indexOf("CREATE TABLE t") + "CREATE TABLE ".length,
  ]);
  // Nothing is declared by the statement: the table and its column are the only declarations.
  assert.deepEqual(
    analyze(source).declarations.map((item) => item.kind),
    analyze("CREATE TABLE t (a int);").declarations.map((item) => item.kind),
  );
});
