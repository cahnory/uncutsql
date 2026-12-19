// The probes of ADR 0017 (Decision 6): facts L2 and L4–L11 about the pinned libsql 0.5.29, as
// assertions, so that a moved pin shows which fact changed. Each check opens its own database.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { Effect } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import { encodeMigration, lowerMigration, schema, toDatabaseSchema } from "@uncutsql/sqlite";
import { schemas } from "@uncutsql/sqlite/conformance";

import {
  bindingsUnavailable,
  nativeEngine,
  offReason,
  pinnedSourceId,
  pinnedSqliteVersion,
  resolveEngineConfig,
} from "./engine.ts";
import type { LibsqlDatabase } from "./engine.ts";

const engine = nativeEngine();

/** A check against the native engine, skipped with its reason under `UNCUTSQL_LIBSQL=off`. */
const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

/** `"ok"`, or the engine's error message. */
const run = (database: LibsqlDatabase, sql: string): string => {
  try {
    database.exec(sql);
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

const rows = (database: LibsqlDatabase, sql: string): unknown[] =>
  database
    .prepare(sql)
    .all()
    .map((row) => ({ ...(row as object) }));

/** The first column of the first row, or `undefined` without rows. */
const value = (database: LibsqlDatabase, sql: string): unknown =>
  (database.prepare(sql).raw(true).get() as unknown[] | undefined)?.[0];

const schemaRows = (database: LibsqlDatabase): unknown[] =>
  rows(database, "SELECT type, name, tbl_name FROM sqlite_schema ORDER BY type, name");

// ADR 0042, P3. Check storage before and after the explicit CAST for each declaration pair.
const copyDeclarations = [
  { classes: "iittiirrbniiii", strict: "", type: "INTEGER" },
  { classes: "rrttrrrrbnrrrr", strict: "", type: "REAL" },
  { classes: "iittiirrbniiii", strict: "", type: "NUMERIC" },
  { classes: "ttttttttbntttt", strict: "", type: "TEXT" },
  { classes: "itttttrrbniitt", strict: "", type: "BLOB" },
  { classes: "ii--ii---niiii", strict: " STRICT", type: "INTEGER" },
  { classes: "rr--rrrr-nrrrr", strict: " STRICT", type: "REAL" },
  { classes: "tttttttt-ntttt", strict: " STRICT", type: "TEXT" },
  { classes: "--------bn----", strict: " STRICT", type: "BLOB" },
  { classes: "itttttrrbniitt", strict: " STRICT", type: "ANY" },
];
const copyInputs = [
  "12",
  "'12'",
  "'12abc'",
  "'abc'",
  "' 12'",
  "'0012'",
  "1.5",
  "1e20",
  "x'3132'",
  "NULL",
  "-9223372036854775808",
  "9223372036854775807",
  "'1e2'",
  "'0.5e2'",
];

const checkAffinityCopies = (
  exec: (sql: string) => void,
  query: (sql: string) => readonly Record<string, unknown>[],
) => {
  let changedClasses = 0;
  for (const source of copyDeclarations) {
    exec(`CREATE TABLE old(v ${source.type})${source.strict}`);
    for (const [index, input] of copyInputs.entries()) {
      const insert = () => exec(`INSERT INTO old(v) VALUES (${input})`);
      if (source.classes[index] === "-") {
        assert.throws(insert, /cannot store/);
        continue;
      }
      insert();
      const [stored] = query(
        "SELECT typeof(v) AS storage FROM old WHERE rowid = last_insert_rowid()",
      );
      assert.equal(String(stored?.storage)[0], source.classes[index], input);
    }

    for (const target of copyDeclarations) {
      exec(`CREATE TABLE dest(v ${target.type})${target.strict}`);
      exec(`INSERT INTO dest(rowid,v) SELECT rowid,CAST(v AS ${target.type}) FROM old`);
      const copies = query(`
        SELECT typeof(o.v) AS source, quote(o.v) AS original,
               typeof(CAST(o.v AS ${target.type})) AS cast_class,
               quote(CAST(o.v AS ${target.type})) AS cast_value,
               typeof(d.v) AS stored_class, quote(d.v) AS stored_value
        FROM old AS o JOIN dest AS d ON o.rowid = d.rowid ORDER BY o.rowid
      `);
      assert.equal(copies.length, source.classes.replaceAll("-", "").length);
      if (target.type === "ANY") {
        assert.deepEqual(
          copies
            .filter(({ source }) => source === "text" || source === "blob")
            .map(({ original, stored_value }) => [original, stored_value])
            .filter(([original]) => original === "'abc'" || original === "'12abc'"),
          source.classes.includes("t")
            ? [
                ["'12abc'", "12"],
                ["'abc'", "0"],
              ]
            : [],
        );
      }
      changedClasses += copies.filter(
        ({ cast_class, stored_class }) => cast_class !== stored_class,
      ).length;
      exec("DROP TABLE dest");
    }
    exec("DROP TABLE old");
  }
  assert.equal(changedClasses, 12);
};

test("P3: bundled SQLite source affinity and explicit CAST copy matrix", () => {
  const database = new DatabaseSync(":memory:");
  try {
    checkAffinityCopies(
      (sql) => database.exec(sql),
      (sql) => database.prepare(sql).all(),
    );
  } finally {
    database.close();
  }
});

native("P3: pinned libSQL source affinity and explicit CAST copy matrix", () =>
  engine.withMemory((database) => {
    checkAffinityCopies(
      (sql) => database.exec(sql),
      (sql) => database.prepare(sql).all() as Record<string, unknown>[],
    );
  }),
);

// ADR 0042, P6. Fetch the quoted bytes as hex because fetching the TEXT itself aborts libSQL.
const copyBlobAsText = `
  CREATE TABLE old(v BLOB) STRICT;
  INSERT INTO old VALUES (x'FF');
  CREATE TABLE dest(v TEXT) STRICT;
  INSERT INTO dest SELECT CAST(v AS TEXT) FROM old;
`;
const inspectBlobAsText = `
  SELECT typeof(o.v) AS source_type, quote(o.v) AS source,
         typeof(d.v) AS stored_type, hex(quote(d.v)) AS quoted_bytes,
         CAST(d.v AS BLOB) = o.v AS round_trip
  FROM old AS o CROSS JOIN dest AS d
`;
const blobAsTextResult = {
  quoted_bytes: "27FF27",
  round_trip: 1,
  source: "X'FF'",
  source_type: "blob",
  stored_type: "text",
};

test("P6: SQLite preserves invalid UTF-8 bytes in the SQL round trip", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(copyBlobAsText);
    assert.deepEqual({ ...database.prepare(inspectBlobAsText).get() }, blobAsTextResult);
    assert.equal(database.prepare("SELECT v FROM dest").get()?.v, "\uFFFD");
  } finally {
    database.close();
  }
});

