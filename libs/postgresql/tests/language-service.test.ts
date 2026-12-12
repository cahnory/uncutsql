import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { completionCandidates, definitions, referenceAt } from "@uncutsql/core";
import type { SchemaAnalysis, SchemaSymbol, SourceSpan } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";
import { languageService as subpathService } from "../src/language-service.ts";

const { analyze } = languageService;

const text = (source: string, span: SourceSpan | undefined) =>
  span === undefined ? undefined : source.slice(span.start, span.end);

test("subjects use PostgreSQL's folded and quoted names in their schemas", () => {
  const { declarations } = analyze(
    'CREATE SCHEMA "Reporting"; CREATE TABLE Items (ItemID int); ' +
      'CREATE TABLE "Reporting"."Items" ("ItemID" int);',
  );
  const publicItems = { name: "items", schema: "public" };
  const reportingItems = { name: "Items", schema: "Reporting" };
  assert.deepStrictEqual(
    declarations.map(({ subject }) => subject),
    [
      { table: publicItems },
      { column: { key: "itemid", table: publicItems } },
      { table: reportingItems },
      { column: { key: "ItemID", table: reportingItems } },
    ],
  );
});

test("subjects follow surviving table and column names through drops and renames", () => {
  const { declarations } = analyze(
    "CREATE TABLE a (kept int, old int, removed int); " +
      "ALTER TABLE a RENAME COLUMN old TO renamed; ALTER TABLE a DROP COLUMN removed; " +
      "ALTER TABLE a RENAME TO b; CREATE TABLE a (unused int); DROP TABLE a; " +
      "CREATE TABLE a (current_id int);",
  );
  const table = { name: "b", schema: "public" };
  const recreated = { name: "a", schema: "public" };
  assert.deepStrictEqual(
    declarations.map(({ subject }) => subject),
    [
      undefined,
      { column: { key: "kept", table } },
      undefined,
      undefined,
      { column: { key: "renamed", table } },
      { table },
      undefined,
      undefined,
      { table: recreated },
      { column: { key: "current_id", table: recreated } },
    ],
  );
});

test("subjects cover columns added to a table declared in another document", () => {
  const definition = 'CREATE SCHEMA "Reporting"; CREATE TABLE "Reporting".Items (id int);';
  const addition = 'ALTER TABLE "Reporting".Items ADD COLUMN ItemID int;';
  const statements = dialect.combineSchemas!([
    Effect.runSync(dialect.parse(definition)),
    Effect.runSync(dialect.parse(addition)),
  ]);
  const { tables } = Effect.runSync(dialect.toDatabaseSchema(statements, "after"));
  const table = tables[0]!;
  const added = table.columns[1]!;
  assert.equal(added.key, "itemid");
  assert.deepStrictEqual(
    analyze(addition).declarations.map(({ subject }) => subject),
    [{ column: { key: added.key, table: table.identity } }],
  );
});

test("external and refused table declarations have no subjects", () => {
  for (const source of [
    "DECLARE EXTERNAL TABLE vendors (id int);",
    `CREATE TABLE "${"x".repeat(64)}" (id int);`,
  ]) {
    const { declarations } = analyze(source);
    assert.deepStrictEqual(
      declarations.map(({ kind }) => kind),
      ["table", "column"],
    );
    assert.ok(
      declarations.every((item) => !Object.hasOwn(item, "subject")),
      source,
    );
  }
});

/** The declaration texts that the reference starting at `token` navigates to. */
const navigate = (
  source: string,
  token: string,
  target: { analysis: SchemaAnalysis; source: string },
) => {
  const reference = referenceAt(analyze(source), source.indexOf(token));
  assert.ok(reference, `no reference at ${token}`);
  return definitions(reference, target.analysis).map((span) => text(target.source, span));
};

const outline = (source: string, symbol: SchemaSymbol): unknown => ({
  children: symbol.children.map((child) => outline(source, child)),
  detail: symbol.detail,
  kind: symbol.kind,
  name: symbol.name,
  range: text(source, symbol.range),
  selection: text(source, symbol.selection),
});

test("is exported from the package entry and the language-service subpath", () => {
  assert.equal(languageService, subpathService);
});

test("a parse failure gives one diagnostic at the failure offset, one character wide", () => {
  const source = "CREATE TABLE t (a integer,, b text);";
  const analysis = analyze(source);
  assert.equal(analysis.diagnostics.length, 1);
  const [diagnostic] = analysis.diagnostics;
  assert.equal(diagnostic!.start, source.indexOf(",,") + 1);
  assert.equal(diagnostic!.end, diagnostic!.start + 1);
  assert.match(diagnostic!.message, /Expected/);
  assert.deepEqual(analysis.symbols, []);
  assert.deepEqual(analysis.declarations, []);
  assert.deepEqual(analysis.references, []);
  const eof = "CREATE TABLE t (";
  assert.deepEqual(
    [analyze(eof).diagnostics[0]?.start, analyze(eof).diagnostics[0]?.end],
    [eof.length, eof.length],
  );
});

