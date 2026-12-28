// The known modules against node:sqlite 3.54.1: shadow tables (ADR 0077 Decision 6.3), arguments
// and columns (Decision 7).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError, StatementFlow } from "@uncutsql/core";

import {
  dialect,
  fromDatabaseSchema,
  languageService,
  sqliteModel,
  toDatabaseSchema,
} from "../src/index.ts";
import { createdShadowTables } from "../src/virtual-modules.ts";

const byName = <Item extends { readonly name: string }>(items: readonly Item[]) =>
  items.toSorted((left, right) => left.name.localeCompare(right.name));

/** What `pragma_table_list` and `pragma_table_xinfo` tell of the shadow tables of `t`. */
const nativeShadows = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    const listed = database
      .prepare(
        "SELECT name, wr FROM pragma_table_list WHERE type = 'shadow' AND name LIKE 't@_%' ESCAPE '@'",
      )
      .all();
    return byName(
      listed.map((row) => ({
        columns: database
          .prepare("SELECT name FROM pragma_table_xinfo(?)")
          .all(String(row["name"]))
          .map((column) => String(column["name"]).toLowerCase()),
        name: String(row["name"]).toLowerCase(),
        rowid: row["wr"] === 0,
      })),
    );
  } finally {
    database.close();
  }
};

const listedShadows = (sql: string) => {
  const schema = Effect.runSync(toDatabaseSchema(Effect.runSync(dialect.parse(sql))));
  const table = schema.virtualTables!.find((item) => item.identity.name === "t")!;
  return byName(
    createdShadowTables(table).map(({ columns, name, rowid }) => ({ columns, name, rowid })),
  );
};

const modules = [
  "fts5(a)",
  'fts5(a, "B c" UNINDEXED, [d])',
  "fts5(a, content='src')",
  "fts5(a, content='')",
  'fts5(a, content="")',
  "fts5(a, CONTENT = src)",
  "fts5(a, cont='src')",
  "fts5(a, columnsize=0)",
  "fts5(a, c=0)",
  "fts5(a, colum=0, content='')",
  "fts5(a, b UNINDEXED, content='', contentless_unindexed=1)",
  "fts5(a, content='', contentless_unindexed=1)",
  "fts5(a, b UNINDEXED, content='')",
  "fts5(a, b UNINDEXED, content='', contentless_unindexed=1, columnsize=0)",
  "fts5(a, content='', contentless_delete=1)",
  "fts5(a, b UNINDEXED, c, locale=1)",
  "fts5(a, b UNINDEXED, content=src, content_rowid=a, locale=1, contentless_unindexed=0)",
  "fts5(a, content='', contentless_delete=1, contentless_unindexed=1, tokendata=1)",
  "fts5(a, tokenize = 'porter ascii', prefix='2 3', detail=none)",
  "fts3",
  "fts3(a integer, content=x, 'b c')",
  "fts3(tokenize porter)",
  "fts4",
  'fts4("My Col" text, b, compress=zip, uncompress=unzip)',
  "fts4(a, content='src')",
  "fts4(a, content='')",
  "fts4(content=src)",
  "fts4(a, matchinfo=fts3)",
  "fts4(a, matchinfo='FTS3', content=\"\")",
  "fts4(a, languageid=lid)",
  "fts4(a, order=desc, prefix=2, notindexed=a, tokenize=porter)",
  "rtree(id, x, y)",
  "rtree(id, x, y, +one text, +two)",
  "rtree_i32(id, x, y)",
  "geopoly()",
  "geopoly(a, b)",
  "fts4aux(f)",
  "fts5vocab(f, row)",
  "fts3tokenize(porter)",
  "dbstat",
];

test("the listed shadow tables are those that SQLite creates, with their columns", () => {
  for (const module of modules) {
    const sql = `CREATE TABLE src (a); CREATE VIRTUAL TABLE f USING fts5(a);
      CREATE VIRTUAL TABLE t USING ${module};`;
    assert.deepEqual(listedShadows(sql), nativeShadows(sql), module);
  }
});

// The columns and arguments of the known modules (ADR 0077 Decisions 6.2 and 7).

const setup =
  "CREATE VIRTUAL TABLE f USING fts5(a); CREATE VIRTUAL TABLE g USING fts4(a); CREATE TABLE p (a); ";

const toModel = (sql: string) =>
  Effect.runSync(Effect.result(toDatabaseSchema(Effect.runSync(dialect.parse(sql)))));

