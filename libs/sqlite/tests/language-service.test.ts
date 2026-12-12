import assert from "node:assert/strict";
import { test } from "node:test";

import { completionCandidates, definitions, referenceAt } from "@uncutsql/core";

import { languageService } from "../src/index.ts";
import { languageService as subpathService } from "../src/language-service.ts";

const { analyze } = languageService;

test("subjects use SQLite's normalization for quoted and unquoted names", () => {
  const { declarations } = analyze('CREATE TABLE MAIN."Ä User" ("É Mail" TEXT, UserID INTEGER);');
  const table = { catalog: "main", name: "Ä user" };
  assert.deepEqual(
    declarations.map(({ subject }) => subject),
    [{ table }, { column: { key: "É mail", table } }, { column: { key: "userid", table } }],
  );
});

test("subjects follow drops and table renames", () => {
  const { declarations } = analyze(`
    CREATE TABLE Gone (Id INTEGER);
    DROP TABLE Gone;
    CREATE TABLE Old (Id INTEGER);
    ALTER TABLE Old ADD COLUMN Label TEXT;
    ALTER TABLE Old RENAME TO Kept;
  `);
  const table = { catalog: "main", name: "kept" };
  assert.deepEqual(
    declarations.map(({ subject }) => subject),
    [
      undefined,
      undefined,
      undefined,
      { column: { key: "id", table } },
      { column: { key: "label", table } },
      { table },
    ],
  );
});

test("CTAS and columns added to it have no subjects", () => {
  const { declarations } = analyze(`
    CREATE TABLE Standalone AS SELECT 1 AS Id;
    CREATE TABLE Derived AS SELECT 1 AS Id;
    ALTER TABLE Derived ADD COLUMN Label TEXT;
    ALTER TABLE Derived RENAME TO Renamed;
  `);
  assert.deepEqual(
    declarations.map(({ kind, subject }) => [kind, subject]),
    [
      ["table", undefined],
      [undefined, undefined],
      ["column", undefined],
      ["table", undefined],
    ],
  );
});

test("subjects include accepted TEMP tables and omit refused TEMP declarations", () => {
  const { declarations } = analyze(`
    CREATE TEMP TABLE Current (Id INTEGER);
    CREATE TEMP TABLE main.Refused (Id INTEGER);
  `);
  const table = { catalog: "temp", name: "current" };
  assert.deepEqual(
    declarations.map(({ subject }) => subject),
    [{ table }, { column: { key: "id", table } }, undefined, undefined],
  );
});

test("columns added to an external table use its written identity", () => {
  const { declarations } = analyze('ALTER TABLE AUX."User Data" ADD COLUMN UserID INTEGER;');
  assert.deepEqual(
    declarations.map(({ subject }) => subject),
    [{ column: { key: "userid", table: { catalog: "aux", name: "user data" } } }],
  );
});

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
    "CREATE VIRTUAL TABLE s USING fts5(x);",
    "CREATE INDEX i ON t (a);",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;",
    "CREATE VIEW v (c) AS SELECT a FROM t;",
  ].join("\n");
  const analysis = analyze(sql);
  assert.deepEqual(
    analysis.diagnostics.map((item) => item.message),
    ["CREATE VIRTUAL TABLE main.s USING fts5: virtual tables are not supported yet"],
  );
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
      ast: [],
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