native("P6: libSQL preserves invalid UTF-8 bytes in the SQL round trip", () =>
  engine.withMemory((database) => {
    database.exec(copyBlobAsText);
    assert.deepEqual(rows(database, inspectBlobAsText), [blobAsTextResult]);
  }),
);

// ADR 0042 records the P7/P8 endpoints on SQLite 3.50.4 and 3.54.1, not a transition version.
// Node 24.22.2 bundles 3.53.4 and already enforces generated STRICT columns and preserves an
// embedded NUL. Probe each complete behavior instead of inferring it from the SQLite version or
// coupling P7 enforcement to P8 readback. The shared classification covers both documented
// profiles (ADR 0042, "STRICT typing counts only where every engine of the shared SQLite paths
// enforces it", and the BLOB to TEXT refusal).
const bundledSqlite = process.versions.sqlite!;

// ADR 0042, P7. Exercise inserts separately so a rejected value leaves the accepted rows intact.
const strictKinds = [
  { definition: "v INTEGER", name: "ordinary" },
  { definition: "a ANY, v INTEGER GENERATED ALWAYS AS (a) VIRTUAL", name: "virtual" },
  { definition: "a ANY, v INTEGER GENERATED ALWAYS AS (a) STORED", name: "stored" },
] as const;
const strictValues = ["NULL", "12", "1.5", "'abc'", "x'3132'"];
const inspectStrictValues = "SELECT typeof(v) AS storage, quote(v) AS quoted FROM t ORDER BY rowid";
const enforcedValues = [
  { quoted: "NULL", storage: "null" },
  { quoted: "12", storage: "integer" },
];
const unenforcedValues = [
  ...enforcedValues,
  { quoted: "1.5", storage: "real" },
  { quoted: "'abc'", storage: "text" },
  { quoted: "X'3132'", storage: "blob" },
];

const enforcedErrors = [
  undefined,
  undefined,
  "cannot store REAL value in INTEGER column t.v",
  "cannot store TEXT value in INTEGER column t.v",
  "cannot store BLOB value in INTEGER column t.v",
];
const noErrors = strictValues.map(() => undefined);

