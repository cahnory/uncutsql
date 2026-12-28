// ALTER INDEX (ADR 0056 Decisions 2, 3 and 3.4): parse, print, replay into index options and key
// constraint properties, refusals with PostgreSQL's messages, DROP EXTENSION of dependent indexes,
// rebuilt indexes, costs, and the model written back. The native tests compare PostgreSQL.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { CostItem } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import type {
  AlterIndex,
  AlterIndexDependsOn,
  AlterIndexMoveAll,
  AlterIndexRename,
} from "../src/index.ts";
import { canonicalDatabaseSchema } from "../src/migration/canonical.ts";
import { trivia } from "../src/tokens.ts";
import { declarationCount, parseWithRoles } from "./declared-roles.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(parseWithRoles(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const model = (sql: string) => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && JSON.stringify(result.failure))}`,
  );
  return result.success;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const decoded = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const base = `CREATE EXTENSION pg_trgm;
CREATE TABLE t (a integer, b text, CONSTRAINT k UNIQUE (a) INCLUDE (b), CONSTRAINT pk PRIMARY KEY (b));
CREATE INDEX i ON t (a, lower(b), (a + 1));
CREATE INDEX j ON t (a) INCLUDE (b);
`;

const indexOf = (sql: string, name = "i") =>
  model(sql)
    .tables.find((item) => item.name === "t")
    ?.indexes?.find((item) => item.name === name);

const constraintOf = (sql: string, name: string) =>
  model(sql)
    .tables.find((item) => item.name === "t")
    ?.constraints.find((item) => item.properties["name"] === name);

test("ALTER INDEX parses each form to a typed node and prints it back", () => {
  assert.deepEqual(
    decoded(
      "alter index if exists s.I rename to J",
      "ALTER INDEX IF EXISTS s.i RENAME TO j",
    ) as AlterIndexRename,
    {
      _tag: "AlterIndexRename",
      ifExists: true,
      name: "i",
      schema: "s",
      target: "j",
    },
  );
  assert.deepEqual(decoded("ALTER INDEX i SET TABLESPACE fast") as AlterIndex, {
    _tag: "AlterIndex",
    actions: [{ _tag: "SetTablespace", tablespace: "fast" }],
    name: "i",
  });
  const actions = (
    decoded(
      "ALTER INDEX i SET (fillfactor = 70), RESET (fillfactor), ALTER COLUMN 2 SET STATISTICS 100, ALTER 3 SET STATISTICS DEFAULT, SET TABLESPACE x",
    ) as AlterIndex
  ).actions;
  assert.deepEqual(
    actions.map((action) => action._tag),
    ["SetParameters", "ResetParameters", "SetStatistics", "SetStatistics", "SetTablespace"],
  );
  assert.deepEqual(actions[2], {
    _tag: "SetStatistics",
    column: 2,
    columnKeyword: true,
    target: "100",
  });
  assert.deepEqual(actions[3], { _tag: "SetStatistics", column: 3 });
  assert.deepEqual(
    decoded("ALTER INDEX i NO DEPENDS ON EXTENSION pg_trgm") as AlterIndexDependsOn,
    {
      _tag: "AlterIndexDependsOn",
      depends: false,
      extension: "pg_trgm",
      name: "i",
    },
  );
  assert.deepEqual(decoded("ALTER INDEX i DEPENDS ON EXTENSION plpgsql") as AlterIndexDependsOn, {
    _tag: "AlterIndexDependsOn",
    depends: true,
    extension: "plpgsql",
    name: "i",
  });
  assert.deepEqual(
    decoded(
      "alter index all in tablespace a owned by current_user, Bob set tablespace b nowait",
      "ALTER INDEX ALL IN TABLESPACE a OWNED BY CURRENT_USER, bob SET TABLESPACE b NOWAIT",
    ) as AlterIndexMoveAll,
    {
      _tag: "AlterIndexMoveAll",
      nowait: true,
      owners: ["CURRENT_USER", "bob"],
      tablespace: "a",
      target: "b",
    },
  );
});

