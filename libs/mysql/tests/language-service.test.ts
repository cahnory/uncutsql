// Characterization of the bounded FIRST MySQL language-service slice (ADR 0036 Decision 6,
// MYF-02b): total `analyze` on empty and malformed input, AST equality with `dialect.parse`, the
// source-map node kinds the adapters read (`QualifiedName`, `ConstraintColumns`,
// `ReferencedColumns`, `IndexColumn`, `IndexTerm`, `ColumnReference` children) with AST values
// and encoded bytes unchanged, Outline symbols, managed declaration metadata (kind, scope, text,
// nameKey, qualifiedText) with base-only views and ended lifetimes that keep their nameKey but
// lose kind and subject, foreign-key and view FROM references, surviving managed subjects, and
// the ALTER TABLE, DECLARE EXTERNAL TABLE and context externals. This file
// characterizes `analyze`; the direct `complete` is characterized in
// language-service-completion.test.ts. The service is exported at the package root and the
// ./language-service subpath with exactly `analyze`, `complete` and `name`. It also characterizes
// `unresolvedNames` and the rename the extension builds from them (ADR 0018).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";
import { definitions, referenceAt, renameSiteAt, renameSpans } from "@uncutsql/core";
import type { SchemaContext, SourceSpan } from "@uncutsql/core";

import { toDatabaseSchema } from "../src/database.ts";
import { schema } from "../src/grammar.ts";
import * as packageRoot from "../src/index.ts";
import { dialect } from "../src/index.ts";
import { languageService } from "../src/language-service.ts";
import { trivia } from "../src/tokens.ts";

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

const text = (source: string, span: SourceSpan) => source.slice(span.start, span.end);

/** Every source node of a successfully parsed document, depth first. */
const nodesOf = (source: string): readonly SourceNode[] => {
  const parsed = Effect.runSync(
    Effect.result(document(schema, trivia).decodeWithSourceMap(source)),
  );
  if (parsed._tag === "Failure") {
    assert.fail(`does not parse: ${source}`);
  }
  const all: SourceNode[] = [];
  const visit = (node: SourceNode): void => {
    all.push(node);
    node.children.forEach(visit);
  };
  parsed.success.sourceMap.forEach(visit);
  return all;
};

test("the package root re-exports the direct service with analyze, complete and name", () => {
  assert.equal(packageRoot.languageService, languageService);
  assert.deepEqual(Object.keys(languageService), ["analyze", "complete", "name"]);
  const analysis = analyze("CREATE TABLE t (a INT);");
  assert.deepEqual(Object.keys(analysis).sort(), [
    "ast",
    "declarations",
    "diagnostics",
    "references",
    "symbols",
  ]);
  assert.equal("occurrences" in analysis, false);
  assert.equal("unresolvedNames" in analysis, false);
});

test("a parse failure gives one diagnostic at the failure offset and no AST or graph", () => {
  const source = "CREATE TABLE t (a INT,, b INT);";
  const analysis = analyze(source);
  assert.equal(analysis.diagnostics.length, 1);
  const [diagnostic] = analysis.diagnostics;
  assert.equal(diagnostic!.start, source.indexOf(",,") + 1);
  assert.equal(diagnostic!.end, diagnostic!.start + 1);
  assert.match(diagnostic!.message, /Expected/);
  assert.equal(analysis.ast, undefined);
  assert.deepEqual(analysis.symbols, []);
  assert.deepEqual(analysis.declarations, []);
  assert.deepEqual(analysis.references, []);
  // At end of input the diagnostic is empty, at the offset.
  const eof = "CREATE TABLE t (";
  assert.deepEqual(
    [analyze(eof).diagnostics[0]?.start, analyze(eof).diagnostics[0]?.end],
    [eof.length, eof.length],
  );
  assert.equal(analyze(eof).ast, undefined);
});

test("empty input and a lone semicolon parse to an empty, total analysis", () => {
  for (const source of ["", ";", ";;", "  \n -- nothing\n"]) {
    const analysis = analyze(source);
    assert.deepEqual(analysis.diagnostics, [], source);
    assert.deepEqual(analysis.ast, [], source);
    assert.deepEqual(analysis.symbols, [], source);
    assert.deepEqual(analysis.declarations, [], source);
    assert.deepEqual(analysis.references, [], source);
  }
});

test("analyze is total over malformed and adversarial input", () => {
  for (const source of [
    "CREATE",
    "CREATE TABLE",
    "DROP TABLE",
    "RENAME TABLE a TO",
    "CREATE TABLE t (a INT",
    "CREATE VIEW v AS",
    "DECLARE EXTERNAL TABLE",
    "ALTER TABLE t",
    "¨\u0000",
    "CREATE TABLE t (a INT); garbage",
  ]) {
    const analysis = analyze(source);
    assert.equal(typeof analysis.diagnostics[0]?.message, "string", source);
    assert.ok(analysis.diagnostics.length >= 1, source);
  }
});

test("success returns the AST deep-equal to dialect.parse", () => {
  const source =
    "CREATE DATABASE db;\nCREATE TABLE db.t (a INT);\nCREATE VIEW v AS SELECT t.a AS a FROM db.t AS t;";
  assert.deepEqual(analyze(source).ast, Effect.runSync(dialect.parse(source)));
});

test("decodeTableName emits one QualifiedName node over the name tokens", () => {
  const source = "CREATE TABLE db.child (a INT);";
  const nodes = nodesOf(source);
  const qualified = nodes.filter((node) => node.kind === "QualifiedName");
  assert.equal(qualified.length, 1);
  assert.equal(text(source, qualified[0]!), "db.child");
  assert.deepEqual(
    qualified[0]!.children.map((child) => [child.kind, text(source, child)]),
    [
      ["Identifier", "db"],
      ["Identifier", "child"],
    ],
  );
  // An unqualified name is one QualifiedName around one Identifier.
  const plain = nodesOf("CREATE TABLE t (a INT);").filter((node) => node.kind === "QualifiedName");
  assert.equal(plain.length, 1);
  assert.deepEqual(
    plain[0]!.children.map((child) => [child.kind, text("CREATE TABLE t (a INT);", child)]),
    [["Identifier", "t"]],
  );
});

