// Characterization of the bounded MYF-02 DIRECT COMPLETION slice (ADR 0025): `complete` offers
// candidates only at the proven direct sites — the CREATE TABLE local PRIMARY KEY/UNIQUE/FOREIGN
// KEY column lists, the FOREIGN KEY parent (qualified or not) and referenced-column lists, the
// CREATE INDEX target and bare terms (unique or not), and the ALTER TABLE ADD PRIMARY KEY / ADD
// FOREIGN KEY local columns and foreign-key sites — by repairing the typed statement with the
// `uncutsql_completion` placeholder and re-walking it in probe mode, which ignores the failure of
// the statement being completed without hiding any other. Excluded positions — ALTER ADD INDEX and
// the ALTER target, Modify/Change/Rename/DropColumn, defaults, checks, generated and expression
// bodies, view FROM, functional terms, column definitions, DROP targets, constraint and index
// renames, inline plain INDEX elements, AFTER columns, external tables — give no completion.
// Conditional backticks, qualifiedText and the 64-code-point fail-closed metadata rules apply to
// the candidates, and seeded context externals are refused as in `analyze`. The probe is hardened:
// graph closure is read syntax-aware from the ORIGINAL documents (AST checks, so a non-whitelisted
// action after the cursor still refuses — even when the original parse failure is caused by the
// missing completion identifier, caught by a closure-only insert-at-cursor probe — and keywords in
// strings or comments never count), a graph-closed probe refuses outright instead of falling back
// to the repaired statement alone, every declaration visible at the site is revalidated against
// its final owner, and the forward statement boundary is SQL-aware (strings, quoted identifiers,
// comments). The replacement probe omits ordinary post-cursor same-statement declarations by
// contract. No benchmark rows, package exports or VS Code wiring.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { completionCandidates } from "@uncutsql/core";
import type { SchemaCompletion, SchemaContext } from "@uncutsql/core";

import { completionParseSpy } from "../src/completion-parse-spy.ts";
import { languageService } from "../src/language-service.ts";

const { analyze, complete } = languageService;

// The internal parse-spy listener is reset after every case, so no test listener leaks into the
// next; it is a listener, not a parse cache.
afterEach(() => {
  completionParseSpy.current = undefined;
});

/** The parse events of one call, read through the internal seam and reset in `finally`. */
const parseEvents = (run: () => unknown): { hit: boolean; text: string }[] => {
  const events: { hit: boolean; text: string }[] = [];
  completionParseSpy.current = (event) => events.push(event);
  try {
    run();
  } finally {
    completionParseSpy.current = undefined;
  }
  return events;
};

/** The cursor offset of a marked source and the source without its `▮` marker. */
const marked = (text: string) => {
  const offset = text.indexOf("▮");
  assert.ok(offset >= 0, text);
  return { offset, source: text.slice(0, offset) + text.slice(offset + 1) };
};

/** The completion at `▮`, or `undefined` where no site is known. */
const completeAt = (text: string, context?: SchemaContext): SchemaCompletion | undefined => {
  const { offset, source } = marked(text);
  return complete!(source, offset, context);
};

/**
 * The candidate texts at `▮`. Without a context: from the completion's own declarations and, as
 * the extension adds them, from the analysis of the document without the typed statement. With a
 * context: from the completion's declarations alone, which carry the context documents'
 * declarations with their document indexes, as core's contract and the extension read them.
 */
const candidates = (text: string, context?: SchemaContext): string[] => {
  const { offset, source } = marked(text);
  const completion = complete!(source, offset, context);
  assert.ok(completion, text);
  const own = { declarations: completion.declarations ?? [] };
  if (context) {
    return completionCandidates(completion, [own]).map((candidate) => candidate.text);
  }
  const start = source.lastIndexOf(";", offset - 1) + 1;
  const end = source.indexOf(";", offset);
  const rest = source.slice(0, start) + (end === -1 ? "" : source.slice(end + 1));
  return completionCandidates(completion, [own, analyze(rest)]).map((candidate) => candidate.text);
};

/** A context whose `externals` is an arbitrary value, to probe the fail-closed refusal. */
const contextWith = (externals: unknown): SchemaContext => ({
  documents: [],
  externals: externals as SchemaContext["externals"],
});

/** The completion's declarations as [kind, span text, start, end] rows against the source. */
const declarationRows = (text: string): (string | number | null)[][] => {
  const { offset, source } = marked(text);
  const completion = complete!(source, offset);
  assert.ok(completion, text);
  return (completion.declarations ?? []).map((declaration) => [
    declaration.kind ?? null,
    source.slice(declaration.selection.start, declaration.selection.end),
    declaration.selection.start,
    declaration.selection.end,
  ]);
};

test("completes the local PRIMARY KEY and UNIQUE column lists of a CREATE TABLE", () => {
  const text = "CREATE TABLE t (a INT, b INT, PRIMARY KEY (▮));";
  const { offset, source } = marked(text);
  const primary = complete!(source, offset);
  assert.ok(primary);
  assert.equal(primary.expected, "column");
  assert.equal(primary.scope, '[null,null,"t"]');
  assert.deepEqual(primary.span, { end: offset, start: offset });
  assert.deepEqual(candidates(text), ["a", "b"]);
  assert.deepEqual(candidates("CREATE TABLE t (a INT, UNIQUE KEY uq (▮));"), ["a"]);
  assert.deepEqual(candidates("CREATE TABLE t (a INT, b INT, PRIMARY KEY (a▮));"), ["a", "b"]);
});

test("completes the local FOREIGN KEY column list of a CREATE TABLE", () => {
  const completion = completeAt("CREATE TABLE t (a INT, b INT, FOREIGN KEY (▮) REFERENCES p (x));");
  assert.ok(completion);
  assert.equal(completion.expected, "column");
  assert.equal(completion.scope, '[null,null,"t"]');
  assert.deepEqual(candidates("CREATE TABLE t (a INT, b INT, FOREIGN KEY (▮) REFERENCES p (x));"), [
    "a",
    "b",
  ]);
});

test("completes the FOREIGN KEY parent, with qualify only when written without a qualifier", () => {
  const unqualified = completeAt(
    "CREATE TABLE p (x INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮",
  );
  assert.ok(unqualified);
  assert.equal(unqualified.expected, "table");
  assert.equal(unqualified.qualify, true);
  assert.equal(unqualified.scope, "[null,null]");
  assert.deepEqual(
    candidates("CREATE TABLE p (x INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮"),
    ["t", "p"],
  );
  // An unqualified parent also offers another database's tables, inserted with `qualifiedText`.
  assert.deepEqual(
    candidates(
      "CREATE DATABASE db; CREATE TABLE db.p (x INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮",
    ),
    ["t", "db.p"],
  );
  // A written qualifier scopes the site to that database and disables qualify; the inserted text
  // is the table name alone, the qualifier already being written.
  const qualified = completeAt(
    "CREATE DATABASE db; CREATE TABLE db.p (x INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES db.▮",
  );
  assert.ok(qualified);
  assert.equal(qualified.expected, "table");
  assert.equal(qualified.qualify, undefined);
  assert.equal(qualified.scope, '[null,"db"]');
  assert.deepEqual(
    candidates(
      "CREATE DATABASE db; CREATE TABLE db.p (x INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES db.▮",
    ),
    ["p"],
  );
  // An unqualified parent inherits the child table's database.
  const inherited = completeAt(
    "CREATE DATABASE db; CREATE TABLE db.p (x INT); CREATE TABLE db.t (a INT, FOREIGN KEY (a) REFERENCES ▮",
  );
  assert.ok(inherited);
  assert.equal(inherited.scope, '[null,"db"]');
  assert.equal(inherited.qualify, true);
});