test("reports key, foreign key and index sites as occurrences with the references' keys", () => {
  const sql = [
    'CREATE TABLE t (a, "B c", d, PRIMARY KEY (a COLLATE nocase, "B c" DESC), UNIQUE (`d`),',
    "  FOREIGN KEY (a, [d]) REFERENCES u (x, y));",
    "CREATE UNIQUE INDEX aux.i ON t (a, \"b C\" COLLATE nocase DESC, (d), a + 1, t.a, 'd') WHERE d > 0;",
    "CREATE INDEX j ON t (d);",
  ].join("\n");
  const analysis = analyze(sql);
  const sites = (analysis.occurrences ?? []).map((site) => [
    sql.slice(site.start, site.end),
    JSON.parse(site.key),
  ]);
  assert.deepEqual(sites, [
    ["a", ["MAIN", "T", "A"]],
    ['"B c"', ["MAIN", "T", "B C"]],
    ["`d`", ["MAIN", "T", "D"]],
    ["a", ["MAIN", "T", "A"]],
    ["[d]", ["MAIN", "T", "D"]],
    ["t", ["AUX", "T"]],
    ["a", ["AUX", "T", "A"]],
    ['"b C"', ["AUX", "T", "B C"]],
    ["t", ["MAIN", "T"]],
    ["d", ["MAIN", "T", "D"]],
  ]);
  // Foreign key references are unchanged and the sites do not leak into them.
  assert.deepEqual(
    analysis.references.map((reference) => sql.slice(reference.start, reference.end)),
    ["u", "x", "y"],
  );
  // Every occurrence key matches a declaration key where the table is declared.
  const keys = new Set(analysis.declarations.map((declaration) => declaration.key));
  for (const site of (analysis.occurrences ?? []).filter((s) => s.key.startsWith('["MAIN"'))) {
    assert.ok(keys.has(site.key), site.key);
  }
});

test("declares scope everywhere and nameKey except for temporary tables", () => {
  const analysis = analyze(
    [
      "CREATE TABLE Main.Users (Id, `Full Name`);",
      "CREATE TABLE copy AS SELECT 1 AS one;",
      "CREATE TEMP TABLE tmp (c);",
      "CREATE TABLE temp.other (c);",
    ].join("\n"),
  );
  assert.deepEqual(
    analysis.declarations.map((declaration) => [
      JSON.parse(declaration.key),
      declaration.nameKey,
      declaration.scope === undefined ? undefined : JSON.parse(declaration.scope),
    ]),
    [
      [["MAIN", "USERS"], "USERS", ["MAIN"]],
      [["MAIN", "USERS", "ID"], "ID", ["MAIN", "USERS"]],
      [["MAIN", "USERS", "FULL NAME"], "FULL NAME", ["MAIN", "USERS"]],
      [["MAIN", "COPY"], "COPY", ["MAIN"]],
      [["TEMP", "TMP"], undefined, ["TEMP"]],
      [["TEMP", "TMP", "C"], undefined, ["TEMP", "TMP"]],
      [["TEMP", "OTHER"], undefined, ["TEMP"]],
      [["TEMP", "OTHER", "C"], undefined, ["TEMP", "OTHER"]],
    ],
  );
  assert.equal(analyze("CREATE TABLE").occurrences, undefined);
});

const uses = (sql: string) => {
  const analysis = analyze(sql);
  // CREATE TABLE … AS is refused as not modelled, and its names are still reported.
  assert.deepEqual(
    analysis.diagnostics.filter((item) => !item.message.endsWith("not supported yet")),
    [],
    sql,
  );
  return (analysis.unresolvedNames ?? []).map((use) => [
    use.context,
    sql.slice(use.start, use.end),
    use.nameKey,
  ]);
};

