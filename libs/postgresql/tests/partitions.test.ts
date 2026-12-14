// Partitions (ADR 0056 Decisions 5.2, 5.3, 5.7 and 5.10, PGT-08-3): `CREATE TABLE … PARTITION OF` parses and prints
// canonically, replays with the marks and the bound checks of PostgreSQL, is written back and refused by `generate`, and
// DROP TABLE takes the partitions of a partitioned table. `tests/native/partitions.ts` compares the same forms with
// PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import {
  dialect,
  fromDatabaseSchema,
  languageService,
  lowerMigration,
  schema,
} from "../src/index.ts";
import type { CreateTable, CreateTemporaryTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { drops, forms, refusals } from "./fixtures/partition-of-cases.ts";
import { modelOf, upMigration } from "./workflow.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelFor = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${Result.isFailure(result) ? JSON.stringify(result.failure) : ""}`,
  );
  return result.success;
};

const tableOf = (sql: string, name: string): DatabaseTable => {
  const found = modelFor(sql).tables.find((item) => item.name === name);
  assert.ok(found, `${name} in ${sql}`);
  return found;
};

const failures = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  const { diagnostics } = result.failure as {
    diagnostics?: readonly { code: string; message: string }[];
  };
  assert.ok(diagnostics, `${sql} does not parse: ${JSON.stringify(result.failure)}`);
  return diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(
    printed
      .trim()
      .replace(/;$/, "")
      .replaceAll(/\n\s*/g, " ")
      .replaceAll("( ", "(")
      .replaceAll(" )", ")"),
    expected,
  );
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const parseFails = (sql: string) =>
  Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql))));

const marks = (table: DatabaseTable) => ({
  columns: table.columns.map((column) => [
    column.name,
    column.constraints
      .filter((item) => ["Inherited", "NotNull", "Check"].includes(item.kind))
      .map((item) => [
        item.kind,
        item.properties["count"],
        item.properties["inherited"],
        item.properties["local"],
      ]),
  ]),
});

test("the bounds of PARTITION OF parse and print canonically", () => {
  roundTrip("CREATE TABLE c PARTITION OF p FOR VALUES IN (1, 'x', NULL)");
  roundTrip("CREATE TABLE c PARTITION OF p FOR VALUES FROM (1, MINVALUE) TO (2, MAXVALUE)");
  roundTrip("CREATE TABLE c PARTITION OF p FOR VALUES FROM (1 + 1) TO (-5)");
  roundTrip("CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 4, REMAINDER 1)");
  roundTrip("CREATE TABLE c PARTITION OF s.p DEFAULT");
  roundTrip(
    "CREATE TABLE c PARTITION OF p FOR VALUES WITH (REMAINDER 1, MODULUS 4)",
    "CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 4, REMAINDER 1)",
  );
  roundTrip(
    "create table c partition of p for values from (minvalue) to (maxvalue)",
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (MINVALUE) TO (MAXVALUE)",
  );
  const created = roundTrip(
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (MINVALUE, 1) TO (2, MAXVALUE)",
  ) as CreateTable;
  assert.deepEqual(created.partitionOf?.parent, { name: "p" });
  assert.equal(created.partitionOf?.bound._tag, "Range");
  assert.deepEqual(
    created.partitionOf?.bound._tag === "Range" &&
      created.partitionOf.bound.from.map((item) => item._tag),
    ["MinValue", "NumericLiteral"],
  );
});