test("the Outline lists each statement kind flat, in document order", () => {
  const source = [
    "CREATE SCHEMA IF NOT EXISTS App;",
    'CREATE TABLE app."Accounts" (ID integer PRIMARY KEY, "Name" text, CHECK (id > 0));',
    "CREATE TABLE plain (a integer);",
    'CREATE UNIQUE INDEX Accounts_Name ON app."Accounts" ("Name");',
    "CREATE INDEX plain_a ON plain (a);",
    'CREATE VIEW app.Totals (Total, "Count") AS SELECT 1, 2;',
    "CREATE VIEW names AS SELECT a FROM plain;",
  ].join("\n");
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.symbols.map((symbol) => outline(source, symbol)),
    [
      {
        children: [],
        detail: undefined,
        kind: "namespace",
        name: "app",
        range: "CREATE SCHEMA IF NOT EXISTS App;",
        selection: "App",
      },
      {
        children: [
          {
            children: [],
            detail: undefined,
            kind: "column",
            name: "id",
            range: "ID integer PRIMARY KEY",
            selection: "ID",
          },
          {
            children: [],
            detail: undefined,
            kind: "column",
            name: "Name",
            range: ' "Name" text',
            selection: '"Name"',
          },
        ],
        detail: "app",
        kind: "table",
        name: "Accounts",
        range: 'CREATE TABLE app."Accounts" (ID integer PRIMARY KEY, "Name" text, CHECK (id > 0));',
        selection: '"Accounts"',
      },
      {
        children: [
          {
            children: [],
            detail: undefined,
            kind: "column",
            name: "a",
            range: "a integer",
            selection: "a",
          },
        ],
        detail: undefined,
        kind: "table",
        name: "plain",
        range: "CREATE TABLE plain (a integer);",
        selection: "plain",
      },
      {
        children: [],
        detail: "app",
        kind: "index",
        name: "accounts_name",
        range: 'CREATE UNIQUE INDEX Accounts_Name ON app."Accounts" ("Name");',
        selection: "Accounts_Name",
      },
      {
        children: [],
        detail: undefined,
        kind: "index",
        name: "plain_a",
        range: "CREATE INDEX plain_a ON plain (a);",
        selection: "plain_a",
      },
      {
        children: [
          {
            children: [],
            detail: undefined,
            kind: "column",
            name: "total",
            range: "Total",
            selection: "Total",
          },
          {
            children: [],
            detail: undefined,
            kind: "column",
            name: "Count",
            range: '"Count"',
            selection: '"Count"',
          },
        ],
        detail: "app",
        kind: "view",
        name: "totals",
        range: 'CREATE VIEW app.Totals (Total, "Count") AS SELECT 1, 2;',
        selection: "Totals",
      },
      {
        children: [],
        detail: undefined,
        kind: "view",
        name: "names",
        range: "CREATE VIEW names AS SELECT a FROM plain;",
        selection: "names",
      },
    ],
  );
});

test("tables declare folded table and column keys in their written schema or public", () => {
  const analysis = analyze('CREATE TABLE App.T (A integer); CREATE TABLE u ("B" text);');
  assert.deepEqual(
    analysis.declarations.map((declaration) => JSON.parse(declaration.key)),
    [
      ["app", "t"],
      ["app", "t", "a"],
      ["public", "u"],
      ["public", "u", "B"],
    ],
  );
});

const parentSource = [
  "CREATE SCHEMA app;",
  "CREATE TABLE app.accounts (id integer PRIMARY KEY, code text UNIQUE);",
  "CREATE TABLE accounts (id integer PRIMARY KEY);",
  'CREATE TABLE "Accounts" ("ID" integer PRIMARY KEY);',
].join("\n");
const parent = { analysis: analyze(parentSource), source: parentSource };

test("column and table constraints navigate to tables and columns in another document", () => {
  const source =
    "CREATE TABLE orders (account integer REFERENCES App.Accounts (ID), code text, " +
    "CONSTRAINT fk FOREIGN KEY (account, code) REFERENCES app.accounts (id, Code) ON DELETE CASCADE);";
  assert.deepEqual(analyze(source).diagnostics, []);
  assert.deepEqual(navigate(source, "App.Accounts", parent), ["accounts"]);
  assert.deepEqual(navigate(source, "ID)", parent), ["id"]);
  assert.deepEqual(navigate(source, "app.accounts", parent), ["accounts"]);
  assert.deepEqual(navigate(source, "id, Code", parent), ["id"]);
  assert.deepEqual(navigate(source, "Code)", parent), ["code"]);
  // The constrained columns and actions are not references.
  assert.equal(referenceAt(analyze(source), source.indexOf("account, code")), undefined);
  assert.equal(referenceAt(analyze(source), source.indexOf("CASCADE")), undefined);
});

test("unqualified targets resolve to public, never to another schema with the same table name", () => {
  const publicTable = parentSource.indexOf("CREATE TABLE accounts") + "CREATE TABLE ".length;
  const appTable = parentSource.indexOf("app.accounts") + "app.".length;
  const starts = (source: string, token: string) =>
    definitions(referenceAt(analyze(source), source.indexOf(token))!, parent.analysis).map(
      (span) => span.start,
    );
  assert.deepEqual(starts("CREATE TABLE a (x integer REFERENCES accounts (id));", "accounts"), [
    publicTable,
  ]);
  assert.deepEqual(starts("CREATE TABLE a (x integer REFERENCES public.ACCOUNTS);", "public"), [
    publicTable,
  ]);
  assert.deepEqual(starts("CREATE TABLE a (x integer REFERENCES app.accounts);", "app"), [
    appTable,
  ]);
  const column =
    "CREATE TABLE a (x integer REFERENCES accounts (id), y integer REFERENCES app.accounts (id));";
  assert.deepEqual(starts(column, "id)"), [parentSource.indexOf("id integer PRIMARY KEY);")]);
  assert.deepEqual(starts(column, "id))"), [parentSource.indexOf("id integer PRIMARY KEY, code")]);
});