test("reports the identifiers of every unresolved region by context", () => {
  const cases: [string, string, string[][]][] = [
    [
      "view",
      "CREATE VIEW v (Cv) AS SELECT \"Col\", t.x, upper('str') FROM Tbl AS t;",
      [
        ["view", "Cv", "CV"],
        ["view", '"Col"', "COL"],
        ["view", "t", "T"],
        ["view", "x", "X"],
        ["view", "Tbl", "TBL"],
        ["view", "t", "T"],
      ],
    ],
    [
      "trigger",
      "CREATE TRIGGER tr AFTER UPDATE OF c ON Tbl BEGIN UPDATE Tbl SET d = new.c; END;",
      [
        ["trigger", "c", "C"],
        ["trigger", "Tbl", "TBL"],
        ["trigger", "Tbl", "TBL"],
        ["trigger", "d", "D"],
        ["trigger", "new", "NEW"],
        ["trigger", "c", "C"],
      ],
    ],
    [
      "query",
      "CREATE TABLE copy AS SELECT col FROM Tbl;",
      [
        ["query", "col", "COL"],
        ["query", "Tbl", "TBL"],
      ],
    ],
    [
      "check",
      "CREATE TABLE t (a CONSTRAINT lbl CHECK (a > 0 AND Tbl.col = abs(1)));",
      [
        ["check", "a", "A"],
        ["check", "Tbl", "TBL"],
        ["check", "col", "COL"],
      ],
    ],
    [
      "check",
      'CREATE TABLE t (a, CONSTRAINT lbl CHECK ("Tbl"."col" IS NOT NULL));',
      [
        ["check", '"Tbl"', "TBL"],
        ["check", '"col"', "COL"],
      ],
    ],
    [
      "default",
      "CREATE TABLE t (a DEFAULT (cast(1 AS text) || 'x'), b DEFAULT ('x' COLLATE Tbl));",
      [["default", "Tbl", "TBL"]],
    ],
    [
      "generated",
      'CREATE TABLE t (a, b GENERATED ALWAYS AS (a + length("Col")) STORED);',
      [
        ["generated", "a", "A"],
        ["generated", '"Col"', "COL"],
      ],
    ],
    [
      "index",
      "CREATE INDEX i ON Tbl (a, lower(b), (c), Tbl.d, e COLLATE nocase) WHERE f > 1 AND g;",
      [
        ["index", "b", "B"],
        ["index", "c", "C"],
        ["index", "Tbl", "TBL"],
        ["index", "d", "D"],
        ["index", "f", "F"],
        ["index", "g", "G"],
      ],
    ],
    [
      "table",
      'CREATE TEMP TABLE Tmp (a); CREATE TEMP TABLE tc AS SELECT 1; CREATE TABLE temp."Ts" (a);',
      [
        ["table", "Tmp", "TMP"],
        ["table", "tc", "TC"],
        ["table", '"Ts"', "TS"],
      ],
    ],
  ];
  for (const [label, sql, expected] of cases) {
    assert.deepEqual(uses(sql), expected, label);
  }
});

test("matches constraint contexts by tag, not by sibling order", () => {
  assert.deepEqual(
    uses(
      "CREATE TABLE t (a CHECK (x1 > 0) DEFAULT (1) COLLATE nocase REFERENCES p (k) GENERATED ALWAYS AS (y1), b UNIQUE CHECK (x2), PRIMARY KEY (a), UNIQUE (b), FOREIGN KEY (a) REFERENCES p (k), CHECK (x3 > 0));",
    ),
    [
      ["check", "x1", "X1"],
      ["generated", "y1", "Y1"],
      ["check", "x2", "X2"],
      ["check", "x3", "X3"],
    ],
  );
});

/** The completion at `▮`, with keys decoded and the replaced prefix as text. */
const completeAt = (marked: string) => {
  const offset = marked.indexOf("▮");
  assert.ok(offset >= 0, marked);
  const source = marked.slice(0, offset) + marked.slice(offset + 1);
  const completion = languageService.complete!(source, offset);
  if (completion === undefined) {
    return undefined;
  }
  assert.equal(completion.span.end, offset, marked);
  assert.equal(completion.qualify, undefined, marked);
  return {
    candidates: completionCandidates(completion, [
      { declarations: completion.declarations ?? [] },
      // The earlier lines stand for the rest of the project.
      analyze(source.slice(0, source.lastIndexOf("\n") + 1)),
    ]).map((candidate) => candidate.text),
    expected: completion.expected,
    prefix: source.slice(completion.span.start, completion.span.end),
    scope: JSON.parse(completion.scope) as string[],
  };
};