test("column options, table constraints and the trailing clauses of PARTITION OF", () => {
  const created = roundTrip(
    "CREATE UNLOGGED TABLE IF NOT EXISTS s.c PARTITION OF s.p (a WITH OPTIONS NOT NULL DEFAULT 1, b DEFAULT 'x', CONSTRAINT k CHECK (a > 0)) FOR VALUES IN (1) PARTITION BY LIST (b) USING heap WITH (fillfactor = 70) TABLESPACE x",
  ) as CreateTable;
  assert.deepEqual(
    created.elements.map((item) => item._tag),
    ["ColumnOptions", "ColumnOptions", "Check"],
  );
  assert.equal(created.partitionBy?.strategy, "list");
  assert.equal(created.unlogged, true);
  const temporary = roundTrip(
    "CREATE TEMP TABLE c PARTITION OF p FOR VALUES IN (1) ON COMMIT PRESERVE ROWS",
  ) as CreateTemporaryTable;
  assert.equal(temporary.table.partitionOf?.bound._tag, "In");
  roundTrip(
    "CREATE TABLE c PARTITION OF p FOR VALUES IN (1) WITHOUT OIDS",
    "CREATE TABLE c PARTITION OF p FOR VALUES IN (1) WITHOUT OIDS",
  );
  assert.equal(
    "partitionOf" in (Effect.runSync(documentCodec.decode("CREATE TABLE t ()"))[0] as object),
    false,
  );
});

test("PARTITION OF takes no column type, LIKE, INHERITS, empty list or incomplete bound", () => {
  for (const sql of [
    "CREATE TABLE c PARTITION OF p (a integer) FOR VALUES IN (1)",
    "CREATE TABLE c PARTITION OF p (LIKE q) FOR VALUES IN (1)",
    "CREATE TABLE c PARTITION OF p () FOR VALUES IN (1)",
    "CREATE TABLE c PARTITION OF p FOR VALUES IN (1) INHERITS (q)",
    "CREATE TABLE c PARTITION OF p",
    "CREATE TABLE c PARTITION OF p FOR VALUES IN ()",
    "CREATE TABLE c PARTITION OF p FOR VALUES IN (SELECT 1)",
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (1)",
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO ()",
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (MINVALUE + 1) TO (2)",
    "CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 4)",
    "CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS -4, REMAINDER 1)",
    "CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 4.5, REMAINDER 1)",
    "CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 99999999999, REMAINDER 1)",
    "CREATE TABLE c PARTITION OF p FOR VALUES WITH (SIZE 4)",
    "CREATE TABLE c PARTITION OF p FOR VALUES",
    "CREATE TABLE c (a integer) PARTITION OF p FOR VALUES IN (1)",
  ]) {
    assert.ok(parseFails(sql), sql);
  }
});

test("a partition has its parent's columns in its order, with the marks PostgreSQL gives", () => {
  const table = tableOf(
    "CREATE TABLE p (a integer NOT NULL DEFAULT 1, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1, 2, 1)",
    "c",
  );
  assert.deepEqual(marks(table), {
    columns: [
      [
        "a",
        [
          ["Inherited", 1, undefined, undefined],
          ["NotNull", undefined, 1, undefined],
        ],
      ],
      ["b", [["Inherited", 1, undefined, undefined]]],
    ],
  });
  assert.deepEqual(
    table.constraints.map((item) => [
      item.properties["name"],
      item.properties["inherited"],
      item.properties["local"],
    ]),
    [["pc", 1, undefined]],
  );
  assert.deepEqual(table.options, {
    "postgresql:partitionOf": { bound: { in: ["1", "2"] }, name: "p", schema: "public" },
  });
  // The default is the parent's.
  assert.ok(table.columns[0]!.constraints.some((item) => item.kind === "Default"));
});

test("the elements of a partition are its own: defaults, NOT NULL and CHECK as PostgreSQL stores them", () => {
  const own = tableOf(
    "CREATE TABLE p (a integer NOT NULL, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (a NOT NULL, b NOT NULL DEFAULT 'x' CHECK (b <> ''), CONSTRAINT pc CHECK (a > 0), CONSTRAINT k CHECK (a < 9)) FOR VALUES IN (1)",
    "c",
  );
  const a = own.columns.find((column) => column.name === "a")!;
  assert.deepEqual(a.constraints.find((item) => item.kind === "NotNull")?.properties, {
    inherited: 1,
    local: true,
  });
  const b = own.columns.find((column) => column.name === "b")!;
  assert.deepEqual(b.constraints.find((item) => item.kind === "Inherited")?.properties, {
    count: 1,
  });
  assert.deepEqual(b.constraints.find((item) => item.kind === "NotNull")?.properties, {});
  assert.ok(b.constraints.some((item) => item.kind === "Default"));
  assert.ok(b.constraints.some((item) => item.kind === "Check"));
  // The CHECK that merges with the parent's is not local; the partition's own has no marks.
  const pc = own.constraints.find((item) => item.properties["name"] === "pc")!;
  assert.equal(pc.properties["inherited"], 1);
  assert.equal(pc.properties["local"], undefined);
  const k = own.constraints.find((item) => item.properties["name"] === "k")!;
  assert.equal(k.properties["inherited"], undefined);
});