test("quoted names match only the verbatim declaration, not folded ones", () => {
  const source =
    'CREATE TABLE a (x integer REFERENCES "Accounts" ("ID"), y integer REFERENCES "accounts");';
  assert.deepEqual(navigate(source, '"Accounts"', parent), ['"Accounts"']);
  assert.deepEqual(navigate(source, '"ID"', parent), ['"ID"']);
  assert.deepEqual(navigate(source, '"accounts"', parent), ["accounts"]);
  const folded = "CREATE TABLE a (x integer REFERENCES Accounts (Id));";
  assert.deepEqual(navigate(folded, "Accounts", parent), ["accounts"]);
  assert.deepEqual(navigate(folded, "Id", parent), ["id"]);
});

test("references within the same document and spans of the reference nodes", () => {
  const source =
    "CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE c (p integer REFERENCES p, q integer REFERENCES s.p (id));";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.references.map((reference) => [text(source, reference), JSON.parse(reference.key)]),
    [
      ["p", ["public", "p"]],
      ["s.p", ["s", "p"]],
      ["id", ["s", "p", "id"]],
    ],
  );
  assert.deepEqual(
    definitions(analysis.references[0]!, analysis).map((span) => text(source, span)),
    ["p"],
  );
  assert.deepEqual(definitions(analysis.references[1]!, analysis), []);
});

test("view FROM items are references; index targets and query columns are not", () => {
  const source =
    "CREATE TABLE t (a integer); CREATE INDEX i ON t (a); CREATE VIEW v AS SELECT a FROM t;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.references.map((reference) => [reference.key, text(source, reference)]),
    [['["public","t"]', "t"]],
  );
  assert.deepEqual(
    analysis.declarations.map((declaration) => JSON.parse(declaration.key)),
    [
      ["public", "t"],
      ["public", "t", "a"],
    ],
  );
});

test("a materialized view is a view entry of the outline, with its columns", () => {
  const source =
    "CREATE TABLE t (a integer); CREATE MATERIALIZED VIEW IF NOT EXISTS s.m (x) AS SELECT a FROM t WITH NO DATA;";
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const symbol = analysis.symbols[1]!;
  assert.deepEqual(
    [symbol.kind, symbol.name, symbol.detail, text(source, symbol.selection)],
    ["view", "m", "s", "m"],
  );
  assert.deepEqual(
    symbol.children.map((child) => [child.kind, child.name]),
    [["column", "x"]],
  );
});

test("the Outline lists functions with their written schema", () => {
  const source = [
    "CREATE FUNCTION add_one(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a + 1';",
    'CREATE OR REPLACE FUNCTION app."Mixed"(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS $$SELECT a$$;',
  ].join("\n");
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.detail,
      text(source, symbol.selection),
      symbol.children.length,
    ]),
    [
      ["function", "add_one", undefined, "add_one", 0],
      ["function", "Mixed", "app", '"Mixed"', 0],
    ],
  );
  assert.ok(text(source, analysis.symbols[0]!.range)!.startsWith("CREATE FUNCTION add_one"));
});

test("analyze is total on malformed input", () => {
  const inputs = [
    "",
    ";",
    ";;",
    "CREATE",
    "CREATE TABLE",
    '"',
    "/* unterminated",
    "CREATE TABLE t (a integer REFERENCES",
    "\u0000￿\ud800 random \u{1f600} bytes",
    "SELECT 1;",
  ];
  for (const source of inputs) {
    const analysis = analyze(source);
    for (const diagnostic of analysis.diagnostics) {
      assert.ok(diagnostic.start >= 0 && diagnostic.start <= diagnostic.end);
      assert.ok(diagnostic.end <= source.length, JSON.stringify(source));
    }
  }
  assert.deepEqual(analyze(""), {
    ast: [],
    declarations: [],
    diagnostics: [],
    references: [],
    symbols: [],
  });
  assert.equal(analyze("SELECT 1;").diagnostics.length, 0);
  for (let seed = 1; seed < 50; seed++) {
    let state = seed;
    const chars: string[] = [];
    for (let i = 0; i < 40; i++) {
      state = (state * 1103515245 + 12345) % 2147483648;
      chars.push(String.fromCharCode(state % 128));
    }
    assert.doesNotThrow(() => analyze(chars.join("")));
  }
});

/** The text, key and selection text of each occurrence, in document order. */
const sites = (source: string) =>
  (analyze(source).occurrences ?? []).map((site) => [
    text(source, site),
    JSON.parse(site.key) as string[],
    text(source, site.selection),
  ]);

test("table constraints report PRIMARY KEY, UNIQUE and local FOREIGN KEY columns as occurrences", () => {
  const source =
    'CREATE TABLE App.T (A integer, "B" text, PRIMARY KEY (a, "B"), UNIQUE (A), ' +
    "FOREIGN KEY (a) REFERENCES u (x));";
  assert.deepEqual(sites(source), [
    ["a", ["app", "t", "a"], undefined],
    ['"B"', ["app", "t", "B"], undefined],
    ["A", ["app", "t", "a"], undefined],
    ["a", ["app", "t", "a"], undefined],
  ]);
  // Referenced columns stay references only; the sites never become references.
  assert.deepEqual(
    analyze(source).references.map((reference) => text(source, reference)),
    ["u", "x"],
  );
  assert.deepEqual(sites("CREATE TABLE t (a integer PRIMARY KEY UNIQUE REFERENCES u);"), []);
});