const assertSites = (cases: [string, "column" | "table", string[], string, string[]][]) => {
  for (const [sql, expected, scope, prefix, candidates] of cases) {
    assert.deepEqual(completeAt(sql), { candidates, expected, prefix, scope }, sql);
  }
};

test("completes referenced tables and columns in the declaring namespace", () => {
  const p = "CREATE TABLE p (k, l);\n";
  assertSites([
    [`${p}CREATE TABLE c (x REFERENCES ▮`, "table", ["MAIN"], "", ["c", "p"]],
    [`${p}CREATE TABLE c (x REFERENCES pa▮`, "table", ["MAIN"], "pa", ["c", "p"]],
    [`${p}CREATE TABLE c (x, FOREIGN KEY (x) REFERENCES ▮`, "table", ["MAIN"], "", ["c", "p"]],
    [`${p}CREATE TABLE c (x REFERENCES p (▮`, "column", ["MAIN", "P"], "", ["k", "l"]],
    [`${p}CREATE TABLE c (x REFERENCES p (k, ▮`, "column", ["MAIN", "P"], "", ["k", "l"]],
    [
      `${p}CREATE TABLE c (x, FOREIGN KEY (x) REFERENCES p (k,l▮`,
      "column",
      ["MAIN", "P"],
      "l",
      ["k", "l"],
    ],
    // The table being created is declared by the probed statement itself.
    ["CREATE TABLE tree (id, parent REFERENCES ▮", "table", ["MAIN"], "", ["tree"]],
    [
      "CREATE TABLE tree (id, parent REFERENCES tree (▮",
      "column",
      ["MAIN", "TREE"],
      "",
      ["id", "parent"],
    ],
    ["CREATE TABLE aux.c (x REFERENCES ▮", "table", ["AUX"], "", ["c"]],
  ]);
});

test("completes local columns of key constraints", () => {
  const head = "CREATE TABLE t (a, b, ";
  const local = (sql: string, prefix = ""): [string, "column", string[], string, string[]] => [
    sql,
    "column",
    ["MAIN", "T"],
    prefix,
    ["a", "b"],
  ];
  assertSites([
    local(`${head}PRIMARY KEY (▮`),
    local(`${head}PRIMARY KEY (a, ▮`),
    local(`${head}PRIMARY KEY (a DESC,b▮`, "b"),
    local(`${head}UNIQUE (▮`),
    local(`${head}CONSTRAINT u UNIQUE (a,▮`),
    // Only the FOREIGN KEY tail parses these.
    local(`${head}FOREIGN KEY (▮`),
    local(`${head}FOREIGN KEY (a, ▮`),
    local(`${head}FOREIGN KEY (a▮`, "a"),
  ]);
});

test("completes index targets and bare index terms", () => {
  const t = "CREATE TABLE t (a, b);\n";
  const columns: [string[], string[]] = [
    ["MAIN", "T"],
    ["a", "b"],
  ];
  assertSites([
    // Only the index tail parses the targets.
    [`${t}CREATE INDEX i ON ▮`, "table", ["MAIN"], "", ["t"]],
    [`${t}CREATE UNIQUE INDEX IF NOT EXISTS i ON t▮`, "table", ["MAIN"], "t", ["t"]],
    [`${t}CREATE INDEX aux.i ON ▮`, "table", ["AUX"], "", []],
    [`${t}CREATE INDEX i ON t (▮`, "column", columns[0], "", columns[1]],
    [`${t}CREATE INDEX i ON t (a, ▮`, "column", columns[0], "", columns[1]],
    [`${t}CREATE INDEX i ON t (a DESC, b▮`, "column", columns[0], "b", columns[1]],
  ]);
});