const probeStrict = (definition: string) => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`CREATE TABLE t(${definition}) STRICT`);
    const errors = strictValues.map((input) => {
      try {
        database.exec(`INSERT INTO t VALUES (${input})`);
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    const rows = database
      .prepare(inspectStrictValues)
      .all()
      .map((row) => ({ ...row }));
    return { errors, rows };
  } finally {
    database.close();
  }
};

for (const { definition, name } of strictKinds) {
  test(`P7: bundled SQLite ${bundledSqlite} STRICT INTEGER for ${name} columns matches a documented profile`, () => {
    const { errors, rows } = probeStrict(definition);
    const enforced =
      isDeepStrictEqual(rows, enforcedValues) && isDeepStrictEqual(errors, enforcedErrors);
    const unenforced =
      isDeepStrictEqual(rows, unenforcedValues) && isDeepStrictEqual(errors, noErrors);
    assert.ok(enforced || unenforced, JSON.stringify({ errors, rows }));
    if (name === "ordinary") {
      assert.ok(enforced, JSON.stringify({ errors, rows }));
    }
  });
}

native("P7: pinned libSQL enforces STRICT INTEGER for ordinary columns", () =>
  engine.withMemory((database) => {
    for (const { definition, name } of strictKinds) {
      database.exec(`CREATE TABLE t(${definition}) STRICT`);
      for (const [index, input] of strictValues.entries()) {
        const result = run(database, `INSERT INTO t VALUES (${input})`);
        if (name !== "ordinary" || index < enforcedValues.length) {
          assert.equal(result, "ok");
        } else {
          assert.match(result, /cannot store (REAL|TEXT|BLOB) value in INTEGER column t.v/);
        }
      }
      assert.deepEqual(
        rows(database, inspectStrictValues),
        name === "ordinary" ? enforcedValues : unenforcedValues,
      );
      database.exec("DROP TABLE t");
    }
  }),
);

// ADR 0042, P8. Valid UTF-8 is insufficient for both drivers to return the same TEXT.
const embeddedNul = `SELECT typeof(v) AS storage, hex(quote(v)) AS quoted,
  hex(CAST(v AS BLOB)) AS bytes, v FROM (SELECT CAST(x'610062' AS TEXT) AS v)`;

test(`P8: bundled SQLite ${bundledSqlite} returns a documented TEXT readback for an embedded NUL`, () => {
  const database = new DatabaseSync(":memory:");
  try {
    const actual = { ...database.prepare(embeddedNul).get() };
    const common = { bytes: "610062", quoted: "276127", storage: "text" };
    assert.ok(
      isDeepStrictEqual(actual, { ...common, v: "a" }) ||
        isDeepStrictEqual(actual, { ...common, v: "a\0b" }),
      JSON.stringify(actual),
    );
  } finally {
    database.close();
  }
});

native("P8: pinned libSQL truncates TEXT containing an embedded NUL", () =>
  engine.withMemory((database) => {
    assert.deepEqual(rows(database, embeddedNul), [
      { bytes: "610062", quoted: "276127", storage: "text", v: "a" },
    ]);
  }),
);

// ADR 0042, P9. The loss check needs the cross-class comparison even after a passing round trip.
const exactIntegerBounds = `
  SELECT typeof(v) AS storage, quote(v) AS original,
         typeof(CAST(v AS REAL)) AS converted,
         CAST(CAST(v AS REAL) AS INTEGER) = v AS round_trip,
         CAST(v AS REAL) = v AS exact
  FROM (SELECT -9223372036854775808 AS v UNION ALL SELECT 9223372036854775807)
  ORDER BY v
`;
const boundsResults = [
  {
    converted: "real",
    exact: 1,
    original: "-9223372036854775808",
    round_trip: 1,
    storage: "integer",
  },
  {
    converted: "real",
    exact: 0,
    original: "9223372036854775807",
    round_trip: 1,
    storage: "integer",
  },
];

test("P9: bundled SQLite detects the upper INTEGER bound's precision loss", () => {
  const database = new DatabaseSync(":memory:");
  try {
    assert.deepEqual(
      database
        .prepare(exactIntegerBounds)
        .all()
        .map((row) => ({ ...row })),
      boundsResults,
    );
  } finally {
    database.close();
  }
});

native("P9: pinned libSQL detects the upper INTEGER bound's precision loss", () =>
  engine.withMemory((database) => {
    assert.deepEqual(rows(database, exactIntegerBounds), boundsResults);
  }),
);

// ADR 0042, P10. Affinity checks a whole numeric spelling, subject to the NUL exclusion.
const numericInputs = `
  WITH inputs(v) AS (VALUES ('0012'), (' 12'), ('1e2'), ('12abc'), ('abc'),
                           ('12' || char(0) || '34'), (x'3132'), (x'FF'), (NULL), (1.5))
  SELECT typeof(v) AS storage, quote(v) AS original,
         CASE typeof(v)
           WHEN 'text' THEN instr(v, char(0)) = 0 AND CAST(v AS NUMERIC) = CAST(v AS TEXT)
           WHEN 'blob' THEN instr(CAST(v AS TEXT), char(0)) = 0 AND CAST(v AS NUMERIC) = CAST(v AS TEXT)
           ELSE 1
         END AS convertible
  FROM inputs
`;
const numericInputResults = [
  { convertible: 1, original: "'0012'", storage: "text" },
  { convertible: 1, original: "' 12'", storage: "text" },
  { convertible: 1, original: "'1e2'", storage: "text" },
  { convertible: 0, original: "'12abc'", storage: "text" },
  { convertible: 0, original: "'abc'", storage: "text" },
  { convertible: 0, original: "'12'", storage: "text" },
  { convertible: 1, original: "X'3132'", storage: "blob" },
  { convertible: 0, original: "X'FF'", storage: "blob" },
  { convertible: 1, original: "NULL", storage: "null" },
  { convertible: 1, original: "1.5", storage: "real" },
];

test("P10: bundled SQLite detects incomplete numeric inputs", () => {
  const database = new DatabaseSync(":memory:");
  try {
    assert.deepEqual(
      database
        .prepare(numericInputs)
        .all()
        .map((row) => ({ ...row })),
      numericInputResults,
    );
  } finally {
    database.close();
  }
});

native("P10: pinned libSQL detects incomplete numeric inputs", () =>
  engine.withMemory((database) => {
    assert.deepEqual(rows(database, numericInputs), numericInputResults);
  }),
);

// ADR 0042, P14. INTEGER accepts padding but cannot use the decimal or exponent suffix.
const integerSpellings = `
  WITH inputs(v) AS (VALUES ('0012'), (' 12'), ('1e2'), ('1.5'), ('12abc'), ('abc'),
                           ('12' || char(0) || '34'), (x'3132'), (x'316532'),
                           ('-9223372036854775808'), ('9223372036854775807')),
  spellings AS (SELECT v, CAST(v AS TEXT) AS s FROM inputs),
  trimmed AS (SELECT *, trim(s, char(9,10,11,12,13,32)) AS t FROM spellings),
  digits AS (SELECT *, CASE WHEN substr(t,1,1) IN ('+','-') THEN substr(t,2) ELSE t END AS d
             FROM trimmed)
  SELECT typeof(v) AS storage, quote(v) AS original, quote(CAST(v AS INTEGER)) AS converted,
         instr(s, char(0)) = 0 AND
         (typeof(v) <> 'blob' OR CAST(s AS BLOB) = +v) AND
         d <> '' AND d NOT GLOB '*[^0-9]*' AS convertible
  FROM digits
`;
const integerSpellingResults = [
  { converted: "12", convertible: 1, original: "'0012'", storage: "text" },
  { converted: "12", convertible: 1, original: "' 12'", storage: "text" },
  { converted: "1", convertible: 0, original: "'1e2'", storage: "text" },
  { converted: "1", convertible: 0, original: "'1.5'", storage: "text" },
  { converted: "12", convertible: 0, original: "'12abc'", storage: "text" },
  { converted: "0", convertible: 0, original: "'abc'", storage: "text" },
  { converted: "12", convertible: 0, original: "'12'", storage: "text" },
  { converted: "12", convertible: 1, original: "X'3132'", storage: "blob" },
  { converted: "1", convertible: 0, original: "X'316532'", storage: "blob" },
  {
    converted: "-9223372036854775808",
    convertible: 1,
    original: "'-9223372036854775808'",
    storage: "text",
  },
  {
    converted: "9223372036854775807",
    convertible: 1,
    original: "'9223372036854775807'",
    storage: "text",
  },
];

test("P14: bundled SQLite checks the entire INTEGER spelling", () => {
  const database = new DatabaseSync(":memory:");
  try {
    assert.deepEqual(
      database
        .prepare(integerSpellings)
        .all()
        .map((row) => ({ ...row })),
      integerSpellingResults,
    );
  } finally {
    database.close();
  }
});

native("P14: pinned libSQL checks the entire INTEGER spelling", () =>
  engine.withMemory((database) => {
    assert.deepEqual(rows(database, integerSpellings), integerSpellingResults);
  }),
);

// ADR 0042, P11. Run the failure guard before the copy, then test the literal fallback.
const unsafeRealCopy = `
  CREATE TABLE t(c INTEGER);
  INSERT INTO t VALUES ('abc'), ('12abc'), (9223372036854775807), (-9223372036854775808);
`;
const installRealGuard = `
  BEGIN;
  CREATE TABLE guard (violations INTEGER
    CONSTRAINT "type_change_failure: t.c has values that cannot convert to REAL"
    CHECK (violations = 0));
`;
const runRealGuard = `
  INSERT OR ROLLBACK INTO guard
  SELECT count(*) FROM t WHERE typeof(c) = 'text' AND
    (instr(c, char(0)) <> 0 OR CAST(c AS NUMERIC) <> CAST(c AS TEXT));
`;
const fallbackRealCopy = `
  CREATE TABLE replacement(c REAL) STRICT;
  INSERT OR ROLLBACK INTO replacement
  SELECT CASE WHEN typeof(c) = 'text' AND
    (instr(c, char(0)) <> 0 OR CAST(c AS NUMERIC) <> CAST(c AS TEXT))
    THEN 7.0 ELSE CAST(c AS REAL) END
  FROM t;
`;
const inspectFallback =
  "SELECT typeof(c) AS storage, quote(c) AS quoted FROM replacement ORDER BY rowid";
const guardError =
  /CHECK constraint failed: type_change_failure: t\.c has values that cannot convert to REAL/;
const installLossGuard = `
  BEGIN;
  CREATE TABLE guard (violations INTEGER
    CONSTRAINT "type_change_loss: t.c would lose information converting to REAL"
    CHECK (violations = 0));
`;
const runLossGuard = `
  INSERT OR ROLLBACK INTO guard
  SELECT count(*) FROM t WHERE typeof(c) = 'integer' AND CAST(c AS REAL) <> +c;
`;
const lossError =
  /CHECK constraint failed: type_change_loss: t\.c would lose information converting to REAL/;

test("P11: bundled SQLite rolls back the guard and accepts a literal fallback", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(unsafeRealCopy + installRealGuard);
    assert.throws(() => database.exec(runRealGuard), guardError);
    assert.equal(database.isTransaction, false);
    assert.equal(
      database.prepare("SELECT name FROM sqlite_schema WHERE name = 'guard'").get(),
      undefined,
    );
    database.exec(installLossGuard);
    assert.throws(() => database.exec(runLossGuard), lossError);
    database.exec(fallbackRealCopy);
    assert.deepEqual(
      database
        .prepare(inspectFallback)
        .all()
        .slice(0, 2)
        .map((row) => ({ ...row })),
      [
        { quoted: "7.0", storage: "real" },
        { quoted: "7.0", storage: "real" },
      ],
    );
  } finally {
    database.close();
  }
});