const modelled = (sql: string) => {
  const result = toModel(sql);
  assert.ok(Result.isSuccess(result), sql);
  return result.success.virtualTables!.find((item) => item.identity.name === "t")!;
};

const refusal = (sql: string) => {
  const result = toModel(sql);
  if (Result.isSuccess(result)) {
    return undefined;
  }
  return (result.failure as SchemaDiffError).diagnostics[0]!;
};

/** The name and hidden flag of each column of `t` in SQLite. */
const nativeColumns = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    return database
      .prepare("SELECT name, hidden FROM pragma_table_xinfo('t')")
      .all()
      .map((row) => [String(row["name"]), row["hidden"] !== 0]);
  } finally {
    database.close();
  }
};

const nativeMessage = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  } finally {
    database.close();
  }
};

const written = (sql: string) => {
  const schema = Effect.runSync(toDatabaseSchema(Effect.runSync(dialect.parse(sql))));
  const statement = Effect.runSync(fromDatabaseSchema(schema)).find(
    (item) => item._tag === "CreateVirtualTable" && item.name === "t",
  )!;
  return Effect.runSync(dialect.format([statement]));
};

/** Argument sets, each with another spelling of the same definition. */
const accepted: readonly (readonly [string, string?])[] = [
  ["rtree(id, x, y)", 'RTREE("id", [x] real, `y` junk)'],
  ["rtree(id, a, b, c, d, +one text, +[t w o])", "rtree(id,a,b,c,d,,+one int,+'t w o')"],
  ["rtree(id, a,b,c,d,e,f,g,h,i,j, +k)"],
  ['rtree_i32(id, "my x", y, +v)'],
  ["geopoly"],
  ["geopoly()"],
  [
    'geopoly(a, "b c" text not null, c hidden, d int HIDDEN collate nocase)',
    'geopoly([a] default 1, `b c` TEXT unique, c "hidden", d hidden INT COLLATE NOCASE, )',
  ],
  ["geopoly(a b c d, rowid)"],
  ["dbstat", "dbstat(main)"],
  ["dbstat(temp)", "dbstat([TEMP] ignored)"],
  ["dbstat(main, 1 2, x)", "dbstat('MAIN', 1 2, x)"],
  ["fts5vocab(f, row)", "fts5vocab('F', \"ROW\")"],
  ["fts5vocab(f, col)"],
  ["fts5vocab(f, instance)", "fts5vocab(f, 'instance' junk)"],
  ["fts5vocab(nothing, row)"],
  ["fts4aux(g)", "fts4aux([G])"],
  ["fts3tokenize", "fts3tokenize(simple)"],
  ["fts3tokenize(porter)", "fts3tokenize('porter')"],
  ["fts3tokenize(unicode61, remove_diacritics=1, 'tokenchars=-')"],
  ["fts3tokenize(simple, a, b)"],
  ["fts3", "fts3(content)"],
  ["fts3(tokenize porter)", "fts3(tokenize=porter)"],
  ["fts3(title TEXT, body)", "fts3(title VARCHAR(10), body DECIMAL(5, 2))"],
  ["fts3(a, content=x, b c)"],
  ["fts4", "fts4(content)"],
  ["fts4(\"My Col\" text, [b], 'c', a$, @d, e.f)"],
  ["fts4(a, languageid=lid)"],
  ["fts4(content=p)"],
  ["fts4(content=f)", "fts4(content='F')"],
  ["fts4(content=p, languageid=A)"],
];

const temporary = [
  ["fts5vocab(f, row)", "fts5vocab(temp, f, row)"],
  ["fts5vocab(main, f, col)"],
  ["fts4aux(main, g)"],
  ["fts4aux(g)", "fts4aux(temp, g)"],
];

test("the derived columns of a known module are SQLite's, and the canonical text keeps them", () => {
  const cases = [
    ...accepted.map((item) => ["", ...item] as const),
    ...temporary.map((item) => ["temp.", ...item] as const),
  ];
  for (const [schema, module, variant] of cases) {
    const sql = `${setup}CREATE VIRTUAL TABLE ${schema}t USING ${module};`;
    const table = modelled(sql);
    const columns = table.columns!.map(({ hidden, name }) => [name, hidden === true]);
    assert.deepEqual(columns, nativeColumns(sql), module);
    const canonical = `${setup}${written(sql)};`;
    assert.deepEqual(modelled(canonical), table, canonical);
    assert.deepEqual(nativeColumns(canonical), columns, canonical);
    if (variant) {
      const other = `${setup}CREATE VIRTUAL TABLE ${schema}t USING ${variant};`;
      assert.deepEqual(modelled(other).definition, table.definition, variant);
      assert.deepEqual(nativeColumns(other), columns, variant);
    }
  }
});