test("completes temp sites with temp tables only", () => {
  const schema = "CREATE TABLE m (k); CREATE TEMP TABLE s (v);\n";
  assertSites([
    [`${schema}CREATE TEMP TABLE c (x REFERENCES ▮`, "table", ["TEMP"], "", ["c", "s"]],
    [`${schema}CREATE TABLE temp.c (x REFERENCES s (▮`, "column", ["TEMP", "S"], "", ["v"]],
    [`${schema}CREATE INDEX temp.i ON ▮`, "table", ["TEMP"], "", ["s"]],
    [`${schema}CREATE INDEX temp.i ON s (▮`, "column", ["TEMP", "S"], "", ["v"]],
    [`${schema}CREATE INDEX i ON ▮`, "table", ["MAIN"], "", ["m"]],
    ["CREATE TEMP TABLE c (x, UNIQUE (▮", "column", ["TEMP", "C"], "", ["x"]],
  ]);
});

test("quotes inserted text as needed and replaces an opening quote with the prefix", () => {
  const schema = 'CREATE TABLE "Order" ([first name], Users, `a"b`, "true", current_time_);\n';
  const texts = ['"first name"', "Users", '"a""b"', '"true"', "current_time_"];
  for (const prefix of ["", '"', "[", "`", '"Us', "[Us", "`Us", "Us"]) {
    const completion = completeAt(`${schema}CREATE INDEX i ON "order" (${prefix}▮`);
    assert.equal(completion?.prefix, prefix);
    assert.deepEqual(completion?.candidates, texts);
  }
  assert.deepEqual(completeAt(`${schema}CREATE INDEX i ON [▮`)?.candidates, ['"Order"']);
  // Every inserted text reads back as the declared name at the site.
  const head = `${schema}CREATE INDEX i ON "Order" (`;
  const completion = languageService.complete!(head, head.length)!;
  const candidates = completionCandidates(completion, [analyze(schema)]);
  assert.equal(candidates.length, 5);
  for (const candidate of candidates) {
    for (const sql of [
      `${head}${candidate.text});`,
      `${schema}CREATE TABLE c (x REFERENCES "Order" (${candidate.text}));`,
    ]) {
      const analysis = analyze(sql);
      // CREATE TABLE … AS is refused as not modelled, and its names are still reported.
      assert.deepEqual(
        analysis.diagnostics.filter((item) => !item.message.endsWith("not supported yet")),
        [],
        sql,
      );
      assert.ok(
        [...analysis.references, ...(analysis.occurrences ?? [])].some(
          (site) => site.key === candidate.key,
        ),
        sql,
      );
    }
  }
});

test("declares kind, text and TEMP scope without nameKey", () => {
  const analysis = analyze("CREATE TABLE Users (Id, `order`); CREATE TEMP TABLE Tmp (`x y`);");
  assert.deepEqual(
    analysis.declarations.map((declaration) => [
      declaration.kind,
      declaration.text,
      JSON.parse(declaration.scope!),
      declaration.nameKey,
    ]),
    [
      ["table", "Users", ["MAIN"], "USERS"],
      ["column", "Id", ["MAIN", "USERS"], "ID"],
      ["column", '"order"', ["MAIN", "USERS"], "ORDER"],
      ["table", "Tmp", ["TEMP"], undefined],
      ["column", '"x y"', ["TEMP", "TMP"], undefined],
    ],
  );
  const candidates = completionCandidates(
    { expected: "column", scope: analysis.declarations[3]!.key, span: { end: 0, start: 0 } },
    [analysis],
  );
  assert.deepEqual(
    candidates.map((candidate) => candidate.text),
    ['"x y"'],
  );
});