test("a reserved word after the dot and doubled backticks read as one name", () => {
  const reserved = "CREATE TABLE db.select (a INT);";
  const qualified = nodesOf(reserved).filter((node) => node.kind === "QualifiedName");
  assert.equal(qualified.length, 1);
  assert.equal(text(reserved, qualified[0]!), "db.select");
  assert.deepEqual(
    qualified[0]!.children.map((child) => text(reserved, child)),
    ["db", "select"],
  );
  const doubled = "CREATE TABLE `a``b` (x INT);";
  const quoted = nodesOf(doubled).filter((node) => node.kind === "QualifiedName");
  assert.equal(quoted.length, 1);
  assert.equal(text(doubled, quoted[0]!), "`a``b`");
  assert.equal(quoted[0]!.children.length, 1);
  assert.equal(text(doubled, quoted[0]!.children[0]!), "`a``b`");
  // The AST value is the decoded name, unchanged by the wrap.
  assert.deepEqual(Effect.runSync(dialect.parse(doubled))[0], {
    _tag: "CreateTable",
    elements: [{ _tag: "ColumnDefinition", attributes: [], name: "x", type: { name: "int" } }],
    ifNotExists: false,
    name: "a`b",
    options: [],
  });
});

test("FK column lists are wrapped as ConstraintColumns (local) and ReferencedColumns (referenced)", () => {
  const source = "CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES db.p (id, id2));";
  const nodes = nodesOf(source);
  const kinds = new Set(nodes.map((node) => node.kind));
  assert.ok(kinds.has("QualifiedName"));
  assert.ok(kinds.has("ReferencedColumns"));
  assert.ok(kinds.has("ConstraintColumns"));
  // No ReferencesClause node in this slice.
  assert.equal(kinds.has("ReferencesClause"), false);
  // The key's own column list is ConstraintColumns, distinct from the referenced list.
  const local = nodes.filter((node) => node.kind === "ConstraintColumns");
  assert.equal(local.length, 1);
  assert.equal(text(source, local[0]!), "(a)");
  assert.deepEqual(
    local[0]!.children.map((child) => [child.kind, text(source, child)]),
    [["Identifier", "a"]],
  );
  const referenced = nodes.filter((node) => node.kind === "ReferencedColumns");
  assert.equal(referenced.length, 1);
  assert.equal(text(source, referenced[0]!), "(id, id2)");
  assert.deepEqual(
    referenced[0]!.children.map((child) => [child.kind, text(source, child)]),
    [
      ["Identifier", "id"],
      ["Identifier", "id2"],
    ],
  );
  // The FOREIGN KEY element reads local list, parent table, referenced list as role nodes.
  const element = nodes.find(
    (node) => node.kind === "TableElement" && text(source, node).includes("FOREIGN KEY"),
  )!;
  assert.deepEqual(
    element.children.map((child) => [child.kind, text(source, child)]),
    [
      ["ConstraintColumns", "(a)"],
      ["QualifiedName", "db.p"],
      ["ReferencedColumns", "(id, id2)"],
    ],
  );
});

test("bare key parts carry IndexColumn and CREATE INDEX terms carry IndexTerm", () => {
  // Table-element key lists: a bare part is an IndexColumn around its name token, a functional
  // part is not, and no IndexTerm wraps the parts.
  const table = "CREATE TABLE t (a INT, b INT, INDEX ix (a, (b + 1)), UNIQUE KEY uq (b(4) DESC));";
  const tableNodes = nodesOf(table);
  const tableKinds = new Set(tableNodes.map((node) => node.kind));
  assert.ok(tableKinds.has("IndexColumn"));
  assert.equal(tableKinds.has("IndexTerm"), false);
  const index = tableNodes.find(
    (node) => node.kind === "TableElement" && text(table, node).includes("INDEX ix"),
  )!;
  assert.deepEqual(
    index.children.map((child) => [child.kind, text(table, child)]),
    [
      ["Identifier", "ix"],
      ["IndexColumn", "a"],
      ["BinaryExpression", "b + 1"],
    ],
  );
  // The prefix length and the order stay outside the IndexColumn span: the name token only.
  const unique = tableNodes.find(
    (node) => node.kind === "TableElement" && text(table, node).includes("UNIQUE KEY"),
  )!;
  assert.deepEqual(
    unique.children.map((child) => [child.kind, text(table, child)]),
    [
      ["Identifier", "uq"],
      ["IndexColumn", "b"],
      ["Number", "4"],
    ],
  );
  const prefixed = unique.children[1]!;
  assert.equal(text(table, prefixed), "b");
  assert.equal(table[prefixed.end], "(");
  assert.deepEqual(
    prefixed.children.map((child) => [child.kind, text(table, child)]),
    [["Identifier", "b"]],
  );

  // CREATE INDEX terms of the same shapes: every term is an IndexTerm spanning the whole part
  // (form, prefix length, order); bare terms contain an IndexColumn, functional terms do not.
  const create = "CREATE INDEX ci ON t (a, (b + 1), c(8) DESC);";
  const createNodes = nodesOf(create);
  const terms = createNodes.filter((node) => node.kind === "IndexTerm");
  assert.deepEqual(
    terms.map((node) => text(create, node)),
    ["a", "(b + 1)", "c(8) DESC"],
  );
  assert.deepEqual(
    terms.map((term) => term.children.map((child) => [child.kind, text(create, child)])),
    [
      [["IndexColumn", "a"]],
      [["BinaryExpression", "b + 1"]],
      [
        ["IndexColumn", "c"],
        ["Number", "8"],
      ],
    ],
  );
  // The bare term nests IndexColumn around the Identifier, so bare and functional terms are
  // distinguishable by role rather than by sibling order.
  assert.deepEqual(
    terms[0]!.children[0]!.children.map((child) => [child.kind, text(create, child)]),
    [["Identifier", "a"]],
  );
});