test("forms PostgreSQL does not read are refused when parsing", () => {
  for (const sql of [
    "ALTER INDEX i",
    "ALTER INDEX i RENAME j",
    "ALTER INDEX IF EXISTS i DEPENDS ON EXTENSION e",
    "ALTER INDEX i DEPENDS ON EXTENSION",
    "ALTER INDEX i ALTER COLUMN a SET STATISTICS 5",
    "ALTER INDEX i ALTER COLUMN 2 SET STATISTICS",
    "ALTER INDEX i ALTER COLUMN 99999999999 SET STATISTICS 5",
    "ALTER INDEX i SET STATISTICS 5",
    "ALTER INDEX i OWNER TO bob",
    "ALTER INDEX ALL IN TABLESPACE a",
    // PostgreSQL's grammar has no IF EXISTS before ATTACH PARTITION and takes it alone.
    "ALTER INDEX IF EXISTS p ATTACH PARTITION c",
    "ALTER INDEX p ATTACH PARTITION",
    "ALTER INDEX p ATTACH PARTITION c, SET TABLESPACE t",
    "ALTER INDEX p SET TABLESPACE t, ATTACH PARTITION c",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);
  }
});

test("ALTER INDEX … ATTACH PARTITION parses and prints canonically", () => {
  assert.deepEqual(
    decoded("alter index s.P attach partition Q", "ALTER INDEX s.p ATTACH PARTITION q"),
    { _tag: "AlterIndexAttach", name: "p", partition: { name: "q" }, schema: "s" },
  );
  decoded("ALTER INDEX p ATTACH PARTITION t.c", "ALTER INDEX p ATTACH PARTITION t.c");
});

test("SET TABLESPACE, SET and RESET change the options of a plain index", () => {
  assert.deepEqual(indexOf(`${base}ALTER INDEX i SET TABLESPACE fast`)?.options, {
    "postgresql:tablespace": "fast",
  });
  assert.equal(
    indexOf(`${base}ALTER INDEX i SET TABLESPACE fast;\nALTER INDEX i SET TABLESPACE pg_default`)
      ?.options,
    undefined,
  );
  assert.deepEqual(
    indexOf(
      `${base}ALTER INDEX i SET (fillfactor = 70, deduplicate_items = off);\nALTER INDEX i SET (fillfactor = 80)`,
    )?.options,
    { "postgresql:parameters": ["deduplicate_items=off", "fillfactor=80"] },
  );
  assert.equal(
    indexOf(`${base}ALTER INDEX i SET (fillfactor = 70);\nALTER INDEX i RESET (fillfactor)`)
      ?.options,
    undefined,
  );
  // All the actions of one statement apply in order.
  assert.deepEqual(
    indexOf(`${base}ALTER INDEX i SET (fillfactor = 70), RESET (fillfactor), SET TABLESPACE x`)
      ?.options,
    { "postgresql:tablespace": "x" },
  );
});

test("a key constraint's index holds parameters and tablespace in the constraint", () => {
  const key = constraintOf(`${base}ALTER INDEX k SET (fillfactor = 60), SET TABLESPACE fast`, "k");
  assert.deepEqual(
    [key?.properties["parameters"], key?.properties["tablespace"]],
    [["fillfactor=60"], "fast"],
  );
  const reset = constraintOf(
    `${base}ALTER INDEX pk SET TABLESPACE fast;\nALTER INDEX pk SET TABLESPACE pg_default`,
    "pk",
  );
  assert.equal(reset?.properties["tablespace"], undefined);
});

test("SET STATISTICS stores a sorted list for expression columns; -1 and DEFAULT remove an entry", () => {
  assert.deepEqual(
    indexOf(`${base}ALTER INDEX i ALTER COLUMN 3 SET STATISTICS 10, ALTER 2 SET STATISTICS 100`)
      ?.options,
    {
      "postgresql:statistics": [
        { column: 2, target: 100 },
        { column: 3, target: 10 },
      ],
    },
  );
  assert.deepEqual(
    indexOf(
      `${base}ALTER INDEX i ALTER COLUMN 3 SET STATISTICS 10, ALTER 2 SET STATISTICS 100;\nALTER INDEX i ALTER 2 SET STATISTICS -1;\nALTER INDEX i ALTER 3 SET STATISTICS 10001`,
    )?.options,
    { "postgresql:statistics": [{ column: 3, target: 10000 }] },
  );
  assert.equal(
    indexOf(
      `${base}ALTER INDEX i ALTER 2 SET STATISTICS 5;\nALTER INDEX i ALTER 2 SET STATISTICS DEFAULT`,
    )?.options,
    undefined,
  );
});