test("CREATE INDEX reports its target and bare columns, not expression terms", () => {
  const source =
    'CREATE INDEX i ON App.T (A, "b" COLLATE "C" DESC, (c), lower(d)); ' +
    "CREATE INDEX j ON t (e) WHERE f > 0;";
  assert.deepEqual(sites(source), [
    ["App.T", ["app", "t"], "T"],
    ["A", ["app", "t", "a"], undefined],
    ['"b"', ["app", "t", "b"], undefined],
    ["t", ["public", "t"], "t"],
    ["e", ["public", "t", "e"], undefined],
  ]);
  assert.deepEqual(analyze(source).references, []);
});

test("table references set a selection on the last identifier, qualified or not", () => {
  const source = "CREATE TABLE o (a integer REFERENCES App.U (x), b integer REFERENCES v);";
  const { references } = analyze(source);
  assert.deepEqual(
    references.map((reference) => [text(source, reference), text(source, reference.selection)]),
    [
      ["App.U", "U"],
      ["x", undefined],
      ["v", "v"],
    ],
  );
});

test("declarations carry nameKey and scope", () => {
  const analysis = analyze(
    'CREATE TABLE App.T (A integer, "B" text); CREATE TABLE "U" (c integer);',
  );
  assert.deepEqual(
    analysis.declarations.map((declaration) => [
      declaration.nameKey,
      JSON.parse(declaration.scope!) as string[],
    ]),
    [
      ["t", ["app"]],
      ["a", ["app", "t"]],
      ["B", ["app", "t"]],
      ["U", ["public"]],
      ["c", ["public", "U"]],
    ],
  );
  // The occurrence keys equal the declaration keys.
  const source = 'CREATE TABLE "U" (c integer, PRIMARY KEY (c)); CREATE INDEX i ON "U" (c);';
  const { declarations, occurrences } = analyze(source);
  assert.deepEqual(
    occurrences!.map((site) => site.key),
    [declarations[1]!.key, declarations[0]!.key, declarations[1]!.key],
  );
});

/** The unresolved names of `source` as `[context, token text, nameKey]`. */
const unresolved = (source: string) =>
  (analyze(source).unresolvedNames ?? []).map((use) => [
    use.context,
    source.slice(use.start, use.end),
    use.nameKey,
  ]);

test("unresolvedNames reports CHECK, DEFAULT and generated expressions with their context", () => {
  assert.deepEqual(
    unresolved(
      [
        "CREATE TABLE Users (",
        "  a integer CONSTRAINT ck CHECK (a > 0 AND Users.a < 9),",
        "  b integer DEFAULT (b + 1),",
        '  c integer GENERATED ALWAYS AS ("C" + a) STORED,',
        "  CONSTRAINT tk CHECK (a < length(b))",
        ");",
      ].join("\n"),
    ),
    [
      ["check", "a", "a"],
      ["check", "Users", "users"],
      ["check", "a", "a"],
      ["default", "b", "b"],
      ["generated", '"C"', "C"],
      ["generated", "a", "a"],
      ["check", "a", "a"],
      ["check", "b", "b"],
    ],
  );
});

test("unresolvedNames reports views and index expressions, not names being declared or resolved", () => {
  assert.deepEqual(
    unresolved("CREATE VIEW V (x, Y) AS SELECT t.a, b FROM users t WHERE c = 'users';"),
    [
      ["view", "x", "x"],
      ["view", "Y", "y"],
      ["view", "t", "t"],
      ["view", "a", "a"],
      ["view", "b", "b"],
      ["view", "users", "users"],
      ["view", "t", "t"],
      ["view", "c", "c"],
    ],
  );
  assert.deepEqual(unresolved("CREATE INDEX i ON users (a, lower(b), (c), (d + 1)) WHERE e > 0;"), [
    ["index", "b", "b"],
    ["index", "c", "c"],
    ["index", "d", "d"],
    ["index", "e", "e"],
  ]);
});

test("unresolvedNames ignores string literals, function and type names, and key clauses", () => {
  const source = [
    "CREATE TABLE t (",
    "  a varchar(5) DEFAULT 'users',",
    "  b integer DEFAULT length('b'),",
    "  c integer CHECK (c::numeric > 0),",
    "  PRIMARY KEY (a), UNIQUE (b), FOREIGN KEY (c) REFERENCES u (id)",
    ");",
  ].join("\n");
  assert.deepEqual(unresolved(source), [["check", "c", "c"]]);
  assert.equal(analyze("CREATE TABLE t (a integer);").unresolvedNames, undefined);
});

test("name() keeps a plain identifier as written and folds only its key", () => {
  assert.deepEqual(languageService.name!("users"), { nameKey: "users", text: "users" });
  assert.deepEqual(languageService.name!("  Users "), { nameKey: "users", text: "Users" });
  assert.deepEqual(languageService.name!('"Users"'), { nameKey: "Users", text: '"Users"' });
});

