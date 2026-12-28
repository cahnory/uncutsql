// Statement-scoped analysis inside one document (ADR 0036 Decision 6).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  completionCandidates,
  definitions,
  referenceAt,
  renameSiteAt,
  renameSpans,
} from "@uncutsql/core";
import type { SchemaAnalysis, SourceSpan } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";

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

test("shows each precondition failure at its statement", () => {
  const source = [
    "CREATE TABLE t (a);",
    "ALTER TABLE t ADD COLUMN a;",
    "CREATE TABLE u (a);",
    "DROP TABLE u;",
    "DROP TABLE u;",
  ].join("\n");
  const found = failures(source);
  assert.deepEqual(
    found.map(([text]) => text),
    ["ALTER TABLE t ADD COLUMN a;", "DROP TABLE u;"],
  );
  assert.match(found[0]![1]!, /already has this column/);
  assert.equal(analyze(source).diagnostics[1]!.start, source.lastIndexOf("DROP"));
});

test("shows a statement that is not modelled yet, and still formats and outlines it", () => {
  const statement = "CREATE TABLE t2 AS SELECT rowid FROM t;";
  const source = `CREATE TABLE t (a);\n${statement}\nCREATE INDEX i ON t2 (a);`;
  const found = failures(source);
  assert.deepEqual(
    found.map(([text]) => text),
    [statement],
  );
  assert.match(found[0]![1]!, /^CREATE TABLE main\.t2 AS: .* is not supported yet$/);
  assert.deepEqual(
    analyze(source).symbols.map((item) => item.name),
    ["t", "t2", "i"],
  );
  const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
  const formatted = Effect.runSync(dialect.format(parse(statement)));
  assert.match(formatted, /^CREATE TABLE "t2" AS\b/);
  assert.deepEqual(parse(formatted), parse(statement));
});

test("shows an unmatched transaction statement at its statement, without an outline entry", () => {
  const source = "CREATE TABLE t (a);\nSAVEPOINT sp;\nRELEASE sp;\nROLLBACK TO sp;";
  assert.deepEqual(failures(source), [
    ["ROLLBACK TO sp;", "ROLLBACK TO sp: no savepoint sp is open"],
  ]);
  assert.deepEqual(
    analyze(source).symbols.map((item) => item.name),
    ["t"],
  );
  for (const alone of ["COMMIT;", "END;", "ROLLBACK;", "RELEASE sp;"]) {
    assert.equal(failures(alone).length, 1, alone);
  }
});

test("does not report statements on objects the document never declares", () => {
  for (const source of [
    "CREATE INDEX i ON t (a);",
    "ALTER TABLE t ADD COLUMN b;",
    "ALTER TABLE t RENAME TO u;",
    "DROP TABLE t; DROP INDEX i; DROP VIEW v; DROP TRIGGER g;",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;",
    "INSERT INTO t (a) SELECT 1; SELECT * FROM v; UPDATE t SET a = 1;",
    "DELETE FROM t WHERE a = 1; INSERT INTO t DEFAULT VALUES; INSERT INTO t (a) VALUES (1);",
    "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = excluded.a; UPDATE t SET a = u.b FROM u;",
    "CREATE TABLE a (x); CREATE VIEW v AS SELECT * FROM other; ALTER TABLE a RENAME TO b;",
  ]) {
    assert.deepEqual(failures(source), [], source);
  }
});

test("reports an object that the document declares only later", () => {
  for (const [source, statement] of [
    ["CREATE INDEX i ON t (a); CREATE TABLE t (a);", "CREATE INDEX i ON t (a);"],
    ["DROP TABLE t; CREATE TABLE t (a);", "DROP TABLE t;"],
    ["ALTER TABLE t ADD COLUMN b; CREATE TABLE t (a);", "ALTER TABLE t ADD COLUMN b;"],
  ] as const) {
    assert.deepEqual(
      failures(source).map(([text]) => text),
      [statement],
      source,
    );
  }
});

test("reports a foreign key to a dropped parent at the statement that holds it", () => {
  const source = "CREATE TABLE p (k); CREATE TABLE c (x REFERENCES p); DROP TABLE p;";
  assert.deepEqual(
    failures(source).map(([text]) => text),
    ["CREATE TABLE c (x REFERENCES p);"],
  );
});

const keys = (analysis: SchemaAnalysis) => analysis.declarations.map((item) => item.key);