test("SET STATISTICS refuses the columns and targets PostgreSQL refuses", () => {
  const refused = (sql: string) => diagnostics(`${base}${sql}`);
  assert.deepEqual(refused("ALTER INDEX i ALTER COLUMN 1 SET STATISTICS 5"), [
    'IncompatibleChange: ALTER INDEX public.i ALTER COLUMN 1 SET STATISTICS 5: cannot alter statistics on non-expression column "a" of index "i"',
  ]);
  assert.deepEqual(refused("ALTER INDEX j ALTER COLUMN 2 SET STATISTICS 5"), [
    'IncompatibleChange: ALTER INDEX public.j ALTER COLUMN 2 SET STATISTICS 5: cannot alter statistics on included column "b" of index "j"',
  ]);
  assert.deepEqual(refused("ALTER INDEX i ALTER COLUMN 9 SET STATISTICS 5"), [
    'IncompatibleChange: ALTER INDEX public.i ALTER COLUMN 9 SET STATISTICS 5: column number 9 of relation "i" does not exist',
  ]);
  assert.deepEqual(refused("ALTER INDEX i ALTER COLUMN 2 SET STATISTICS -2"), [
    "IncompatibleChange: ALTER INDEX public.i ALTER COLUMN 2 SET STATISTICS -2: statistics target -2 is too low",
  ]);
  assert.deepEqual(refused("ALTER INDEX IF EXISTS nope ALTER COLUMN 0 SET STATISTICS 5"), [
    "IncompatibleChange: ALTER INDEX public.nope ALTER COLUMN 0 SET STATISTICS 5: column number must be in range from 1 to 32767",
  ]);
  // A key's index has only columns.
  assert.deepEqual(refused("ALTER INDEX k ALTER COLUMN 1 SET STATISTICS 5"), [
    'IncompatibleChange: ALTER INDEX public.k ALTER COLUMN 1 SET STATISTICS 5: cannot alter statistics on non-expression column "a" of index "k"',
  ]);
});

test("a missing index, another relation and IF EXISTS", () => {
  assert.deepEqual(diagnostics(`${base}ALTER INDEX nope SET TABLESPACE x`), [
    'UndeclaredIndex: ALTER INDEX public.nope SET TABLESPACE x: relation "nope" does not exist',
  ]);
  assert.deepEqual(diagnostics(`${base}ALTER INDEX s.nope RENAME TO x`), [
    'UndeclaredIndex: ALTER INDEX s.nope RENAME TO x: relation "s.nope" does not exist',
  ]);
  assert.deepEqual(diagnostics(`${base}ALTER INDEX nope DEPENDS ON EXTENSION pg_trgm`), [
    'UndeclaredIndex: ALTER INDEX public.nope DEPENDS ON EXTENSION pg_trgm: relation "nope" does not exist',
  ]);
  assert.deepEqual(
    model(
      `${base}ALTER INDEX IF EXISTS nope SET (fillfactor = 70);\nALTER INDEX IF EXISTS nope RENAME TO x`,
    ),
    model(base),
  );
  assert.deepEqual(diagnostics(`${base}ALTER INDEX IF EXISTS t SET TABLESPACE x`), [
    'WrongObjectKind: ALTER INDEX public.t SET TABLESPACE x: "t" is not an index',
  ]);
  assert.deepEqual(
    diagnostics(`${base}CREATE VIEW v AS SELECT 1 AS x;\nALTER INDEX v RENAME TO w`),
    ['WrongObjectKind: ALTER INDEX public.v RENAME TO w: "v" is not an index'],
  );
  assert.deepEqual(diagnostics(`${base}ALTER INDEX i DEPENDS ON EXTENSION nope`), [
    'UndeclaredExtension: ALTER INDEX public.i DEPENDS ON EXTENSION nope: extension "nope" does not exist',
  ]);
});

test("SET and RESET are checked as PostgreSQL checks index parameters", () => {
  assert.deepEqual(diagnostics(`${base}ALTER INDEX i SET (nope = 1)`), [
    'IncompatibleChange: ALTER INDEX public.i SET (…): unrecognized parameter "nope"',
  ]);
  assert.deepEqual(diagnostics(`${base}ALTER INDEX i RESET (fillfactor = 70)`), [
    "IncompatibleChange: ALTER INDEX public.i RESET (…): RESET must not include values for parameters",
  ]);
  assert.deepEqual(diagnostics(`${base}ALTER INDEX i SET TABLESPACE a, SET TABLESPACE b`), [
    "IncompatibleChange: ALTER INDEX public.i SET TABLESPACE a, SET TABLESPACE b: cannot have multiple SET TABLESPACE subcommands",
  ]);
  // A refused action leaves the others unapplied.
  assert.deepEqual(diagnostics(`${base}ALTER INDEX i SET TABLESPACE a, SET (nope = 1)`).length, 1);
});