test("ColumnReference nodes retain their Identifier children", () => {
  const source = "CREATE VIEW v AS SELECT x.a FROM db.t1 AS x JOIN t2 y ON x.a = y.a;";
  const references = nodesOf(source).filter((node) => node.kind === "ColumnReference");
  assert.deepEqual(
    references.map((node) => [
      text(source, node),
      node.children.map((child) => [child.kind, text(source, child)]),
    ]),
    [
      [
        "x.a",
        [
          ["Identifier", "x"],
          ["Identifier", "a"],
        ],
      ],
      [
        "x.a",
        [
          ["Identifier", "x"],
          ["Identifier", "a"],
        ],
      ],
      [
        "y.a",
        [
          ["Identifier", "y"],
          ["Identifier", "a"],
        ],
      ],
    ],
  );
  // One Identifier child per name part, for single- and three-part references too.
  for (const [query, parts] of [
    ["CREATE VIEW v AS SELECT a FROM t;", ["a"]],
    ["CREATE VIEW v AS SELECT db.t1.a FROM db.t1;", ["db", "t1", "a"]],
  ] as const) {
    const nodes = nodesOf(query).filter((node) => node.kind === "ColumnReference");
    assert.equal(nodes.length, 1);
    assert.deepEqual(
      nodes[0]!.children.map((child) => [child.kind, text(query, child)]),
      parts.map((part) => ["Identifier", part]),
    );
  }
});

test("the query FROM wraps [db.]table as QualifiedName, excluding the alias", () => {
  const source = "CREATE VIEW v AS SELECT x.a AS a FROM db.t1 AS x JOIN t2 y ON x.a = y.a;";
  const nodes = nodesOf(source);
  const tables = nodes.filter((node) => node.kind === "TableReference");
  assert.equal(tables.length, 2);
  assert.deepEqual(
    tables[0]!.children.map((child) => [child.kind, text(source, child)]),
    [
      ["QualifiedName", "db.t1"],
      ["Identifier", "x"],
    ],
  );
  assert.deepEqual(
    tables[1]!.children.map((child) => [child.kind, text(source, child)]),
    [
      ["QualifiedName", "t2"],
      ["Identifier", "y"],
    ],
  );
  // The alias is outside the QualifiedName span.
  const first = tables[0]!.children[0]!;
  assert.equal(text(source, first), "db.t1");
  assert.equal(source[first.end], " ");
});

test("the source-map wraps change no AST value and no encoded byte", () => {
  const cases: [string, string][] = [
    [
      "CREATE TABLE db.child (id INT PRIMARY KEY, parent_id INT, CONSTRAINT fk FOREIGN KEY (parent_id) REFERENCES db.parent (id) ON DELETE CASCADE);",
      "CREATE TABLE db.child (\n  id INT PRIMARY KEY,\n  parent_id INT,\n  CONSTRAINT fk FOREIGN KEY (parent_id) REFERENCES db.parent (id) ON DELETE CASCADE\n);",
    ],
    [
      "CREATE VIEW v (a, b) AS SELECT x.id AS a, y.id AS b FROM db.t1 AS x JOIN t2 y ON x.id = y.id UNION SELECT 1 AS a, 2 AS b;",
      "CREATE VIEW v (a, b) AS SELECT x.id AS a, y.id AS b FROM db.t1 AS x JOIN t2 AS y ON x.id = y.id UNION SELECT 1 AS a, 2 AS b;",
    ],
    ["RENAME TABLE a TO b, c TO d;", "RENAME TABLE a TO b, c TO d;"],
    ["CREATE INDEX idx ON db.t (a, (b + 1));", "CREATE INDEX idx ON db.t (a, (b + 1));"],
    [
      "DECLARE EXTERNAL TABLE db.ext (id INT PRIMARY KEY, PRIMARY KEY (id));",
      "DECLARE EXTERNAL TABLE db.ext (\n  id INT PRIMARY KEY,\n  PRIMARY KEY (id)\n);",
    ],
    // The ConstraintColumns, IndexColumn, IndexTerm and ColumnReference-children roles.
    [
      "CREATE TABLE t (a INT, b INT, PRIMARY KEY (a), UNIQUE KEY uq (a(4) DESC, (b + 1)), INDEX ix (b), CONSTRAINT fk FOREIGN KEY (b) REFERENCES p (id, id2));",
      "CREATE TABLE t (\n  a INT,\n  b INT,\n  PRIMARY KEY (a),\n  UNIQUE KEY uq (a(4) DESC, (b + 1)),\n  INDEX ix (b),\n  CONSTRAINT fk FOREIGN KEY (b) REFERENCES p (id, id2)\n);",
    ],
    [
      "CREATE INDEX ci ON t (a, (b + 1), c(8) DESC);",
      "CREATE INDEX ci ON t (a, (b + 1), c(8) DESC);",
    ],
    [
      "CREATE VIEW v AS SELECT x.a FROM db.t1 AS x JOIN t2 y ON x.a = y.a;",
      "CREATE VIEW v AS SELECT x.a FROM db.t1 AS x JOIN t2 AS y ON x.a = y.a;",
    ],
    [
      "ALTER TABLE t ADD INDEX ix (a(2) DESC, (b)), ADD CONSTRAINT fk FOREIGN KEY (b) REFERENCES p (id);",
      "ALTER TABLE t ADD INDEX ix (a(2) DESC, (b)), ADD CONSTRAINT fk FOREIGN KEY (b) REFERENCES p (id);",
    ],
  ];
  for (const [source, formatted] of cases) {
    const ast = Effect.runSync(dialect.parse(source));
    // The source-mapped read gives the same value as the dialect's own parse.
    const mapped = Effect.runSync(
      Effect.result(document(schema, trivia).decodeWithSourceMap(source)),
    );
    if (mapped._tag === "Failure") {
      assert.fail(`does not parse: ${source}`);
    }
    assert.deepEqual(mapped.success.value, ast, source);
    // The encoded bytes are unchanged, and reparse to the same AST.
    assert.equal(Effect.runSync(dialect.format(ast)), formatted, source);
    assert.deepEqual(Effect.runSync(dialect.parse(formatted)), ast, source);
  }
});

