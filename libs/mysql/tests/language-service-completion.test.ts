// Characterization of the bounded MYF-02 DIRECT COMPLETION slice (ADR 0025): `complete` offers
// candidates only at the proven direct sites — the CREATE TABLE local PRIMARY KEY/UNIQUE/FOREIGN
// KEY column lists, the FOREIGN KEY parent (qualified or not) and referenced-column lists, the
// CREATE INDEX target and bare terms (unique or not), the ALTER TABLE target and ALTER COLUMN
// column, and the ALTER TABLE ADD PRIMARY KEY / ADD FOREIGN KEY local columns and foreign-key
// sites — by repairing the typed statement with the `uncutsql_completion` placeholder and
// re-walking it in probe mode, which ignores the failure of the statement being completed without
// hiding any other. Excluded positions — ALTER ADD INDEX, Modify/Change/Rename/DropColumn,
// defaults, checks, generated and expression bodies, view FROM, functional terms, column
// definitions, DROP targets, constraint and index renames, inline plain INDEX elements, AFTER
// columns, external tables — give no completion. Conditional backticks, qualifiedText and the
// 64-code-point fail-closed metadata rules apply to the candidates. Context externals seed the
// replay and are never candidates. Every declaration visible at the site is revalidated against
// its final owner, and the forward statement boundary is SQL-aware (strings, quoted identifiers,
// comments). The replacement probe omits ordinary post-cursor same-statement declarations by
// contract.
import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import { completionCandidates } from "@uncutsql/core";
import type { SchemaCompletion, SchemaContext } from "@uncutsql/core";

import { toDatabaseSchema } from "../src/database.ts";
import { schema } from "../src/grammar.ts";
import { languageService } from "../src/language-service.ts";
import { trivia } from "../src/tokens.ts";

const { analyze, complete } = languageService;

/** The texts one call parses, in order, counted on the grammar's own document codec. */
const parsedTexts = (run: () => unknown): string[] => {
  const decode = mock.method(schema, "decode");
  try {
    run();
    return decode.mock.calls.map((call) => call.arguments[0].source);
  } finally {
    decode.mock.restore();
  }
};

