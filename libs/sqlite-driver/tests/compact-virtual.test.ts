import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";

import { compactSqlite, compactWithProfile } from "../src/compact.ts";
import { nodeSqliteProfile } from "../src/profile.ts";

const script = (body: string) =>
  `PRAGMA foreign_keys=OFF;\nBEGIN;\n${body}\nCOMMIT;\nPRAGMA foreign_keys=ON;\n`;

const migrations = (bodies: readonly string[]) =>
  bodies.map((body, index) =>
    migrationSource({
      down: { reason: "Fixture has no rollback SQL." },
      id: index + 1,
      up: script(body),
    }),
  );

const compact = (...bodies: string[]) =>
  Effect.runSync(compactSqlite(migrations(bodies), "__uncutsql_migrations"));

const load = (scripts: readonly string[]) => {
  const database = new DatabaseSync(":memory:");
  for (const sql of scripts) {
    database.exec(sql);
  }
  return database;
};

/** Compact `bodies`, then check that each query gives the same rows on both databases. */
const restores = (bodies: readonly string[], queries: readonly string[]) => {
  const sql = compact(...bodies);
  const original = load(migrations(bodies).map((migration) => migration.sql));
  const restored = load([sql]);
  try {
    for (const query of queries) {
      const read = (database: DatabaseSync) => {
        const statement = database.prepare(query);
        statement.setReadBigInts(true);
        return statement.all();
      };
      const rows = read(original);
      assert.ok(rows.length, `no row: ${query}`);
      assert.deepEqual(read(restored), rows, query);
    }
  } finally {
    original.close();
    restored.close();
  }
  return sql;
};

const unusual = "(1, NULL), (2, x'00ff'), (3, 9223372036854775807), (4, 0.1), (5, 'a'), (6, '')";

test("compaction copies the rows of ordinary FTS tables", () => {
  const sql = restores(
    [
      `CREATE VIRTUAL TABLE f5 USING fts5(a, b UNINDEXED);
       CREATE VIRTUAL TABLE f4 USING fts4(a, languageid=lid);
       CREATE VIRTUAL TABLE f3 USING fts3(a);
       INSERT INTO f5(rowid, a) VALUES (11, 'hello world'), (12, 'other');
       INSERT INTO f5(rowid, b) VALUES ${unusual};
       INSERT INTO f4(rowid, a, lid) VALUES (21, 'hello', 0), (22, 'hello', 3);
       INSERT INTO f4(rowid, a) VALUES ${unusual.replaceAll("(", "(10 + ")};
       INSERT INTO f3(rowid, a) VALUES (31, 'hello');
       INSERT INTO f3(rowid, a) VALUES ${unusual};`,
    ],
    [
      "SELECT rowid, a, b, typeof(b) FROM f5 ORDER BY rowid",
      "SELECT rowid, a FROM f5 WHERE f5 MATCH 'hello'",
      "SELECT rowid, a, typeof(a), lid FROM f4 ORDER BY rowid",
      "SELECT rowid FROM f4 WHERE f4 MATCH 'hello' AND lid = 3",
      "SELECT rowid, a, typeof(a) FROM f3 ORDER BY rowid",
      "SELECT rowid FROM f3 WHERE f3 MATCH 'hello'",
    ],
  );
  // Shadow tables are neither created nor copied.
  assert.doesNotMatch(sql, /f[345]_/);
});

test("compaction keeps the locale of an fts5 value", () => {
  restores(
    [
      `CREATE VIRTUAL TABLE f USING fts5(a, locale=1);
       INSERT INTO f(rowid, a) VALUES (1, fts5_locale('fr', 'bonjour')), (2, 'plain');`,
    ],
    ["SELECT id, c0, l0 FROM f_content ORDER BY id"],
  );
});

test("compaction reloads R*Tree and geopoly rows", () => {
  const sql = restores(
    [
      `CREATE VIRTUAL TABLE r USING rtree(id, x0, x1, +aux);
       CREATE VIRTUAL TABLE i USING rtree_i32(id, x0, x1);
       CREATE VIRTUAL TABLE g USING geopoly(a, b HIDDEN);
       WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 200)
         INSERT INTO r SELECT v, v * 0.1, v * 0.3, NULL FROM n;
       DELETE FROM r WHERE id % 3 = 0;
       UPDATE r SET aux = x'00ff' WHERE id = 1;
       UPDATE r SET aux = 9223372036854775807 WHERE id = 2;
       UPDATE r SET aux = 1e999 WHERE id = 4;
       INSERT INTO i VALUES (1, -5, 7);
       INSERT INTO g(rowid, _shape, a, b) VALUES (4, '[[0,0],[1,0],[0.5,1],[0,0]]', 'x', 0.1);`,
    ],
    [
      "SELECT * FROM r WHERE x0 >= 1.0 AND x1 <= 40.0 ORDER BY id",
      "SELECT id, x0, x1, aux, typeof(aux) FROM r ORDER BY id",
      "SELECT * FROM i WHERE x0 <= 0 AND x1 >= 0",
      "SELECT rowid, _shape, a, b FROM g",
    ],
  );
  assert.match(sql, /INSERT INTO "r" \("id", "x0", "x1", "aux"\)/);
});