test("reads only the statement before the cursor", () => {
  // Unfinished or broken text elsewhere does not matter.
  assertSites([
    ["CREATE TABLE (;\nCREATE TABLE c (x REFERENCES ▮", "table", ["MAIN"], "", ["c"]],
    ["CREATE TABLE c (x REFERENCES ▮ ) garbage (", "table", ["MAIN"], "", ["c"]],
    // The nearest `;` is inside a string: the previous boundary is used.
    ["CREATE TABLE c (x DEFAULT 'a;b', y REFERENCES ▮", "table", ["MAIN"], "", ["c"]],
    ["CREATE TABLE c (x DEFAULT ';;;', y REFERENCES ▮", "table", ["MAIN"], "", ["c"]],
  ]);
  // Four boundaries and 64 KiB bound the scan.
  assert.equal(completeAt("CREATE TABLE c (x DEFAULT ';;;;', y REFERENCES ▮"), undefined);
  assert.equal(completeAt(`CREATE TABLE c (${" ".repeat(65536)}x REFERENCES ▮`), undefined);
  // The returned declarations carry offsets in the whole document.
  const source = "CREATE TABLE a (b);\nCREATE TABLE c (x, UNIQUE (";
  const completion = languageService.complete!(source, source.length)!;
  assert.deepEqual(
    completion.declarations?.map(({ selection }) => source.slice(selection.start, selection.end)),
    ["c", "x"],
  );
});

test("offers no completion outside the listed sites", () => {
  const t = "CREATE TABLE t (a, b);\n";
  for (const sql of [
    "▮",
    "CREATE ▮",
    "CREATE TABLE ▮",
    "CREATE TABLE c (▮",
    "CREATE TABLE c (x ▮",
    "CREATE TABLE c (x, ▮",
    "CREATE TABLE c (x REFERENCES▮",
    "CREATE TABLE c (x REFERENCES main.▮",
    "CREATE TABLE c (x COLLATE ▮",
    "CREATE TABLE c (x CHECK (▮",
    "CREATE TABLE c (x DEFAULT (▮",
    "CREATE TABLE c (x, y AS (▮",
    "CREATE TABLE c (x, PRIMARY KEY (x COLLATE ▮",
    `${t}CREATE INDEX i ON t (a COLLATE ▮`,
    `${t}CREATE INDEX i ON t (lower(▮`,
    `${t}CREATE INDEX i ON t (a + ▮`,
    `${t}CREATE INDEX i ON t (a) WHERE ▮`,
    `${t}CREATE VIEW v AS SELECT ▮`,
    `${t}CREATE VIEW v AS SELECT a FROM ▮`,
    `${t}CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT ▮`,
    `${t}CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; INSERT INTO t (▮`,
    'CREATE TABLE c (x REFERENCES "my ta▮',
  ]) {
    assert.equal(completeAt(sql), undefined, sql);
  }
  assert.equal(languageService.complete!("", 1), undefined);
});

test("reports nothing for plain declarations", () => {
  const analysis = analyze("CREATE TABLE t (a TEXT NOT NULL, b DEFAULT 'x' COLLATE nocase);");
  assert.equal(analysis.unresolvedNames, undefined);
});

test("name() keeps accepted identifiers and quotes everything else", () => {
  const { name } = languageService;
  assert.ok(name !== undefined);
  assert.deepEqual(name(" Users "), { nameKey: "USERS", text: "Users" });
  assert.deepEqual(name("order"), { nameKey: "ORDER", text: '"order"' });
  assert.deepEqual(name("first name"), { nameKey: "FIRST NAME", text: '"first name"' });
  assert.deepEqual(name('a"b'), { nameKey: 'A"B', text: '"a""b"' });
  assert.deepEqual(name('"Full Name"'), { nameKey: "FULL NAME", text: '"Full Name"' });
  assert.deepEqual(name("[x y]"), { nameKey: "X Y", text: "[x y]" });
  assert.deepEqual(name("a b --c"), { nameKey: "A B --C", text: '"a b --c"' });
  assert.deepEqual(name("1abc"), { nameKey: "1ABC", text: '"1abc"' });
  assert.equal(name(" \n\t"), undefined);
  assert.equal(name(""), undefined);
  assert.equal(name("a\u0000b"), undefined);
});