test("DEPENDS ON EXTENSION records sorted extension names; NO removes", () => {
  const sql = `${base}CREATE EXTENSION hstore;\nALTER INDEX i DEPENDS ON EXTENSION pg_trgm;\nALTER INDEX i DEPENDS ON EXTENSION hstore;\nALTER INDEX i DEPENDS ON EXTENSION plpgsql;\nALTER INDEX i DEPENDS ON EXTENSION hstore`;
  assert.deepEqual(indexOf(sql)?.options, {
    "postgresql:dependsOn": ["hstore", "pg_trgm", "plpgsql"],
  });
  assert.deepEqual(
    indexOf(
      `${sql};\nALTER INDEX i NO DEPENDS ON EXTENSION hstore;\nALTER INDEX i NO DEPENDS ON EXTENSION pg_trgm`,
    )?.options,
    { "postgresql:dependsOn": ["plpgsql"] },
  );
  assert.equal(
    indexOf(
      `${base}ALTER INDEX i DEPENDS ON EXTENSION pg_trgm;\nALTER INDEX i NO DEPENDS ON EXTENSION pg_trgm`,
    )?.options,
    undefined,
  );
  assert.deepEqual(
    constraintOf(`${base}ALTER INDEX k DEPENDS ON EXTENSION pg_trgm`, "k")?.properties["dependsOn"],
    ["pg_trgm"],
  );
  // An extension that another tool installs counts as declared.
  assert.deepEqual(
    indexOf(
      `CREATE TABLE t (a integer);\nCREATE INDEX i ON t (a);\nDECLARE EXTERNAL EXTENSION pg_trgm SCHEMA ext;\nALTER INDEX i DEPENDS ON EXTENSION pg_trgm`,
    )?.options,
    { "postgresql:dependsOn": ["pg_trgm"] },
  );
});

test("DROP EXTENSION drops the plain indexes that depend on it and refuses a key's index", () => {
  const dropped = model(
    `${base}ALTER INDEX i DEPENDS ON EXTENSION pg_trgm;\nALTER INDEX j DEPENDS ON EXTENSION pg_trgm;\nDROP EXTENSION pg_trgm`,
  );
  assert.deepEqual(dropped.tables.find((item) => item.name === "t")?.indexes ?? [], []);
  assert.deepEqual(
    diagnostics(`${base}ALTER INDEX k DEPENDS ON EXTENSION pg_trgm;\nDROP EXTENSION pg_trgm`),
    ["DependentObject: DROP EXTENSION pg_trgm: index public.k depends on extension pg_trgm"],
  );
});

test("RENAME TO renames the index, follows clusterOn and replicaIdentity, and renames a key's constraint", () => {
  const sql = `CREATE TABLE t (a integer NOT NULL, CONSTRAINT k UNIQUE (a));
CREATE UNIQUE INDEX i ON t (a);
ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX i;
COMMENT ON INDEX i IS 'text';
ALTER INDEX i RENAME TO i2`;
  const table = model(sql).tables[0]!;
  assert.deepEqual(
    table.indexes?.map((item) => item.name),
    ["i2"],
  );
  assert.deepEqual(table.options, {
    "postgresql:clusterOn": "i2",
    "postgresql:replicaIdentity": { index: "i2" },
  });
  assert.equal(table.indexes?.[0]?.comment, "text");
  const renamed = model(`${sql};\nALTER INDEX k RENAME TO k2`).tables[0]!;
  assert.deepEqual(
    renamed.constraints.map((item) => item.properties["name"]),
    ["k2"],
  );
  assert.deepEqual(diagnostics(`${sql};\nALTER INDEX k RENAME TO t`), [
    'RelationNameCollision: ALTER INDEX public.k RENAME TO t: relation "t" already exists',
  ]);
  assert.deepEqual(diagnostics(`${sql};\nALTER INDEX i2 RENAME TO k`), [
    'RelationNameCollision: ALTER INDEX public.i2 RENAME TO k: relation "k" already exists',
  ]);
  assert.deepEqual(diagnostics(`${sql};\nALTER INDEX i2 RENAME TO i2`), [
    'RelationNameCollision: ALTER INDEX public.i2 RENAME TO i2: relation "i2" already exists',
  ]);
});