test("completes the referenced-column list of a FOREIGN KEY in the parent's scope", () => {
  const completion = completeAt(
    "CREATE TABLE p (x INT, y INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (▮));",
  );
  assert.ok(completion);
  assert.equal(completion.expected, "column");
  assert.equal(completion.scope, '[null,null,"p"]');
  assert.deepEqual(
    candidates(
      "CREATE TABLE p (x INT, y INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (▮));",
    ),
    ["x", "y"],
  );
  assert.deepEqual(
    candidates(
      "CREATE DATABASE db; CREATE TABLE db.p (x INT, y INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES db.p (▮));",
    ),
    ["x", "y"],
  );
});

test("completes the CREATE INDEX target, qualified and unqualified", () => {
  const unqualified = completeAt("CREATE TABLE t (a INT); CREATE INDEX i ON ▮");
  assert.ok(unqualified);
  assert.equal(unqualified.expected, "table");
  assert.equal(unqualified.qualify, true);
  assert.equal(unqualified.scope, "[null,null]");
  assert.deepEqual(candidates("CREATE TABLE t (a INT); CREATE INDEX i ON ▮"), ["t"]);
  const qualified = completeAt(
    "CREATE DATABASE db; CREATE TABLE db.t (a INT); CREATE INDEX i ON db.▮",
  );
  assert.ok(qualified);
  assert.equal(qualified.qualify, undefined);
  assert.equal(qualified.scope, '[null,"db"]');
  assert.deepEqual(
    candidates("CREATE DATABASE db; CREATE TABLE db.t (a INT); CREATE INDEX i ON db.▮"),
    ["t"],
  );
});

test("completes the bare terms of a CREATE INDEX, unique or not", () => {
  assert.deepEqual(candidates("CREATE TABLE t (a INT, b INT); CREATE INDEX i ON t (▮"), ["a", "b"]);
  assert.deepEqual(candidates("CREATE TABLE t (a INT, b INT); CREATE UNIQUE INDEX i ON t (▮"), [
    "a",
    "b",
  ]);
  const completion = completeAt("CREATE TABLE t (a INT, b INT); CREATE INDEX i ON t (▮");
  assert.ok(completion);
  assert.equal(completion.expected, "column");
  assert.equal(completion.scope, '[null,null,"t"]');
});

test("completes the ALTER TABLE ADD PRIMARY KEY local columns", () => {
  const completion = completeAt("CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD PRIMARY KEY (▮)");
  assert.ok(completion);
  assert.equal(completion.expected, "column");
  assert.equal(completion.scope, '[null,null,"t"]');
  assert.deepEqual(candidates("CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD PRIMARY KEY (▮)"), [
    "a",
    "b",
  ]);
});

test("completes the ALTER TABLE ADD FOREIGN KEY local columns, parent and referenced columns", () => {
  assert.deepEqual(
    candidates(
      "CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD FOREIGN KEY (▮) REFERENCES p (x);",
    ),
    ["a", "b"],
  );
  const parent = completeAt(
    "CREATE TABLE p (x INT); CREATE TABLE t (a INT); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES ▮",
  );
  assert.ok(parent);
  assert.equal(parent.expected, "table");
  assert.equal(parent.qualify, true);
  assert.deepEqual(
    candidates(
      "CREATE TABLE p (x INT); CREATE TABLE t (a INT); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES ▮",
    ),
    ["p", "t"],
  );
  assert.deepEqual(
    candidates(
      "CREATE TABLE p (x INT, y INT); CREATE TABLE t (a INT); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p (▮)",
    ),
    ["x", "y"],
  );
  assert.deepEqual(
    candidates(
      "CREATE DATABASE db; CREATE TABLE db.p (x INT); CREATE TABLE t (a INT); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES db.▮",
    ),
    ["p"],
  );
});

test("adds no completion site at excluded positions", () => {
  for (const text of [
    // An inline plain INDEX element keeps occurrences only, as ALTER ADD INDEX does.
    "CREATE TABLE t (a INT, INDEX i (▮));",
    "CREATE TABLE t (a INT); ALTER TABLE t ADD INDEX i (▮)",
    // The ALTER target is an occurrence only.
    "CREATE TABLE t (a INT); ALTER TABLE ▮ ADD PRIMARY KEY (a);",
    // Actions outside the minimal whitelist keep the document-wide fail-closed boundary.
    "CREATE TABLE t (a INT); ALTER TABLE t DROP COLUMN ▮",
    "CREATE TABLE t (a INT, INDEX i (a)); ALTER TABLE t RENAME INDEX i TO ▮",
    // DROP targets, view FROM, column definitions and expression bodies are not sites.
    "CREATE TABLE t (a INT); DROP TABLE ▮",
    "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT * FROM ▮",
    "CREATE TABLE t (▮ INT);",
    "CREATE TABLE t (a INT CHECK (▮));",
    "CREATE TABLE t (a INT DEFAULT ▮);",
    "CREATE TABLE t (a INT, b INT AS (▮));",
    "CREATE TABLE t (a INT); CREATE INDEX i ON t ((▮ + 1));",
    "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN b INT AFTER ▮",
  ]) {
    assert.equal(completeAt(text), undefined, text);
  }
  // An external table is never offered: DECLARE EXTERNAL TABLE declares nothing.
  assert.deepEqual(
    candidates(
      "DECLARE EXTERNAL TABLE p (x INT); CREATE TABLE q (y INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮",
    ),
    ["t", "q"],
  );
});

test("reads the typed prefix: partial, backticked and reserved names", () => {
  const partial = marked("CREATE TABLE t (a INT, b INT, PRIMARY KEY (a▮));");
  const partialCompletion = complete!(partial.source, partial.offset);
  assert.ok(partialCompletion);
  assert.equal(partialCompletion.span.end, partial.offset);
  assert.equal(partial.source.slice(partialCompletion.span.start, partialCompletion.span.end), "a");
  const backticked = marked("CREATE TABLE t (a INT, b INT, PRIMARY KEY (`a▮));");
  const backtickedCompletion = complete!(backticked.source, backticked.offset);
  assert.ok(backtickedCompletion);
  assert.equal(backtickedCompletion.span.end, backticked.offset);
  assert.equal(
    backticked.source.slice(backtickedCompletion.span.start, backtickedCompletion.span.end),
    "`a",
  );
  // A reserved word reads back with conditional backticks as its candidate text.
  assert.deepEqual(candidates("CREATE TABLE t (`select` INT, a INT, PRIMARY KEY (▮));"), [
    "`select`",
    "a",
  ]);
  const reserved = marked("CREATE TABLE t (`select` INT, a INT, PRIMARY KEY (sel▮));");
  const reservedCompletion = complete!(reserved.source, reserved.offset);
  assert.ok(reservedCompletion);
  assert.equal(reservedCompletion.span.end, reserved.offset);
  assert.equal(
    reserved.source.slice(reservedCompletion.span.start, reservedCompletion.span.end),
    "sel",
  );
  assert.deepEqual(candidates("CREATE TABLE t (`select` INT, a INT, PRIMARY KEY (sel▮));"), [
    "`select`",
    "a",
  ]);
});