test("name() quotes anything that is not exactly one ColId token", () => {
  const { name } = languageService;
  assert.deepEqual(name!("order"), { nameKey: "order", text: '"order"' });
  assert.deepEqual(name!("first name"), { nameKey: "first name", text: '"first name"' });
  assert.deepEqual(name!('a"b'), { nameKey: 'a"b', text: '"a""b"' });
  assert.deepEqual(name!("a -- x"), { nameKey: "a -- x", text: '"a -- x"' });
  assert.deepEqual(name!("1a"), { nameKey: "1a", text: '"1a"' });
});

test("name() limits names to 63 UTF-8 bytes and refuses empty or NUL", () => {
  const { name } = languageService;
  assert.ok(name!("a".repeat(63)));
  assert.equal(name!("a".repeat(64)), undefined);
  // 31 two-byte characters and one ASCII are 63 bytes; one more character is 65.
  assert.ok(name!("é".repeat(31) + "a"));
  assert.equal(name!("é".repeat(32) + "a"), undefined);
  assert.equal(name!('"' + "a".repeat(64) + '"'), undefined);
  assert.equal(name!(""), undefined);
  assert.equal(name!("   "), undefined);
  assert.equal(name!("a\u0000b"), undefined);
});

test("an out-of-line foreign key references its target table and columns; ALTER TABLE is not outlined", () => {
  const source =
    "CREATE TABLE orders (account integer, code text);\n" +
    "ALTER TABLE ONLY orders ADD CONSTRAINT fk FOREIGN KEY (account, code) REFERENCES app.accounts (id, Code) ON DELETE CASCADE;\n" +
    "ALTER TABLE orders ADD PRIMARY KEY (account);\n" +
    "ALTER TABLE orders ENABLE TRIGGER ALL;";
  const analysis = analyze(source);
  assert.deepEqual(
    analysis.diagnostics.map((item) => item.start),
    [source.indexOf("ENABLE TRIGGER")],
  );
  const valid = source.slice(0, source.indexOf("\nALTER TABLE orders ENABLE TRIGGER"));
  const result = analyze(valid);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.symbols.map((symbol) => symbol.name),
    ["orders"],
  );
  assert.deepEqual(navigate(valid, "app.accounts", parent), ["accounts"]);
  assert.deepEqual(navigate(valid, "id, Code", parent), ["id"]);
  assert.deepEqual(navigate(valid, "Code)", parent), ["code"]);
  assert.equal(referenceAt(result, valid.indexOf("orders ADD")), undefined);
  assert.equal(referenceAt(result, valid.indexOf("account, code")), undefined);
  assert.equal(result.declarations.length, 3);
});

test("ALTER TABLE reports its target and constraint columns as occurrences, for rename", () => {
  const source =
    'ALTER TABLE ONLY App.T ADD CONSTRAINT pk PRIMARY KEY (A, "b");\n' +
    "ALTER TABLE t ADD FOREIGN KEY (c) REFERENCES u (x);\n" +
    "ALTER TABLE ONLY t ALTER COLUMN D SET DEFAULT 0;";
  assert.deepEqual(sites(source), [
    ["App.T", ["app", "t"], "T"],
    ["A", ["app", "t", "a"], undefined],
    ['"b"', ["app", "t", "b"], undefined],
    ["t", ["public", "t"], "t"],
    ["c", ["public", "t", "c"], undefined],
    ["t", ["public", "t"], "t"],
    ["D", ["public", "t", "d"], undefined],
  ]);
  // The referenced table and columns stay references.
  assert.deepEqual(
    analyze(source).references.map((reference) => text(source, reference)),
    ["u", "x"],
  );
});

test("ALTER TABLE reports CHECK and SET DEFAULT expressions as unresolved names", () => {
  assert.deepEqual(
    unresolved(
      "ALTER TABLE t ADD CONSTRAINT ck CHECK (a > b);\n" +
        "ALTER TABLE t ALTER COLUMN c SET DEFAULT (d + 1);",
    ),
    [
      ["check", "a", "a"],
      ["check", "b", "b"],
      ["default", "d", "d"],
    ],
  );
});

test("ALTER SEQUENCE … OWNED BY references the owner table and column and is not outlined", () => {
  const source =
    "CREATE TABLE app.t (Id integer);\nCREATE SEQUENCE app.s;\nALTER SEQUENCE app.s OWNED BY app.t.Id;";
  const result = analyze(source);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.symbols.map((symbol) => symbol.name),
    ["t"],
  );
  const self = { analysis: result, source };
  assert.deepEqual(navigate(source, "app.t.Id", self), ["t"]);
  assert.deepEqual(navigate(source, "Id;", self), ["Id"]);
  assert.deepEqual(
    result.references.map((reference) => text(source, reference)),
    ["app.t", "Id"],
  );
  const bare = "CREATE TABLE t (id integer);\nALTER SEQUENCE s OWNED BY t.id;";
  assert.deepEqual(
    analyze(bare).references.map((reference) => reference.key),
    [JSON.stringify(["public", "t"]), JSON.stringify(["public", "t", "id"])],
  );
});

const externalSource = [
  'DECLARE EXTERNAL TABLE Auth.Users (ID uuid NOT NULL PRIMARY KEY, "Email" text, UNIQUE ("Email", id));',
  "DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;",
  "DECLARE EXTERNAL FUNCTION audit() RETURNS trigger;",
].join("\n");
const externalDocument = { analysis: analyze(externalSource), source: externalSource };