const refused = [
  "rtree",
  "rtree(id, x)",
  "rtree(id, x, y, z)",
  "rtree(id, a,b,c,d,e,f,g,h,i,j,k)",
  "rtree(id, x, +y)",
  "rtree(id, +z, x, y)",
  "rtree(id, x, y, +z, w)",
  "rtree(id, x, ID)",
  "rtree_i32(id, x, y, +x)",
  "rtree(id, order, y)",
  "rtree(1, 2, 3)",
  "rtree(id, x, y, + a)",
  "rtree(id, x, y, +, +b)",
  "geopoly(a, A)",
  "geopoly(_SHAPE int)",
  "geopoly(order)",
  "geopoly(a + 1)",
  "geopoly(a as (1))",
  "geopoly(a primary key, b primary key)",
  "geopoly(a collate zork)",
  "dbstat(nope)",
  "dbstat(main x)",
  "dbstat( 'no pe' )",
  "fts5vocab",
  "fts5vocab(f)",
  "fts5vocab(f, )",
  "fts5vocab(main, f, row)",
  "fts5vocab(f, bogus)",
  "fts5vocab(f, 'Bo''gus')",
  "fts4aux",
  "fts4aux(main, f)",
  "fts3tokenize(nope)",
  "fts3tokenize(Porter)",
  "fts3tokenize('no pe')",
  "fts3tokenize(unicode61, foo)",
  "fts3tokenize(simple, a, 'é')",
  "fts3(a, A)",
  "fts3(t)",
  "fts3(docid)",
  "fts3(tokenize=nope)",
  "fts3(tokenize nope)",
  "fts3(tokenize=Porter)",
  "fts3(tokenize=)",
  "fts3(tokenize=unicode61 remove_diacritics=2)",
  "fts3(tokenize=simple a 'é')",
  "fts3(notindexed=a, notindexed=a)",
  "fts4(a, __langid)",
  "fts4(a, bogus=1)",
  "fts4(a, BOGUS = 1)",
  "fts4(a, content =x)",
  "fts4(a, tokenizer=porter)",
  "fts4(a, tokenize=nope)",
  "fts4(a, tokenize=porter, tokenize=porter)",
  "fts4(a, tokenize=unicode61 'foo')",
  "fts4(a, matchinfo=fts5)",
  "fts4(a, matchinfo= fts3)",
  "fts4(a, order=up)",
  "fts4(a, order=)",
  "fts4(a, compress=zip)",
  "fts4(a, uncompress=unzip)",
  "fts4(a, prefix=x)",
  "fts4(a, prefix='2,')",
  "fts4(a, prefix= 2)",
  "fts4(a, notindexed=zz)",
  "fts4(a, notindexed=docid)",
  "fts4(content=p, notindexed=zz)",
  "fts4(a, languageid=A)",
  "fts4(a, languageid=docid)",
  "fts4(content='')",
  "fts4(content=Nope)",
  "fts4(content=T)",
  "fts4(content=nope, prefix=x)",
  "fts4(a, notindexed=zz, prefix=x)",
  "fts4(a, notindexed=zz, compress=z)",
];

test("the arguments that a known module refuses are refused with its message", () => {
  for (const module of refused) {
    const sql = `${setup}CREATE VIRTUAL TABLE t USING ${module};`;
    const message = nativeMessage(sql);
    assert.ok(message, module);
    const found = refusal(sql)!;
    assert.ok(found, module);
    assert.equal(found.code, "IncompatibleChange", module);
    assert.equal(found.message, `CREATE VIRTUAL TABLE t: ${message}`, module);
  }
});

test("a table constraint in the arguments of geopoly is not supported yet", () => {
  const sql = "CREATE VIRTUAL TABLE t USING geopoly(a, unique(a));";
  assert.equal(nativeMessage(sql), undefined);
  assert.equal(refusal(sql)!.code, "NotModelledYet");
});

const readOnly = ["dbstat", "fts5vocab(f, row)", "fts4aux(g)", "fts3tokenize"];

