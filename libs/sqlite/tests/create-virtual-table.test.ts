// CREATE VIRTUAL TABLE: parsed and formatted, not modelled (ADR 0053 Decision 3).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { NotModelledYet } from "@uncutsql/core";
import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService, toDatabaseSchema } from "../src/index.ts";
import type { CreateVirtualTable, Statement } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const format = (statements: readonly Statement[]) => Effect.runSync(dialect.format(statements));
const print = (sql: string) => format(parse(sql));

/** The probes of the coverage report's Virtual tables forms. */
const probes = [
  "CREATE VIRTUAL TABLE docs USING fts5(body);",
  "CREATE VIRTUAL TABLE stat USING dbstat;",
  "CREATE VIRTUAL TABLE IF NOT EXISTS docs2 USING fts5(body);",
  "CREATE VIRTUAL TABLE main.docs3 USING fts5(body);",
  "CREATE VIRTUAL TABLE aux.docs4 USING fts5(body);",
  "CREATE VIRTUAL TABLE kv1 USING fts5(body, tokenize = 'porter ascii');",
  "CREATE VIRTUAL TABLE kv2 USING fts5(body, prefix = 2, detail = none, columnsize = 0);",
  "CREATE VIRTUAL TABLE kv3 USING fts4(body, tokenize=porter);",
  `CREATE VIRTUAL TABLE ts1 USING fts5(body, tokenize = "unicode61 remove_diacritics 2");`,
  `CREATE VIRTUAL TABLE ts2 USING fts4(body, tokenize=unicode61 "tokenchars=.");`,
  "CREATE VIRTUAL TABLE ts3 USING fts5(body, content='');",
  "CREATE VIRTUAL TABLE ca1 USING fts5(title, body UNINDEXED);",
  "CREATE VIRTUAL TABLE ca2 USING fts4(title TEXT, body TEXT, notindexed=title);",
  "CREATE VIRTUAL TABLE np USING fts4(title VARCHAR(10), body DECIMAL(5, 2));",
  "CREATE VIRTUAL TABLE rt_aux USING rtree(id, x0, x1, +label TEXT);",
  "CREATE VIRTUAL TABLE f5 USING fts5(title, body);",
  "CREATE VIRTUAL TABLE f5v1 USING fts5vocab(f5, row);",
  "CREATE VIRTUAL TABLE temp.f5v2 USING fts5vocab(main, f5, col);",
  "CREATE VIRTUAL TABLE f5v3 USING fts5vocab('f5', 'instance');",
  "CREATE VIRTUAL TABLE f4 USING fts4(title, body);",
  "CREATE VIRTUAL TABLE f3 USING fts3(title, body);",
  "CREATE VIRTUAL TABLE f3b USING fts3;",
  "CREATE VIRTUAL TABLE f4a USING fts4aux(f4);",
  "CREATE VIRTUAL TABLE temp.f4b USING fts4aux(main, f4);",
  "CREATE VIRTUAL TABLE tok USING fts3tokenize(simple);",
  "CREATE VIRTUAL TABLE tok2 USING fts3tokenize('porter');",
  "CREATE VIRTUAL TABLE rt1 USING rtree(id, minx, maxx);",
  "CREATE VIRTUAL TABLE rt2 USING rtree(id, minx, maxx, miny, maxy);",
  "CREATE VIRTUAL TABLE rti USING rtree_i32(id, minx, maxx);",
  "CREATE VIRTUAL TABLE gp1 USING geopoly();",
  "CREATE VIRTUAL TABLE gp2 USING geopoly(label, kind);",
  "CREATE VIRTUAL TABLE stat2 USING dbstat(main);",
];

test("virtual tables round-trip canonically", () => {
  for (const sql of [
    ...probes,
    "CREATE VIRTUAL TABLE t USING m()",
    "CREATE VIRTUAL TABLE t USING m(,)",
    "CREATE VIRTUAL TABLE t USING m(a,,b,)",
    "CREATE VIRTUAL TABLE t USING m(a;b, (c, (d)), x'0A', 1.5e+3, .5, 0x1F, ?1, :x, @y, $z)",
    "CREATE VIRTUAL TABLE t USING m(a.b != c <> d || e ->> f, - -1, `g`, [h i], 'j''k')",
    "EXPLAIN CREATE VIRTUAL TABLE t USING fts5(body)",
  ]) {
    const ast = parse(sql);
    const canonical = format(ast);
    assert.deepEqual(parse(canonical), ast, sql);
    assert.equal(print(canonical), canonical, sql);
  }
});

test("argument tokens keep their adjacency, with one space for trivia", () => {
  assert.equal(
    print(
      "create virtual table if not exists main . t using 'fts4' ( a   VARCHAR ( 10 ) , b/* c */TEXT,\n tokenize=porter -- d\n)",
    ),
    'CREATE VIRTUAL TABLE IF NOT EXISTS "main"."t" USING fts4(a VARCHAR ( 10 ), b TEXT, tokenize=porter);',
  );
  assert.deepEqual(parse("CREATE VIRTUAL TABLE t USING m(+a b(c))"), [
    {
      _tag: "CreateVirtualTable",
      arguments: [
        [
          { text: "+" },
          { text: "a" },
          { spaced: true, text: "b" },
          { text: "(" },
          { text: "c" },
          { text: ")" },
        ],
      ],
      module: "m",
      name: "t",
    },
  ]);
});