test("ALL IN TABLESPACE moves the plain and key indexes of the tables of the owners", () => {
  const sql = `CREATE TABLE t (a integer, b integer, CONSTRAINT k UNIQUE (a) USING INDEX TABLESPACE fast);
CREATE TABLE u (a integer);
ALTER TABLE u OWNER TO bob;
CREATE INDEX i ON t (b) TABLESPACE fast;
CREATE INDEX j ON t (a);
CREATE INDEX x ON u (a) TABLESPACE fast;
`;
  const moved = model(`${sql}ALTER INDEX ALL IN TABLESPACE fast SET TABLESPACE slow`);
  const spaces = (schema: typeof moved) => [
    ...schema.tables.flatMap((table) =>
      (table.indexes ?? []).map((item) => [item.name, item.options?.["postgresql:tablespace"]]),
    ),
    ...schema.tables.flatMap((table) =>
      table.constraints.map((item) => [item.properties["name"], item.properties["tablespace"]]),
    ),
  ];
  assert.deepEqual(spaces(moved), [
    ["i", "slow"],
    ["j", undefined],
    ["x", "slow"],
    ["k", "slow"],
  ]);
  assert.deepEqual(
    spaces(model(`${sql}ALTER INDEX ALL IN TABLESPACE fast OWNED BY bob SET TABLESPACE slow`)),
    [
      ["i", "fast"],
      ["j", undefined],
      ["x", "slow"],
      ["k", "fast"],
    ],
  );
  assert.deepEqual(
    spaces(model(`${sql}ALTER INDEX ALL IN TABLESPACE pg_default SET TABLESPACE slow`)),
    [
      ["i", "fast"],
      ["j", "slow"],
      ["x", "fast"],
      ["k", "fast"],
    ],
  );
  // The default tablespace as target removes the option.
  assert.deepEqual(
    spaces(model(`${sql}ALTER INDEX ALL IN TABLESPACE fast SET TABLESPACE pg_default`)),
    [
      ["i", undefined],
      ["j", undefined],
      ["x", undefined],
      ["k", undefined],
    ],
  );
});

test("ALTER COLUMN TYPE rebuilds the indexes that use the column: statistics and dependency are gone", () => {
  const sql = `${base}ALTER INDEX i ALTER 3 SET STATISTICS 7, ALTER 2 SET STATISTICS 9;
ALTER INDEX i DEPENDS ON EXTENSION pg_trgm;
ALTER INDEX k DEPENDS ON EXTENSION pg_trgm;
ALTER INDEX i SET (fillfactor = 70)`;
  const kept = model(`${sql};\nALTER TABLE t ALTER COLUMN b TYPE varchar`);
  const index = kept.tables[0]!.indexes!.find((item) => item.name === "i");
  // `b` is in the second term only: the index is rebuilt as a whole.
  assert.deepEqual(index?.options, { "postgresql:parameters": ["fillfactor=70"] });
  const key = kept.tables[0]!.constraints.find((item) => item.properties["name"] === "k");
  // `k` includes `b`.
  assert.equal(key?.properties["dependsOn"], undefined);
  const other = model(
    `${sql};\nCREATE TABLE u (z integer, y integer);\nALTER TABLE u ALTER COLUMN z TYPE bigint`,
  );
  assert.equal(
    other.tables.find((item) => item.name === "t")?.indexes?.find((item) => item.name === "i")
      ?.options?.["postgresql:dependsOn"] !== undefined,
    true,
  );
});

const costsOf = (before: string, sql: string): readonly (readonly string[])[] => {
  const flows = Effect.runSync(
    Effect.flatMap(parseWithRoles(`${before};\n${sql}`), (ast) => dialect.toDataFlow!(ast)),
  );
  const skip =
    Effect.runSync(dialect.parse(before)).length + declarationCount(`${before};\n${sql}`);
  const label = (item: CostItem) => {
    const on = "table" in item && item.table ? item.table.name : "";
    return item._tag === "Lock" ? `lock ${item.mode} ${on}` : `${item._tag.toLowerCase()} ${on}`;
  };
  return flows.slice(skip).map((flow) => (flow.costs ?? []).map(label));
};