test("a read-only module refuses writes, but not the trigger that would write", () => {
  for (const module of readOnly) {
    const table = `${setup}CREATE VIRTUAL TABLE t USING ${module}; `;
    for (const write of [
      "INSERT INTO t DEFAULT VALUES;",
      "UPDATE T SET rowid = 1;",
      "DELETE FROM t;",
    ]) {
      const message = nativeMessage(table + write);
      assert.equal(message, "table t may not be modified");
      assert.ok(refusal(table + write)!.message.endsWith(`: ${message}`), write);
    }
    const trigger = `${table}CREATE TRIGGER r AFTER INSERT ON p BEGIN DELETE FROM t; END;`;
    assert.equal(nativeMessage(trigger), undefined);
    assert.equal(refusal(trigger), undefined);
  }
});

test("a read sees the visible columns with `*`, and a hidden one or rowid by name", () => {
  for (const [module, visible, hidden] of [
    ["dbstat", 10, "schema"],
    ["fts4aux(g)", 4, "languageid"],
    ["geopoly(a, h hidden)", 2, "h"],
  ] as const) {
    const table = `${setup}CREATE VIRTUAL TABLE t USING ${module}; `;
    const columns = Array.from({ length: visible }, (_, index) => `c${index}`).join(", ");
    for (const statement of [
      `CREATE TABLE c (${columns}); INSERT INTO c SELECT * FROM t;`,
      `SELECT ${hidden}, rowid FROM t;`,
      `SELECT t.${hidden} FROM t;`,
    ]) {
      assert.equal(nativeMessage(table + statement), undefined, statement);
      assert.equal(refusal(table + statement), undefined, statement);
    }
    const unknown = refusal(`${table}SELECT nope FROM t;`)!;
    assert.equal(unknown.code, "UndeclaredColumn");
    const view = `${table}CREATE VIEW v (${columns}) AS SELECT * FROM t; SELECT c0 FROM v;`;
    assert.equal(refusal(view), undefined);
  }
  const rtree = "CREATE VIRTUAL TABLE t USING rtree(id, x, y); ";
  assert.equal(refusal(`${rtree}INSERT INTO t VALUES (1, 2, 3);`), undefined);
  assert.equal(refusal(`${rtree}INSERT INTO t (rowid, x, y) VALUES (1, 2, 3);`), undefined);
  assert.equal(refusal(`${rtree}UPDATE t SET nope = 1;`)!.code, "UndeclaredColumn");
});

test("a read and a write of a known module have the rows of a table", () => {
  const sql = `CREATE VIRTUAL TABLE t USING rtree(id, x, y); CREATE TABLE p (a);
    SELECT * FROM t; INSERT INTO p SELECT x FROM t; DELETE FROM t WHERE x = 1;`;
  const flows = Effect.runSync(
    sqliteModel().toDataFlow(Effect.runSync(dialect.parse(sql))),
  ) as readonly Extract<StatementFlow, { _tag: "DataFlow" }>[];
  assert.deepEqual(
    flows.slice(-3).map((flow) => flow.rows.shape._tag),
    ["Total", "Total", "Filtered"],
  );
});

test("the outline and completion list the visible columns of a known module", () => {
  const source = "CREATE VIRTUAL TABLE t USING fts4aux(g);";
  const { declarations, symbols } = languageService.analyze(source);
  assert.deepEqual(
    symbols[0]!.children.map(({ name, selection }) => [name, selection]),
    ["term", "col", "documents", "occurrences"].map((name) => [name, symbols[0]!.selection]),
  );
  // Completion offers the column declarations of the table's scope; only the table is renamable.
  assert.deepEqual(
    declarations.filter((item) => item.kind === "column").map((item) => item.text),
    ["term", "col", "documents", "occurrences"],
  );
  assert.deepEqual(
    declarations.filter((item) => item.nameKey !== undefined).map((item) => item.text),
    ["t"],
  );
  const query = "CREATE VIRTUAL TABLE t USING rtree(id, x, y); CREATE TABLE c (a REFERENCES t (";
  assert.equal(languageService.complete!(query, query.length)!.expected, "column");
});

// FTS5 options.