test("the Outline lists namespace, table, index and view symbols with column children", () => {
  const source = [
    "CREATE DATABASE IF NOT EXISTS db;",
    "CREATE TABLE db.t (id INT PRIMARY KEY, name TEXT);",
    "CREATE INDEX i ON db.t (name);",
    "CREATE VIEW db.v (a, b) AS SELECT id AS a, name AS b FROM db.t;",
  ].join("\n");
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.symbols.map((symbol) => ({
      children: symbol.children.map((child) => ({
        kind: child.kind,
        name: child.name,
        range: text(source, child.range),
        selection: text(source, child.selection),
      })),
      kind: symbol.kind,
      name: symbol.name,
      range: text(source, symbol.range),
      selection: text(source, symbol.selection),
    })),
    [
      {
        children: [],
        kind: "namespace",
        name: "db",
        range: "CREATE DATABASE IF NOT EXISTS db;",
        selection: "db",
      },
      {
        children: [
          { kind: "column", name: "id", range: "id INT PRIMARY KEY", selection: "id" },
          { kind: "column", name: "name", range: " name TEXT", selection: "name" },
        ],
        kind: "table",
        name: "t",
        range: "CREATE TABLE db.t (id INT PRIMARY KEY, name TEXT);",
        selection: "t",
      },
      {
        children: [],
        kind: "index",
        name: "i",
        range: "CREATE INDEX i ON db.t (name);",
        selection: "i",
      },
      {
        children: [
          { kind: "column", name: "a", range: "a", selection: "a" },
          { kind: "column", name: "b", range: "b", selection: "b" },
        ],
        kind: "view",
        name: "v",
        range: "CREATE VIEW db.v (a, b) AS SELECT id AS a, name AS b FROM db.t;",
        selection: "v",
      },
    ],
  );
});

test("constraints and indexes of a CREATE TABLE declare and outline nothing", () => {
  const source =
    "CREATE TABLE t (a INT CHECK (a > 0), b INT, UNIQUE KEY uq (b), PRIMARY KEY (a), INDEX ix (b));";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.children.map((c) => c.name),
    ]),
    [["table", "t", ["a", "b"]]],
  );
  assert.deepEqual(
    analysis.declarations.map((declaration) => text(source, declaration.selection)),
    ["t", "a", "b"],
  );
  assert.deepEqual(analysis.references, []);
});

test("managed declarations carry kind, scope, text, nameKey and a surviving subject", () => {
  const source = "CREATE TABLE db.t (a INT);";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.declarations.map((declaration) => ({
      fields: Object.keys(declaration).sort(),
      key: declaration.key,
      kind: declaration.kind,
      nameKey: declaration.nameKey,
      qualifiedText: declaration.qualifiedText,
      scope: declaration.scope,
      selection: text(source, declaration.selection),
      subject: declaration.subject,
      text: declaration.text,
    })),
    [
      {
        fields: [
          "key",
          "kind",
          "nameKey",
          "qualifiedText",
          "scope",
          "selection",
          "subject",
          "text",
        ],
        key: '[null,"db","t"]',
        kind: "table",
        nameKey: '["preserve","t"]',
        qualifiedText: "db.t",
        scope: '[null,"db"]',
        selection: "t",
        subject: { table: { name: "t", schema: "db" } },
        text: "t",
      },
      {
        fields: ["key", "kind", "nameKey", "scope", "selection", "subject", "text"],
        key: '[null,"db","t","a"]',
        kind: "column",
        nameKey: '["foldAscii","a"]',
        qualifiedText: undefined,
        scope: '[null,"db","t"]',
        selection: "a",
        subject: { column: { key: "a", table: { name: "t", schema: "db" } } },
        text: "a",
      },
    ],
  );
});

test("an unqualified FK parent inherits the child table's database", () => {
  const source = "CREATE TABLE db.child (x INT, FOREIGN KEY (x) REFERENCES parent (id));";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.references.map((reference) => ({
      key: reference.key,
      selection: reference.selection && text(source, reference.selection),
      span: text(source, reference),
    })),
    [
      { key: '[null,"db","parent"]', selection: "parent", span: "parent" },
      { key: '[null,"db","parent","id"]', selection: undefined, span: "id" },
    ],
  );
});

test("a qualified FK parent reference spans the whole name, selecting the final token", () => {
  const source = "CREATE TABLE child (x INT, FOREIGN KEY (x) REFERENCES db.parent (id));";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.references.map((reference) => ({
      key: reference.key,
      selection: reference.selection && text(source, reference.selection),
      span: text(source, reference),
    })),
    [
      { key: '[null,"db","parent"]', selection: "parent", span: "db.parent" },
      { key: '[null,"db","parent","id"]', selection: undefined, span: "id" },
    ],
  );
});

test("FK references navigate to the declarations of the parent and its columns", () => {
  const target = "CREATE TABLE parent (id INT);";
  const source = `${target} CREATE TABLE child (parent_id INT, FOREIGN KEY (parent_id) REFERENCES parent (id));`;
  const analysis = analyze(source);
  const parent = referenceAt(analysis, source.indexOf("REFERENCES parent") + "REFERENCES ".length);
  assert.ok(parent);
  assert.deepEqual(
    definitions(parent, analysis).map((span) => text(source, span)),
    ["parent"],
  );
  const column = referenceAt(analysis, source.indexOf("parent (id)") + "parent (".length);
  assert.ok(column);
  assert.deepEqual(
    definitions(column, analysis).map((span) => text(source, span)),
    ["id"],
  );
});

test("view FROM references cross joins and compound bodies, in source order", () => {
  const source =
    "CREATE TABLE db.t1 (id INT, a INT); CREATE TABLE t2 (id INT, a INT); CREATE TABLE t3 (a INT); CREATE VIEW v AS SELECT t1.a AS a FROM db.t1 AS t1 JOIN t2 ON t1.id = t2.id UNION SELECT t3.a AS a FROM t3;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.references.map((reference) => ({
      key: reference.key,
      selection: reference.selection && text(source, reference.selection),
      span: text(source, reference),
    })),
    [
      { key: '[null,"db","t1"]', selection: "t1", span: "db.t1" },
      { key: '[null,null,"t2"]', selection: "t2", span: "t2" },
      { key: '[null,null,"t3"]', selection: "t3", span: "t3" },
    ],
  );
  // The view declares a base-only relation: key and selection, no subject (bounded slice).
  const view = analysis.declarations.find((declaration) => declaration.key === '[null,null,"v"]')!;
  assert.deepEqual(Object.keys(view).sort(), ["key", "selection"]);
  assert.equal(text(source, view.selection), "v");
});