test("maps the probed statement's declarations to source offsets, excluding placeholder and tails", () => {
  const text = "CREATE TABLE t (a INT, b INT, PRIMARY KEY (▮));";
  const { offset, source } = marked(text);
  const completion = complete!(source, offset);
  assert.ok(completion);
  const declarations = completion.declarations ?? [];
  // The probed statement declares despite its placeholder failing the replay (probe mode), and
  // no declaration covers the placeholder or a repair tail.
  assert.deepEqual(
    declarations.map((declaration) =>
      source.slice(declaration.selection.start, declaration.selection.end),
    ),
    ["t", "a", "b"],
  );
  assert.deepEqual(
    declarations.map((declaration) => declaration.kind),
    ["table", "column", "column"],
  );
  assert.deepEqual(
    declarations.map((declaration) => declaration.key),
    ['[null,null,"t"]', '[null,null,"t","a"]', '[null,null,"t","b"]'],
  );
  for (const declaration of declarations) {
    assert.ok(declaration.selection.end <= offset, text);
  }
});

test("offers the structure as of the statement: drops, renames and refused statements", () => {
  // A relation dropped before the site is not offered.
  assert.deepEqual(
    candidates("CREATE TABLE t (a INT); DROP TABLE t; CREATE TABLE u (b INT, PRIMARY KEY (▮));"),
    ["b"],
  );
  // A rename after the cursor still scopes the site to the final name.
  const renamed = completeAt(
    "CREATE TABLE t (a INT, b INT); CREATE TABLE u (c INT, PRIMARY KEY (▮)); RENAME TABLE u TO z;",
  );
  assert.ok(renamed);
  assert.equal(renamed.scope, '[null,null,"z"]');
  assert.deepEqual(
    candidates(
      "CREATE TABLE t (a INT, b INT); CREATE TABLE u (c INT, PRIMARY KEY (▮)); RENAME TABLE u TO z;",
    ),
    ["c"],
  );
  // Probe mode ignores only the probed statement's failure: a refused duplicate CREATE declares
  // nothing, so its column is neither declared nor offered.
  const text =
    "CREATE TABLE t (a INT); CREATE TABLE t (x INT); CREATE TABLE w (c INT, PRIMARY KEY (▮)); RENAME TABLE w TO z;";
  const { offset, source } = marked(text);
  const completion = complete!(source, offset);
  assert.ok(completion);
  assert.deepEqual(candidates(text), ["c"]);
  assert.ok(
    (completion.declarations ?? []).every(
      (declaration) => source.slice(declaration.selection.start, declaration.selection.end) !== "x",
    ),
  );
});

test("completes against context documents with their document indexes and offsets", () => {
  const context: SchemaContext = { documents: ["CREATE TABLE t (a INT, b INT);"] };
  const text = "ALTER TABLE t ADD PRIMARY KEY (▮)";
  const { source } = marked(text);
  const completion = completeAt(text, context);
  assert.ok(completion);
  assert.deepEqual(candidates(text, context), ["a", "b"]);
  const declarations = completion.declarations ?? [];
  assert.equal(declarations.length, 3);
  for (const declaration of declarations) {
    assert.equal(declaration.document, 0);
  }
  assert.deepEqual(
    declarations.map((declaration) =>
      context.documents[0]!.slice(declaration.selection.start, declaration.selection.end),
    ),
    ["t", "a", "b"],
  );
  assert.ok(source.length > 0);
  // Two context documents: the index of the declaring document is carried.
  const two: SchemaContext = {
    documents: ["CREATE DATABASE db;", "CREATE TABLE db.t (a INT, b INT);"],
  };
  const second = completeAt("ALTER TABLE db.t ADD PRIMARY KEY (▮)", two);
  assert.ok(second);
  assert.deepEqual(candidates("ALTER TABLE db.t ADD PRIMARY KEY (▮)", two), ["a", "b"]);
  assert.ok((second.declarations ?? []).every((declaration) => declaration.document === 1));
  assert.deepEqual(
    (second.declarations ?? []).map((declaration) =>
      two.documents[1]!.slice(declaration.selection.start, declaration.selection.end),
    ),
    ["t", "a", "b"],
  );
  // A context-declared FOREIGN KEY parent is offered with its document index.
  const parent: SchemaContext = { documents: ["CREATE TABLE p (x INT);"] };
  const foreign = completeAt("CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮", parent);
  assert.ok(foreign);
  assert.deepEqual(candidates("CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮", parent), [
    "p",
    "t",
  ]);
  const declared = (foreign.declarations ?? []).find(
    (declaration) => declaration.document === 0 && declaration.kind === "table",
  );
  assert.ok(declared);
  assert.equal(parent.documents[0]!.slice(declared.selection.start, declared.selection.end), "p");
});

test("refuses invalid offsets and malformed input, and stays total", () => {
  const source = "CREATE TABLE t (a INT);";
  for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, source.length + 1]) {
    assert.equal(complete!(source, offset), undefined, String(offset));
  }
  assert.equal(complete!("CREATE TABLE t (a INT,,", 10), undefined);
  // Total over every offset of messy sources: never throws, and a defined completion spans only
  // up to the cursor with declarations inside the source.
  for (const messy of [
    "",
    ";",
    "CREATE TABLE t (a INT,, b INT);",
    "CREATE TABLE t (a INT DEFAULT ';'); -- ;\nCREATE TABLE u (b INT, PRIMARY KEY (",
    "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES",
    "CREATE INDEX i ON db.",
    "CREATE TABLE `t` (`a` INT, PRIMARY KEY (`a`));",
    "CREATE TABLE t (a INT) garbage garbage",
  ]) {
    for (let offset = 0; offset <= messy.length; offset += 1) {
      const completion = complete!(messy, offset);
      if (completion === undefined) {
        continue;
      }
      assert.equal(completion.span.end, offset, messy);
      assert.ok(completion.span.start <= offset, messy);
      for (const declaration of completion.declarations ?? []) {
        assert.ok(declaration.selection.start >= 0, messy);
        assert.ok(declaration.selection.end <= messy.length, messy);
      }
    }
  }
});

test("reads no text after the cursor on the alone path", () => {
  const head = "CREATE TABLE t (a INT, b INT, PRIMARY KEY (";
  const clean = complete!(head, head.length);
  assert.ok(clean);
  assert.deepEqual(complete!(head + "); this is not sql at all ;;;", head.length), clean);
});

test("scans statement boundaries past semicolons in strings and comments", () => {
  assert.deepEqual(
    candidates("CREATE TABLE t (a INT DEFAULT ';'); CREATE TABLE u (b INT, PRIMARY KEY (▮));"),
    ["b"],
  );
  assert.deepEqual(
    candidates("CREATE TABLE t (a INT); -- ;\nCREATE TABLE u (b INT, PRIMARY KEY (▮));"),
    ["b"],
  );
});

test("treats missing, empty, malformed and nonempty context.externals as analyze does", () => {
  const text = "CREATE TABLE t (a INT, PRIMARY KEY (▮));";
  const { offset, source } = marked(text);
  const plain = complete!(source, offset);
  assert.ok(plain);
  assert.deepEqual(complete!(source, offset, { documents: [] }), plain);
  assert.deepEqual(complete!(source, offset, contextWith({})), plain);
  assert.deepEqual(complete!(source, offset, contextWith({ tables: [] })), plain);
  assert.deepEqual(complete!(source, offset, contextWith({ enums: [], tables: [] })), plain);
  // Nonempty or malformed externals are refused, never ignored.
  for (const externals of [
    { tables: [{}] },
    { unknown: [] },
    { tables: {} },
    new Map(),
    new Set(),
    new Date(),
    /x/,
    null,
    "x",
    1,
  ]) {
    assert.equal(complete!(source, offset, contextWith(externals)), undefined, String(externals));
  }
});