test("external declarations declare table, column and function keys", () => {
  const { analysis } = externalDocument;
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.declarations.map((declaration) => [
      JSON.parse(declaration.key),
      declaration.nameKey,
      text(externalSource, declaration.selection),
    ]),
    [
      [["auth", "users"], "users", "Users"],
      [["auth", "users", "id"], "id", "ID"],
      [["auth", "users", "Email"], "Email", '"Email"'],
      [["pg_proc", "auth", "uid"], undefined, "uid"],
      [["pg_proc", "public", "audit"], undefined, "audit"],
    ],
  );
  assert.deepEqual(analysis.references, []);
  assert.equal(analysis.unresolvedNames, undefined);
  assert.deepEqual(sites(externalSource), [
    ['"Email"', ["auth", "users", "Email"], undefined],
    ["id", ["auth", "users", "id"], undefined],
  ]);
});

test("the Outline lists external tables, with their columns, and external functions", () => {
  assert.deepEqual(
    externalDocument.analysis.symbols.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.detail,
      symbol.children.map((child) => child.name),
    ]),
    [
      ["table", "users", "external table in auth", ["id", "Email"]],
      ["function", "uid", "external function in auth", []],
      ["function", "audit", "external function", []],
    ],
  );
});

test("foreign keys, view FROM items, ALTER TABLE and calls reach external declarations", () => {
  const source = [
    "CREATE TABLE profiles (id uuid REFERENCES auth.users (ID), owner uuid DEFAULT auth.uid());",
    "ALTER TABLE profiles ADD FOREIGN KEY (owner) REFERENCES AUTH.users;",
    "CREATE VIEW v AS SELECT u.id FROM auth.USERS AS u WHERE u.id = auth.UID();",
  ].join("\n");
  assert.deepEqual(navigate(source, "auth.users (", externalDocument), ["Users"]);
  assert.deepEqual(navigate(source, "ID)", externalDocument), ["ID"]);
  assert.deepEqual(navigate(source, "AUTH.users", externalDocument), ["Users"]);
  assert.deepEqual(navigate(source, "auth.USERS", externalDocument), ["Users"]);
  // Calls resolve within a document, as for CREATE FUNCTION.
  const whole = `${externalSource}\n${source}`;
  const analysis = analyze(whole);
  const self = { analysis, source: whole };
  assert.deepEqual(navigate(whole, "auth.uid());", self), ["uid"]);
  assert.deepEqual(navigate(whole, "auth.UID()", self), ["uid"]);
  // Rename edits the references by name token; the use in a view makes hosts refuse it.
  assert.deepEqual(
    analysis.references
      .filter((reference) => reference.key === JSON.stringify(["auth", "users"]))
      .map((reference) => text(whole, reference.selection)),
    ["users", "users", "USERS"],
  );
  assert.ok(analysis.unresolvedNames?.some((use) => use.nameKey === "users"));
});

test("view FROM items in subqueries and joins are references; names a WITH shadows are not", () => {
  const source = [
    "CREATE VIEW v AS WITH c AS (SELECT 1) SELECT (SELECT 1 FROM s.d) FROM c JOIN e ON true;",
    "CREATE MATERIALIZED VIEW m AS WITH f AS (SELECT 1 FROM s.f) SELECT 1 FROM f;",
  ].join("\n");
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.references.map((reference) => text(source, reference)),
    ["s.d", "e", "s.f"],
  );
});

const project = [
  'DECLARE EXTERNAL TABLE Auth."Users" (id uuid, "Email" text);',
  "DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;",
  "CREATE TABLE app.orders (id int, total int);",
  'CREATE TABLE "order" ("first name" text, "Id" int);',
  "CREATE TABLE users (id int);",
  "",
].join("\n");

/** The completion at `▮` after the project, with keys decoded and the replaced prefix as text. */
const completeAt = (marked: string) => {
  const sql = project + marked;
  const offset = sql.indexOf("▮");
  assert.ok(offset >= 0, marked);
  const source = sql.slice(0, offset) + sql.slice(offset + 1);
  const completion = languageService.complete!(source, offset);
  if (completion === undefined) {
    return undefined;
  }
  assert.equal(completion.span.end, offset, marked);
  return {
    candidates: completionCandidates(completion, [
      { declarations: completion.declarations ?? [] },
      analyze(project),
    ]).map((candidate) => candidate.text),
    expected: completion.expected,
    prefix: source.slice(completion.span.start, completion.span.end),
    qualify: completion.qualify,
    scope: JSON.parse(completion.scope) as string[],
  };
};

const projectTables = ['auth."Users"', "app.orders", '"order"', "users"];

/** An unqualified table site: `public` tables insert `text`, others `qualifiedText`. */
const assertTableSite = (sql: string, prefix = "", own: string[] = []) => {
  assert.deepEqual(
    completeAt(sql),
    {
      candidates: [...own, ...projectTables],
      expected: "table",
      prefix,
      qualify: true,
      scope: ["public"],
    },
    sql,
  );
};

const assertSites = (cases: [string, "column" | "table", string[], string, string[]][]) => {
  for (const [sql, expected, scope, prefix, candidates] of cases) {
    assert.deepEqual(completeAt(sql), { candidates, expected, prefix, qualify: undefined, scope });
  }
};