test("a partitioned partition holds its key and its link", () => {
  const sql =
    "CREATE TABLE p (a integer NOT NULL, b text) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY RANGE (b); CREATE TABLE d PARTITION OF c FOR VALUES FROM ('a') TO ('m')";
  const c = tableOf(sql, "c");
  assert.deepEqual(Object.keys(c.options ?? {}).toSorted(), [
    "postgresql:partitionBy",
    "postgresql:partitionOf",
  ]);
  assert.deepEqual(tableOf(sql, "d").options, {
    "postgresql:partitionOf": {
      bound: { from: ["'a'"], to: ["'m'"] },
      name: "c",
      schema: "public",
    },
  });
});

test("bounds are stored as pg_get_expr prints them", () => {
  const bound = (type: string, sql: string, strategy = "LIST") =>
    tableOf(
      `CREATE TABLE p (a ${type}) PARTITION BY ${strategy} (a); CREATE TABLE c PARTITION OF p ${sql}`,
      "c",
    ).options?.["postgresql:partitionOf"] as { bound: unknown };
  assert.deepEqual(bound("integer", "FOR VALUES IN (-5, +6, 2.5, '7', 1e2, 3, NULL, 3)").bound, {
    in: ["'-5'", "6", "3", "7", "100", "NULL"],
  });
  assert.deepEqual(bound("smallint", "FOR VALUES IN (6)").bound, { in: ["'6'"] });
  assert.deepEqual(bound("bigint", "FOR VALUES IN (6)").bound, { in: ["'6'"] });
  assert.deepEqual(bound("text", "FOR VALUES IN ('x', 'it''s', 5, 1.50, true)").bound, {
    in: ["'x'", "'it''s'", "'5'", "'1.50'", "'true'"],
  });
  assert.deepEqual(bound("boolean", "FOR VALUES IN (true, 'f')").bound, { in: ["true", "false"] });
  assert.deepEqual(bound("integer", "FOR VALUES FROM (MINVALUE) TO (MAXVALUE)", "RANGE").bound, {
    from: ["MINVALUE"],
    to: ["MAXVALUE"],
  });
  assert.equal(bound("integer", "DEFAULT").bound, "default");
  // A bound the model does not evaluate is stored as the print of its expression.
  assert.deepEqual(bound("integer", "FOR VALUES IN (3 + 1)").bound, { in: ["3 + 1"] });
  assert.deepEqual(bound("date", "FOR VALUES IN ('2024-01-01')").bound, { in: ["'2024-01-01'"] });
});

test("a bound that is not a literal is accepted without the overlap check", () => {
  const sql =
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (3 + 1); CREATE TABLE d PARTITION OF p FOR VALUES IN (4)";
  assert.ok(Result.isSuccess(replay(sql)));
  const dates =
    "CREATE TABLE p (a date) PARTITION BY RANGE (a); CREATE TABLE c PARTITION OF p FOR VALUES FROM ('2024-01-01') TO ('2025-01-01'); CREATE TABLE d PARTITION OF p FOR VALUES FROM ('2024-06-01') TO ('2026-01-01')";
  assert.ok(Result.isSuccess(replay(dates)));
});

test("IF NOT EXISTS over an existing partition keeps it and checks nothing", () => {
  const sql =
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE IF NOT EXISTS c PARTITION OF p FOR VALUES IN (1)";
  assert.ok(Result.isSuccess(replay(sql)));
  const different = failures(
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE IF NOT EXISTS c PARTITION OF p FOR VALUES IN (2)",
  );
  assert.deepEqual(
    different.map((item) => item.split(":")[0]),
    ["IgnoredIfNotExists"],
  );
});