/** FTS5 argument lists, each with other spellings of the same definition. */
const fts5Accepted: readonly (readonly string[])[] = [
  ["a", "[a]", "a, "],
  ['a, "B c" UNINDEXED, ', "a, 'B c' unindexed", "a, `B c` 'UnIndexed'"],
  ['rank2, "x y", "1", \'\''],
  ["a, tokenize=porter", "a, TOK = 'PORTER Unicode61'", 'a, t="porter"'],
  ["a, tokenize='porter ascii tokenchars ''-_'''", "a, tokenize=\"Porter ASCII TOKENCHARS '-_'\""],
  ["a, tokenize='unicode61 remove_diacritics 2 categories ''L* N* Co'''"],
  ["a, tokenize='unicode61 separators X tokenchars '''''''''"],
  ["a, tokenize='trigram case_sensitive 1 case_sensitive 0 remove_diacritics 1'"],
  ["a, tokenize='porter trigram case_sensitive 1'"],
  ["a", "a, tokenize=''", "a, tokenize=unicode61"],
  ["a, prefix='2 3'", "a, prefix=2, PRE='3'", "a, p=' 2 , 3 '"],
  ["a", "a, prefix=''"],
  ["a, prefix=999, prefix='1 1'"],
  ["a, content=src", "a, CONTENT = 'SRC'", "a, c=[src]"],
  ["a, content=''", 'a, content=""', "a, content="],
  ["a, content=src, content_rowid=a", "a, content_rowid='A', content=src"],
  ["a", "a, content_rowid=ROWID", "a, content_r='rowid'"],
  ["a, content_rowid=''"],
  ["a", "a, columnsize=1", "a, columnsize=0, colum=1"],
  ["a, columnsize=0", "a, col='0'"],
  ["a", "a, detail=full", "a, d=F", "a, detail=none, detail=FULL"],
  ["a, detail=none", "a, detail='N'"],
  ["a, detail=columns", "a, detail=col"],
  ["a, content='', contentless_delete=1", "a, contentless=1, content=''"],
  ["a", "a, contentless_delete=0", "a, contentless_delete=1, contentless_delete=0"],
  ["a, b UNINDEXED, content='', contentless_unindexed=1"],
  ["a", "a, contentless_unindexed=0"],
  ["a, locale=1", "a, l=1"],
  ["a", "a, locale=0"],
  ["a, tokendata=1", "a, tokenda=1"],
  ["a", "a, tokendata=0"],
];

const nativeConfig = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    return database.prepare("SELECT k, v FROM t_config ORDER BY k").all();
  } finally {
    database.close();
  }
};

test("equivalent spellings of FTS5 arguments give the same definition and the same table", () => {
  for (const [module, ...variants] of fts5Accepted) {
    const sql = `CREATE TABLE src (a); CREATE VIRTUAL TABLE t USING fts5(${module});`;
    const table = modelled(sql);
    const columns = table.columns!.map(({ hidden, name }) => [name, hidden === true]);
    const shadows = nativeShadows(sql);
    assert.deepEqual(columns, nativeColumns(sql), module);
    assert.deepEqual(listedShadows(sql), shadows, module);
    const canonical = `CREATE TABLE src (a); ${written(sql)};`;
    for (const other of [
      canonical,
      ...variants.map(
        (variant) => `CREATE TABLE src (a); CREATE VIRTUAL TABLE t USING fts5(${variant});`,
      ),
    ]) {
      assert.deepEqual(modelled(other).definition, table.definition, other);
      assert.deepEqual(nativeColumns(other), columns, other);
      assert.deepEqual(nativeShadows(other), shadows, other);
      assert.deepEqual(nativeConfig(other), nativeConfig(sql), other);
    }
  }
});

test("FTS5 argument lists that make different tables give different definitions", () => {
  const definitions = fts5Accepted.map(([module]) =>
    JSON.stringify(
      modelled(`CREATE TABLE src (a); CREATE VIRTUAL TABLE t USING fts5(${module});`).definition,
    ),
  );
  // The argument lists that start with `a` alone are the default table again.
  const defaults = JSON.stringify(modelled("CREATE VIRTUAL TABLE t USING fts5(a);").definition);
  const others = definitions.filter((item) => item !== defaults);
  assert.equal(new Set(others).size, others.length);
  for (const [first, second] of [
    ["a, prefix='2 3'", "a, prefix='3 2'"],
    ["a, prefix=2", "a, prefix='2 2'"],
    ["a, tokenize=porter", "a, tokenize='porter ascii'"],
    ["a, b", "b, a"],
  ]) {
    assert.notDeepEqual(
      modelled(`CREATE VIRTUAL TABLE t USING fts5(${first});`).definition,
      modelled(`CREATE VIRTUAL TABLE t USING fts5(${second});`).definition,
      second,
    );
  }
});