test("an unqualified view FROM stays in the connection database, even for a qualified view", () => {
  const source = "CREATE VIEW db.v AS SELECT t.a AS a FROM t;";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.references.map((reference) => [reference.key, text(source, reference)]),
    [['[null,null,"t"]', "t"]],
  );
  // The view itself declares a base-only relation in its own database.
  assert.deepEqual(
    analysis.declarations.map((declaration) => [
      declaration.key,
      text(source, declaration.selection),
    ]),
    [['[null,"db","v"]', "v"]],
  );
});

test("references navigate through reserved words after the dot and doubled backticks", () => {
  const source =
    "CREATE TABLE db.select (a INT); CREATE TABLE `a``b` (x INT, FOREIGN KEY (x) REFERENCES db.select (a));";
  const analysis = analyze(source);
  const parent = referenceAt(
    analysis,
    source.indexOf("REFERENCES db.select") + "REFERENCES ".length,
  );
  assert.ok(parent);
  assert.equal(parent.key, '[null,"db","select"]');
  assert.deepEqual(
    definitions(parent, analysis).map((span) => text(source, span)),
    ["select"],
  );
  assert.equal(text(source, parent), "db.select");
  assert.equal(text(source, parent.selection!), "select");
  const quotedSource = "CREATE TABLE `a``b` (x INT); CREATE VIEW v AS SELECT x FROM `a``b`;";
  const quoted = analyze(quotedSource);
  const reference = referenceAt(quoted, quotedSource.indexOf("FROM `a``b`") + "FROM ".length);
  assert.ok(reference);
  assert.equal(reference.key, '[null,null,"a`b"]');
  assert.deepEqual(
    definitions(reference, quoted).map((span) => text(quotedSource, span)),
    ["`a``b`"],
  );
});

test("relation case variants do not navigate; column references fold ASCII only", () => {
  const cased =
    "CREATE TABLE Foo (a INT); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES foo (a));";
  const analysis = analyze(cased);
  // Replay refuses the case-variant reference (CaseMismatch, shown), so its statement converts
  // nothing: no reference is emitted, and nothing navigates from `foo` to the exactly-spelled
  // declaration, which keeps its exact-spelling key.
  assert.match(analysis.diagnostics[0]!.message, /spellings differ/);
  assert.equal(referenceAt(analysis, nth(cased, "foo")), undefined);
  assert.deepEqual(analysis.references, []);
  assert.deepEqual(
    analysis.declarations.map((declaration) => declaration.key),
    ['[null,null,"Foo"]', '[null,null,"Foo","a"]'],
  );

  const folded =
    "CREATE TABLE p (Id INT); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (ID));";
  const foldedAnalysis = analyze(folded);
  const column = referenceAt(foldedAnalysis, nth(folded, "ID"));
  assert.ok(column);
  assert.equal(column.key, '[null,null,"p","id"]');
  assert.deepEqual(
    definitions(column, foldedAnalysis).map((span) => text(folded, span)),
    ["Id"],
  );
});

test("subjects survive only for managed objects that reach the end of the document", () => {
  const surviving = analyze("CREATE TABLE t (a INT);");
  assert.deepEqual(
    surviving.declarations.map((declaration) => declaration.subject),
    [{ table: { name: "t" } }, { column: { key: "a", table: { name: "t" } } }],
  );
  // Dropped: ended lifetimes keep suffixed keys and no subject.
  const dropped = analyze("CREATE TABLE t (a INT); DROP TABLE t;");
  assert.deepEqual(
    dropped.declarations.map((declaration) => declaration.subject),
    [undefined, undefined],
  );
  assert.ok(dropped.declarations.every((declaration) => declaration.key.includes("#")));
  // Renamed: the old name ends; the columns and the destination keep the final identity.
  const renamed = analyze("CREATE TABLE a (x INT); RENAME TABLE a TO b;");
  assert.deepEqual(
    renamed.declarations.map((declaration) => [declaration.key, declaration.subject]),
    [
      [renamed.declarations[0]!.key, undefined],
      ['[null,null,"b","x"]', { column: { key: "x", table: { name: "b" } } }],
      ['[null,null,"b"]', { table: { name: "b" } }],
    ],
  );
  assert.ok(renamed.declarations[0]!.key.startsWith('[null,null,"a"]#'));
  // Refused: a statement replay refuses converts nothing at all — no declarations, hence no
  // subjects — while its neighbors still convert.
  const refusedSource = "CREATE TABLE t (a INT, a INT); CREATE TABLE u (b INT);";
  const refused = analyze(refusedSource);
  assert.deepEqual(
    refused.declarations.map((declaration) => [
      text(refusedSource, declaration.selection),
      declaration.subject !== undefined,
    ]),
    [
      ["u", true],
      ["b", true],
    ],
  );
});

test("ALTER TABLE outlines nothing, and a refused one changes no name", () => {
  const source =
    "CREATE TABLE t (a INT); ALTER TABLE t MODIFY COLUMN a BIGINT; CREATE INDEX i ON t (a);";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.declarations.map((declaration) => text(source, declaration.selection)),
    ["t", "a"],
  );
  assert.deepEqual(
    analysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.children.map((c) => c.name),
    ]),
    [
      ["table", "t", ["a"]],
      ["index", "i", []],
    ],
  );
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(analysis.ast, Effect.runSync(dialect.parse(source)));
  // A refused ALTER shows its replay diagnostic and uses no name; the names ALTER declares and
  // uses are pinned in language-service-alter.test.ts.
  const refusedSource = "ALTER TABLE t MODIFY COLUMN b INT; CREATE TABLE t (a INT);";
  const refused = analyze(refusedSource);
  assert.deepEqual(
    refused.diagnostics.map((diagnostic) => text(refusedSource, diagnostic)),
    ["ALTER TABLE t MODIFY COLUMN b INT;"],
  );
  assert.equal(refused.occurrences, undefined);
  assert.deepEqual(
    refused.declarations.map((declaration) => text(refusedSource, declaration.selection)),
    ["t", "a"],
  );
  assert.deepEqual(refused.references, []);
});