native("P11: pinned libSQL rolls back the guard and accepts a literal fallback", () =>
  engine.withMemory((database) => {
    database.exec(unsafeRealCopy + installRealGuard);
    assert.match(run(database, runRealGuard), guardError);
    assert.equal(database.inTransaction, false);
    assert.deepEqual(rows(database, "SELECT name FROM sqlite_schema WHERE name = 'guard'"), []);
    database.exec(installLossGuard);
    assert.match(run(database, runLossGuard), lossError);
    database.exec(fallbackRealCopy);
    assert.deepEqual(rows(database, inspectFallback).slice(0, 2), [
      { quoted: "7.0", storage: "real" },
      { quoted: "7.0", storage: "real" },
    ]);
  }),
);

native("P5: pinned libSQL flags both virtual INTEGER values before converting to REAL", () =>
  engine.withMemory((database) => {
    database.exec(`
      CREATE TABLE old(a ANY, v INTEGER GENERATED ALWAYS AS (a) VIRTUAL) STRICT;
      INSERT INTO old(a) VALUES ('abc'), ('12abc');
      CREATE TABLE dest(a ANY, v REAL) STRICT;
      INSERT INTO dest(rowid,a,v) SELECT rowid,a,CAST(v AS REAL) FROM old;
    `);
    assert.deepEqual(
      rows(
        database,
        `
        SELECT typeof(o.v) AS storage, quote(o.v) AS original, quote(d.v) AS copied,
               NOT (CAST(o.v AS NUMERIC) = CAST(o.v AS TEXT)) AS fails
        FROM old o JOIN dest d ON o.rowid = d.rowid ORDER BY o.rowid
      `,
      ),
      [
        { copied: "0.0", fails: 1, original: "'abc'", storage: "text" },
        { copied: "12.0", fails: 1, original: "'12abc'", storage: "text" },
      ],
    );
  }),
);