/** Every text parses at most once in one call. */
const assertDistinct = (texts: readonly string[]): void => {
  assert.equal(texts.length, new Set(texts).size, texts.join("\n"));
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
    // Dropped columns, changed definitions and index names are not sites.
    "CREATE TABLE t (a INT); ALTER TABLE t DROP COLUMN ▮",
    "CREATE TABLE t (a INT); ALTER TABLE t MODIFY COLUMN ▮ BIGINT;",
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

test("completes a down script whose context seeds external tables", () => {
  const context: SchemaContext = {
    documents: [
      "CREATE DATABASE app;\nCREATE TABLE app.posts (id INT NOT NULL, author INT NOT NULL, PRIMARY KEY (id), FOREIGN KEY (author) REFERENCES auth.users (id));",
    ],
    externals: Effect.runSync(
      toDatabaseSchema(
        Effect.runSync(
          document(schema, trivia).decode(
            "DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, PRIMARY KEY (id));",
          ),
        ),
      ),
    ).externals!,
  };
  const local = "ALTER TABLE app.posts ADD FOREIGN KEY (▮) REFERENCES auth.users (id);";
  assert.deepEqual(candidates(local, context), ["id", "author"]);
  // The external table and its columns are never candidates.
  assert.deepEqual(
    candidates(
      "ALTER TABLE app.posts ADD FOREIGN KEY (author) REFERENCES auth.users (▮);",
      context,
    ),
    [],
  );
  assert.deepEqual(candidates("CREATE INDEX i ON app.▮ (id);", context), ["posts"]);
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

test("completes at the existing sites in documents holding any ALTER action", () => {
  const actions = [
    "MODIFY COLUMN a BIGINT",
    "CHANGE COLUMN a c INT",
    "RENAME COLUMN a TO c",
    "DROP COLUMN a",
    "ALTER COLUMN a SET DEFAULT 1",
    "ALTER COLUMN a DROP DEFAULT",
    "ADD CHECK (z > 0)",
    "RENAME INDEX ix TO iy",
    "DROP INDEX ix",
    "DEFAULT CHARACTER SET utf8mb4",
  ];
  const table = "CREATE TABLE t (z INT, a INT, INDEX ix (z));";
  const site = "CREATE TABLE u (b INT, PRIMARY KEY (▮));";
  for (const action of actions) {
    const alter = `ALTER TABLE t ${action};`;
    assert.deepEqual(candidates(`${table} ${alter} ${site}`), ["b"], action);
    assert.deepEqual(candidates(`${table} ${site} ${alter}`), ["b"], action);
    assert.deepEqual(candidates(site, { documents: [`${table} ${alter}`] }), ["b"], action);
  }
  // An action written after the cursor in the same statement, which the probe replaces.
  const head = "CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD PRIMARY KEY (▮";
  for (const suffix of ["), MODIFY COLUMN a BIGINT;", "a), DROP COLUMN b;"]) {
    assert.deepEqual(candidates(head + suffix), ["a", "b"], suffix);
  }
  // An ordinary parse failure still falls back to the repaired statement alone.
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
  // Without the typed statement the RENAME's source is declared nowhere, so the document declares
  // its destination too.
  assert.deepEqual(
    candidates(`CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES ▮); RENAME TABLE t TO ${ok};`),
    ["t", ok],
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

test("completes the ALTER TABLE target, qualifying only an unqualified one", () => {
  const unqualified = completeAt("CREATE TABLE t (a INT); ALTER TABLE ▮");
  assert.ok(unqualified);
  assert.equal(unqualified.expected, "table");
  assert.equal(unqualified.qualify, true);
  assert.equal(unqualified.scope, "[null,null]");
  assert.deepEqual(candidates("CREATE TABLE t (a INT); ALTER TABLE ▮"), ["t"]);
  assert.deepEqual(candidates("CREATE TABLE t (a INT); ALTER TABLE ▮ ADD PRIMARY KEY (a);"), ["t"]);

  const text = "CREATE DATABASE db; CREATE TABLE db.p (x INT); ALTER TABLE db.▮";
  const qualified = completeAt(text);
  assert.ok(qualified);
  assert.equal(qualified.qualify, undefined);
  assert.equal(qualified.scope, '[null,"db"]');
  assert.deepEqual(candidates(text), ["p"]);
});

/** The candidate texts of the completion's own declarations alone. */
const ownCandidates = (text: string): string[] => {
  const completion = completeAt(text);
  assert.ok(completion, text);
  return completionCandidates(completion, [{ declarations: completion.declarations ?? [] }]).map(
    (candidate) => candidate.text,
  );
};

test("completes the column of ALTER TABLE … ALTER COLUMN as the table is before the statement", () => {
  const text = "CREATE TABLE t (a INT, b INT); ALTER TABLE t ALTER COLUMN ▮";
  const completion = completeAt(text);
  assert.ok(completion);
  assert.equal(completion.expected, "column");
  assert.equal(completion.scope, '[null,null,"t"]');
  assert.deepEqual(candidates(text), ["a", "b"]);
  assert.deepEqual(candidates(`${text} SET DEFAULT 1;`), ["a", "b"]);
  // Names the same statement frees or adds are not those of the existing table.
  const same =
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t RENAME COLUMN a TO c, ADD COLUMN d INT, ALTER COLUMN ▮";
  assert.deepEqual(ownCandidates(same), ["a", "b"]);
  // An earlier statement's drop, rename and addition apply.
  const earlier =
    "CREATE TABLE t (a INT, b INT, c INT); ALTER TABLE t DROP COLUMN a, RENAME COLUMN b TO d; ALTER TABLE t ALTER COLUMN ▮";
  assert.deepEqual(ownCandidates(earlier), ["c", "d"]);
  assert.deepEqual(
    candidates("ALTER TABLE t ALTER COLUMN ▮", { documents: [text.split(";")[0]!] }),
    ["a", "b"],
  );
});

test("offers a column that a later statement drops or renames", () => {
  for (const action of ["DROP COLUMN a", "RENAME COLUMN a TO c"]) {
    const text = `CREATE TABLE t (a INT, b INT); CREATE INDEX i ON t (▮); ALTER TABLE t ${action};`;
    assert.deepEqual(ownCandidates(text), ["a", "b"], action);
  }
  // A dropped column declared again later is one candidate, under the running declaration's key.
  const again = completeAt(
    "CREATE TABLE t (a INT, b INT); CREATE INDEX i ON t (▮); ALTER TABLE t DROP COLUMN a; ALTER TABLE t ADD COLUMN a INT;",
  );
  assert.deepEqual(
    again?.declarations?.map((declaration) => declaration.key),
    ['[null,null,"t"]', '[null,null,"t","a"]', '[null,null,"t","b"]'],
  );
});

test("reads ALTER keywords in strings and comments as no statement", () => {
  for (const text of [
    "CREATE TABLE t (a INT DEFAULT 'ALTER TABLE t DROP COLUMN a; RENAME INDEX ix TO iy'); CREATE TABLE u (b INT, PRIMARY KEY (b▮));",
    "-- ALTER TABLE t DROP COLUMN a; RENAME INDEX ix TO iy;\nCREATE TABLE u (b INT, PRIMARY KEY (b▮));",
    "/* ALTER TABLE t DROP COLUMN a; ADD CHECK (a > 0); */ CREATE TABLE u (b INT, PRIMARY KEY (b▮));",
    "# ALTER TABLE t MODIFY COLUMN a BIGINT;\nCREATE TABLE u (b INT, PRIMARY KEY (b▮));",
  ]) {
    const completion = completeAt(text);
    assert.ok(completion, text);
    assert.equal(completion.scope, '[null,null,"u"]', text);
    assert.deepEqual(candidates(text), ["b"], text);
  }
  // The replacement-probe contract: a post-cursor declaration (b) of the probed statement is
  // omitted, while later statements still apply (RENAME scope z).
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

test("completes an unfinished list and after an unrelated parse failure", () => {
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

test("parses no other statement at an ALTER TABLE site without another scope-changing statement", () => {
  for (const text of [
    "CREATE TABLE t (a INT, b INT); ALTER TABLE ▮",
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t ALTER COLUMN ▮",
    "CREATE TABLE t (a INT, PRIMARY KEY (a)); ALTER TABLE t ADD PRIMARY KEY (▮",
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD FOREIGN KEY (▮",
  ]) {
    const texts = parsedTexts(() => completeAt(text));
    assert.ok(completeAt(text), text);
    assert.ok(
      texts.every((parsed) => !parsed.includes("CREATE TABLE")),
      `${text}\n${texts.join("\n")}`,
    );
  }
});

test("parses the document at an ALTER TABLE site with another scope-changing statement", () => {
  // A statement that starts with ALTER, DROP or RENAME, before or after, in any case, an earlier
  // action of the same ALTER, and a context each make the whole document parse.
  for (const text of [
    "CREATE TABLE t (a INT, b INT); alter table t drop column b; ALTER TABLE t ALTER COLUMN ▮",
    "CREATE TABLE t (a INT, b INT); drop table u; ALTER TABLE t ALTER COLUMN ▮",
    "CREATE TABLE t (a INT, b INT); RENAME TABLE u TO v; ALTER TABLE t ALTER COLUMN ▮",
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t ALTER COLUMN ▮; Rename Table u to v;",
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD COLUMN c INT, ALTER COLUMN ▮",
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t ADD PRIMARY KEY (a), ADD FOREIGN KEY (▮",
  ]) {
    const texts = parsedTexts(() => completeAt(text));
    assert.ok(completeAt(text), text);
    assert.ok(
      texts.some((parsed) => parsed.includes("CREATE TABLE t")),
      `${text}\n${texts.join("\n")}`,
    );
  }
  const contextual = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const texts = parsedTexts(() =>
    complete!(contextual.source, contextual.offset, { documents: ["CREATE TABLE c (z INT);"] }),
  );
  assert.ok(texts.includes("CREATE TABLE c (z INT);"), texts.join("\n"));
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

test("the language-service subpath exports exactly the service", async () => {
  const subpath = await import("@uncutsql/mysql/language-service");
  assert.deepEqual(Object.keys(subpath), ["languageService"]);
  assert.deepEqual(Object.keys(subpath.languageService), ["analyze", "complete", "name"]);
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

test("characterizes an unparseable context document with a sibling, in either order, as current-document-only", () => {
  const text = "CREATE TABLE u (b INT, PRIMARY KEY (▮));";
  const unparseable = "CREATE TABLE c (z INT,,);";
  const sibling = "CREATE TABLE d (w INT);";
  for (const documents of [
    [unparseable, sibling],
    [sibling, unparseable],
  ]) {
    const completion = completeAt(text, { documents });
    assert.ok(completion, documents.join());
    assert.deepEqual(
      (completion.declarations ?? []).map((declaration) => declaration.key),
      ['[null,null,"u"]', '[null,null,"u","b"]'],
      documents.join(),
    );
  }
  // Control: the sibling alone declares into the completion.
  const control = completeAt(text, { documents: [sibling] });
  assert.ok(control);
  assert.deepEqual(
    (control.declarations ?? []).map((declaration) => declaration.key),
    ['[null,null,"d"]', '[null,null,"d","w"]', '[null,null,"u"]', '[null,null,"u","b"]'],
  );
});

test("invalid offsets parse nothing", () => {
  const { source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  for (const bad of [-1, 1.5, Number.NaN, source.length + 1]) {
    assert.deepEqual(
      parsedTexts(() => complete!(source, bad)),
      [],
      `offset ${bad}`,
    );
  }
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

test("one call parses identical Success and Failure texts once each", () => {
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  for (const document of ["CREATE TABLE c (z INT);", "CREATE TABLE c (z INT,,);"]) {
    const texts = parsedTexts(() => complete!(source, offset, { documents: [document, document] }));
    assert.ok(texts.includes(document), document);
    assertDistinct(texts);
  }
});

test("different probe texts at the same offset and document never share a cache entry", () => {
  // The key is the exact text, not an offset or document identity.
  const { offset, source } = marked("CREATE TABLE t (a INT, FOREIGN KEY (▮)");
  const texts = parsedTexts(() => complete!(source, offset));
  assertDistinct(texts);
  assert.ok(texts.length > 2, "several distinct probe texts are tried");
  // Two different tails at the same offset are different texts and both parse.
  assert.ok(texts.some((text) => text.endsWith("uncutsql_completion);")));
  assert.ok(texts.some((text) => text.endsWith("uncutsql_completion));")));
});

test("sequential complete calls share nothing: each invocation starts a fresh frame", () => {
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const call = () => complete!(source, offset, { documents: ["CREATE TABLE c (z INT);"] });
  const first = parsedTexts(call);
  assert.ok(first.length > 0);
  assert.deepEqual(parsedTexts(call), first);
});

test("analyze never reads the completion frame and never shares its entries", () => {
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const texts = parsedTexts(() => {
    complete!(source, offset);
    complete!(source, offset);
    analyze(source);
  });
  // Only analyze parses the source as written: completion parses repaired texts.
  assert.equal(texts.filter((text) => text === source).length, 1);
  assert.deepEqual(
    parsedTexts(() => analyze(source)),
    [source],
  );
});

test("a graph-open context document parses once and keeps its source maps and indexes", () => {
  const document = "CREATE TABLE c (z INT);";
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  let result: SchemaCompletion | undefined;
  const texts = parsedTexts(() => {
    result = complete!(source, offset, { documents: [document] });
  });
  assert.equal(texts.filter((text) => text === document).length, 1);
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

test("a repeated identical end-of-input Failure probe parses once", () => {
  // The cursor sits at end of input after a DROP statement, so the full-document probe tries two
  // identical `after` variants; the earlier CREATE TABLE does not parse, so both variants
  // fail, and the text parses once. The completion
  // itself still falls back to the repaired statement alone.
  const source = "DROP TABLE x; CREATE TABLE t (a INT,,); ALTER TABLE t ADD PRIMARY KEY (";
  let result: SchemaCompletion | undefined;
  const texts = parsedTexts(() => {
    result = complete!(source, source.length);
  });
  assert.ok(result);
  assert.equal(result.expected, "column");
  const failing = `${source}uncutsql_completion);`;
  assert.equal(texts.filter((text) => text === failing).length, 1);
});

test("pins the order of the probe texts one call parses", () => {
  const alone = marked("CREATE TABLE t (a INT, b INT, PRIMARY KEY (▮));");
  assert.deepEqual(
    parsedTexts(() => complete!(alone.source, alone.offset)),
    [
      "CREATE TABLE t (a INT, b INT, PRIMARY KEY (uncutsql_completion)",
      "CREATE TABLE t (a INT, b INT, PRIMARY KEY (uncutsql_completion));",
    ],
  );
  const contextual = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const document = "CREATE TABLE c (z INT);";
  assert.deepEqual(
    parsedTexts(() => complete!(contextual.source, contextual.offset, { documents: [document] })),
    [
      document,
      "CREATE TABLE u (b INT, PRIMARY KEY (uncutsql_completion)",
      "CREATE TABLE u (b INT, PRIMARY KEY (uncutsql_completion));",
    ],
  );
  // No other ALTER, DROP or RENAME statement: the repaired statement alone is parsed.
  const eof = "CREATE TABLE t (a INT,,); ALTER TABLE t ADD PRIMARY KEY (";
  assert.deepEqual(
    parsedTexts(() => complete!(eof, eof.length)),
    [" ALTER TABLE t ADD PRIMARY KEY (uncutsql_completion)"],
  );
});

test("pins repeated-identical context documents at different indexes: first-result retention and source-map immutability", () => {
  // The same context document text at two document indexes is requested once per index and parses
  // once — the FIRST result is retained and served at both indexes — while the first document's
  // declarations keep document: 0 and their unshifted spans, proving the shifted source-map clones
  // never mutate the cached parse result. The Failure variant pins the same for parse failures.
  const { offset, source } = marked("CREATE TABLE u (b INT, PRIMARY KEY (▮));");
  const document = "CREATE TABLE c (z INT);";
  let success: SchemaCompletion | undefined;
  const parsed = parsedTexts(() => {
    success = complete!(source, offset, { documents: [document, document] });
  });
  assert.equal(parsed.filter((text) => text === document).length, 1);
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
  const reparsed = parsedTexts(() => {
    refused = complete!(source, offset, { documents: [failingDocument, failingDocument] });
  });
  assert.equal(reparsed.filter((text) => text === failingDocument).length, 1);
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