test("DECLARE EXTERNAL TABLE declares, references and outlines nothing, and forward externals bind nothing", () => {
  const alone = analyze("DECLARE EXTERNAL TABLE db.ext (id INT PRIMARY KEY);");
  assert.deepEqual(alone.diagnostics, []);
  assert.deepEqual(alone.symbols, []);
  assert.deepEqual(alone.declarations, []);
  assert.deepEqual(alone.references, []);
  // A mixed document keeps its managed graph, but a forward exact external binds nothing: the FK
  // parent reference and its column uses are dropped together, and so is the view FROM reference.
  const source =
    "DECLARE EXTERNAL TABLE db.ext (id INT PRIMARY KEY); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES db.ext (id)); CREATE VIEW v AS SELECT e.id AS a FROM db.ext AS e;";
  const mixed = analyze(source);
  assert.deepEqual(mixed.diagnostics, []);
  assert.deepEqual(
    mixed.symbols.map((symbol) => [symbol.kind, symbol.name]),
    [
      ["table", "c"],
      ["view", "v"],
    ],
  );
  assert.deepEqual(
    mixed.declarations.map((declaration) => [declaration.key, declaration.subject !== undefined]),
    [
      ['[null,null,"c"]', true],
      ['[null,null,"c","x"]', true],
      ['[null,null,"v"]', false],
    ],
  );
  assert.deepEqual(mixed.references, []);
});

test("managed lifetimes take precedence over external declarations of the same written key", () => {
  // External first, managed second: resolution finds the managed lifetime at the reference
  // statement, so the reference keeps its managed key and navigates to the managed declaration.
  const second =
    "DECLARE EXTERNAL TABLE db.t (a INT); CREATE TABLE db.t (a INT); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES db.t (a));";
  const secondAnalysis = analyze(second);
  assert.deepEqual(secondAnalysis.diagnostics, []);
  const parent = referenceAt(
    secondAnalysis,
    second.indexOf("REFERENCES db.t") + "REFERENCES ".length,
  );
  assert.ok(parent);
  assert.equal(parent.key, '[null,"db","t"]');
  const [definition] = definitions(parent, secondAnalysis);
  assert.equal(text(second, definition!), "t");
  // The definition is the managed CREATE's declaration, not the external declaration (which
  // emits nothing).
  assert.ok(definition!.start > second.indexOf("CREATE TABLE db.t"));
  // The FK column uses stay grouped with their parent: kept with the managed parent, resolving
  // through its declared column lifetimes.
  const column = referenceAt(secondAnalysis, second.indexOf("db.t (a)") + "db.t (".length);
  assert.ok(column);
  assert.equal(column.key, '[null,"db","t","a"]');
  assert.deepEqual(
    definitions(column, secondAnalysis).map((span) => text(second, span)),
    ["a"],
  );

  // Managed drop + later external: a reference made while the managed lifetime ran keeps its
  // finalized managed key and navigates to the managed declaration, even though an external
  // declaration later reuses the written key.
  const dropped =
    "CREATE TABLE db.t (a INT); CREATE VIEW v AS SELECT db.t.a AS a FROM db.t; DROP TABLE db.t; DECLARE EXTERNAL TABLE db.t (a INT); CREATE VIEW w AS SELECT db.t.a AS a FROM db.t;";
  const droppedAnalysis = analyze(dropped);
  assert.deepEqual(droppedAnalysis.diagnostics, []);
  const surviving = droppedAnalysis.references.filter(
    (reference) => text(dropped, reference) === "db.t",
  );
  assert.equal(surviving.length, 1);
  const before = surviving[0]!;
  assert.ok(before.key.startsWith('[null,"db","t"]#'), before.key);
  const [beforeDefinition] = definitions(before, droppedAnalysis);
  assert.equal(text(dropped, beforeDefinition!), "t");
  assert.ok(beforeDefinition!.start < dropped.indexOf("DROP TABLE"));
  // A reference after the drop finds no managed lifetime, and the written exact key is
  // external-declared, so it is dropped.
  const afterOffset = dropped.indexOf("FROM db.t", dropped.indexOf("DECLARE EXTERNAL"));
  assert.equal(referenceAt(droppedAnalysis, afterOffset + "FROM ".length), undefined);

  // Case control: a case variant of an external name is refused by replay (CaseMismatch, shown)
  // and never navigates to the external declaration, which emits nothing.
  const cased =
    "DECLARE EXTERNAL TABLE db.Ext (id INT PRIMARY KEY); CREATE VIEW v AS SELECT e.id AS a FROM db.ext AS e;";
  const casedAnalysis = analyze(cased);
  assert.match(casedAnalysis.diagnostics[0]!.message, /spellings differ only by case/);
  assert.equal(referenceAt(casedAnalysis, cased.indexOf("db.ext")), undefined);
  assert.deepEqual(casedAnalysis.references, []);
  assert.deepEqual(casedAnalysis.declarations, []);
});