for (const [name, sql, expected, sameMessage] of refusals) {
  test(`${name} is refused with PostgreSQL's message`, () => {
    const found = failures(sql).at(-1)!;
    const [, code, message] = /^(\w+): .*?\b(?:public|pg_temp)\.\w+[^:]*: (.*)$/.exec(expected)!;
    assert.ok(found.startsWith(`${code}: `), `${found} is not ${expected}`);
    if (sameMessage !== false) {
      assert.ok(found.endsWith(`: ${message}`), `${found} is not ${expected}`);
    }
  });
}

test("a partition is not a parent for INHERITS and keeps no inheritance entry", () => {
  const table = tableOf(
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1)",
    "c",
  );
  assert.equal(table.options?.["postgresql:inherits"], undefined);
  assert.ok(
    failures(
      "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c (a integer) INHERITS (p)",
    )
      .at(-1)!
      .endsWith('cannot inherit from partitioned table "p"'),
  );
});

test("DROP TABLE of a partitioned table drops its partitions, a partition drops alone", () => {
  for (const [name, sql] of drops) {
    assert.ok(Result.isSuccess(replay(sql)), `${name}: ${sql}`);
  }
  const names = (sql: string) => modelFor(sql).tables.map((item) => item.name);
  const tree =
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY LIST (a); CREATE TABLE d PARTITION OF c FOR VALUES IN (1); CREATE TABLE e PARTITION OF p FOR VALUES IN (2); ";
  assert.deepEqual(names(`${tree}DROP TABLE p`), []);
  assert.deepEqual(names(`${tree}DROP TABLE c`), ["p", "e"]);
  assert.deepEqual(names(`${tree}DROP TABLE d`), ["p", "c", "e"]);
  // The view of a partition holds the drop back without CASCADE and goes with it with CASCADE.
  const view = `${tree}CREATE VIEW v AS SELECT a FROM d; `;
  assert.ok(failures(`${view}DROP TABLE p`).at(-1)!.startsWith("DependentObject:"));
  assert.deepEqual(modelFor(`${view}DROP TABLE p CASCADE`).views ?? [], []);
});

test("the data flow of a partition is TableCreated, and DROP TABLE drops each partition", () => {
  const steps = (sql: string) => {
    const result = Effect.runSync(
      Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast))),
    );
    assert.ok(Result.isSuccess(result), JSON.stringify(result));
    return result.success;
  };
  const text = JSON.stringify(
    steps(
      "CREATE TABLE p (a integer DEFAULT 1) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (a NOT NULL) FOR VALUES IN (1); DROP TABLE p",
    ),
  );
  assert.ok(text.includes('"TableCreated"'), text);
  assert.equal(text.match(/"TableDropped"/g)?.length, 2, text);
  assert.ok(text.includes('"name":"c"'), text);
});

test("RENAME TO and SET SCHEMA of a parent rewrite the link of its partitions", () => {
  const sql =
    "CREATE SCHEMA s; CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1); ALTER TABLE p RENAME TO q; ALTER TABLE q SET SCHEMA s";
  assert.deepEqual(tableOf(sql, "c").options?.["postgresql:partitionOf"], {
    bound: { in: ["1"] },
    name: "q",
    schema: "s",
  });
  // A table renamed under a partition keeps the link of that partition.
  const renamed = tableOf(
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1); ALTER TABLE c RENAME TO d",
    "d",
  );
  assert.equal(((renamed.options ?? {})["postgresql:partitionOf"] as { name: string }).name, "p");
});

test("a temporary partition of a temporary parent replays and checks its bound", () => {
  assert.ok(
    Result.isSuccess(
      replay(
        "CREATE TEMP TABLE p (a integer) PARTITION BY LIST (a); CREATE TEMP TABLE c PARTITION OF p (a NOT NULL) FOR VALUES IN (1) ON COMMIT PRESERVE ROWS; CREATE TEMP TABLE d PARTITION OF p FOR VALUES IN (2) PARTITION BY LIST (a); CREATE TEMP TABLE e PARTITION OF d DEFAULT; DROP TABLE p",
      ),
    ),
  );
  // The tree is gone with its parent.
  assert.ok(
    Result.isSuccess(
      replay(
        "CREATE TEMP TABLE p (a integer) PARTITION BY LIST (a); CREATE TEMP TABLE c PARTITION OF p FOR VALUES IN (1); DROP TABLE p; CREATE TEMP TABLE c (a integer)",
      ),
    ),
  );
});