// ---------------------------------------------------------------------------
// The harness.

test("UNCUTSQL_LIBSQL=off skips with its reason, and other values are refused", () => {
  assert.deepEqual(resolveEngineConfig({}), { kind: "in-process" });
  assert.deepEqual(resolveEngineConfig({ UNCUTSQL_LIBSQL: " off " }), {
    kind: "off",
    reason: offReason,
  });
  assert.throws(() => resolveEngineConfig({ UNCUTSQL_LIBSQL: "server" }), /must be "off" or unset/);
  const off = nativeEngine({ UNCUTSQL_LIBSQL: "off" });
  assert.equal(off.skip, offReason);
  return assert.rejects(
    off.withMemory(() => 1),
    { message: offReason },
  );
});

test("bindings that cannot load fail with a remedy", async () => {
  const failing = nativeEngine({}, () => Promise.reject(new Error("no native module")));
  await assert.rejects(
    failing.withMemory(() => 1),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /libsql 0\.5\.29 bindings could not load: no native module/);
      assert.match(error.message, /pnpm install/);
      assert.match(error.message, /UNCUTSQL_LIBSQL=off/);
      return true;
    },
  );
  assert.match(bindingsUnavailable(undefined).message, /no error reported/);
});

native("withFile opens a file in its own directory and removes it afterward", async () => {
  const path = await engine.withFile((database, file) => {
    database.exec("CREATE TABLE t (a)");
    assert.equal(database.memory, false);
    return file;
  });
  assert.match(path, /uncutsql-libsql-target-[^/]+\/target\.db$/);
  await assert.rejects(
    engine.bindings().then((Database) => new Database(path, { fileMustExist: true })),
  );
});

// ---------------------------------------------------------------------------
// L2: the bundled SQLite.

native(`L2: the engine is SQLite ${pinnedSqliteVersion} with libSQL's source id`, () =>
  engine.withMemory((database) => {
    assert.deepEqual(rows(database, "SELECT sqlite_version() AS v, sqlite_source_id() AS s"), [
      { s: pinnedSourceId, v: pinnedSqliteVersion },
    ]);
    assert.match(run(database, "SELECT libsql_version()"), /no such function: libsql_version/);
  }),
);

// ---------------------------------------------------------------------------
// L4: RANDOM ROWID.

native("L4: RANDOM ROWID is stored verbatim, combines with STRICT and refuses AUTOINCREMENT", () =>
  engine.withMemory((database) => {
    const accepted = [
      "CREATE TABLE a (id INTEGER PRIMARY KEY, x) random rowid",
      "CREATE TABLE b (id INTEGER PRIMARY KEY, x TEXT) STRICT, RANDOM ROWID",
      "CREATE TABLE c (id INTEGER PRIMARY KEY, x TEXT) RANDOM ROWID, STRICT",
      // Contrary to libsql_extensions.md, the pair with WITHOUT ROWID is accepted.
      "CREATE TABLE d (id PRIMARY KEY, x) WITHOUT ROWID, RANDOM ROWID",
      // RANDOM is a fallback keyword: still a name.
      "CREATE TABLE random (random)",
    ];
    for (const sql of accepted) {
      assert.equal(run(database, sql), "ok", sql);
    }
    assert.deepEqual(
      rows(database, "SELECT sql FROM sqlite_schema ORDER BY name").map(
        (row) => Object.values(row as object)[0],
      ),
      accepted,
    );
    assert.match(
      run(database, "CREATE TABLE e (id INTEGER PRIMARY KEY AUTOINCREMENT) RANDOM ROWID"),
      /AUTOINCREMENT not allowed on RANDOM ROWID tables/,
    );
    database.exec("INSERT INTO a (x) VALUES (1), (2)");
    assert.equal(value(database, "SELECT count(DISTINCT rowid) FROM a"), 2);
    // ADD COLUMN keeps the option, RENAME TO and views work, pragma_table_list does not report it.
    database.exec(
      "ALTER TABLE a ADD COLUMN y; ALTER TABLE a RENAME TO a2; CREATE VIEW v AS SELECT x FROM a2",
    );
    assert.match(
      String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 'a2'")),
      /, y\) random rowid$/,
    );
    assert.equal(value(database, "SELECT count(*) FROM v"), 2);
    assert.deepEqual(
      rows(
        database,
        "SELECT wr, strict FROM pragma_table_list WHERE name IN ('a2', 'b') ORDER BY name",
      ),
      [
        { strict: 0, wr: 0 },
        { strict: 1, wr: 0 },
      ],
    );
  }),
);