test("keeps today's keys without DROP or rename, and for lifetimes that reach the end", () => {
  assert.deepEqual(keys(analyze("CREATE TABLE t (a); ALTER TABLE t ADD COLUMN b;")), [
    '["MAIN","T"]',
    '["MAIN","T","A"]',
    '["MAIN","T","B"]',
  ]);
  const analysis = analyze("CREATE TABLE t (a); DROP TABLE t; CREATE TABLE t (a);");
  const [first, column, last, lastColumn] = keys(analysis);
  assert.ok(first!.startsWith('["MAIN","T"]#'), first);
  assert.ok(column!.startsWith('["MAIN","T","A"]#'), column);
  assert.deepEqual([last, lastColumn], ['["MAIN","T"]', '["MAIN","T","A"]']);
  assert.deepEqual(
    analysis.declarations.map((item) => item.kind),
    [undefined, undefined, "table", "column"],
  );
  assert.notEqual(
    keys(analyze("CREATE TABLE t (z); DROP TABLE t;"))[0],
    keys(analyze("CREATE TABLE t (y); DROP TABLE t;"))[0],
  );
});

/** The text and offset of the declarations that the reference at `offset` goes to. */
const goesTo = (source: string, offset: number) => {
  const analysis = analyze(source);
  const reference = referenceAt(analysis, offset);
  assert.ok(reference, source);
  return definitions(reference, analysis).map((span: SourceSpan) => span.start);
};

test("go-to-definition follows lifetimes across renames", () => {
  const source = [
    "CREATE TABLE a (id PRIMARY KEY);",
    "CREATE TABLE early (x REFERENCES a (id), y REFERENCES b (id));",
    "ALTER TABLE a RENAME TO b;",
    "CREATE TABLE late (z REFERENCES b (id));",
    "CREATE TABLE a (id PRIMARY KEY);",
    "CREATE TABLE last (w REFERENCES a (id));",
  ].join("\n");
  assert.deepEqual(failures(source), []);
  const first = nth(source, "a (");
  const renamed = nth(source, "b;");
  const again = nth(source, "a (id PRIMARY", 2);
  const column = nth(source, "id");
  // `a` before the rename, which SQLite rewrites; `b` before and after it.
  assert.deepEqual(goesTo(source, nth(source, "a (id)")), [first]);
  assert.deepEqual(goesTo(source, nth(source, "b (id)")), [renamed]);
  assert.deepEqual(goesTo(source, nth(source, "b (id)", 2)), [renamed]);
  // The column keeps its lifetime across the table rename.
  for (const n of [2, 3, 4]) {
    const at = source.indexOf("(id)", nth(source, "REFERENCES", n - 1)) + 1;
    assert.deepEqual(goesTo(source, at), [column]);
  }
  const last = source.lastIndexOf("a (id)");
  assert.deepEqual(goesTo(source, last), [again]);
});