test("no parentheses differ from empty parentheses", () => {
  const bare = parse("CREATE VIRTUAL TABLE t USING m")[0] as CreateVirtualTable;
  const empty = parse("CREATE VIRTUAL TABLE t USING m()")[0] as CreateVirtualTable;
  assert.equal("arguments" in bare, false);
  assert.deepEqual(empty.arguments, []);
  assert.equal(format([bare]), 'CREATE VIRTUAL TABLE "t" USING m;');
  assert.equal(format([empty]), 'CREATE VIRTUAL TABLE "t" USING m();');
});

test("what SQLite does not read as a virtual table fails", () => {
  for (const sql of [
    "CREATE TEMP VIRTUAL TABLE t USING m",
    "CREATE VIRTUAL TABLE t",
    "CREATE VIRTUAL TABLE t USING main.m",
    "CREATE VIRTUAL TABLE t USING m(a",
    "CREATE VIRTUAL TABLE t USING m((a)",
    "CREATE VIRTUAL TABLE t USING m(a)) ",
    "CREATE VIRTUAL TABLE t USING m('a)",
    "CREATE VIRTUAL TABLE t USING m(x'0')",
    "CREATE VIRTUAL TABLE t USING m(1a)",
    "CREATE VIRTUAL TABLE t USING m({)",
    "CREATE VIRTUAL TABLE t USING m(a) junk",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.parse(sql)))), sql);
  }
});

test("arguments that would not read back are not written", () => {
  for (const argumentsList of [
    [[]],
    [[{ text: "a" }, { text: "b" }]],
    [[{ text: "a,b" }]],
    [[{ text: ")" }]],
    [[{ spaced: true as const, text: "a" }]],
  ]) {
    const statement: CreateVirtualTable = {
      _tag: "CreateVirtualTable",
      arguments: argumentsList,
      module: "m",
      name: "t",
    };
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.format([statement])))));
  }
});

test("formatted probes create the same virtual tables on SQLite", (context) => {
  const modules = new Set(
    new DatabaseSync(":memory:")
      .prepare("PRAGMA module_list")
      .all()
      .map((row) => row["name"]),
  );
  const columns = (sql: string, { name, schema = "main" }: CreateVirtualTable) => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("ATTACH ':memory:' AS aux");
      for (const [table, module] of [
        ["f5", "fts5"],
        ["f4", "fts4"],
      ] as const) {
        if (name !== table && modules.has(module)) {
          database.exec(`CREATE VIRTUAL TABLE ${table} USING ${module}(body)`);
        }
      }
      database.exec(sql);
      return database.prepare("SELECT * FROM pragma_table_xinfo(?, ?)").all(name, schema);
    } finally {
      database.close();
    }
  };
  let ran = 0;
  for (const sql of probes) {
    const statement = parse(sql)[0] as CreateVirtualTable;
    if (!modules.has(statement.module)) {
      context.diagnostic(`module ${statement.module} is not available`);
      continue;
    }
    const written = columns(sql, statement);
    assert.ok(written.length > 0, sql);
    assert.deepEqual(columns(format([statement]), statement), written, sql);
    ran += 1;
  }
  assert.ok(ran > 0);
});

test("replay refuses a virtual table as not modelled yet, without cascading", () => {
  const statements = parse(`CREATE TABLE t (a);
CREATE VIRTUAL TABLE docs USING fts5(body);
CREATE VIEW v AS SELECT body FROM docs;`);
  for (const side of ["before", "after"] as const) {
    const result = Effect.runSync(Effect.result(toDatabaseSchema(statements, side)));
    assert.ok(Result.isFailure(result));
    assert.deepEqual(
      (result.failure as SchemaDiffError).diagnostics.map(({ code, message, side, statement }) => ({
        code,
        message,
        side,
        statement,
      })),
      [
        {
          code: NotModelledYet,
          message:
            "CREATE VIRTUAL TABLE main.docs USING fts5: virtual tables are not supported yet",
          side,
          statement: 1,
        },
      ],
    );
  }
});

test("the language service lists a virtual table as a table declaration", () => {
  const source = "CREATE VIRTUAL TABLE docs USING fts5(body);\nSELECT 1;";
  const analysis = languageService.analyze(source);
  assert.deepEqual(
    analysis.symbols.map(({ children, kind, name }) => ({ children, kind, name })),
    [{ children: [], kind: "table", name: "docs" }],
  );
  assert.deepEqual(
    analysis.declarations.map(({ kind, selection }) => [
      kind,
      source.slice(selection.start, selection.end),
    ]),
    [["table", "docs"]],
  );
  assert.deepEqual(
    analysis.diagnostics.map(({ message }) => message),
    ["CREATE VIRTUAL TABLE main.docs USING fts5: virtual tables are not supported yet"],
  );
  assert.equal(
    format(analysis.ast!),
    'CREATE VIRTUAL TABLE "docs" USING fts5(body);\nSELECT 1 AS "1";',
  );
});