test("compaction rebuilds external content instead of copying rows", () => {
  const sql = restores(
    [
      `CREATE TABLE s (id INTEGER PRIMARY KEY, body TEXT);
       CREATE VIRTUAL TABLE f5 USING fts5(body, content='s', content_rowid='id');
       CREATE VIRTUAL TABLE f4 USING fts4(content='s', body);
       CREATE TRIGGER sync AFTER INSERT ON s BEGIN
         INSERT INTO f5(rowid, body) VALUES (new.id, new.body);
         INSERT INTO f4(docid, body) VALUES (new.id, new.body);
       END;
       INSERT INTO s VALUES (1, 'hello'), (2, 'other');`,
    ],
    [
      "SELECT rowid, body FROM f5 WHERE f5 MATCH 'hello'",
      "SELECT rowid, body FROM f4 WHERE f4 MATCH 'hello'",
    ],
  );
  assert.match(sql, /INSERT INTO "f5" \("f5"\) VALUES \('rebuild'\);/);
  assert.match(sql, /INSERT INTO "f4" \("f4"\) VALUES \('rebuild'\);/);
  assert.doesNotMatch(sql, /INSERT INTO "f[45]" \("rowid"/);
});

test("compaction creates a view that is an external content before the rebuild", () => {
  restores(
    [
      `CREATE TABLE s (id INTEGER PRIMARY KEY, body TEXT);
       CREATE VIEW v AS SELECT id, body FROM s;
       CREATE VIRTUAL TABLE f USING fts5(body, content='v', content_rowid='id');
       INSERT INTO s VALUES (1, 'hello');
       INSERT INTO f(f) VALUES ('rebuild');`,
    ],
    ["SELECT rowid, body FROM f WHERE f MATCH 'hello'"],
  );
});

test("compaction refuses a contentless table that holds rows", () => {
  for (const options of [
    "fts5(a, content='')",
    "fts5(a, content='', columnsize=0)",
    "fts5(a, content='', contentless_delete=1)",
    "fts4(a, content='')",
    "fts4(a, content='', matchinfo=fts3)",
  ]) {
    assert.throws(
      () =>
        compact(
          `CREATE VIRTUAL TABLE f USING ${options};`,
          "INSERT INTO f(rowid, a) VALUES (1, NULL);",
        ),
      { message: /contentless table "f": the baseline cannot reproduce its rows/ },
      options,
    );
  }
});

test("compaction accepts an empty contentless table", () => {
  for (const [options, emptied] of [
    ["fts5(a, content='')", "INSERT INTO f(f) VALUES ('delete-all');"],
    ["fts5(a, content='', columnsize=0)", "INSERT INTO f(f) VALUES ('delete-all');"],
    ["fts5(a, content='', contentless_delete=1)", "DELETE FROM f;"],
    ["fts4(a, content='')", ""],
  ] as const) {
    const create = `CREATE VIRTUAL TABLE f USING ${options};`;
    assert.match(compact(create), /CREATE VIRTUAL TABLE f /, options);
    if (emptied) {
      compact(create, `INSERT INTO f(rowid, a) VALUES (1, 'x'); ${emptied}`);
    }
  }
});

test("compaction writes back the stored settings", () => {
  const sql = restores(
    [
      `CREATE VIRTUAL TABLE f USING fts5(a, b);
       INSERT INTO f(f, rank) VALUES ('rank', 'bm25(10.0, 1.0)');
       INSERT INTO f(f, rank) VALUES ('automerge', 2);
       INSERT INTO f(f, rank) VALUES ('secure-delete', 1);
       CREATE VIRTUAL TABLE e USING fts4(a);
       INSERT INTO e(e) VALUES ('automerge=1');
       INSERT INTO f(rowid, a, b) VALUES (1, 'x', 'y'), (2, 'y', 'x');`,
    ],
    [
      "SELECT rowid, rank FROM f WHERE f MATCH 'x' ORDER BY rank",
      "SELECT k, v FROM f_config WHERE k <> 'version'",
      "SELECT value FROM e_stat WHERE id = 2",
    ],
  );
  assert.match(sql, /VALUES \('automerge=8'\)/);
});

test("compaction refuses a setting that no command writes", () => {
  // Only a connection that lets a script write a shadow table stores such a setting.
  const profile: typeof nodeSqliteProfile = {
    ...nodeSqliteProfile,
    connector: (target, access) =>
      Effect.map(nodeSqliteProfile.connector(target, access), (connection) => {
        connection.database.enableDefensive(false);
        return connection;
      }),
  };
  const prefix = migrations([
    `CREATE VIRTUAL TABLE f USING fts5(a);
     INSERT INTO f_config VALUES ('other', 1);`,
  ]);
  assert.throws(
    () => Effect.runSync(compactWithProfile(profile, prefix, "__uncutsql_migrations")),
    { message: /table "f": the baseline cannot write back its setting "other"/ },
  );
});

test("compaction creates read-only modules without rows", () => {
  const sql = compact(
    `CREATE VIRTUAL TABLE f USING fts5(a);
     INSERT INTO f VALUES ('hello');
     CREATE VIRTUAL TABLE v USING fts5vocab(f, row);
     CREATE VIRTUAL TABLE o USING fts4(a);
     CREATE VIRTUAL TABLE x USING fts4aux(o);
     CREATE VIRTUAL TABLE t USING fts3tokenize(porter);
     CREATE VIRTUAL TABLE d USING dbstat;`,
  );
  for (const name of ["v", "x", "t", "d"]) {
    assert.match(sql, new RegExp(`CREATE VIRTUAL TABLE ${name} `));
    assert.doesNotMatch(sql, new RegExp(`INSERT INTO "${name}"`));
  }
});