test("rejects a FOREIGN KEY repair tail without referenced columns", () => {
  // The grammar requires the REFERENCES clause and its column list, so a tail without them cannot
  // repair the statement — the required tails always carry `(uncutsql_column)`.
  for (const source of [
    "CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p);",
    "CREATE TABLE t (a INT, FOREIGN KEY (a));",
    "CREATE TABLE p (x INT); CREATE TABLE t (a INT); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p;",
  ]) {
    const analysis = analyze(source);
    assert.equal(analysis.diagnostics.length, 1, source);
    assert.equal(analysis.ast, undefined, source);
  }
  // With the referenced-column list carried by the tail, the parent site completes.
  assert.deepEqual(
    candidates("CREATE TABLE p (x INT); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮"),
    ["t", "p"],
  );
});

test("applies the conditional-backtick and 64-code-point fail-closed rules to candidates", () => {
  // A parser-accepted 65-code-point table keeps only its base key and selection: no kind, no
  // candidates; the 64-code-point control completes normally.
  const overlong = completeAt(`CREATE TABLE ${"x".repeat(65)} (b INT, PRIMARY KEY (▮));`);
  assert.ok(overlong);
  assert.ok((overlong.declarations ?? []).every((declaration) => declaration.kind === undefined));
  assert.deepEqual(candidates(`CREATE TABLE ${"x".repeat(65)} (b INT, PRIMARY KEY (▮));`), []);
  assert.deepEqual(candidates(`CREATE TABLE ${"x".repeat(64)} (b INT, PRIMARY KEY (▮));`), ["b"]);
  // The same for a column: the invalid column is suppressed, its valid sibling is not.
  assert.deepEqual(candidates(`CREATE TABLE t (${"y".repeat(65)} INT, a INT, PRIMARY KEY (▮));`), [
    "a",
  ]);
  assert.deepEqual(candidates(`CREATE TABLE t (${"y".repeat(64)} INT, a INT, PRIMARY KEY (▮));`), [
    "y".repeat(64),
    "a",
  ]);
});

test("refuses completion when the full-document probe is graph-closed", () => {
  // An unsupported ALTER before the site closes the document's graph: no fallback to the repaired
  // statement alone may revive the site.
  assert.equal(
    completeAt(
      "CREATE TABLE t (a INT); ALTER TABLE t DROP COLUMN a; CREATE TABLE u (b INT, PRIMARY KEY (▮));",
    ),
    undefined,
  );
  // An unsupported ALTER after the site closes it too.
  assert.equal(
    completeAt(
      "CREATE TABLE t (a INT); CREATE TABLE u (b INT, PRIMARY KEY (▮)); ALTER TABLE t DROP COLUMN a;",
    ),
    undefined,
  );
  // A context document's unsupported ALTER closes the merged probe.
  assert.equal(
    completeAt("CREATE TABLE u (b INT, PRIMARY KEY (▮));", {
      documents: ["CREATE TABLE t (a INT); ALTER TABLE t DROP COLUMN a;"],
    }),
    undefined,
  );
  // Controls: a whitelisted ALTER leaves the graph open, and an ordinary parse failure still falls
  // back to the repaired statement alone rather than refusing.
  assert.deepEqual(
    candidates(
      "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN c INT; CREATE TABLE u (b INT, PRIMARY KEY (▮));",
    ),
    ["b"],
  );
  const fallback =
    "CREATE TABLE t (a INT); CREATE TABLE u (b INT, PRIMARY KEY (▮)); RENAME TABLE u TO z; not sql";
  const completion = completeAt(fallback);
  assert.ok(completion);
  assert.equal(completion.scope, '[null,null,"u"]');
  assert.deepEqual(candidates(fallback), ["b"]);
});

test("revalidates every declaration visible at the site against its final owner", () => {
  const over = "x".repeat(65);
  const ok = "x".repeat(64);
  // A table site whose table is renamed AFTER the site to an overlong name: the declaration ended
  // after the site, so it was live there and keeps its kind — and must still be revalidated
  // against its final owner, leaving only the base key and selection.
  const tableSite = `CREATE TABLE t (a INT); CREATE INDEX i ON ▮; RENAME TABLE t TO ${over};`;
  const completion = completeAt(tableSite);
  assert.ok(completion);
  assert.equal(completion.expected, "table");
  assert.deepEqual(candidates(tableSite), []);
  assert.ok(declarationRows(tableSite).every((row) => row[0] === null));
  // 64-code-point control: the final owner is valid, so the candidates remain.
  assert.deepEqual(
    candidates(`CREATE TABLE t (a INT); CREATE INDEX i ON ▮; RENAME TABLE t TO ${ok};`),
    ["t", ok],
  );
  // The same for the current table's own FOREIGN KEY parent site.
  const selfParent = `CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮); RENAME TABLE t TO ${over};`;
  assert.deepEqual(candidates(selfParent), []);
  assert.ok(declarationRows(selfParent).every((row) => row[0] === null));
  assert.deepEqual(
    candidates(`CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮); RENAME TABLE t TO ${ok};`),
    ["t"],
  );
});

test("scans the forward statement boundary SQL-aware", () => {
  // The control: no tricky semicolon after the cursor.
  const control = "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEFAULT 1); RENAME TABLE t TO z;";
  const rows = declarationRows(control);
  assert.deepEqual(rows, [
    ["table", "t", 13, 14],
    ["column", "a", 15, 16],
  ]);
  // A `;` inside a string, a quoted identifier, or a line, hash or block comment after the cursor
  // must not truncate the repaired document: the later RENAME still scopes the site to its final
  // name, and the declarations keep their original source offsets.
  for (const text of [
    "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEFAULT ';'); RENAME TABLE t TO z;",
    "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEFAULT 1 -- ; trailing\n); RENAME TABLE t TO z;",
    "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEFAULT 1 /* ; */); RENAME TABLE t TO z;",
    "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEFAULT 1 # ; trailing\n); RENAME TABLE t TO z;",
    "CREATE TABLE t(a INT, PRIMARY KEY (▮), `b``;c` INT); RENAME TABLE t TO z;",
    "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEFAULT 'it\\'s; ''x'''); RENAME TABLE t TO z;",
  ]) {
    const { offset, source } = marked(text);
    const completion = complete!(source, offset);
    assert.ok(completion, text);
    assert.equal(completion.scope, '[null,null,"z"]', text);
    assert.deepEqual(candidates(text), ["a"], text);
    assert.deepEqual(declarationRows(text), rows, text);
  }
  // A semicolon before the site never affected the forward scan.
  const before = completeAt(
    "CREATE TABLE t (a INT DEFAULT ';'); CREATE TABLE u (b INT, PRIMARY KEY (▮)); RENAME TABLE u TO z;",
  );
  assert.ok(before);
  assert.equal(before.scope, '[null,null,"z"]');
  // An unterminated block comment swallows the rest of the input: the RENAME inside it is comment
  // and correctly does not apply.
  const unterminated = completeAt(
    "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEFAULT 1); /* unterminated ; RENAME TABLE t TO z;",
  );
  assert.ok(unterminated);
  assert.equal(unterminated.scope, '[null,null,"t"]');
});