native("L4: node:sqlite refuses RANDOM ROWID and cannot open a file that contains it", () =>
  engine.withFile((database, path) => {
    database.exec("CREATE TABLE t (id INTEGER PRIMARY KEY) RANDOM ROWID");
    database.close();
    const node = new DatabaseSync(":memory:");
    try {
      assert.throws(() => node.exec("CREATE TABLE t (a) RANDOM ROWID"), /syntax error/);
    } finally {
      node.close();
    }
    const opened = new DatabaseSync(path);
    try {
      assert.throws(() => opened.prepare("SELECT * FROM t").all(), /malformed database schema/);
    } finally {
      opened.close();
    }
  }),
);

// ---------------------------------------------------------------------------
// L5: ALTER COLUMN.

native("L5: ALTER COLUMN rewrites the declaration only, and refuses renaming and keys", () =>
  engine.withMemory((database) => {
    database.exec(
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE t (id INTEGER PRIMARY KEY, a, b UNIQUE); INSERT INTO t (a) VALUES (NULL), (-1), (99)",
    );
    for (const definition of ["a NOT NULL", "a CHECK (a > 0)", "a REFERENCES p (id)"]) {
      assert.equal(
        run(database, `ALTER TABLE t ALTER COLUMN a TO ${definition}`),
        "ok",
        definition,
      );
    }
    assert.match(
      String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 't'")),
      /a REFERENCES p \(id\)/,
    );
    assert.equal(value(database, "SELECT count(*) FROM t"), 3);
    assert.match(run(database, "ALTER TABLE t ALTER COLUMN a TO c"), /cannot also rename column/);
    for (const definition of ["a PRIMARY KEY", "a UNIQUE", "a AS (1)"]) {
      assert.notEqual(
        run(database, `ALTER TABLE t ALTER COLUMN a TO ${definition}`),
        "ok",
        definition,
      );
    }
    // COLUMN and TO are required.
    assert.match(run(database, "ALTER TABLE t ALTER a TO a INTEGER"), /near "a": syntax error/);
    assert.match(run(database, "ALTER TABLE t ALTER COLUMN a a INTEGER"), /incomplete input/);
  }),
);

// ---------------------------------------------------------------------------
// L6: vector column types.

const vectorTypes = [
  ["FLOAT32", "F32_BLOB"],
  ["FLOAT64", "F64_BLOB"],
  ["FLOAT1BIT", "F1BIT_BLOB"],
  ["FLOAT8", "F8_BLOB"],
  ["FLOAT16", "F16_BLOB"],
  ["FLOATB16", "FB16_BLOB"],
].flat();

native("L6: vector types are ordinary type names, refused in STRICT tables", () =>
  engine.withMemory((database) => {
    for (const type of vectorTypes) {
      assert.equal(run(database, `CREATE TABLE "${type}" (e ${type}(3))`), "ok", type);
      assert.match(
        run(database, `CREATE TABLE "s_${type}" (e ${type}(3)) STRICT`),
        /unknown datatype/,
        type,
      );
    }
    database.exec(
      "CREATE TABLE r (e FLOAT32(3), b F32_BLOB(3)); INSERT INTO r VALUES (vector32('[1,2,3]'), vector32('[1,2]'))",
    );
    // FLOAT32 has REAL affinity and F32_BLOB BLOB affinity; the values are BLOBs either way, and
    // a wrong dimension is stored silently without an index.
    assert.deepEqual(
      rows(database, "SELECT typeof(e) AS e, typeof(b) AS b, length(b) AS n FROM r"),
      [{ b: "blob", e: "blob", n: 8 }],
    );
    assert.deepEqual(
      rows(database, "SELECT typeof(e) AS e FROM (SELECT CAST(1 AS FLOAT32(3)) AS e)"),
      [{ e: "real" }],
    );
  }),
);

// ---------------------------------------------------------------------------
// L7: vector indexes and their shadow objects.

native("L7: a vector index adds shadow objects, and DROP leaves libsql_vector_meta_shadow", () =>
  engine.withMemory((database) => {
    database.exec("CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3))");
    database.exec(
      "CREATE INDEX vi ON v (libsql_vector_idx(e, 'metric=cosine', 'compress_neighbors=float8'))",
    );
    assert.deepEqual(schemaRows(database), [
      { name: "vi", tbl_name: "v", type: "index" },
      { name: "vi_shadow_idx", tbl_name: "vi_shadow", type: "index" },
      { name: "libsql_vector_meta_shadow", tbl_name: "libsql_vector_meta_shadow", type: "table" },
      { name: "v", tbl_name: "v", type: "table" },
      { name: "vi_shadow", tbl_name: "vi_shadow", type: "table" },
    ]);
    assert.deepEqual(rows(database, "SELECT name, origin FROM pragma_index_list('v')"), [
      { name: "vi", origin: "c" },
    ]);
    assert.match(
      run(database, "INSERT INTO v (e) VALUES (vector32('[1,2]'))"),
      /dimensions are different: 2 != 3/,
    );
    database.exec("INSERT INTO v (e) VALUES (vector32('[1,2,3]'))");
    database.exec("ALTER TABLE v RENAME TO w");
    assert.match(
      String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 'vi'")),
      /ON "w"/,
    );
    database.exec("DROP INDEX vi");
    assert.deepEqual(schemaRows(database), [
      { name: "libsql_vector_meta_shadow", tbl_name: "libsql_vector_meta_shadow", type: "table" },
      { name: "w", tbl_name: "w", type: "table" },
    ]);
    database.exec("CREATE INDEX wi ON w (libsql_vector_idx(e)); DROP TABLE w");
    assert.deepEqual(schemaRows(database), [
      { name: "libsql_vector_meta_shadow", tbl_name: "libsql_vector_meta_shadow", type: "table" },
    ]);
  }),
);