test("fromDatabaseSchema writes partitions after their parents with only what they declare", () => {
  const model = modelFor(
    "CREATE TABLE p (a integer NOT NULL, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (a WITH OPTIONS DEFAULT 5, CONSTRAINT k CHECK (a > 0)) FOR VALUES IN (1) PARTITION BY LIST (b); CREATE TABLE z PARTITION OF c DEFAULT",
  );
  // The partition is listed before its parent, which the output must reorder.
  const reversed = { ...model, tables: [...model.tables].reverse() };
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(reversed))), documentCodec.encode),
  ).replaceAll(/\s+/g, " ");
  assert.ok(
    written.indexOf("CREATE TABLE public.p") < written.indexOf("CREATE TABLE public.c") &&
      written.indexOf("CREATE TABLE public.c") < written.indexOf("CREATE TABLE public.z"),
    written,
  );
  assert.ok(
    written.includes(
      "CREATE TABLE public.c PARTITION OF public.p ( a WITH OPTIONS DEFAULT 5, CONSTRAINT k CHECK (a > 0) ) FOR VALUES IN (1) PARTITION BY LIST (b);",
    ),
    written,
  );
  assert.ok(written.includes("CREATE TABLE public.z PARTITION OF public.c DEFAULT;"), written);
  // What the parent gives alone is not written: not the NOT NULL, not the inherited CHECK.
  assert.equal(written.split("pc").length, 2, written);
  assert.deepEqual(modelFor(written.replaceAll("public.", "")), model);
});

test("every form written back replays as itself", () => {
  for (const [name, sql] of forms) {
    const model = modelFor(sql);
    const written = Effect.runSync(
      Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documentCodec.encode),
    );
    assert.deepEqual(modelFor(written), model, `${name}\n${written}`);
  }
});

test("generate refuses a model that holds a partition with UnsupportedTableOption", () => {
  const parent = "CREATE TABLE p (a integer) PARTITION BY LIST (a)";
  const withPartition = `${parent}; CREATE TABLE c PARTITION OF p FOR VALUES IN (1)`;
  const refused = (before: string, after: string) => {
    const from = modelOf(before);
    const to = modelOf(after);
    return Effect.runSync(Effect.result(lowerMigration(upMigration(from, to), from, to)));
  };
  for (const [before, after] of [
    [parent, withPartition],
    [withPartition, parent],
    [withPartition, `${withPartition}; CREATE TABLE o (a integer)`],
  ] as const) {
    const result = refused(before, after);
    assert.ok(Result.isFailure(result), `${before} -> ${after}`);
    const { diagnostics } = result.failure as {
      diagnostics: readonly { code: string; message: string }[];
    };
    assert.ok(
      diagnostics.some(
        (item) =>
          item.code === "UnsupportedTableOption" &&
          item.message.includes("postgresql:partitionOf") &&
          item.message.includes("public.c"),
      ),
      JSON.stringify(diagnostics),
    );
  }
  // Without a partition, generate is unchanged.
  assert.ok(Result.isSuccess(refused(parent, `${parent}; CREATE TABLE o (a integer)`)));
});

test("the language service resolves the parent of a partition as a table", () => {
  const source =
    "CREATE TABLE parent_table (a int) PARTITION BY LIST (a);\nCREATE TABLE part PARTITION OF parent_table FOR VALUES IN (1);";
  const analysis = languageService.analyze(source);
  const at = source.lastIndexOf("parent_table");
  const found = analysis.references
    .concat(analysis.occurrences ?? [])
    .some((item) => item.start === at && source.slice(item.start, item.end) === "parent_table");
  assert.ok(found, JSON.stringify(analysis.references));
  const partial = "CREATE TABLE parent_table (a int);\nCREATE TABLE part PARTITION OF par";
  const completion = languageService.complete!(partial, partial.length)!;
  assert.equal(completion.expected, "table");
});