test("refuses completion when an original suffix action closes the graph", () => {
  // The cursor sits inside the ADD PRIMARY KEY list, and the original statement continues after
  // the cursor with a non-whitelisted action. The replacement probe deletes that suffix, so graph
  // closure must be read from the ORIGINAL document — syntax-aware, never from a keyword regex.
  const prefix = "CREATE TABLE t (a INT, INDEX ix (a)); ALTER TABLE t ADD PRIMARY KEY (a";
  const suffixes: readonly (readonly [string, string])[] = [
    ["), MODIFY COLUMN a BIGINT;", "ModifyColumn"],
    ["), DROP COLUMN a;", "DropColumn"],
    ["), ADD CHECK (a > 0);", "AddCheck"],
    ["), RENAME INDEX ix TO iy;", "RenameIndex"],
  ];
  for (const [suffix, tag] of suffixes) {
    const { offset, source } = marked(`${prefix}▮${suffix}`);
    const analysis = analyze(source);
    // The original parses both statements…
    const ast = analysis.ast;
    assert.ok(ast, suffix);
    // …and its ALTER TABLE carries the non-whitelisted action written after the cursor…
    const alter = ast.find((statement) => statement._tag === "AlterTable");
    if (alter?._tag !== "AlterTable") {
      assert.fail(`expected an ALTER TABLE statement: ${suffix}`);
    }
    assert.deepEqual(
      alter.actions.map((action) => action._tag),
      ["AddPrimaryKey", tag],
      suffix,
    );
    // …so analyze closes the graph and declares nothing…
    assert.deepEqual(analysis.declarations, [], suffix);
    // …and complete refuses, never falling back to the repaired statement alone.
    assert.equal(complete!(source, offset), undefined, suffix);
  }
});

test("reads graph closure syntax-aware from the original documents", () => {
  // Keywords inside strings and comments are not actions: these originals parse, so the
  // independent AST check runs, finds no ALTER TABLE statement, and completion is offered.
  for (const text of [
    "CREATE TABLE t (a INT DEFAULT 'ALTER TABLE t DROP COLUMN a; RENAME INDEX ix TO iy'); CREATE TABLE u (b INT, PRIMARY KEY (b▮));",
    "-- ALTER TABLE t DROP COLUMN a; RENAME INDEX ix TO iy;\nCREATE TABLE u (b INT, PRIMARY KEY (b▮));",
    "/* ALTER TABLE t DROP COLUMN a; ADD CHECK (a > 0); */ CREATE TABLE u (b INT, PRIMARY KEY (b▮));",
    "# ALTER TABLE t MODIFY COLUMN a BIGINT;\nCREATE TABLE u (b INT, PRIMARY KEY (b▮));",
  ]) {
    const { offset, source } = marked(text);
    assert.ok(analyze(source).ast, text);
    const completion = complete!(source, offset);
    assert.ok(completion, text);
    assert.equal(completion.scope, '[null,null,"u"]', text);
    assert.deepEqual(candidates(text), ["b"], text);
  }
  // A supported whitelisted suffix does not close the graph.
  const whitelisted =
    "CREATE TABLE t (a INT, INDEX ix (a)); ALTER TABLE t ADD PRIMARY KEY (a▮), ADD COLUMN c INT;";
  const whitelistedCompletion = completeAt(whitelisted);
  assert.ok(whitelistedCompletion);
  assert.equal(whitelistedCompletion.expected, "column");
  assert.deepEqual(candidates(whitelisted), ["a"]);
  // The accepted replacement-probe contract: an ordinary post-cursor declaration (b) is omitted —
  // the probe replaces the statement suffix — while later statements still apply (RENAME scope z).
  const postCursor = "CREATE TABLE t (a INT, PRIMARY KEY (▮), b INT); RENAME TABLE t TO z;";
  const postCursorCompletion = completeAt(postCursor);
  assert.ok(postCursorCompletion);
  assert.equal(postCursorCompletion.scope, '[null,null,"z"]');
  assert.deepEqual(
    declarationRows(postCursor).map((row) => row[1]),
    ["t", "a"],
  );
  assert.deepEqual(candidates(postCursor), ["a"]);
});

test("refuses completion when the missing identifier hides a suffix action", () => {
  // The reviewer's minimal reproduction: the original parse failure is caused precisely by the
  // missing completion identifier (an empty key-part list), so the original-document check skips
  // it — and the replacement probe would delete the suffix hiding the MODIFY action.
  const head = "CREATE TABLE t (a INT, INDEX ix (a)); ALTER TABLE t ADD PRIMARY KEY (";
  const source = head + "), MODIFY COLUMN a BIGINT;";
  const offset = head.length; // 69: the cursor sits immediately after the opening parenthesis
  const analysis = analyze(source);
  assert.equal(analysis.ast, undefined);
  assert.match(analysis.diagnostics[0]!.message, /Expected key part/);
  assert.equal(complete!(source, offset), undefined);
  // Non-vacuous: accepting the offered identifier at the span preserves the suffix, parses the
  // expected non-whitelisted action, and closes analyze — so the offer must not be made.
  const edited = head + "a" + "), MODIFY COLUMN a BIGINT;";
  const editedAnalysis = analyze(edited);
  const editedAst = editedAnalysis.ast;
  assert.ok(editedAst);
  const editedAlter = editedAst.find((statement) => statement._tag === "AlterTable");
  if (editedAlter?._tag !== "AlterTable") {
    assert.fail("expected an ALTER TABLE statement in the edited document");
  }
  assert.deepEqual(
    editedAlter.actions.map((action) => action._tag),
    ["AddPrimaryKey", "ModifyColumn"],
  );
  assert.deepEqual(editedAnalysis.declarations, []);
  assert.equal(complete!(edited, offset + 1), undefined);

  // Empty-list and trailing-comma mid-typing versions of all four suffixes.
  const suffixes: readonly (readonly [string, string])[] = [
    ["), MODIFY COLUMN a BIGINT;", "ModifyColumn"],
    ["), DROP COLUMN a;", "DropColumn"],
    ["), ADD CHECK (a > 0);", "AddCheck"],
    ["), RENAME INDEX ix TO iy;", "RenameIndex"],
  ];
  const heads: readonly [string, string][] = [
    ["empty-list", head],
    ["trailing-comma", "CREATE TABLE t (a INT, INDEX ix (a)); ALTER TABLE t ADD PRIMARY KEY (a, "],
  ];
  for (const [kind, headVariant] of heads) {
    for (const [suffix, tag] of suffixes) {
      const { offset: at, source: text } = marked(`${headVariant}▮${suffix}`);
      const original = analyze(text);
      // The original does not parse — the failure is the missing identifier, so the
      // original-document check skips it and only the insert probe can see the suffix.
      assert.equal(original.ast, undefined, `${kind} ${tag}`);
      // Non-vacuous: inserting the placeholder at the cursor preserves the suffix, parses the
      // expected non-whitelisted action, and closes analyze.
      const inserted = text.slice(0, at) + "uncutsql_completion" + text.slice(at);
      const insertedAnalysis = analyze(inserted);
      const insertedAst = insertedAnalysis.ast;
      assert.ok(insertedAst, `${kind} ${tag}`);
      const alter = insertedAst.find((statement) => statement._tag === "AlterTable");
      if (alter?._tag !== "AlterTable") {
        assert.fail(`expected an ALTER TABLE statement: ${kind} ${tag}`);
      }
      assert.deepEqual(
        alter.actions.map((action) => action._tag),
        ["AddPrimaryKey", tag],
        `${kind} ${tag}`,
      );
      assert.deepEqual(insertedAnalysis.declarations, [], `${kind} ${tag}`);
      assert.equal(complete!(text, at), undefined, `${kind} ${tag}`);
    }
  }

  // Controls: an ordinary incomplete approved site and an unrelated parse failure keep their
  // completion and fallback — the insert probe refuses only parseable, graph-closed inserts.
  const incomplete = completeAt("CREATE TABLE t (a INT, b INT, PRIMARY KEY (▮");
  assert.ok(incomplete);
  assert.equal(incomplete.scope, '[null,null,"t"]');
  assert.deepEqual(candidates("CREATE TABLE t (a INT, b INT, PRIMARY KEY (▮"), ["a", "b"]);
  const unrelated =
    "CREATE TABLE t (a INT,, b INT); CREATE TABLE u (b INT, PRIMARY KEY (▮)); RENAME TABLE u TO z; not sql";
  const fallback = completeAt(unrelated);
  assert.ok(fallback);
  assert.equal(fallback.scope, '[null,null,"u"]');
  assert.deepEqual(candidates(unrelated), ["b"]);
});

