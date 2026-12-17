// Properties of materialized views and `ALTER MATERIALIZED VIEW` (ADR 0061 Decision 5.1, PGO-05-3):
// the codec reads and writes every form, replay keeps the keys of Decision 5 with table defaults
// absent, `fromDatabaseSchema` writes them back, and `generate` refuses them until PGO-05-5.
// tests/native/materialized-view-properties.ts checks the catalog and the messages on PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseView, SchemaDiffError } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  dialect,
  fromDatabaseSchema,
  lowerMigration,
  MigrationPlanError,
  schema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { upMigration } from "./workflow.ts";

const documentCodec = document(schema, trivia);

const base =
  "CREATE TABLE t (a integer, b text, c integer);\nCREATE MATERIALIZED VIEW v (x, y, z) AS SELECT a, b, c FROM t;\nCREATE INDEX vi ON v (x);\nCREATE INDEX vp ON v (x) WHERE x > 0;\n";

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${base}${sql}`), (ast) => dialect.toDatabaseSchema(ast)),
  );

const diagnostics = (sql: string): readonly { code: string; message: string }[] =>
  (
    Effect.runSync(
      Effect.flip(
        Effect.flatMap(dialect.parse(`${base}${sql}`), (ast) => dialect.toDatabaseSchema(ast)),
      ),
    ) as SchemaDiffError
  ).diagnostics;

const view = (sql: string, name = "v"): DatabaseView =>
  model(sql).views!.find((item) => item.name === name)!;

const options = (sql: string, name = "v") => view(sql, name).options ?? {};

const roundTrip = (sql: string) => {
  const text = Effect.runSync(
    Effect.flatMap(dialect.parse(sql), (ast) => documentCodec.encode(ast as never)),
  );
  return text;
};

test("every CREATE and ALTER MATERIALIZED VIEW form parses and prints canonically", () => {
  const forms = [
    "CREATE MATERIALIZED VIEW m USING heap AS SELECT 1 AS a",
    "CREATE MATERIALIZED VIEW m WITH (fillfactor = 70, autovacuum_enabled) AS SELECT 1 AS a",
    "CREATE MATERIALIZED VIEW m TABLESPACE pg_default AS SELECT 1 AS a",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS m (x) USING heap WITH (fillfactor = 70) TABLESPACE pg_default AS SELECT 1 AS a WITH NO DATA",
    "ALTER MATERIALIZED VIEW m SET (fillfactor = 70), CLUSTER ON i",
    "ALTER MATERIALIZED VIEW IF EXISTS public.m SET WITHOUT CLUSTER",
    "ALTER MATERIALIZED VIEW m ALTER COLUMN a SET STATISTICS 100, ALTER b SET STORAGE EXTERNAL, ALTER b SET COMPRESSION pglz",
    "ALTER MATERIALIZED VIEW m ALTER COLUMN a SET (n_distinct = 100), ALTER a RESET (n_distinct)",
    "ALTER MATERIALIZED VIEW m SET ACCESS METHOD heap, SET TABLESPACE pg_default, RESET (fillfactor), OWNER TO CURRENT_USER",
    "ALTER MATERIALIZED VIEW m RENAME COLUMN a TO b",
    "ALTER MATERIALIZED VIEW m RENAME TO n",
    "ALTER MATERIALIZED VIEW m SET SCHEMA s",
    "ALTER MATERIALIZED VIEW m DEPENDS ON EXTENSION e",
    "ALTER MATERIALIZED VIEW m NO DEPENDS ON EXTENSION e",
    "ALTER MATERIALIZED VIEW ALL IN TABLESPACE a OWNED BY CURRENT_USER, r SET TABLESPACE b NOWAIT",
  ];
  for (const form of forms) {
    const text = roundTrip(`${form};`).trim();
    assert.equal(text.replace(/\s+/g, " "), `${form};`.replace(/\s+/g, " "), form);
  }
});

test("what PostgreSQL's grammar refuses does not parse", () => {
  for (const sql of [
    "ALTER MATERIALIZED VIEW m RENAME TO n, SET SCHEMA s",
    "ALTER MATERIALIZED VIEW m SET (fillfactor = 70), RENAME TO n",
    "ALTER MATERIALIZED VIEW IF EXISTS m DEPENDS ON EXTENSION e",
    "ALTER MATERIALIZED VIEW m DEPENDS ON EXTENSION e, SET (fillfactor = 70)",
    "CREATE MATERIALIZED VIEW m TABLESPACE t USING heap AS SELECT 1 AS a",
    "CREATE MATERIALIZED VIEW m WITH (fillfactor = 70) USING heap AS SELECT 1 AS a",
    "CREATE VIEW m USING heap AS SELECT 1 AS a",
    "CREATE VIEW m TABLESPACE t AS SELECT 1 AS a",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.parse(sql)))), sql);
  }
});

test("the properties of CREATE MATERIALIZED VIEW are keys, and table defaults are absent", () => {
  const created = (sql: string) =>
    Effect.runSync(
      Effect.flatMap(dialect.parse(`CREATE MATERIALIZED VIEW m ${sql} AS SELECT 1 AS a;`), (ast) =>
        dialect.toDatabaseSchema(ast),
      ),
    ).views![0]!.options;
  assert.deepEqual(created(""), { "postgresql:materialized": true });
  assert.deepEqual(created("USING heap TABLESPACE pg_default"), {
    "postgresql:materialized": true,
  });
  assert.deepEqual(created("USING heap2"), {
    "postgresql:accessMethod": "heap2",
    "postgresql:materialized": true,
  });
  assert.deepEqual(
    created("WITH (fillfactor = 70, toast.autovacuum_enabled = false) TABLESPACE ts"),
    {
      "postgresql:materialized": true,
      "postgresql:parameters": ["fillfactor=70", "toast.autovacuum_enabled=false"],
      "postgresql:tablespace": "ts",
    },
  );
});

test("a storage parameter PostgreSQL refuses on a materialized view is refused", () => {
  for (const parameter of ["security_barrier = true", "check_option = local", "nope = 1"]) {
    const [found] = (
      Effect.runSync(
        Effect.flip(
          Effect.flatMap(
            dialect.parse(`CREATE MATERIALIZED VIEW m WITH (${parameter}) AS SELECT 1 AS a;`),
            (ast) => dialect.toDatabaseSchema(ast),
          ),
        ),
      ) as SchemaDiffError
    ).diagnostics;
    assert.equal(found!.code, "IncompatibleChange", parameter);
    assert.match(found!.message, /unrecognized parameter/, parameter);
  }
});

test("IF NOT EXISTS compares the options, not what an ALTER set later", () => {
  assert.doesNotThrow(() =>
    model(
      "ALTER MATERIALIZED VIEW v CLUSTER ON vi; CREATE MATERIALIZED VIEW IF NOT EXISTS v (x, y, z) AS SELECT a, b, c FROM t;",
    ),
  );
  assert.equal(
    diagnostics(
      "CREATE MATERIALIZED VIEW IF NOT EXISTS v (x, y, z) WITH (fillfactor = 70) AS SELECT a, b, c FROM t;",
    )[0]!.code,
    "IgnoredIfNotExists",
  );
});

test("table properties of ALTER MATERIALIZED VIEW are built as a table's are", () => {
  const set = options(
    "ALTER MATERIALIZED VIEW v SET (fillfactor = 70, autovacuum_enabled = false), SET ACCESS METHOD heap2, SET TABLESPACE ts, OWNER TO someone;",
  );
  assert.equal(set["postgresql:accessMethod"], "heap2");
  assert.deepEqual(set["postgresql:parameters"], ["autovacuum_enabled=false", "fillfactor=70"]);
  assert.equal(set["postgresql:tablespace"], "ts");
  assert.equal(set["postgresql:owner"], "someone");
  const back = options(
    "ALTER MATERIALIZED VIEW v SET (fillfactor = 70), SET ACCESS METHOD heap2, SET TABLESPACE ts, OWNER TO someone; ALTER MATERIALIZED VIEW v RESET (fillfactor), SET ACCESS METHOD DEFAULT, SET TABLESPACE pg_default, OWNER TO CURRENT_USER;",
  );
  assert.deepEqual(back, {
    "postgresql:indexes": back["postgresql:indexes"],
    "postgresql:materialized": true,
  });
  assert.equal(
    diagnostics("ALTER MATERIALIZED VIEW v SET (security_barrier = true);")[0]!.code,
    "IncompatibleChange",
  );
  assert.match(
    diagnostics("ALTER MATERIALIZED VIEW v RESET (fillfactor = 70);")[0]!.message,
    /RESET must not include values for parameters/,
  );
});

test("OWNER TO an owner word leaves the key absent", () => {
  for (const word of ["CURRENT_ROLE", "CURRENT_USER", "SESSION_USER"]) {
    assert.equal(
      options(`ALTER MATERIALIZED VIEW v OWNER TO r; ALTER MATERIALIZED VIEW v OWNER TO ${word};`)[
        "postgresql:owner"
      ],
      undefined,
    );
  }
});

test("column actions edit postgresql:columnProperties with the checks of a table column", () => {
  const found = options(
    "ALTER MATERIALIZED VIEW v ALTER COLUMN y SET STATISTICS 100, ALTER y SET STORAGE EXTERNAL, ALTER y SET COMPRESSION pglz, ALTER x SET (n_distinct = 10);",
  )["postgresql:columnProperties"] as unknown as Record<string, { kind: string }[]>;
  assert.deepEqual(Object.keys(found).sort(), ["x", "y"]);
  assert.deepEqual(
    found["y"]!.map((item) => item.kind),
    ["Storage", "Compression", "Statistics"],
  );
  assert.deepEqual(
    found["x"]!.map((item) => item.kind),
    ["Options"],
  );
  // The defaults are absent: the storage of text is EXTENDED, a statistics target of -1 is none.
  assert.equal(
    options(
      "ALTER MATERIALIZED VIEW v ALTER y SET STORAGE EXTERNAL, ALTER y SET STORAGE DEFAULT, ALTER y SET STATISTICS 5, ALTER y SET STATISTICS DEFAULT;",
    )["postgresql:columnProperties"],
    undefined,
  );
  assert.equal(
    options("ALTER MATERIALIZED VIEW v ALTER y SET STORAGE EXTENDED;")[
      "postgresql:columnProperties"
    ],
    undefined,
  );
  // A column's type decides: an integer can only be PLAIN and has no compression.
  assert.match(
    diagnostics("ALTER MATERIALIZED VIEW v ALTER x SET STORAGE EXTERNAL;")[0]!.message,
    /column data type integer can only have storage PLAIN/,
  );
  assert.match(
    diagnostics("ALTER MATERIALIZED VIEW v ALTER x SET COMPRESSION pglz;")[0]!.message,
    /column data type integer does not support compression/,
  );
  assert.match(
    diagnostics("ALTER MATERIALIZED VIEW v ALTER x SET STATISTICS -2;")[0]!.message,
    /statistics target -2 is too low/,
  );
  assert.equal(
    diagnostics("ALTER MATERIALIZED VIEW v ALTER nope SET STATISTICS 5;")[0]!.code,
    "UndeclaredColumn",
  );
});

test("CLUSTER ON checks the index of the view and a dropped or renamed index keeps it in sync", () => {
  assert.equal(options("ALTER MATERIALIZED VIEW v CLUSTER ON vi;")["postgresql:clusterOn"], "vi");
  assert.equal(
    options(
      "ALTER MATERIALIZED VIEW v CLUSTER ON vi; ALTER MATERIALIZED VIEW v SET WITHOUT CLUSTER;",
    )["postgresql:clusterOn"],
    undefined,
  );
  assert.equal(
    options("ALTER MATERIALIZED VIEW v CLUSTER ON vi; ALTER INDEX vi RENAME TO vj;")[
      "postgresql:clusterOn"
    ],
    "vj",
  );
  assert.equal(
    options("ALTER MATERIALIZED VIEW v CLUSTER ON vi; DROP INDEX vi;")["postgresql:clusterOn"],
    undefined,
  );
  assert.match(
    diagnostics("ALTER MATERIALIZED VIEW v CLUSTER ON vp;")[0]!.message,
    /cannot cluster on partial index "vp"/,
  );
  assert.equal(
    diagnostics("ALTER MATERIALIZED VIEW v CLUSTER ON nope;")[0]!.code,
    "UndeclaredIndex",
  );
});

test("DEPENDS ON EXTENSION needs a declared extension and NO removes it", () => {
  const declared = "CREATE EXTENSION pg_trgm; CREATE EXTENSION hstore;";
  assert.deepEqual(
    options(
      `${declared} ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm; ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION hstore;`,
    )["postgresql:dependsOn"],
    ["hstore", "pg_trgm"],
  );
  assert.equal(
    options(
      `${declared} ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm; ALTER MATERIALIZED VIEW v NO DEPENDS ON EXTENSION pg_trgm;`,
    )["postgresql:dependsOn"],
    undefined,
  );
  assert.equal(
    diagnostics("ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION nope;")[0]!.code,
    "UndeclaredExtension",
  );
  // The view goes with its extension.
  assert.equal(
    model(
      `${declared} ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm; DROP EXTENSION pg_trgm;`,
    ).views,
    undefined,
  );
});

test("RENAME COLUMN re-keys the column properties and the comments and rewrites the readers and the index terms", () => {
  const renamed = model(
    "ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS 5; COMMENT ON COLUMN v.y IS 'why'; CREATE VIEW r AS SELECT y FROM v; ALTER MATERIALIZED VIEW v RENAME COLUMN y TO w; ALTER MATERIALIZED VIEW v RENAME COLUMN x TO u;",
  );
  const found = renamed.views!.find((item) => item.name === "v")!;
  assert.deepEqual(found.columns, ["u", "w", "z"]);
  assert.deepEqual(Object.keys(found.options!["postgresql:columnProperties"] as object), ["w"]);
  assert.equal(found.columnComments!["w"], "why");
  const reader = renamed.views!.find((item) => item.name === "r")!;
  assert.match(JSON.stringify(reader.query), /"column":"w"/);
  const indexes = found.options!["postgresql:indexes"] as unknown as { terms: unknown }[];
  assert.match(JSON.stringify(indexes[0]!.terms), /"column":"u"/);
  assert.equal(
    diagnostics("ALTER MATERIALIZED VIEW v RENAME COLUMN x TO y;")[0]!.code,
    "DuplicateColumn",
  );
});

test("RENAME TO and SET SCHEMA move the view with its indexes, comments and readers", () => {
  const renamed = model(
    "CREATE SCHEMA s; CREATE VIEW r AS SELECT x FROM v; COMMENT ON INDEX vi IS 'idx'; ALTER MATERIALIZED VIEW v RENAME TO w; ALTER MATERIALIZED VIEW w SET SCHEMA s;",
  );
  const found = renamed.views!.find((item) => item.name === "w")!;
  assert.equal(found.identity.schema, "s");
  const indexes = found.options!["postgresql:indexes"] as unknown as {
    comment?: string;
    name: string;
  }[];
  assert.deepEqual(
    indexes.map((item) => item.name),
    ["vi", "vp"],
  );
  assert.equal(indexes[0]!.comment, "idx");
  assert.match(
    JSON.stringify(renamed.views!.find((item) => item.name === "r")!.query),
    /"table":"w"/,
  );
  assert.equal(
    diagnostics("ALTER MATERIALIZED VIEW v RENAME TO t;")[0]!.code,
    "RelationNameCollision",
  );
  assert.equal(
    diagnostics(
      "CREATE SCHEMA s; CREATE TABLE s.vi (a integer); ALTER MATERIALIZED VIEW v SET SCHEMA s;",
    )[0]!.code,
    "RelationNameCollision",
  );
});

test("ALL IN TABLESPACE moves each materialized view of the tablespace", () => {
  const moved = model(
    "ALTER MATERIALIZED VIEW v SET TABLESPACE a; CREATE MATERIALIZED VIEW w AS SELECT 1 AS n; ALTER MATERIALIZED VIEW ALL IN TABLESPACE a SET TABLESPACE b; ALTER MATERIALIZED VIEW ALL IN TABLESPACE pg_default OWNED BY nobody SET TABLESPACE c;",
  );
  assert.equal(
    moved.views!.find((item) => item.name === "v")!.options!["postgresql:tablespace"],
    "b",
  );
  assert.equal(
    moved.views!.find((item) => item.name === "w")!.options!["postgresql:tablespace"],
    undefined,
  );
  const owned = model(
    "ALTER MATERIALIZED VIEW v OWNER TO bob; ALTER MATERIALIZED VIEW ALL IN TABLESPACE pg_default OWNED BY bob SET TABLESPACE c;",
  );
  assert.equal(
    owned.views!.find((item) => item.name === "v")!.options!["postgresql:tablespace"],
    "c",
  );
});

test("a relation that is not a materialized view is refused, IF EXISTS skips a missing name only", () => {
  const sql = "CREATE VIEW pv AS SELECT a FROM t;";
  for (const target of ["pv", "t", "vi"]) {
    const [found] = diagnostics(`${sql} ALTER MATERIALIZED VIEW ${target} SET (fillfactor = 70);`);
    assert.equal(found!.code, "WrongObjectKind", target);
    assert.match(found!.message, new RegExp(`"${target}" is not a materialized view`));
  }
  assert.equal(
    diagnostics(`${sql} ALTER MATERIALIZED VIEW IF EXISTS pv SET (fillfactor = 70);`)[0]!.code,
    "WrongObjectKind",
  );
  assert.doesNotThrow(() => model("ALTER MATERIALIZED VIEW IF EXISTS nope SET (fillfactor = 70);"));
  assert.equal(
    diagnostics("ALTER MATERIALIZED VIEW nope SET (fillfactor = 70);")[0]!.code,
    "UndeclaredView",
  );
  assert.equal(
    diagnostics("CREATE VIEW pv AS SELECT 1 AS a; ALTER VIEW v SET (security_barrier = true);")[0]!
      .code,
    "WrongObjectKind",
  );
});

const everything = `CREATE EXTENSION pg_trgm;
ALTER MATERIALIZED VIEW v SET (fillfactor = 70), SET ACCESS METHOD heap2, SET TABLESPACE ts, OWNER TO bob, CLUSTER ON vi;
ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS 5, ALTER y SET STORAGE EXTERNAL, ALTER y SET COMPRESSION pglz, ALTER x SET (n_distinct = 10);
ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm;`;

test("fromDatabaseSchema writes the clauses after the view and its indexes, and reads them back", () => {
  const original = model(everything);
  const decoded = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(original))));
  const text = Effect.runSync(documentCodec.encode(decoded));
  const lines = text.split("\n").filter((line) => line !== "");
  const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
  assert.match(
    lines[at("CREATE MATERIALIZED VIEW")]!,
    /^CREATE MATERIALIZED VIEW public\.v \(x, y, z\) USING heap2 WITH \(fillfactor = 70\) TABLESPACE ts AS /,
  );
  assert.ok(at("CREATE INDEX vi") < at("ALTER MATERIALIZED VIEW public.v"), text);
  assert.match(
    text,
    /ALTER MATERIALIZED VIEW public\.v OWNER TO bob, CLUSTER ON vi, ALTER COLUMN x/,
  );
  assert.match(text, /ALTER COLUMN y SET STATISTICS 5/);
  assert.match(text, /ALTER COLUMN y SET STORAGE EXTERNAL/);
  assert.match(text, /ALTER COLUMN y SET COMPRESSION pglz/);
  assert.match(text, /ALTER COLUMN x SET \(n_distinct = 10\)/);
  assert.match(text, /ALTER MATERIALIZED VIEW public\.v DEPENDS ON EXTENSION pg_trgm/);
  assert.match(text, /OWNER TO bob/);
  const restored = Effect.runSync(dialect.toDatabaseSchema(decoded));
  assert.deepEqual(restored.views, original.views);
  const again = Effect.runSync(
    fromDatabaseSchema(JSON.parse(JSON.stringify(restored)) as DatabaseSchema),
  );
  assert.equal(Effect.runSync(documentCodec.encode(again)), text);
});

test("viewSyntax takes these keys on materialized views only", () => {
  const original = model("CREATE VIEW p AS SELECT a FROM t;");
  for (const [key, value] of [
    ["postgresql:accessMethod", "heap2"],
    ["postgresql:parameters", ["fillfactor=70"]],
    ["postgresql:tablespace", "ts"],
    ["postgresql:clusterOn", "vi"],
    ["postgresql:dependsOn", ["pg_trgm"]],
    ["postgresql:columnProperties", { a: [] }],
  ] as const) {
    const broken: DatabaseSchema = {
      ...original,
      views: original.views!.map((item) =>
        item.name === "p" ? { ...item, options: { [key]: value as never } } : item,
      ),
    };
    const error = Effect.runSync(Effect.flip(fromDatabaseSchema(broken)));
    assert.match(error.message, /is not a property of a materialized view/, key);
  }
});

test("canonicalDatabaseSchema keeps the properties and leaves the owner out", () => {
  const kept = Effect.runSync(canonicalDatabaseSchema(model(everything)));
  const found = kept.views!.find((item) => item.name === "v")!.options!;
  assert.equal(found["postgresql:owner"], undefined);
  for (const key of [
    "postgresql:accessMethod",
    "postgresql:parameters",
    "postgresql:tablespace",
    "postgresql:clusterOn",
    "postgresql:columnProperties",
    "postgresql:dependsOn",
  ]) {
    assert.notEqual(found[key], undefined, key);
  }
});

test("generate refuses a materialized view with any of these keys until PGO-05-5", () => {
  const empty = model("");
  for (const sql of [
    "ALTER MATERIALIZED VIEW v SET (fillfactor = 70);",
    "ALTER MATERIALIZED VIEW v SET ACCESS METHOD heap2;",
    "ALTER MATERIALIZED VIEW v SET TABLESPACE ts;",
    "ALTER MATERIALIZED VIEW v CLUSTER ON vi;",
    "ALTER MATERIALIZED VIEW v OWNER TO bob;",
    "ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS 5;",
  ]) {
    const after = model(sql);
    for (const [before, next] of [
      [empty, after],
      [after, empty],
    ] as const) {
      const result = Effect.runSync(
        Effect.result(lowerMigration(upMigration(before, next), before, next)),
      );
      assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError, sql);
    }
  }
});