test("declares kind, text and the qualifiedText of tables", () => {
  const analysis = analyze(
    `${project}CREATE TABLE "My S"."a""b" (Plain int, "select" int, "Up" int, é int);`,
  );
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.declarations.map(({ kind, qualifiedText, text }) => [kind, text, qualifiedText]),
    [
      ["table", '"Users"', 'auth."Users"'],
      ["column", "id", undefined],
      ["column", '"Email"', undefined],
      ["function", "uid", undefined],
      ["table", "orders", "app.orders"],
      ["column", "id", undefined],
      ["column", "total", undefined],
      ["table", '"order"', 'public."order"'],
      ["column", '"first name"', undefined],
      ["column", '"Id"', undefined],
      ["table", "users", "public.users"],
      ["column", "id", undefined],
      ["table", '"a""b"', '"My S"."a""b"'],
      ["column", "plain", undefined],
      ["column", '"select"', undefined],
      ["column", '"Up"', undefined],
      ["column", "é", undefined],
    ],
  );
});

test("completes table sites, qualifying tables outside public", () => {
  assertTableSite("CREATE TABLE c (x int REFERENCES ▮", "", ["c"]);
  assertTableSite("CREATE TABLE c (x int, FOREIGN KEY (x) REFERENCES ▮", "", ["c"]);
  assertTableSite("ALTER TABLE users ADD FOREIGN KEY (id) REFERENCES ▮");
  assertTableSite("ALTER TABLE users ADD CONSTRAINT f FOREIGN KEY (id) REFERENCES us▮", "us");
  assertTableSite("CREATE INDEX i ON ▮");
  assertTableSite("CREATE UNIQUE INDEX IF NOT EXISTS i ON us▮", "us");
  assertTableSite("ALTER TABLE ▮");
  assertTableSite("ALTER TABLE ONLY ▮");
  assertTableSite("ALTER TABLE IF EXISTS ▮");
  assertTableSite("ALTER TABLE IF EXISTS ONLY ▮");
  assertTableSite("ALTER TABLE users DROP COLUMN id, ADD FOREIGN KEY (id) REFERENCES ▮");
  assertTableSite('ALTER TABLE "Us▮', '"Us');
  assertTableSite('CREATE INDEX i ON "▮', '"');
});

test("completes the tables of a written schema without qualifying them", () => {
  assertSites([
    ["CREATE TABLE c (x int REFERENCES app.▮", "table", ["app"], "", ["orders"]],
    [
      "CREATE TABLE c (x int REFERENCES public.▮",
      "table",
      ["public"],
      "",
      ["c", '"order"', "users"],
    ],
    [
      "ALTER TABLE users ADD FOREIGN KEY (id) REFERENCES Auth.▮",
      "table",
      ["auth"],
      "",
      ['"Users"'],
    ],
    ["CREATE INDEX i ON app.or▮", "table", ["app"], "or", ["orders"]],
    ['CREATE INDEX i ON auth."U▮', "table", ["auth"], '"U', ['"Users"']],
    ["ALTER TABLE app.▮", "table", ["app"], "", ["orders"]],
    ["ALTER TABLE ONLY auth.▮", "table", ["auth"], "", ['"Users"']],
  ]);
});

test("completes referenced columns and the columns of key constraints", () => {
  const users = ["id", '"Email"'];
  const auth = ["auth", "Users"];
  const order = ['"first name"', '"Id"'];
  assertSites([
    ['CREATE TABLE c (x int REFERENCES auth."Users" (▮', "column", auth, "", users],
    [
      'CREATE TABLE c (x int, FOREIGN KEY (x) REFERENCES "order" (▮',
      "column",
      ["public", "order"],
      "",
      order,
    ],
    [
      "CREATE TABLE c (x int, y int, FOREIGN KEY (x, y) REFERENCES app.orders (id, to▮",
      "column",
      ["app", "orders"],
      "to",
      ["id", "total"],
    ],
    [
      'ALTER TABLE users ADD FOREIGN KEY (id) REFERENCES auth."Users" (▮',
      "column",
      auth,
      "",
      users,
    ],
    ["CREATE TABLE c (x int, y int, PRIMARY KEY (▮", "column", ["public", "c"], "", ["x", "y"]],
    ["CREATE TABLE s.c (x int, y int, UNIQUE (x, ▮", "column", ["s", "c"], "", ["x", "y"]],
    ["CREATE TABLE c (x int, CONSTRAINT f FOREIGN KEY (▮", "column", ["public", "c"], "", ["x"]],
    ["DECLARE EXTERNAL TABLE e.t (a int, PRIMARY KEY (▮", "column", ["e", "t"], "", ["a"]],
    [
      "DECLARE EXTERNAL TABLE t (a int, b int, UNIQUE (a, ▮",
      "column",
      ["public", "t"],
      "",
      ["a", "b"],
    ],
    ['ALTER TABLE auth."Users" ADD PRIMARY KEY (▮', "column", auth, "", users],
    [
      "ALTER TABLE app.orders ADD CONSTRAINT u UNIQUE (id, ▮",
      "column",
      ["app", "orders"],
      "",
      ["id", "total"],
    ],
    ['ALTER TABLE "order" ADD FOREIGN KEY (▮', "column", ["public", "order"], "", order],
    [
      'ALTER TABLE ONLY "order" ADD CONSTRAINT f FOREIGN KEY ("Id", "▮',
      "column",
      ["public", "order"],
      '"',
      order,
    ],
    ["CREATE INDEX i ON app.orders (▮", "column", ["app", "orders"], "", ["id", "total"]],
    ['CREATE INDEX i ON auth."Users" USING btree (id, Em▮', "column", auth, "Em", users],
    ['ALTER TABLE "order" ALTER ▮', "column", ["public", "order"], "", order],
    [
      "ALTER TABLE ONLY app.orders ALTER COLUMN to▮",
      "column",
      ["app", "orders"],
      "to",
      ["id", "total"],
    ],
    ['ALTER TABLE "order" ALTER COLUMN "fi▮', "column", ["public", "order"], '"fi', order],
  ]);
});