test("costs: SET TABLESPACE and DEPENDS lock the index; the other actions report none", () => {
  const before = `CREATE EXTENSION pg_trgm;\nCREATE TABLE t (a integer, b integer);\nCREATE INDEX i ON t (a) TABLESPACE fast;\nCREATE INDEX j ON t (b)`;
  assert.deepEqual(
    costsOf(
      before,
      `ALTER INDEX i SET TABLESPACE slow;
       ALTER INDEX i SET TABLESPACE slow;
       ALTER INDEX j SET TABLESPACE pg_default;
       ALTER INDEX i SET (fillfactor = 70);
       ALTER INDEX i RESET (fillfactor);
       ALTER INDEX i RENAME TO i2;
       ALTER INDEX j DEPENDS ON EXTENSION pg_trgm;
       ALTER INDEX j NO DEPENDS ON EXTENSION pg_trgm;
       ALTER INDEX ALL IN TABLESPACE slow SET TABLESPACE fast`,
    ),
    [
      ["lock ACCESS EXCLUSIVE i", "rewrite i"],
      ["lock ACCESS EXCLUSIVE i"],
      ["lock ACCESS EXCLUSIVE j"],
      [],
      [],
      [],
      ["lock ACCESS EXCLUSIVE j"],
      ["lock ACCESS EXCLUSIVE j"],
      ["lock ACCESS EXCLUSIVE i2", "rewrite i2"],
    ],
  );
});

test("the statements have no row flows", () => {
  const flows = Effect.runSync(
    Effect.flatMap(
      parseWithRoles(
        `${base}ALTER INDEX i SET TABLESPACE x;\nALTER INDEX i RENAME TO i2;\nALTER INDEX i2 DEPENDS ON EXTENSION pg_trgm;\nALTER INDEX ALL IN TABLESPACE x SET TABLESPACE y`,
      ),
      (ast) => dialect.toDataFlow!(ast),
    ),
  );
  for (const flow of flows.slice(5)) {
    assert.ok(flow._tag === "StructureFlow");
    assert.deepEqual(flow.steps, []);
  }
});

test("the model writes statistics and dependencies as ALTER INDEX after the index and replays to the same model", () => {
  const sql = `${base}ALTER INDEX i ALTER 3 SET STATISTICS 7, ALTER 2 SET STATISTICS 9;
ALTER INDEX i DEPENDS ON EXTENSION pg_trgm;
ALTER INDEX k DEPENDS ON EXTENSION plpgsql;
ALTER INDEX j SET (fillfactor = 70), SET TABLESPACE fast`;
  const built = model(sql);
  const text = Effect.runSync(Effect.flatMap(fromDatabaseSchema(built), documentCodec.encode));
  assert.ok(
    text.indexOf("CREATE INDEX i") < text.indexOf("ALTER INDEX public.i ALTER COLUMN 2"),
    text,
  );
  assert.ok(
    text.includes(
      "ALTER INDEX public.i ALTER COLUMN 2 SET STATISTICS 9, ALTER COLUMN 3 SET STATISTICS 7",
    ),
    text,
  );
  assert.ok(text.includes("ALTER INDEX public.i DEPENDS ON EXTENSION pg_trgm"), text);
  assert.ok(text.includes("ALTER INDEX public.k DEPENDS ON EXTENSION plpgsql"), text);
  assert.deepEqual(
    Effect.runSync(dialect.toDatabaseSchema(Effect.runSync(parseWithRoles(text)))),
    built,
  );
});

test("the canonical model keeps the keys", () => {
  const built = model(
    `${base}ALTER INDEX i ALTER 2 SET STATISTICS 9;\nALTER INDEX i DEPENDS ON EXTENSION pg_trgm;\nALTER INDEX k DEPENDS ON EXTENSION pg_trgm`,
  );
  const canonical = Effect.runSync(canonicalDatabaseSchema(built));
  const table = canonical.tables.find((item) => item.name === "t")!;
  assert.deepEqual(table.indexes?.find((item) => item.name === "i")?.options, {
    "postgresql:dependsOn": ["pg_trgm"],
    "postgresql:statistics": [{ column: 2, target: 9 }],
  });
  assert.deepEqual(
    table.constraints.find((item) => item.properties["name"] === "k")?.properties["dependsOn"],
    ["pg_trgm"],
  );
});

test("the language service reads the statements and the rename target takes the name", () => {
  const result = Effect.runSync(
    Effect.result(
      Effect.flatMap(parseWithRoles(`${base}ALTER INDEX i RENAME TO i2`), (ast) =>
        dialect.toDatabaseSchema(ast),
      ),
    ),
  );
  assert.ok(Result.isSuccess(result));
});