test("packages declarations like the sanitized control when keywords sit in comments or strings", () => {
  // A raw keyword regex falsely selected the full-document probe for keywords inside comments and
  // strings, packaging earlier statements' declarations into completion.declarations. The
  // syntax-aware statement scan must match the sanitized control's packaging exactly.
  const control = "CREATE TABLE p (x INT); CREATE TABLE t (a INT, PRIMARY KEY (▮));";
  const controlRows = declarationRows(control).map((row) => [row[0], row[1]]);
  assert.deepEqual(controlRows, [
    ["table", "t"],
    ["column", "a"],
  ]);
  for (const text of [
    "-- ALTER TABLE t DROP COLUMN a;\nCREATE TABLE p (x INT); CREATE TABLE t (a INT, PRIMARY KEY (▮));",
    "/* DROP TABLE p; RENAME TABLE t TO z; */ CREATE TABLE p (x INT); CREATE TABLE t (a INT, PRIMARY KEY (▮));",
    "CREATE TABLE p (x INT DEFAULT 'RENAME TABLE t TO z; DROP TABLE p;'); CREATE TABLE t (a INT, PRIMARY KEY (▮));",
  ]) {
    const { offset, source } = marked(text);
    const completion = complete!(source, offset);
    assert.ok(completion, text);
    assert.deepEqual(
      declarationRows(text).map((row) => [row[0], row[1]]),
      controlRows,
      text,
    );
    assert.equal(completion.span.start, completion.span.end, text);
    assert.equal(completion.span.end, offset, text);
    assert.equal(completion.scope, '[null,null,"t"]', text);
    assert.deepEqual(candidates(text), ["a"], text);
    assert.ok(source.length > 0);
  }
});

test("reads a backticked typed prefix with start before offset", () => {
  const text = "CREATE TABLE t (a INT, `select` INT, PRIMARY KEY (`sel▮));";
  const { offset, source } = marked(text);
  const completion = complete!(source, offset);
  assert.ok(completion);
  // Non-vacuous: the typed prefix is backticked and non-empty, so start < offset and the span
  // covers the opening backtick; the closure-only insert probe replaces exactly that prefix.
  assert.ok(completion.span.start < completion.span.end);
  assert.equal(completion.span.end, offset);
  assert.equal(source.slice(completion.span.start, completion.span.end), "`sel");
  assert.equal(completion.scope, '[null,null,"t"]');
  assert.deepEqual(candidates(text), ["a", "`select`"]);
});

test("keeps the SQL-aware boundary with a still-partial suffix", () => {
  // The later RENAME statement is still partial (no terminating `;`): the boundary scan still
  // finds the probed statement's end and preserves the partial later statement.
  const partialLater =
    "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEFAULT 1); RENAME TABLE t TO z";
  const later = completeAt(partialLater);
  assert.ok(later);
  assert.equal(later.scope, '[null,null,"z"]');
  assert.deepEqual(
    declarationRows(partialLater).map((row) => row[1]),
    ["t", "a"],
  );
  assert.deepEqual(candidates(partialLater), ["a"]);
  // The suffix inside the probed statement is still partial (no terminating `;` anywhere): the
  // boundary scan reads to the end of input and the replacement probe still completes.
  const partialSuffix = "CREATE TABLE t(a INT, PRIMARY KEY (▮), b INT DEF";
  const suffix = completeAt(partialSuffix);
  assert.ok(suffix);
  assert.equal(suffix.scope, '[null,null,"t"]');
  assert.deepEqual(
    declarationRows(partialSuffix).map((row) => row[1]),
    ["t", "a"],
  );
  assert.deepEqual(candidates(partialSuffix), ["a"]);
});

test("the internal parse spy is reachable only by relative source path, never through the package exports", async () => {
  // PD-27: the seam is package-unexported — absent from package.json exports, the tsdown entries
  // and src/index.ts — so neither module namespace can reach it, while the pure tests import it by
  // relative source path (every parse-count test below proves that import works).
  const root = await import("@uncutsql/mysql");
  const subpath = await import("@uncutsql/mysql/language-service");
  assert.equal("completionParseSpy" in root, false);
  assert.equal("completionParseSpy" in subpath, false);
  assert.deepEqual(Object.keys(subpath), ["languageService"]);
  assert.deepEqual(Object.keys(subpath.languageService), ["analyze", "complete"]);
  assert.equal(typeof completionParseSpy, "object");
});

test("characterizes an unparseable context document alone as current-document-only", () => {
  const text = "CREATE TABLE u (b INT, PRIMARY KEY (▮));";
  const failed = completeAt(text, { documents: ["CREATE TABLE c (z INT,,);"] });
  assert.ok(failed);
  // Current-document-only: no context declaration and no document index.
  assert.deepEqual(
    (failed.declarations ?? []).map((declaration) => [
      declaration.key,
      declaration.document ?? null,
    ]),
    [
      ['[null,null,"u"]', null],
      ['[null,null,"u","b"]', null],
    ],
  );
  // Control: a parseable context document declares into the completion with its document index.
  const parseable = completeAt(text, { documents: ["CREATE TABLE c (z INT);"] });
  assert.ok(parseable);
  assert.deepEqual(
    (parseable.declarations ?? []).map((declaration) => [
      declaration.key,
      declaration.document ?? null,
    ]),
    [
      ['[null,null,"c"]', 0],
      ['[null,null,"c","z"]', 0],
      ['[null,null,"u"]', null],
      ['[null,null,"u","b"]', null],
    ],
  );
});

test("characterizes an unparseable context document with a graph-open sibling, in either order, as current-document-only", () => {
  const text = "CREATE TABLE u (b INT, PRIMARY KEY (▮));";
  const unparseable = "CREATE TABLE c (z INT,,);";
  const open = "CREATE TABLE d (w INT);";
  for (const documents of [
    [unparseable, open],
    [open, unparseable],
  ]) {
    const completion = completeAt(text, { documents });
    assert.ok(completion, documents.join());
    assert.deepEqual(
      (completion.declarations ?? []).map((declaration) => declaration.key),
      ['[null,null,"u"]', '[null,null,"u","b"]'],
      documents.join(),
    );
  }
  // Control: the graph-open sibling alone declares into the completion.
  const control = completeAt(text, { documents: [open] });
  assert.ok(control);
  assert.deepEqual(
    (control.declarations ?? []).map((declaration) => declaration.key),
    ['[null,null,"d"]', '[null,null,"d","w"]', '[null,null,"u"]', '[null,null,"u","b"]'],
  );
});