test("completion reads only the statement before the cursor", () => {
  // Unfinished or broken text elsewhere does not matter.
  assertTableSite("CREATE TABLE (;\nCREATE TABLE c (x int REFERENCES ▮ ) garbage (", "", ["c"]);
  // The nearest `;` is inside a string: the previous boundary is used.
  assertTableSite("CREATE TABLE c (x text DEFAULT 'a;b', y int REFERENCES ▮", "", ["c"]);
  assertSites([
    [
      "ALTER TABLE app.orders ADD CHECK (id > 0);\nALTER TABLE app.orders ALTER ▮",
      "column",
      ["app", "orders"],
      "",
      ["id", "total"],
    ],
  ]);
  // Four boundaries and 64 KiB bound the scan.
  assert.equal(completeAt("CREATE TABLE c (x text DEFAULT ';;;;', y int REFERENCES ▮"), undefined);
  assert.equal(completeAt(`CREATE TABLE c (${" ".repeat(65536)}x int REFERENCES ▮`), undefined);
  // The returned declarations carry offsets in the whole document.
  const source = "CREATE TABLE a (b int);\nCREATE TABLE c (x int, UNIQUE (";
  const completion = languageService.complete!(source, source.length)!;
  assert.deepEqual(
    completion.declarations?.map(({ selection }) => text(source, selection)),
    ["c", "x"],
  );
});

test("a keyword column that only a definition refuses bare still completes at key sites", () => {
  const source = 'CREATE TABLE t ("enforced" int, PRIMARY KEY (';
  const completion = languageService.complete!(source, source.length)!;
  const [candidate] = completionCandidates(completion, [
    { declarations: completion.declarations! },
  ]);
  assert.deepEqual(analyze(`${source}${candidate!.text}));`).diagnostics, []);
});

test("offers no completion outside the listed sites", () => {
  for (const sql of [
    "▮",
    "CREATE ▮",
    "CREATE TABLE ▮",
    "CREATE TABLE c (▮",
    "CREATE TABLE c (x ▮",
    "CREATE TABLE c (x int, ▮",
    "CREATE TABLE c (x int REFERENCES▮",
    "CREATE TABLE c (x int REFERENCES users (id, ▮",
    "CREATE TABLE c (x text COLLATE ▮",
    "CREATE TABLE c (x int CHECK (▮",
    "CREATE TABLE c (x int DEFAULT ▮",
    "CREATE TABLE c (x int, y int GENERATED ALWAYS AS (▮",
    "CREATE TABLE c (x int DEFAULT auth.▮",
    "CREATE INDEX i ON users (id COLLATE ▮",
    "CREATE INDEX i ON users (lower(▮",
    "CREATE INDEX i ON users ((▮",
    "CREATE INDEX i ON users (id) WHERE ▮",
    "ALTER TABLE users ADD CHECK (▮",
    "ALTER TABLE users DROP COLUMN id, ▮",
    "ALTER TABLE users ALTER id SET DEFAULT ▮",
    "ALTER SEQUENCE s OWNED BY ▮",
    "ALTER SEQUENCE s OWNED BY users.▮",
    "ALTER SEQUENCE s OWNED BY app.orders.▮",
    "CREATE VIEW v AS SELECT ▮",
    "CREATE VIEW v AS SELECT 1 FROM ▮",
    "CREATE VIEW v AS SELECT 1 FROM app.▮",
    "CREATE MATERIALIZED VIEW v AS SELECT 1 FROM users JOIN ▮",
    "SELECT ▮",
    'CREATE TABLE c (x int REFERENCES "my ta▮',
    'CREATE TABLE c (x int REFERENCES "users"▮',
  ]) {
    assert.equal(completeAt(sql), undefined, sql);
  }
  assert.equal(languageService.complete!("", 1), undefined);
});

test("several ALTER TABLE actions: each reports its own names and declares its column", () => {
  const source =
    "CREATE TABLE t (a int, b int, d int);\n" +
    "ALTER TABLE IF EXISTS ONLY t DROP COLUMN b, ADD COLUMN c int, ADD CONSTRAINT u UNIQUE (a), ALTER D SET DEFAULT 1;";
  assert.deepEqual(
    (analyze(source).occurrences ?? []).map((site) => text(source, site)),
    ["t", "b", "a", "D"],
  );
  const { declarations, symbols } = analyze(source);
  assert.deepEqual(
    declarations.flatMap(({ subject }) =>
      subject && "column" in subject ? [subject.column.key] : [],
    ),
    ["a", "d", "c"],
  );
  // The table is outlined once; the actions outline nothing.
  assert.equal(symbols.length, 1);
});