native("L7: vector index forms accepted and refused", () =>
  engine.withMemory((database) => {
    database.exec("CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3), x INTEGER)");
    const accepted = [
      "CREATE UNIQUE INDEX i1 ON v (libsql_vector_idx(e))",
      "CREATE INDEX i2 ON v (libsql_vector_idx(e)) WHERE x > 0",
      "CREATE INDEX i3 ON v (libsql_vector_idx(e) DESC)",
      "CREATE INDEX IF NOT EXISTS i4 ON v (libsql_vector_idx(e, 'type=diskann', 'metric=l2', 'alpha=1.2', 'search_l=200', 'insert_l=70', 'max_neighbors=20'))",
      "CREATE TABLE k (id TEXT PRIMARY KEY, e F32_BLOB(3)) WITHOUT ROWID; CREATE INDEX i5 ON k (libsql_vector_idx(e))",
    ];
    for (const sql of accepted) {
      assert.equal(run(database, sql), "ok", sql);
    }
    assert.match(
      run(database, "CREATE INDEX r1 ON v (libsql_vector_idx(e, 'foo=bar'))"),
      /invalid vector index parameter 'foo=bar'/,
    );
    assert.match(
      run(database, "CREATE INDEX r2 ON v (libsql_vector_idx(x))"),
      /unexpected vector column type/,
    );
    assert.match(
      run(database, "CREATE INDEX r3 ON v (libsql_vector_idx(e || 1))"),
      /first argument must be a column token/,
    );
    database.exec("CREATE TABLE r4_shadow (a)");
    assert.notEqual(run(database, "CREATE INDEX r4 ON v (libsql_vector_idx(e))"), "ok");
  }),
);

native("L7: SQLite's rebuild sequence keeps a vector index usable; node:sqlite refuses it", () =>
  engine.withFile((database, path) => {
    database.exec(`
      CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3));
      CREATE INDEX vi ON v (libsql_vector_idx(e));
      INSERT INTO v (e) VALUES (vector32('[1,0,0]')), (vector32('[0,1,0]'));
      PRAGMA foreign_keys=OFF;
      BEGIN;
      CREATE TABLE __rebuild (id INTEGER PRIMARY KEY, e F32_BLOB(3), note TEXT);
      INSERT OR ROLLBACK INTO __rebuild (id, e) SELECT id, e FROM v;
      DROP TABLE v;
      ALTER TABLE __rebuild RENAME TO v;
      CREATE INDEX vi ON v (libsql_vector_idx(e));
      COMMIT;
      PRAGMA foreign_keys=ON;
    `);
    assert.deepEqual(rows(database, "SELECT id FROM vector_top_k('vi', vector32('[0,1,0]'), 1)"), [
      { id: 2 },
    ]);
    database.close();
    const opened = new DatabaseSync(path);
    try {
      assert.throws(
        () => opened.exec("INSERT INTO v (e) VALUES (x'00')"),
        /unknown function: libsql_vector_idx\(\)/,
      );
    } finally {
      opened.close();
    }
  }),
);

// ---------------------------------------------------------------------------
// L8: other libSQL syntax.

native(
  "L8: wasm functions are not compiled in, BEGIN CONCURRENT is refused, READONLY is read",
  () =>
    engine.withMemory((database) => {
      const notCompiled = /Support for user-defined functions is not compiled-in/;
      assert.match(run(database, "CREATE FUNCTION f LANGUAGE wasm AS x'00'"), notCompiled);
      assert.match(run(database, "DROP FUNCTION f"), notCompiled);
      assert.match(run(database, "BEGIN CONCURRENT"), /near "CONCURRENT": syntax error/i);
      assert.equal(run(database, "BEGIN READONLY; COMMIT"), "ok");
    }),
);

// ---------------------------------------------------------------------------
// L9: SQLite forms added after 3.45.1.

native("L9: libSQL refuses SQLite's later forms and runs SQLite's schema corpus", () =>
  engine
    .withMemory((database) => {
      database.exec("CREATE TABLE t (a, b)");
      const refused: ReadonlyArray<readonly [string, RegExp]> = [
        ["SELECT 1_000", /unrecognized token: "1_000"/],
        [
          "CREATE TRIGGER g BEFORE INSERT ON t BEGIN SELECT RAISE(ABORT, 'n' || new.a); END",
          /syntax error/,
        ],
        ["SELECT if(1, 2, 3)", /no such function: if/],
        ["ALTER TABLE t ALTER COLUMN a SET NOT NULL", /syntax error/],
        ["ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0)", /syntax error/],
      ];
      for (const [sql, message] of refused) {
        assert.match(run(database, sql), message, sql);
      }
      assert.equal(run(database, "CREATE TABLE h (a DEFAULT 0xFFFFFFFFFFFFFFFF)"), "ok");
    })
    .then(async () => {
      assert.equal(schemas.length, 9);
      for (const fixture of schemas) {
        await engine.withMemory((database) => {
          assert.equal(run(database, fixture.text), "ok", fixture.file);
        });
      }
    }),
);