test("characterizes an unparseable context document with a graph-closed sibling, in either order, as a refusal", () => {
  const text = "CREATE TABLE u (b INT, PRIMARY KEY (▮));";
  const unparseable = "CREATE TABLE c (z INT,,);";
  const closed = "ALTER TABLE d DROP COLUMN w;";
  for (const documents of [
    [unparseable, closed],
    [closed, unparseable],
  ]) {
    assert.equal(completeAt(text, { documents }), undefined, documents.join());
  }
  // Control: a graph-open sibling does not refuse.
  assert.ok(completeAt(text, { documents: ["CREATE TABLE d (w INT);"] }));
});

test("a graph-closed context document short-circuits every later document and probe parse", () => {
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const closed = "ALTER TABLE d DROP COLUMN w;";
  const unparseable = "CREATE TABLE c (z INT,,);";
  const parseable = "CREATE TABLE c (z INT);";
  // The first document closes the graph: it alone is parsed, and no later document, the source or
  // any probe is ever parsed.
  assert.deepEqual(
    parseEvents(() => complete!(source, offset, { documents: [closed, unparseable, parseable] })),
    [{ hit: false, text: closed }],
  );
  // A graph-open first document is parsed, then the closed second one stops the scan: the third
  // document and the source still go unparsed.
  const open = "CREATE TABLE d (w INT);";
  assert.deepEqual(
    parseEvents(() => complete!(source, offset, { documents: [open, closed, parseable] })),
    [
      { hit: false, text: open },
      { hit: false, text: closed },
    ],
  );
});

test("invalid offsets and refused seeded externals parse nothing", () => {
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  for (const bad of [-1, 1.5, Number.NaN, source.length + 1]) {
    assert.deepEqual(
      parseEvents(() => complete!(source, bad)),
      [],
      `offset ${bad}`,
    );
  }
  assert.deepEqual(
    parseEvents(() => complete!(source, offset, contextWith({ tables: ["t"] }))),
    [],
  );
  // Control: a valid call parses.
  assert.ok(parseEvents(() => complete!(source, offset)).length > 0);
});

test("pins the entire completion structure, alone and with a context", () => {
  // The whole SchemaCompletion — optional-field presence, declaration order and every field, keys,
  // scopes, spans and context document indexes — not only the candidate text (PD-27
  // characterization).
  const alone = marked("CREATE TABLE t (a INT, b INT, PRIMARY KEY (▮));");
  assert.deepEqual(complete!(alone.source, alone.offset), {
    declarations: [
      {
        key: '[null,null,"t"]',
        kind: "table",
        nameKey: '["preserve","t"]',
        scope: "[null,null]",
        selection: { end: 14, start: 13 },
        text: "t",
      },
      {
        key: '[null,null,"t","a"]',
        kind: "column",
        nameKey: '["foldAscii","a"]',
        scope: '[null,null,"t"]',
        selection: { end: 17, start: 16 },
        text: "a",
      },
      {
        key: '[null,null,"t","b"]',
        kind: "column",
        nameKey: '["foldAscii","b"]',
        scope: '[null,null,"t"]',
        selection: { end: 24, start: 23 },
        text: "b",
      },
    ],
    expected: "column",
    scope: '[null,null,"t"]',
    span: { end: alone.offset, start: alone.offset },
  });
  const contextual = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  assert.deepEqual(
    complete!(contextual.source, contextual.offset, { documents: ["CREATE TABLE c (z INT);"] }),
    {
      declarations: [
        {
          document: 0,
          key: '[null,null,"c"]',
          kind: "table",
          nameKey: '["preserve","c"]',
          scope: "[null,null]",
          selection: { end: 14, start: 13 },
          text: "c",
        },
        {
          document: 0,
          key: '[null,null,"c","z"]',
          kind: "column",
          nameKey: '["foldAscii","z"]',
          scope: '[null,null,"c"]',
          selection: { end: 17, start: 16 },
          text: "z",
        },
        {
          key: '[null,null,"u"]',
          kind: "table",
          nameKey: '["preserve","u"]',
          scope: "[null,null]",
          selection: { end: 14, start: 13 },
          text: "u",
        },
        {
          key: '[null,null,"u","b"]',
          kind: "column",
          nameKey: '["foldAscii","b"]',
          scope: '[null,null,"u"]',
          selection: { end: 17, start: 16 },
          text: "b",
        },
      ],
      expected: "column",
      scope: '[null,null,"u"]',
      span: { end: contextual.offset, start: contextual.offset },
    },
  );
});

test("the invocation-local frame parses identical Success and Failure texts once each", () => {
  // PD-27 slice A: the frame keys by the exact input text and caches the parse result — Success
  // AND Failure — so an identical text parses once however many probes request it.
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  for (const document of ["CREATE TABLE c (z INT);", "CREATE TABLE c (z INT,,);"]) {
    // The context document is requested twice — by the original graph-closure check and by the
    // following-script frame — and parses once: one miss, then one hit. The second document does
    // not parse, proving Failures are cached too.
    const events = parseEvents(() => complete!(source, offset, { documents: [document] }));
    assert.deepEqual(
      events.filter((event) => event.text === document),
      [
        { hit: false, text: document },
        { hit: true, text: document },
      ],
      document,
    );
    // Invariant: every distinct text parses exactly once, and every hit follows a miss of the
    // same text — no text is parsed twice and no hit appears without a prior miss.
    const distinct = new Set(events.map((event) => event.text));
    assert.equal(events.filter((event) => !event.hit).length, distinct.size, document);
    const missed = new Set<string>();
    for (const event of events) {
      if (event.hit) {
        assert.ok(missed.has(event.text), `hit without prior miss: ${event.text}`);
      } else {
        missed.add(event.text);
      }
    }
  }
});

test("different probe texts at the same offset and document never share a cache entry", () => {
  // The key is the exact text, not an offset or document identity: the tails tried at one cursor
  // are different texts and each parses separately.
  const { offset, source } = marked("CREATE TABLE t (a INT, FOREIGN KEY (▮)");
  const events = parseEvents(() => complete!(source, offset));
  const distinct = new Set(events.map((event) => event.text));
  assert.equal(events.filter((event) => !event.hit).length, distinct.size);
  const texts = [...distinct];
  assert.ok(texts.length > 2, "several distinct probe texts are tried");
  // Two different tails at the same offset are different texts and both parse.
  const withCloser = events.filter((event) => event.text.endsWith("uncutsql_completion);"));
  const withDoubleCloser = events.filter((event) => event.text.endsWith("uncutsql_completion));"));
  assert.ok(withCloser.length > 0 && withDoubleCloser.length > 0);
  assert.ok([...withCloser, ...withDoubleCloser].every((event) => !event.hit));
});

test("sequential complete calls share nothing: each invocation starts a fresh frame", () => {
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const first = parseEvents(() =>
    complete!(source, offset, { documents: ["CREATE TABLE c (z INT);"] }),
  );
  const second = parseEvents(() =>
    complete!(source, offset, { documents: ["CREATE TABLE c (z INT);"] }),
  );
  // Byte-identical event sequences: the second invocation re-parses everything the first cached.
  assert.deepEqual(second, first);
  assert.ok(
    first.some((event) => event.hit),
    "the invocation itself has hits",
  );
});