test("a refused duplicate CREATE declares nothing and its columns do not resolve later", () => {
  const source =
    "CREATE TABLE t (a INT); CREATE TABLE t (b INT); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES t (b));";
  const analysis = analyze(source);
  // The duplicate CREATE is refused and shown...
  assert.deepEqual(
    analysis.diagnostics.map((diagnostic) => text(source, diagnostic)),
    ["CREATE TABLE t (b INT);"],
  );
  // ...but keeps its independent Outline symbol.
  assert.deepEqual(
    analysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.children.map((c) => c.name),
    ]),
    [
      ["table", "t", ["a"]],
      ["table", "t", ["b"]],
      ["table", "c", ["x"]],
    ],
  );
  // It declares nothing: no column b exists on the earlier relation.
  assert.deepEqual(
    analysis.declarations.map((declaration) => text(source, declaration.selection)),
    ["t", "a", "c", "x"],
  );
  // The later FK column reference to the refused column resolves to no declaration...
  const column = referenceAt(analysis, source.indexOf("t (b)") + "t (".length);
  assert.ok(column);
  assert.deepEqual(definitions(column, analysis), []);
  // ...while the parent reference still resolves to the earlier table.
  const parent = referenceAt(analysis, source.indexOf("REFERENCES t") + "REFERENCES ".length);
  assert.ok(parent);
  assert.deepEqual(
    definitions(parent, analysis).map((span) => text(source, span)),
    ["t"],
  );
});

/** The context of a down script: the chain through its up, and the parent model's externals. */
const downContext: SchemaContext = {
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

test("context externals seed the replay of a down script", () => {
  const source =
    "DROP TABLE app.posts;\nCREATE TABLE app.drafts (id INT NOT NULL, author INT, FOREIGN KEY (author) REFERENCES auth.users (id));";
  const analysis = analyze(source, downContext);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.declarations.map((declaration) => text(source, declaration.selection)),
    ["drafts", "id", "author"],
  );
  assert.ok(analysis.references.some((use) => text(source, use) === "auth.users"));
  // The external table is declared nowhere: its reference has no navigation target.
  const parent = analysis.references.find((use) => text(source, use) === "auth.users")!;
  assert.deepEqual(definitions(parent, analysis), []);
  // Without the externals the foreign key has no parent.
  assert.notDeepEqual(analyze(source, { documents: downContext.documents }).diagnostics, []);
});

test("a down script reports its own errors and references to undeclared externals", () => {
  for (const statement of [
    "DROP TABLE app.missing;",
    "CREATE TABLE app.drafts (a INT, FOREIGN KEY (a) REFERENCES auth.teams (id));",
  ]) {
    const source = `DROP TABLE app.posts;\n${statement}`;
    assert.deepEqual(
      analyze(source, downContext).diagnostics.map((diagnostic) => text(source, diagnostic)),
      [statement],
    );
  }
});

test("replay diagnostics show at their statement; absences another document may declare are suppressed", () => {
  const shown = analyze("CREATE TABLE t (a INT, a INT);");
  assert.deepEqual(
    shown.diagnostics.map((diagnostic) => text("CREATE TABLE t (a INT, a INT);", diagnostic)),
    ["CREATE TABLE t (a INT, a INT);"],
  );
  assert.match(shown.diagnostics[0]!.message, /Duplicate column/);
  for (const source of [
    "DROP TABLE missing;",
    "ALTER TABLE missing ADD COLUMN b INT;",
    "CREATE INDEX i ON missing (a);",
    "CREATE VIEW v AS SELECT m.a AS a FROM missing AS m;",
  ]) {
    assert.deepEqual(analyze(source).diagnostics, [], source);
  }
});

/** The reported tokens as `context token`, each checked to carry both key families. */
const unresolved = (source: string): string[] => {
  const analysis = languageService.analyze(source);
  const found = analysis.unresolvedNames ?? [];
  const tokens: string[] = [];
  for (let index = 0; index < found.length; index += 2) {
    const [first, second] = [found[index]!, found[index + 1]!];
    const token = source.slice(first.start, first.end);
    const written = token.startsWith("`") ? token.slice(1, -1) : token;
    assert.deepEqual(
      [second.start, second.end, second.context],
      [first.start, first.end, first.context],
    );
    assert.deepEqual(
      [first.nameKey, second.nameKey],
      [JSON.stringify(["preserve", written]), JSON.stringify(["foldAscii", written.toLowerCase()])],
    );
    tokens.push(`${first.context} ${token}`);
  }
  return tokens;
};

test("unresolved names in CHECK expressions of columns, constraints and ALTER", () => {
  assert.deepEqual(
    unresolved(
      "CREATE TABLE t (A INT CONSTRAINT k CHECK (t.A > 0), CONSTRAINT x CHECK (abs(A) IN (A)));" +
        "ALTER TABLE t ADD CHECK (t.A > 1), ADD COLUMN b INT CHECK (A), MODIFY COLUMN A INT CHECK (b)," +
        " CHANGE COLUMN b c INT CHECK (A);",
    ),
    ["t", "A", "A", "A", "t", "A", "A", "b", "A"].map((token) => `check ${token}`),
  );
});

test("unresolved names in DEFAULT expressions, including ALTER COLUMN SET DEFAULT", () => {
  assert.deepEqual(
    unresolved(
      "CREATE TABLE t (a INT DEFAULT (t.b + lower(c) + db.f(1)), `Order` TIMESTAMP DEFAULT" +
        " CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, e VARCHAR(9) DEFAULT 'x');" +
        "ALTER TABLE t ALTER COLUMN a SET DEFAULT (t.`Order`), ADD COLUMN d INT DEFAULT (c);",
    ),
    ["t", "b", "c", "t", "`Order`", "c"].map((token) => `default ${token}`),
  );
});

test("unresolved names in generated column expressions", () => {
  assert.deepEqual(
    unresolved(
      "CREATE TABLE t (a INT, b INT AS (CAST(t.a AS SIGNED)), c VARCHAR(9) AS (a COLLATE" +
        " utf8mb4_bin) STORED); ALTER TABLE t ADD COLUMN d INT AS (a), MODIFY COLUMN b INT AS (t.d);",
    ),
    ["t", "a", "a", "a", "t", "d"].map((token) => `generated ${token}`),
  );
});

test("unresolved names in functional key parts, not in bare ones or index names", () => {
  assert.deepEqual(
    unresolved(
      "CREATE TABLE t (a INT, KEY i ((t.a + 1), a), CONSTRAINT u UNIQUE ((a)));" +
        "CREATE INDEX j ON t ((lower(t.a)), a); ALTER TABLE t ADD INDEX k ((t.a), a), ADD" +
        " UNIQUE ((a)), ADD PRIMARY KEY (a);",
    ),
    ["t", "a", "a", "t", "a", "t", "a", "a"].map((token) => `index ${token}`),
  );
});