// ---------------------------------------------------------------------------
// L10: SQLite's migration script runs unchanged.

const parse = (sql: string) => Effect.runSync(schema.decode(sql));

/** SQLite's migration script from `before` to `after`, as the SQLite dialect writes it. */
const migration = (before: string, after: string): string =>
  Effect.runSync(
    Effect.gen(function* () {
      const from = yield* toDatabaseSchema(parse(before), "before");
      const to = yield* toDatabaseSchema(parse(after), "after");
      const plan = yield* lowerMigration(
        planDatabaseMigration(yield* diffDatabases(from, to)),
        from,
        to,
      );
      return yield* encodeMigration(plan);
    }),
  );

const parent = `CREATE TABLE "parent" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT);
CREATE TABLE "child" ("id" INTEGER PRIMARY KEY, "parent_id" INTEGER REFERENCES "parent" ("id") ON DELETE CASCADE);`;
const parentNext = parent.replace(`"name" TEXT`, `"name" TEXT NOT NULL`);

native(
  "L10: SQLite's rebuild script runs on libSQL and keeps children under ON DELETE CASCADE",
  () =>
    engine.withMemory((database) => {
      assert.equal(value(database, "PRAGMA foreign_keys"), 1);
      database.exec(parent);
      database.exec(
        "INSERT INTO parent (name) VALUES ('a'), ('b'); DELETE FROM parent WHERE id = 2; INSERT INTO child VALUES (1, 1), (2, 1)",
      );
      const script = migration(parent, parentNext);
      assert.match(script, /PRAGMA foreign_keys=OFF;\nBEGIN;/);
      assert.match(script, /"temp"\."__uncutsql_migration_guard"/);
      assert.match(script, /INSERT OR ROLLBACK/);
      assert.match(script, /pragma_foreign_key_check\(NULL, 'main'\)/);
      assert.match(script, /sqlite_sequence/);
      assert.match(script, /COMMIT;\nPRAGMA foreign_keys=ON;$/);
      database.exec(script);
      assert.equal(value(database, "PRAGMA foreign_keys"), 1);
      assert.deepEqual(rows(database, "SELECT id, parent_id FROM child ORDER BY id"), [
        { id: 1, parent_id: 1 },
        { id: 2, parent_id: 1 },
      ]);
      assert.equal(value(database, "SELECT seq FROM sqlite_sequence WHERE name = 'parent'"), 2);
      assert.match(
        String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 'parent'")),
        /NOT NULL/,
      );
      database.exec("DELETE FROM parent WHERE id = 1");
      assert.equal(value(database, "SELECT count(*) FROM child"), 0);
    }),
);

native("L10: a firing guard rolls SQLite's script back; BEGIN IMMEDIATE works", () =>
  engine.withMemory((database) => {
    database.exec(parent);
    database.exec("INSERT INTO parent (name) VALUES (NULL)");
    const message = run(database, migration(parent, parentNext));
    assert.match(message, /NOT NULL constraint failed/);
    assert.equal(database.inTransaction, false);
    database.exec("PRAGMA foreign_keys=ON");
    assert.doesNotMatch(
      String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 'parent'")),
      /NOT NULL/,
    );
    assert.equal(value(database, "SELECT count(*) FROM parent"), 1);
    assert.equal(run(database, "BEGIN IMMEDIATE; CREATE TABLE x (a); COMMIT"), "ok");
  }),
);

// ---------------------------------------------------------------------------
// L11: the libsql JavaScript API.

native("L11: prepare ignores the rest of the text and Statement.source is undefined", () =>
  engine.withMemory((database) => {
    const statement = database.prepare("SELECT 1 AS a; garbage garbage; CREATE TABLE t (a)");
    assert.deepEqual(rows(database, "SELECT 1 AS a; garbage"), [{ a: 1 }]);
    assert.equal((statement as { source?: unknown }).source, undefined);
    statement.all();
    assert.deepEqual(schemaRows(database), []);
  }),
);

native("L11: authorizer denies every table it does not list", () =>
  engine.withMemory((database) => {
    database.exec("CREATE TABLE a (x); CREATE TABLE b (x)");
    (database as unknown as { authorizer: (rules: Record<string, number>) => void }).authorizer({
      a: 0,
    });
    assert.deepEqual(rows(database, "SELECT x FROM a"), []);
    assert.throws(() => database.prepare("SELECT x FROM b"), /access to b\.x is prohibited/);
  }),
);

native(
  "L11: the readonly option does not prevent a CREATE TABLE; timeout is accepted",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-libsql-readonly-"));
    try {
      const path = join(directory, "ro.db");
      const Database = await engine.bindings();
      new Database(path).close();
      const database = new Database(path, { readonly: true, timeout: 100 });
      try {
        assert.equal(run(database, "CREATE TABLE z (a)"), "ok");
      } finally {
        database.close();
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  },
);