test("a foreign key follows the name through DROP and CREATE to the end", () => {
  const source =
    "CREATE TABLE p (k); CREATE TABLE c (x REFERENCES p (k)); DROP TABLE p; CREATE TABLE p (k);";
  assert.deepEqual(goesTo(source, nth(source, "p (k)", 2)), [nth(source, "p (k)", 3)]);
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

test("rename edits one lifetime, with the source of the rename that ends it", () => {
  const source =
    "CREATE TABLE a (id); CREATE INDEX i ON a (id); ALTER TABLE a RENAME TO b; CREATE INDEX j ON b (id); DROP TABLE b;";
  assert.equal(
    renamed(source, nth(source, "a ("), "n"),
    "CREATE TABLE n (id); CREATE INDEX i ON n (id); ALTER TABLE n RENAME TO b; CREATE INDEX j ON b (id); DROP TABLE b;",
  );
  assert.equal(
    renamed(source, nth(source, "b;"), "n"),
    "CREATE TABLE a (id); CREATE INDEX i ON a (id); ALTER TABLE a RENAME TO n; CREATE INDEX j ON n (id); DROP TABLE n;",
  );
  assert.equal(
    renamed(source, nth(source, "id"), "n"),
    "CREATE TABLE a (n); CREATE INDEX i ON a (n); ALTER TABLE a RENAME TO b; CREATE INDEX j ON b (n); DROP TABLE b;",
  );
});

test("rename of an added column and of a table another document declares", () => {
  const source = "ALTER TABLE t ADD COLUMN c; CREATE INDEX i ON t (c); ALTER TABLE t RENAME TO u;";
  assert.equal(
    renamed(source, nth(source, "c;"), "n"),
    "ALTER TABLE t ADD COLUMN n; CREATE INDEX i ON t (n); ALTER TABLE t RENAME TO u;",
  );
  const analysis = analyze(source);
  // The source token keeps the key of the other document's declaration.
  assert.ok(analysis.occurrences?.some((item) => item.key === '["MAIN","T"]'));
  assert.deepEqual(
    analysis.declarations.filter((item) => item.kind !== undefined).map((item) => item.key),
    ['["MAIN","U","C"]', '["MAIN","U"]'],
  );
});

test("rename keeps TEMP rules and refuses names of views and indexes of a changing script", () => {
  const temp = analyze("CREATE TEMP TABLE t (a); ALTER TABLE t RENAME TO u;");
  assert.ok(temp.declarations.every((item) => item.nameKey === undefined));
  assert.deepEqual(
    temp.unresolvedNames?.map((item) => [item.context, item.nameKey]),
    [
      ["table", "T"],
      ["table", "U"],
    ],
  );
  const analysis = analyze(
    "CREATE TABLE t (a); CREATE VIEW v AS SELECT 1; ALTER TABLE t RENAME TO u;",
  );
  const table = analysis.declarations[0]!;
  const taken = analysis.declarations.filter(
    (item) => item.scope === table.scope && item.nameKey === "V",
  );
  assert.equal(taken.length, 1);
  assert.equal(taken[0]!.kind, undefined);
  assert.equal(renameSiteAt(analysis, 0), undefined);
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

test("offers added columns after ADD COLUMN, at index and foreign key sites", () => {
  const head = "CREATE TABLE a (x);\nALTER TABLE a ADD COLUMN b;\n";
  assert.deepEqual(candidates(`${head}CREATE INDEX i ON a (▮`), ["x", "b"]);
  assert.deepEqual(candidates(`${head}CREATE TABLE c (y REFERENCES a (▮`), ["x", "b"]);
  assert.deepEqual(candidates("ALTER TABLE e ADD COLUMN b;\nCREATE INDEX i ON e (▮"), ["b"]);
  assert.deepEqual(candidates(`${head}ALTER TABLE a ADD COLUMN c REFERENCES a (▮`), [
    "x",
    "b",
    "c",
  ]);
});

test("offers the structure as of the statement, and the final one to foreign keys", () => {
  const dropped = "CREATE TABLE a (x);\nDROP TABLE a;\n";
  assert.deepEqual(candidates(`${dropped}CREATE INDEX i ON a (▮`), []);
  assert.deepEqual(candidates(`${dropped}CREATE INDEX i ON ▮`), []);
  assert.deepEqual(candidates(`${dropped}CREATE TABLE a (y);\nCREATE INDEX i ON a (▮`), ["y"]);
  assert.deepEqual(candidates("CREATE TABLE a (x);\nCREATE INDEX i ON a (▮);\nDROP TABLE a;"), [
    "x",
  ]);
  const later = "\nALTER TABLE a RENAME TO b;";
  assert.deepEqual(candidates(`CREATE TABLE a (x);\nCREATE INDEX i ON ▮;${later}`, false), ["a"]);
  assert.deepEqual(candidates(`CREATE TABLE a (x);\nCREATE TABLE c (y REFERENCES ▮);${later}`), [
    "c",
    "b",
  ]);
  assert.deepEqual(candidates(`CREATE TABLE a (x);${later}\nCREATE INDEX i ON ▮`), ["b"]);
});

/** Where the occurrence at `offset` is declared. */
const declarationsOf = (source: string) => {
  const analysis = analyze(source);
  return (offset: number) => {
    const { key } = analysis.occurrences!.find((item) => item.start === offset)!;
    return analysis.declarations
      .filter((item) => item.key === key)
      .map((item) => item.selection.start);
  };
};

test("a column's lifetime ends at RENAME COLUMN and a new one starts at the target", () => {
  const source = [
    "CREATE TABLE t (a PRIMARY KEY, other);",
    "CREATE TABLE early (x REFERENCES t (a));",
    "CREATE INDEX i ON t (a);",
    "ALTER TABLE t RENAME COLUMN a TO bb;",
    "CREATE INDEX j ON t (bb);",
    "ALTER TABLE t ADD COLUMN a;",
    "CREATE INDEX k ON t (a);",
  ].join("\n");
  assert.deepEqual(failures(source), []);
  const first = nth(source, "a PRIMARY");
  const renamed = nth(source, "bb");
  const again = nth(source, "a;");
  assert.deepEqual(goesTo(source, nth(source, "a));")), [first]);
  // Index terms and the rename source are occurrences of the lifetime they name.
  const declaredAt = declarationsOf(source);
  assert.deepEqual(declaredAt(nth(source, "a);")), [first]);
  assert.deepEqual(declaredAt(nth(source, "a TO")), [first]);
  assert.deepEqual(declaredAt(nth(source, "bb);")), [renamed]);
  assert.deepEqual(declaredAt(source.lastIndexOf("a);")), [again]);
  const head = "CREATE TABLE t (a);\n";
  const rename = "ALTER TABLE t RENAME a TO b;";
  assert.deepEqual(candidates(`${head}CREATE INDEX i ON t (▮);\n${rename}`, false), ["a"]);
  assert.deepEqual(candidates(`${head}${rename}\nCREATE INDEX i ON t (▮`, false), ["b"]);
  assert.deepEqual(
    failures(`${head}${rename}\nCREATE INDEX i ON t (a);`).map(([text]) => text),
    ["CREATE INDEX i ON t (a);"],
  );
  // A view over a relation that another document may declare is not reported.
  assert.deepEqual(failures(`${head}CREATE VIEW v AS SELECT * FROM Other;\n${rename}`), []);
  assert.deepEqual(failures("ALTER TABLE elsewhere RENAME a TO b;"), []);
});

test("adds no completion site to ALTER and DROP", () => {
  for (const marked of ["CREATE TABLE a (x); DROP TABLE ▮", "CREATE TABLE a (x); ALTER TABLE ▮"]) {
    const offset = marked.indexOf("▮");
    assert.equal(languageService.complete!(marked.replace("▮", ""), offset), undefined, marked);
  }
});

test("maps returned declarations to offsets of the document", () => {
  const marked =
    "CREATE TABLE a (x);\nCREATE TABLE c (y REFERENCES ▮);\nALTER TABLE a RENAME TO bb;";
  const offset = marked.indexOf("▮");
  const source = marked.replace("▮", "");
  const completion = languageService.complete!(source, offset)!;
  assert.deepEqual(
    completion.declarations
      ?.map(({ selection }) => source.slice(selection.start, selection.end))
      .toSorted(),
    ["bb", "c", "x", "y"],
  );
});

test("reports the new data forms at their statement, and gives them no symbol", () => {
  const source = [
    "CREATE TABLE t (a, b);",
    "CREATE TABLE u (x);",
    "DELETE FROM t WHERE y = 1;",
    "INSERT INTO t (y) VALUES (1);",
    "INSERT INTO t DEFAULT VALUES;",
    "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b = excluded.y;",
    "UPDATE t SET a = u.y FROM u;",
    "DELETE FROM t;",
  ].join("\n");
  assert.deepEqual(failures(source), [
    ["DELETE FROM t WHERE y = 1;", "DELETE FROM t: column y is not declared"],
    ["INSERT INTO t (y) VALUES (1);", "INSERT INTO t: column y is not declared"],
    [
      "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b = excluded.y;",
      "INSERT INTO t: column excluded.y is not declared",
    ],
    ["UPDATE t SET a = u.y FROM u;", "UPDATE t: column u.y is not declared"],
  ]);
  assert.deepEqual(
    analyze(source).symbols.map((item) => item.name),
    ["t", "u"],
  );
});

test("a syntax error in a new data form is reported at the form", () => {
  const source = "CREATE TABLE t (a); DELETE FROM t RETURNING t.*;";
  const [item] = analyze(source).diagnostics;
  assert.match(item!.message, /not supported yet$/);
});

test("a column's lifetime ends at DROP COLUMN", () => {
  const head = "CREATE TABLE t (a, b);\n";
  const drop = "ALTER TABLE t DROP COLUMN a;";
  const source = `${head}${drop}`;
  assert.deepEqual(failures(source), []);
  assert.deepEqual(declarationsOf(source)(nth(source, "a;")), [nth(source, "a, b")]);
  assert.deepEqual(candidates(`${head}CREATE INDEX i ON t (▮);\n${drop}`, false), ["a", "b"]);
  assert.deepEqual(candidates(`${source}\nCREATE INDEX i ON t (▮`, false), ["b"]);
  // A view over a relation that another document may declare is not reported.
  assert.deepEqual(failures(`${head}CREATE VIEW v AS SELECT * FROM Other;\n${drop}`), []);
});