const fts5Refused = [
  "",
  "a, A",
  "a, T",
  "rank",
  "a, 'ROWID'",
  "a b",
  "a, b TEXT",
  "a unindexed x",
  "a$",
  "a()",
  "a, bogus=1",
  "a, BOGUS=1",
  "a, =1",
  "a, 'content'=x",
  "a, content=x.y",
  "a, content=x y",
  "a, prefix='2,,3'",
  "a, prefix='2,'",
  "a, prefix=x",
  "a, prefix=0",
  "a, prefix=1000",
  `a, prefix='${"1 ".repeat(32)}'`,
  "a, tokenize=nope",
  "a, tokenize=''''",
  "a, tokenize=porter, tokenize=porter",
  "a, tokenize=porter ascii",
  "a, tokenize='porter \"ascii\"'",
  "a, tokenize='unicode61 tokenchars -'",
  "a, tokenize='unicode61 remove_diacritics'",
  "a, tokenize='unicode61 remove_diacritics 3'",
  "a, tokenize='unicode61 bogus 1'",
  "a, tokenize='unicode61 categories ''Xx'''",
  "a, tokenize='unicode61 categories L'",
  "a, tokenize='ascii remove_diacritics 1'",
  "a, tokenize='trigram case_sensitive 2'",
  "a, tokenize='trigram case_sensitive 1 remove_diacritics 1'",
  "a, tokenize='porter nope'",
  "a, tokenize='porter porter nope'",
  "a, content='', content=''",
  "a, content_rowid=x, content_rowid=x",
  "a, columnsize=2",
  "a, columnsize=",
  "a, detail=nope",
  "a, detail=''",
  "a, contentless_delete=1",
  "a, content=x, contentless_delete=1",
  "a, content='', contentless_delete=2",
  "a, content='', contentless_delete=1, columnsize=0",
  "a, contentless_unindexed=1",
  "a, contentless_unindexed=2",
  "a, locale=2",
  "a, tokendata=2",
  "a, bogus=1, rank",
  "a, a, tokenize=nope",
  "a, content=x, contentless_delete=1, tokenize=nope",
];

test("the FTS5 arguments that SQLite refuses are refused with its message", () => {
  for (const [name, module] of [
    ...fts5Refused.map((item) => ["t", item] as const),
    ["Rank", "a"] as const,
  ]) {
    const sql = `CREATE VIRTUAL TABLE ${name} USING fts5(${module});`;
    const message = nativeMessage(sql);
    assert.ok(message, module);
    const found = refusal(sql);
    assert.ok(found, module);
    assert.equal(found.code, "IncompatibleChange", module);
    assert.equal(found.message, `CREATE VIRTUAL TABLE ${name}: ${message}`, module);
  }
});

test("the hidden columns of an FTS5 table resolve, and follow a rename", () => {
  const table = "CREATE VIRTUAL TABLE t USING fts5(a); ";
  for (const sql of [
    `${table}SELECT rank, rowid FROM t WHERE t MATCH 'x';`,
    `${table}INSERT INTO t (t) VALUES ('optimize');`,
    `${table}ALTER TABLE t RENAME TO u; SELECT u FROM u WHERE u MATCH 'x';`,
  ]) {
    assert.equal(nativeMessage(sql), undefined, sql);
    assert.equal(refusal(sql), undefined, sql);
  }
  const renamed = `${table}ALTER TABLE t RENAME TO u; SELECT t FROM u;`;
  assert.ok(nativeMessage(renamed));
  assert.equal(refusal(renamed)!.code, "UndeclaredColumn");
});

// FTS3 and FTS4 options.