test("analyze never reads the completion frame and never shares its entries", () => {
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const events = parseEvents(() => {
    complete!(source, offset);
    complete!(source, offset);
    analyze(source);
  });
  // The source text is parsed by each complete invocation's original check and once more by
  // analyze's own global parse: three misses, no hit — no module-level or cross-call cache.
  const sourceEvents = events.filter((event) => event.text === source);
  assert.equal(sourceEvents.filter((event) => !event.hit).length, 3);
  assert.ok(sourceEvents.every((event) => !event.hit));
  // analyze alone emits only actual parses.
  const analyzed = parseEvents(() => analyze(source));
  assert.deepEqual(analyzed, [{ hit: false, text: source }]);
});

test("a graph-open context document drops from two parses to one with correct source maps and indexes", () => {
  const document = "CREATE TABLE c (z INT);";
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  let result: SchemaCompletion | undefined;
  const events = parseEvents(() => {
    result = complete!(source, offset, { documents: [document] });
  });
  // Legacy parsed the context document twice (original check, then the following-script frame);
  // the frame serves the second request from its cache.
  assert.deepEqual(
    events.filter((event) => event.text === document),
    [
      { hit: false, text: document },
      { hit: true, text: document },
    ],
  );
  // The cached parse result stays immutable through the shifted source-map cloning: the context
  // declarations keep their document index and their document-relative spans.
  assert.ok(result);
  assert.deepEqual(
    (result.declarations ?? []).map((declaration) => [
      declaration.key,
      declaration.document ?? null,
      declaration.selection.start,
      declaration.selection.end,
    ]),
    [
      ['[null,null,"c"]', 0, 13, 14],
      ['[null,null,"c","z"]', 0, 16, 17],
      ['[null,null,"u"]', null, 13, 14],
      ['[null,null,"u","b"]', null, 16, 17],
    ],
  );
});

test("a repeated identical end-of-input Failure probe is served from the frame", () => {
  // The cursor sits at end of input after a scope-changing statement, so the full-document probe
  // tries two identical `after` variants; the earlier statement does not parse, so both variants
  // fail — and the second request is served from the frame instead of re-parsing. The completion
  // itself still falls back to the repaired statement alone.
  const source = "CREATE TABLE t (a INT,,); ALTER TABLE t ADD PRIMARY KEY (";
  let result: SchemaCompletion | undefined;
  const events = parseEvents(() => {
    result = complete!(source, source.length);
  });
  assert.ok(result);
  assert.equal(result.expected, "column");
  const failing = `${source}uncutsql_completion);`;
  assert.deepEqual(
    events.filter((event) => event.text === failing),
    [
      { hit: false, text: failing },
      { hit: true, text: failing },
    ],
  );
});

test("pins the exact probe request sequences that the walk-equivalence evidence relies on", () => {
  // Review turn 4 (PD-27 amendment): the invocation-local frame caches parse results only, never
  // Walked objects, and the walk-sequence equivalence evidence (scratchpad walk-seq-*.json: 92
  // cases, 481 walks, zero diffs legacy vs cached) is valid only while the probe structure is
  // exactly this. These pins freeze the observable request sequences — preflight order,
  // boundaries, tails, and the hit pattern — so ANY future probe-structure change fails here and
  // forces re-review of that evidence instead of silently invalidating it.
  const alone = marked("CREATE TABLE t (a INT, b INT, PRIMARY KEY (▮));");
  const aloneOriginal = "CREATE TABLE t (a INT, b INT, PRIMARY KEY ());";
  const aloneRepaired = "CREATE TABLE t (a INT, b INT, PRIMARY KEY (uncutsql_completion));";
  assert.deepEqual(
    parseEvents(() => complete!(alone.source, alone.offset)),
    [
      { hit: false, text: aloneOriginal },
      { hit: false, text: aloneRepaired },
      { hit: false, text: "CREATE TABLE t (a INT, b INT, PRIMARY KEY (uncutsql_completion)" },
      { hit: true, text: aloneRepaired },
    ],
  );
  const contextual = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const document = "CREATE TABLE c (z INT);";
  const contextualSource = "CREATE TABLE u (b INT, PRIMARY KEY ());";
  const contextualRepaired = "CREATE TABLE u (b INT, PRIMARY KEY (uncutsql_completion));";
  assert.deepEqual(
    parseEvents(() => complete!(contextual.source, contextual.offset, { documents: [document] })),
    [
      { hit: false, text: document },
      { hit: false, text: contextualSource },
      { hit: false, text: contextualRepaired },
      { hit: true, text: document },
      { hit: false, text: "CREATE TABLE u (b INT, PRIMARY KEY (uncutsql_completion)" },
      { hit: true, text: contextualRepaired },
      { hit: true, text: contextualRepaired },
    ],
  );
  const eof = "CREATE TABLE t (a INT,,); ALTER TABLE t ADD PRIMARY KEY (";
  assert.deepEqual(
    parseEvents(() => complete!(eof, eof.length)),
    [
      { hit: false, text: eof },
      { hit: false, text: `${eof}uncutsql_completion` },
      { hit: false, text: " ALTER TABLE t ADD PRIMARY KEY (uncutsql_completion)" },
      { hit: false, text: `${eof}uncutsql_completion);` },
      { hit: true, text: `${eof}uncutsql_completion);` },
    ],
  );
});

test("pins repeated-identical context documents at different indexes: first-result retention and source-map immutability", () => {
  // Review turn 4 item 4: the same context document text at two document indexes is requested four
  // times (twice by the original graph check, twice by the following-script frame) and parses
  // once — the FIRST result is retained and served at both indexes — while the first document's
  // declarations keep document: 0 and their unshifted spans, proving the shifted source-map clones
  // never mutate the cached parse result. The Failure variant pins the same for parse failures.
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const document = "CREATE TABLE c (z INT);";
  let success: SchemaCompletion | undefined;
  const successEvents = parseEvents(() => {
    success = complete!(source, offset, { documents: [document, document] });
  });
  assert.deepEqual(
    successEvents.filter((event) => event.text === document),
    [
      { hit: false, text: document },
      { hit: true, text: document },
      { hit: true, text: document },
      { hit: true, text: document },
    ],
  );
  assert.ok(success);
  assert.deepEqual(
    (success.declarations ?? []).map((declaration) => [
      declaration.key,
      declaration.document ?? null,
      declaration.selection.start,
      declaration.selection.end,
    ]),
    [
      ['[null,null,"c"]', 0, 13, 14],
      ['[null,null,"c","z"]', 0, 16, 17],
      ['[null,null,"u"]', null, 13, 14],
      ['[null,null,"u","b"]', null, 16, 17],
    ],
  );
  const failingDocument = "CREATE TABLE c (z INT,,);";
  let refused: SchemaCompletion | undefined;
  const failureEvents = parseEvents(() => {
    refused = complete!(source, offset, { documents: [failingDocument, failingDocument] });
  });
  assert.deepEqual(
    failureEvents.filter((event) => event.text === failingDocument),
    [
      { hit: false, text: failingDocument },
      { hit: true, text: failingDocument },
      { hit: true, text: failingDocument },
    ],
  );
  assert.ok(refused);
  // An unparseable context document leaves the completion current-document-only, as pinned above.
  assert.deepEqual(
    (refused.declarations ?? []).map((declaration) => [
      declaration.key,
      declaration.document ?? null,
    ]),
    [
      ['[null,null,"u"]', null],
      ['[null,null,"u","b"]', null],
    ],
  );
});