test("unresolved names in a view's column list and query", () => {
  assert.deepEqual(
    unresolved(
      "CREATE VIEW db.v (x) AS SELECT u.a AS al FROM db.t AS u JOIN w ON u.a = w.a WHERE" +
        " lower(a) = 'a' ORDER BY a; CREATE VIEW y AS SELECT t.* FROM t;",
    ),
    ["x", "u", "a", "al", "db", "t", "u", "w", "u", "a", "w", "a", "a", "a", "t", "t"].map(
      (token) => `view ${token}`,
    ),
  );
});

test("a document without unresolved names omits the field", () => {
  assert.equal("unresolvedNames" in languageService.analyze("CREATE TABLE t (a INT);"), false);
});

/**
 * The extension's rename over project documents, each analyzed alone: `renamePlan`'s declaration
 * selection, unresolved-name refusal and edits.
 */
const rename = (sources: readonly string[], at: string, input: string) => {
  const analyses = sources.map((source) => languageService.analyze(source));
  assert.deepEqual(
    analyses.flatMap((analysis) => analysis.diagnostics),
    [],
  );
  const site = renameSiteAt(analyses[0]!, sources[0]!.indexOf(at));
  assert.ok(site);
  const [declaration, ...others] = analyses.flatMap((analysis) =>
    analysis.declarations.filter((candidate) => candidate.key === site.key),
  );
  assert.ok(declaration?.nameKey !== undefined);
  if (others.length > 0) {
    return { refused: "declared twice" };
  }
  const target = languageService.name!(input, declaration.nameKey);
  assert.ok(target);
  if (target.nameKey !== declaration.nameKey) {
    for (const analysis of analyses) {
      const use = analysis.unresolvedNames?.find(
        (candidate) => candidate.nameKey === declaration.nameKey,
      );
      if (use) {
        return { refused: use.context };
      }
    }
  }
  return sources.map((source, index) =>
    renameSpans(site.key, analyses[index]!)
      .toReversed()
      .reduce(
        (text, { end, start }) => text.slice(0, start) + target.text + text.slice(end),
        source,
      ),
  );
};

const users = "CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(9), UNIQUE (email));";
const posts = [
  "CREATE TABLE posts (author INT, FOREIGN KEY (author) REFERENCES users (id));",
  "CREATE INDEX by_email ON users (email);",
  "ALTER TABLE users ADD INDEX again (email), MODIFY COLUMN email VARCHAR(99);",
].join("\n");

test("renaming a table edits its foreign-key, index and ALTER uses in another document", () => {
  assert.deepEqual(rename([users, posts], "users", "people"), [
    users.replace("users", "people"),
    posts.replaceAll("users", "people"),
  ]);
});

test("renaming a column edits the key, index and ALTER uses in another document", () => {
  assert.deepEqual(rename([users, posts], "email", "mail"), [
    users.replaceAll("email", "mail"),
    posts
      .replace("(email);", "(mail);")
      .replace("(email), MODIFY COLUMN email", "(mail), MODIFY COLUMN mail"),
  ]);
  assert.deepEqual(rename([users, posts], "id", "user id"), [
    users.replace("id", "`user id`"),
    posts.replace("(id)", "(`user id`)"),
  ]);
});

test("rename refuses a name a view, CHECK or generated column uses", () => {
  for (const [other, context] of [
    ["CREATE VIEW v AS SELECT email FROM users;", "view"],
    ["ALTER TABLE users ADD CHECK (email <> '');", "check"],
    ["ALTER TABLE users ADD COLUMN shout VARCHAR(9) AS (upper(email));", "generated"],
  ] as const) {
    assert.deepEqual(rename([users, other], "email", "mail"), { refused: context }, other);
  }
  assert.deepEqual(rename([users, "CREATE VIEW v AS SELECT id FROM users;"], "users", "people"), {
    refused: "view",
  });
});

test("a case-only rename skips the refusal for a column and not for a table", () => {
  const view = "CREATE VIEW v AS SELECT email FROM users;";
  assert.deepEqual(rename([users, view], "email", "Email"), [
    users.replaceAll("email", "Email"),
    view,
  ]);
  assert.deepEqual(rename([users, view], "users", "Users"), { refused: "view" });
});

test("rename refuses a column another document drops and adds again", () => {
  const sources = [
    "CREATE TABLE t (a INT, b INT);",
    "ALTER TABLE t DROP COLUMN a; ALTER TABLE t ADD COLUMN a INT; CREATE INDEX i ON t (a);",
  ];
  assert.deepEqual(rename(sources, "a INT", "z"), { refused: "declared twice" });
});

test("a foreign key finds a column another document adds, and its rename edits it", () => {
  const sources = [
    "ALTER TABLE t ADD COLUMN nick INT, ADD INDEX by_nick (nick);",
    "CREATE TABLE t (id INT);",
    "CREATE TABLE u (nick INT, FOREIGN KEY (nick) REFERENCES t (nick));",
  ];
  const analyses = sources.map((source) => languageService.analyze(source));
  const reference = referenceAt(analyses[2]!, nth(sources[2]!, "nick", 3));
  assert.ok(reference);
  assert.equal(analyses.flatMap((analysis) => definitions(reference, analysis)).length, 1);
  assert.deepEqual(rename(sources, "nick", "alias_"), [
    sources[0]!.replaceAll("nick INT", "alias_ INT").replace("(nick)", "(alias_)"),
    sources[1],
    sources[2]!.replace("t (nick)", "t (alias_)"),
  ]);
});

test("renaming a table edits a RENAME and DROP of it in another document", () => {
  assert.deepEqual(rename([users, "RENAME TABLE users TO old_users;"], "users", "people"), [
    users.replace("users", "people"),
    "RENAME TABLE people TO old_users;",
  ]);
  assert.deepEqual(rename([users, "DROP TABLE users;"], "users", "people"), [
    users.replace("users", "people"),
    "DROP TABLE people;",
  ]);
});