/** Argument lists, each with other spellings of the same definition. */
const fts4Accepted: readonly (readonly string[])[] = [
  ["a", "[a]", "a TEXT,", "a VARCHAR(10)"],
  [
    "a, tokenize=porter",
    "a, TOKENIZE porter",
    "a, tokenize 'porter' ignored",
    "a, tokenize.porter",
  ],
  ["a", "a, tokenize=simple", "a, tokenize simple ignored"],
  ["a, tokenize=simple x '-'", "a, tokenize=simple x '-' y"],
  ['a, tokenize=unicode61 "tokenchars=."', "a, tokenize unicode61 'tokenchars=.'"],
  ["a, prefix='2,3'", "a, PREFIX='0,2,3'", "a, prefix=9, prefix='2;3,3'"],
  ["a, prefix='3,2'"],
  ["a", "a, prefix=", "a, prefix=0", "a, prefix=10000001"],
  ["a, content=p", "a, CONTENT='P'", "a, content=nope, content=[p]"],
  ["a, content=''", 'a, content=""', "a, content="],
  ["a, content=p", "a, content=p, compress=zip"],
  ["a, compress=zip, uncompress=unzip", "a, uncompress=UNZIP, compress='ZIP'"],
  ["a, compress=, uncompress="],
  ["a, languageid=lid", "a, languageid=other, languageid='lid'"],
  ["a, matchinfo=fts3", "a, MATCHINFO='FTS3'"],
  ["a, b, notindexed=a", "a, b, notindexed='A', notindexed=a"],
  ["a, b, notindexed=b, notindexed=a", "a, b, notindexed=a, notindexed=b"],
  ["a", "a, order=asc", "a, order=ASC"],
  ["a, order=desc", "a, ORDER='DeSc'"],
];

/** The index that SQLite builds for some text, or its refusal of the insert. */
const nativeIndex = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(sql);
    try {
      database.exec(
        "INSERT INTO t (a) VALUES ('alpha beta-gamma Running x.y'), ('zeta alphabet');",
      );
    } catch (error) {
      return (error as Error).message;
    }
    return database.prepare("SELECT level, idx, hex(root) FROM t_segdir ORDER BY 1, 2").all();
  } finally {
    database.close();
  }
};

test("equivalent spellings of FTS4 arguments give the same definition and the same table", () => {
  const source = "CREATE TABLE p (a); ";
  for (const [module, ...variants] of fts4Accepted) {
    const sql = `${source}CREATE VIRTUAL TABLE t USING fts4(${module});`;
    const table = modelled(sql);
    const columns = nativeColumns(sql);
    const index = nativeIndex(sql);
    assert.deepEqual(
      table.columns!.map(({ hidden, name }) => [name, hidden === true]),
      columns,
      module,
    );
    for (const other of [
      `${source}${written(sql)};`,
      ...variants.map((item) => `${source}CREATE VIRTUAL TABLE t USING fts4(${item});`),
    ]) {
      assert.deepEqual(modelled(other).definition, table.definition, other);
      assert.deepEqual(nativeColumns(other), columns, other);
      assert.deepEqual(nativeShadows(other), nativeShadows(sql), other);
      assert.deepEqual(listedShadows(other), nativeShadows(other), other);
      assert.deepEqual(nativeIndex(other), index, other);
    }
  }
});

test("a column type of FTS3 and FTS4 is not part of the definition", () => {
  for (const module of ["fts3", "fts4"]) {
    const definition = (column: string) =>
      modelled(`CREATE VIRTUAL TABLE t USING ${module}(${column});`).definition;
    assert.deepEqual(definition("title TEXT"), definition("title VARCHAR(10)"));
  }
});

test("external content without columns takes them from the source, when they are known", () => {
  const columns = (sql: string) => modelled(sql).columns?.map((column) => column.name);
  for (const source of [
    "CREATE TABLE s (x, Y);",
    "CREATE VIEW s AS SELECT 1 AS x, 2 AS Y;",
    "CREATE TABLE base (x, Y); CREATE VIEW s AS SELECT * FROM base;",
  ]) {
    const sql = `${source} CREATE VIRTUAL TABLE t USING fts4(content=s);`;
    assert.deepEqual(
      columns(sql),
      nativeColumns(sql).map(([name]) => name),
      source,
    );
  }
  const unknown =
    "CREATE VIRTUAL TABLE u USING nomod; CREATE VIRTUAL TABLE t USING fts4(content=u);";
  assert.equal(columns(unknown), undefined);
  assert.equal(refusal(`${unknown} SELECT anything FROM t;`), undefined);
  const renamed = `CREATE TABLE s (x); CREATE VIRTUAL TABLE u USING fts4(content=s);
    ALTER TABLE u RENAME TO t;`;
  assert.deepEqual(
    columns(renamed),
    nativeColumns(renamed).map(([name]) => name),
  );
  const temp = "CREATE TABLE s (x); CREATE VIRTUAL TABLE temp.t USING fts4(content=s);";
  assert.equal(refusal(temp)!.message, `CREATE VIRTUAL TABLE temp.t: ${nativeMessage(temp)}`);
});
