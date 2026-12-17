// CREATE INDEX of ADR 0003 Decision 3: forms, term ordering, collation and nulls, expression and
// function terms, partial indexes, rejections and canonical formatting.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";

import {
  canonicalDatabaseSchema,
  createIndex,
  fromDatabaseSchema,
  grammar,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import type { CreateIndex } from "../src/index.ts";
import { sameIndexDefinition } from "../src/migration/canonical.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const indexes = document(createIndex, trivia);

/** decode → encode gives `expected`, which reads back to the same AST, also after JSON. */
const roundTrip = (source: string, expected: string): CreateIndex => {
  const value = run(indexes.decode(source));
  const rendered = run(indexes.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(indexes.decode(rendered)), value, source);
  assert.equal(run(indexes.encode(JSON.parse(JSON.stringify(value)) as CreateIndex)), rendered);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(indexes.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return String(result.failure);
};

/** `source` is rejected with a committed error naming `what` as not supported. */
const unsupported = (source: string, what: string) => {
  const message = failure(source);
  assert.ok(message.includes(`(${what} is not supported)`), `${source}: ${message}`);
};

const column = (name: string) => ({ _tag: "ColumnReference", column: name }) as const;

test("CREATE INDEX parses its forms and formats them canonically", () => {
  assert.deepEqual(roundTrip("create index i on t (a)", "CREATE INDEX i ON t (a)"), {
    _tag: "CreateIndex",
    ifNotExists: false,
    name: "i",
    table: "t",
    terms: [{ expression: column("a") }],
    unique: false,
  });
  assert.deepEqual(
    roundTrip(
      `CREATE   UNIQUE INDEX IF NOT EXISTS "Idx" ON App.T(a,b)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "Idx" ON app.t (a, b)`,
    ),
    {
      _tag: "CreateIndex",
      ifNotExists: true,
      name: "Idx",
      schema: "app",
      table: "t",
      terms: [{ expression: column("a") }, { expression: column("b") }],
      unique: true,
    },
  );
  // Key words are quoted where a bare name would not read back.
  roundTrip(
    `CREATE INDEX "select" ON "from" ("where")`,
    `CREATE INDEX "select" ON "from" ("where")`,
  );
});

test("terms keep their collation, ordering and nulls ordering", () => {
  const value = roundTrip(
    `CREATE INDEX i ON t (a COLLATE "C" DESC NULLS LAST, b asc, c nulls first, d desc)`,
    `CREATE INDEX i ON t (a COLLATE "C" DESC NULLS LAST, b ASC, c NULLS FIRST, d DESC)`,
  );
  assert.deepEqual(value.terms, [
    { collation: "C", expression: column("a"), nulls: "LAST", order: "DESC" },
    { expression: column("b"), order: "ASC" },
    { expression: column("c"), nulls: "FIRST" },
    { expression: column("d"), order: "DESC" },
  ]);
});

test("expression and function terms: parentheses are written only where needed", () => {
  const value = roundTrip(
    `CREATE INDEX i ON t (lower(a), (a + 1) DESC, (b), ((lower(b))), (a COLLATE "C"), lower(b) COLLATE "C", coalesce(a, b), CAST(a AS TEXT), (a::TEXT))`,
    `CREATE INDEX i ON t (lower(a), (a + 1) DESC, b, lower(b), (a COLLATE "C"), lower(b) COLLATE "C", COALESCE(a, b), CAST(a AS TEXT), (a::TEXT))`,
  );
  assert.equal(value.terms[0]?.expression._tag, "FunctionCall");
  assert.equal(value.terms[1]?.expression._tag, "BinaryExpression");
  assert.deepEqual(value.terms[2], { expression: column("b") });
  assert.deepEqual(value.terms[4]?.expression._tag, "CollateExpression");
  assert.equal(value.terms[5]?.collation, "C");
  // A parenthesized term takes its own COLLATE.
  assert.equal(
    roundTrip(
      `CREATE INDEX i ON t ((a || b) COLLATE "C")`,
      `CREATE INDEX i ON t ((a || b) COLLATE "C")`,
    ).terms[0]?.collation,
    "C",
  );
  // A qualified collation keeps its schema, in both term forms.
  for (const sql of [
    `CREATE INDEX i ON t ((a || b) COLLATE pg_catalog."C")`,
    `CREATE INDEX i ON t (a COLLATE pg_catalog."C")`,
  ]) {
    const term = roundTrip(sql, sql).terms[0];
    assert.equal(term?.collation, "C");
    assert.equal(term?.collationSchema, "pg_catalog");
  }
});

test("USING keeps the folded built-in method, and btree is written back as written", () => {
  for (const method of ["btree", "hash", "gin", "gist", "spgist", "brin"]) {
    const value = roundTrip(
      `create unique index if not exists i on s.t using ${method.toUpperCase()} (a desc) where a > 0`,
      `CREATE UNIQUE INDEX IF NOT EXISTS i ON s.t USING ${method} (a DESC) WHERE a > 0`,
    );
    assert.equal(value.method, method);
  }
  assert.equal(
    roundTrip(`CREATE INDEX i ON t USING "gin" (a)`, "CREATE INDEX i ON t USING gin (a)").method,
    "gin",
  );
  assert.ok(
    !Object.hasOwn(roundTrip("CREATE INDEX i ON t (a)", "CREATE INDEX i ON t (a)"), "method"),
  );
  assert.match(failure("CREATE INDEX i ON t USING (a)"), /Expected/);
});

test("an operator class follows COLLATE and precedes the ordering, qualified as written", () => {
  assert.deepEqual(
    roundTrip(
      `create index i on t using GIN (data JSONB_PATH_OPS)`,
      "CREATE INDEX i ON t USING gin (data jsonb_path_ops)",
    ).terms,
    [{ expression: column("data"), opclass: { name: "jsonb_path_ops" } }],
  );
  assert.deepEqual(
    roundTrip(
      `CREATE INDEX i ON t (a collate "C" pg_catalog.text_pattern_ops desc nulls last, lower(b) "text_ops", (a || b) text_ops)`,
      `CREATE INDEX i ON t (a COLLATE "C" pg_catalog.text_pattern_ops DESC NULLS LAST, lower(b) text_ops, (a || b) text_ops)`,
    ).terms.map((term) => term.opclass),
    [
      { name: "text_pattern_ops", schema: "pg_catalog" },
      { name: "text_ops" },
      { name: "text_ops" },
    ],
  );
  // The term rule does not check the method: toDatabaseSchema reports a mismatch.
  assert.equal(
    roundTrip("CREATE INDEX i ON t (a jsonb_path_ops)", "CREATE INDEX i ON t (a jsonb_path_ops)")
      .terms[0]!.opclass?.name,
    "jsonb_path_ops",
  );
});

test("INCLUDE keeps its columns in written order, before WHERE", () => {
  const value = roundTrip(
    `create unique index i on t using btree (a) include (C, "B", a) where a > 0`,
    `CREATE UNIQUE INDEX i ON t USING btree (a) INCLUDE (c, "B", a) WHERE a > 0`,
  );
  assert.deepEqual(value.include, ["c", "B", "a"]);
  assert.ok(
    !Object.hasOwn(roundTrip("CREATE INDEX i ON t (a)", "CREATE INDEX i ON t (a)"), "include"),
  );
  const empty = run(Effect.result(indexes.encode({ ...value, include: [] })));
  assert.ok(Result.isFailure(empty));
  assert.match(String(empty.failure), /at least one included column/);
});

test("a partial index reads the full expression after WHERE", () => {
  const value = roundTrip(
    "create index i on t (a) where a > 0 and b is not null or c in (1, 2)",
    "CREATE INDEX i ON t (a) WHERE a > 0 AND b IS NOT NULL OR c IN (1, 2)",
  );
  assert.equal(value.where?._tag, "LogicalExpression");
});

test("CONCURRENTLY is written after INDEX and before IF NOT EXISTS", () => {
  const hatchet = roundTrip(
    `create index concurrently if not exists "v1_idx" on "v1_task" ("tenantId", "createdAt" desc)`,
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS v1_idx ON v1_task ("tenantId", "createdAt" DESC)`,
  );
  assert.equal(hatchet.concurrently, true);
  assert.equal(hatchet.ifNotExists, true);
  const unique = roundTrip(
    "CREATE UNIQUE INDEX CONCURRENTLY i ON s.t (c)",
    "CREATE UNIQUE INDEX CONCURRENTLY i ON s.t (c)",
  );
  assert.equal(unique.concurrently, true);
  assert.ok(
    !Object.hasOwn(roundTrip("CREATE INDEX i ON t (a)", "CREATE INDEX i ON t (a)"), "concurrently"),
  );
});

test("ON ONLY is kept exactly when written", () => {
  assert.equal(
    roundTrip("create unique index i on only s.t (a)", "CREATE UNIQUE INDEX i ON ONLY s.t (a)")
      .only,
    true,
  );
  assert.ok(
    !Object.hasOwn(roundTrip("CREATE INDEX i ON t (a)", "CREATE INDEX i ON t (a)"), "only"),
  );
  assert.equal(
    roundTrip("CREATE INDEX ON ONLY t (a)", "CREATE INDEX ON ONLY t (a)").name,
    undefined,
  );
});

test("REINDEX stays rejected by name; an index on a materialized view is modelled", () => {
  const statements = document(schema, trivia);
  for (const [source, name] of [["REINDEX INDEX CONCURRENTLY i", "REINDEX"]] as const) {
    const result = run(Effect.result(statements.decode(source)));
    assert.ok(Result.isFailure(result), source);
    assert.match(String(result.failure), new RegExp(name), source);
  }
  for (const concurrently of ["", "CONCURRENTLY "]) {
    const items = run(
      statements.decode(
        `CREATE MATERIALIZED VIEW v AS SELECT 1 AS a; CREATE INDEX ${concurrently}i ON v (a)`,
      ),
    );
    const model = run(toDatabaseSchema(items));
    assert.deepEqual(
      (
        (model.views![0]!.options?.["postgresql:indexes"] ?? []) as unknown as { name: string }[]
      ).map((item) => item.name),
      ["i"],
    );
  }
});

const modelOfDocument = (source: string) =>
  run(Effect.flatMap(document(schema, trivia).decode(source), (items) => toDatabaseSchema(items)));

const table = "CREATE TABLE t (a integer, b integer);";

test("the model holds the CONCURRENTLY opt-in, which canonical models leave out", () => {
  const model = modelOfDocument(`${table} CREATE INDEX CONCURRENTLY i ON t (a)`);
  const index = model.tables[0]!.indexes![0]!;
  assert.deepEqual(index.options, { "postgresql:concurrently": true });
  const plain = modelOfDocument(`${table} CREATE INDEX i ON t (a)`).tables[0]!.indexes![0]!;
  assert.ok(!Object.hasOwn(plain, "options"));

  const written = run(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (items) =>
      document(schema, trivia).encode(items),
    ),
  );
  assert.match(written, /CREATE INDEX CONCURRENTLY i ON public\.t \(a\)/);
  assert.deepEqual(modelOfDocument(written), model);

  const canonical = run(canonicalDatabaseSchema(model));
  assert.ok(!Object.hasOwn(canonical.tables[0]!.indexes![0]!, "options"));
  assert.ok(sameIndexDefinition(index, plain));
  const hashed = modelOfDocument(`${table} CREATE INDEX CONCURRENTLY i ON t USING hash (a)`);
  assert.deepEqual(run(canonicalDatabaseSchema(hashed)).tables[0]!.indexes![0]!.options, {
    "postgresql:method": "hash",
  });

  for (const value of [false, "true"]) {
    const invalid = {
      ...model,
      tables: [
        {
          ...model.tables[0]!,
          indexes: [{ ...index, options: { "postgresql:concurrently": value } }],
        },
      ],
    };
    const result = run(Effect.result(fromDatabaseSchema(invalid)));
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /whose only value is true/);
  }
});

test("out-of-scope forms are committed errors naming the form", () => {
  unsupported("CREATE INDEX i ON t USING rum (a)", "index access method rum");
  unsupported(`CREATE INDEX i ON t USING "GIN" (a)`, "index access method GIN");
  unsupported("CREATE INDEX i ON t USING heap (a)", "index access method heap");
  unsupported("CREATE INDEX i ON t USING gin (a my_ops)", "operator class my_ops");
  unsupported(`CREATE INDEX i ON t (a "TEXT_OPS")`, "operator class TEXT_OPS");
  unsupported(
    "CREATE INDEX i ON t (a public.text_pattern_ops)",
    "operator class public.text_pattern_ops",
  );
});

test("WITH, TABLESPACE and operator class parameters round-trip in PostgreSQL's order", () => {
  const written =
    "CREATE UNIQUE INDEX i ON t USING btree (a int4_ops DESC, b) INCLUDE (c) NULLS NOT DISTINCT WITH (fillfactor = 70, deduplicate_items) TABLESPACE fast WHERE a > 0";
  const statement = roundTrip(written, written);
  assert.equal(statement.parameters?.length, 2);
  assert.equal(statement.tablespace, "fast");
  const parameters = roundTrip(
    "CREATE INDEX i ON t USING brin (a int4_bloom_ops(n_distinct_per_range = 16, false_positive_rate = 0.05))",
    "CREATE INDEX i ON t USING brin (a int4_bloom_ops(n_distinct_per_range = 16, false_positive_rate = 0.05))",
  );
  assert.equal(parameters.terms[0]!.opclassParameters?.length, 2);
  assert.equal(
    roundTrip(
      "CREATE INDEX i ON t (a) WITH (a.b = 'x')",
      "CREATE INDEX i ON t (a) WITH (a.b = 'x')",
    ).terms.length,
    1,
  );
  failure("CREATE INDEX i ON t (a) TABLESPACE x WITH (fillfactor = 70)");
});

test("index storage parameters and tablespace are the postgresql:parameters and postgresql:tablespace options", () => {
  const options = (clause: string) =>
    modelOfDocument(`CREATE TABLE t (a integer, b text); CREATE INDEX i ON t (a) ${clause};`)
      .tables[0]!.indexes![0]!.options;
  assert.deepEqual(options("WITH (fillfactor = '70', deduplicate_items)"), {
    "postgresql:parameters": ["deduplicate_items=true", "fillfactor=70"],
  });
  assert.deepEqual(options("TABLESPACE fast"), { "postgresql:tablespace": "fast" });
  // `pg_default` is the default and is absent.
  assert.equal(options("TABLESPACE pg_default"), undefined);
  const model = modelOfDocument(
    "CREATE TABLE t (a integer); CREATE INDEX i ON t USING brin (a int4_minmax_multi_ops(values_per_range = 0100)) WITH (pages_per_range = 8) TABLESPACE fast;",
  );
  assert.deepEqual(model.tables[0]!.indexes![0]!.terms, [
    {
      expression: { _tag: "ColumnReference", column: "a" },
      opclass: "int4_minmax_multi_ops",
      opclassParameters: ["values_per_range=100"],
    },
  ]);
  const written = run(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(model))),
      document(schema, trivia).encode,
    ),
  );
  assert.match(
    written,
    /CREATE INDEX i ON public\.t USING brin \(a int4_minmax_multi_ops\(values_per_range = '100'\)\) WITH \(pages_per_range = '8'\) TABLESPACE fast/,
  );
  const stored = model.tables[0]!.indexes![0]!;
  for (const options of [
    { "postgresql:parameters": [] },
    { "postgresql:parameters": ["nope"] },
    { "postgresql:tablespace": "pg_default" },
    { "postgresql:tablespace": "" },
  ]) {
    const result = run(
      Effect.result(
        fromDatabaseSchema({
          ...model,
          tables: [{ ...model.tables[0]!, indexes: [{ ...stored, options }] }],
        }),
      ),
    );
    assert.ok(Result.isFailure(result), JSON.stringify(options));
  }
});

test("index storage parameters are checked as PostgreSQL checks them", () => {
  const refusal = (clause: string, method = "btree") => {
    const error = run(
      Effect.flip(
        Effect.flatMap(
          document(schema, trivia).decode(
            `CREATE TABLE t (a integer); CREATE INDEX i ON t USING ${method} (a) WITH (${clause});`,
          ),
          (items) => toDatabaseSchema(items),
        ),
      ),
    ) as unknown as { diagnostics: readonly { code: string; message: string }[] };
    assert.equal(error.diagnostics[0]!.code, "IncompatibleChange");
    return error.diagnostics[0]!.message;
  };
  // The parameters of an extension access method are recorded as written, sorted.
  const extension = modelOfDocument(
    "CREATE EXTENSION vector; CREATE TABLE t (v vector(3)); CREATE INDEX i ON t USING hnsw (v vector_l2_ops) WITH (m = 16, ef_construction = 64);",
  );
  assert.deepEqual(extension.tables[0]!.indexes![0]!.options, {
    "postgresql:method": "hnsw",
    "postgresql:parameters": ["ef_construction=64", "m=16"],
  });
  assert.equal(refusal("nope = 1"), 'CREATE INDEX public.i: unrecognized parameter "nope"');
  assert.equal(
    refusal("fillfactor = 9"),
    'CREATE INDEX public.i: value 9 out of bounds for option "fillfactor"',
  );
  assert.equal(
    refusal("fillfactor = 101", "hash"),
    'CREATE INDEX public.i: value 101 out of bounds for option "fillfactor"',
  );
  assert.equal(
    refusal("pages_per_range = 0", "brin"),
    'CREATE INDEX public.i: value 0 out of bounds for option "pages_per_range"',
  );
  assert.equal(
    refusal("deduplicate_items = 'x'"),
    'CREATE INDEX public.i: invalid value for boolean option "deduplicate_items": x',
  );
  assert.equal(
    refusal("toast.fillfactor = 1"),
    'CREATE INDEX public.i: unrecognized parameter namespace "toast"',
  );
  assert.equal(
    refusal("fastupdate = on"),
    'CREATE INDEX public.i: unrecognized parameter "fastupdate"',
  );
});

test("an index without a name, and NULLS [NOT] DISTINCT, round-trip", () => {
  const unnamed = roundTrip("create index on t (a)", "CREATE INDEX ON t (a)");
  assert.equal("name" in unnamed, false);
  roundTrip(
    "CREATE UNIQUE INDEX CONCURRENTLY ON s.t USING btree (a)",
    "CREATE UNIQUE INDEX CONCURRENTLY ON s.t USING btree (a)",
  );
  assert.equal(
    roundTrip(
      "CREATE UNIQUE INDEX i ON t (a) INCLUDE (b) NULLS NOT DISTINCT WHERE a > 0",
      "CREATE UNIQUE INDEX i ON t (a) INCLUDE (b) NULLS NOT DISTINCT WHERE a > 0",
    ).nulls,
    "NOT DISTINCT",
  );
  assert.equal(
    roundTrip("CREATE INDEX i ON t (a) NULLS DISTINCT", "CREATE INDEX i ON t (a) NULLS DISTINCT")
      .nulls,
    "DISTINCT",
  );
  // PostgreSQL requires a name after IF NOT EXISTS.
  assert.match(failure("CREATE INDEX IF NOT EXISTS ON t (a)"), /identifier|name/i);
  assert.match(failure("CREATE INDEX i ON t (a) NULLS"), /./);
});

test("an unnamed index takes the name PostgreSQL derives, with a suffix on a collision", () => {
  const names = (source: string) =>
    modelOfDocument(source).tables.flatMap((table) =>
      (table.indexes ?? []).map((index) => index.name),
    );
  assert.deepEqual(
    names("CREATE TABLE t (a integer, b text); CREATE INDEX ON t (a); CREATE INDEX ON t (a, b);"),
    ["t_a_idx", "t_a_b_idx"],
  );
  assert.deepEqual(
    names(
      "CREATE TABLE t (a integer); CREATE INDEX ON t (a); CREATE INDEX ON t (a); CREATE INDEX ON t (a);",
    ),
    ["t_a_idx", "t_a_idx1", "t_a_idx2"],
  );
  assert.deepEqual(
    names("CREATE TABLE t (a text); CREATE INDEX ON t (lower(a), (a || a), a, a) INCLUDE (a);"),
    ["t_lower_expr_a_a1_a2_idx"],
  );
  assert.deepEqual(
    names(
      "CREATE TABLE t (a integer, b integer, CONSTRAINT t_a_idx UNIQUE (b)); CREATE INDEX ON t (a);",
    ),
    ["t_a_idx1"],
  );
  assert.deepEqual(
    names(
      "CREATE TABLE t (a integer); CREATE VIEW t_a_idx AS SELECT a FROM t; CREATE INDEX ON t (a);",
    ),
    ["t_a_idx1"],
  );
});

test("NULLS NOT DISTINCT is the postgresql:nullsNotDistinct option, absent by default", () => {
  const options = (clause: string) =>
    modelOfDocument(`CREATE TABLE t (a integer); CREATE UNIQUE INDEX i ON t (a) ${clause};`)
      .tables[0]!.indexes![0]!.options;
  assert.deepEqual(options("NULLS NOT DISTINCT"), { "postgresql:nullsNotDistinct": true });
  assert.equal(options("NULLS DISTINCT"), undefined);
  assert.equal(options(""), undefined);
  const model = modelOfDocument(
    "CREATE TABLE t (a integer); CREATE INDEX i ON t (a) NULLS NOT DISTINCT;",
  );
  const written = run(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(model))),
      document(schema, trivia).encode,
    ),
  );
  assert.match(written, /CREATE INDEX i ON public.t \(a\) NULLS NOT DISTINCT/);
  const invalid = {
    ...model,
    tables: [
      {
        ...model.tables[0]!,
        indexes: [
          { ...model.tables[0]!.indexes![0]!, options: { "postgresql:nullsNotDistinct": false } },
        ],
      },
    ],
  };
  const result = run(Effect.result(fromDatabaseSchema(invalid)));
  assert.ok(Result.isFailure(result));
  assert.match(result.failure.message, /whose only value is true/);
});

test("invalid indexes are rejected", () => {
  assert.match(failure("CREATE INDEX s.i ON t (a)"), /cannot be qualified/);
  assert.match(failure("CREATE INDEX i ON t (a + 1)"), /parenthesized expression/);
  assert.match(failure("CREATE INDEX i ON t (t.a)"), /parenthesized expression/);
  assert.match(failure("CREATE INDEX i ON t (a::text)"), /parenthesized expression/);
  for (const source of [
    "CREATE INDEX i ON t ()",
    "CREATE INDEX i ON t (a,)",
    "CREATE INDEX i ON t",
    "CREATE INDEX i t (a)",
    "CREATE INDEX i ON t (a) WHERE",
    "CREATE INDEX i ON a.b.c (a)",
    "CREATE INDEX i ON t (a ASC DESC)",
    "CREATE INDEX i ON t (a NULLS)",
    "CREATE INDEX i ON t ((SELECT 1))",
    // INCLUDE takes plain columns only, as in PostgreSQL.
    "CREATE INDEX i ON t (a) INCLUDE ()",
    "CREATE INDEX i ON t (a) INCLUDE b",
    "CREATE INDEX i ON t (a) INCLUDE (b,)",
    "CREATE INDEX i ON t (a) INCLUDE (lower(b))",
    "CREATE INDEX i ON t (a) INCLUDE ((b))",
    "CREATE INDEX i ON t (a) INCLUDE (t.b)",
    "CREATE INDEX i ON t (a) INCLUDE (b DESC)",
    "CREATE INDEX i ON t (a) INCLUDE (b text_ops)",
    "CREATE INDEX i ON t (a) WHERE a > 0 INCLUDE (b)",
  ]) {
    failure(source);
  }
});

test("the schema document dispatches INDEX and UNIQUE INDEX", () => {
  const statements = document(schema, trivia);
  const value = run(
    statements.decode(
      "CREATE TABLE t (a int); create unique index u on t (a); CREATE INDEX i ON t (a)",
    ),
  );
  assert.deepEqual(
    value.map((statement) => statement._tag),
    ["CreateTable", "CreateIndex", "CreateIndex"],
  );
  assert.equal(
    run(statements.encode(value)),
    "CREATE TABLE t (\n  a INTEGER\n);\nCREATE UNIQUE INDEX u ON t (a);\nCREATE INDEX i ON t (a);",
  );
  assert.equal(grammar.statements.INDEX.codec, grammar.createIndex);
});

test("encoding refuses malformed index values", () => {
  const base = run(indexes.decode("CREATE INDEX i ON t (a)"));
  for (const value of [
    { ...base, terms: [] },
    { ...base, terms: [{ expression: column("a"), order: "UP" }] },
    { ...base, terms: [{ expression: column("a"), nulls: "MIDDLE" }] },
    { ...base, terms: [{}] },
  ]) {
    const result = run(Effect.result(indexes.encode(value as unknown as CreateIndex)));
    assert.ok(Result.isFailure(result), JSON.stringify(value));
  }
});

test("CREATE INDEX wraps its ON target in a QualifiedName node", () => {
  const targetOf = (source: string) =>
    run(indexes.decodeWithSourceMap(source)).sourceMap[0]?.children.find(
      (node) => node.kind === "QualifiedName",
    );
  assert.deepEqual(targetOf("CREATE INDEX i ON s.t (a)"), {
    children: [
      { children: [], end: 19, kind: "Identifier", start: 18 },
      { children: [], end: 21, kind: "Identifier", start: 20 },
    ],
    end: 21,
    kind: "QualifiedName",
    start: 18,
  });
  assert.deepEqual(targetOf("CREATE INDEX i ON  t (a)"), {
    children: [{ children: [], end: 20, kind: "Identifier", start: 19 }],
    end: 20,
    kind: "QualifiedName",
    start: 19,
  });
});

test("CREATE INDEX wraps an unparenthesized bare column in an IndexColumn node", () => {
  const found = (nodes: readonly SourceNode[]): SourceNode[] =>
    nodes.flatMap((node) => (node.kind === "IndexColumn" ? [node] : found(node.children)));
  const columns = (source: string) =>
    found(run(indexes.decodeWithSourceMap(source)).sourceMap).map((node) => [
      node.start,
      node.end,
      node.children.map((child) => [child.kind, child.start, child.end]),
    ]);
  // Collation, ordering and quoting keep the column; the node covers the Identifier alone.
  assert.deepEqual(columns('CREATE INDEX i ON t (a, b COLLATE "C" DESC, "q")'), [
    [21, 22, [["Identifier", 21, 22]]],
    [24, 25, [["Identifier", 24, 25]]],
    [44, 47, [["Identifier", 44, 47]]],
  ]);
  // Parenthesized and function terms are not columns.
  assert.deepEqual(columns("CREATE INDEX i ON t ((d), lower(e))"), []);
});

test("a column reference expression has its Identifier nodes as children", () => {
  const found = (nodes: readonly SourceNode[]): SourceNode[] =>
    nodes.flatMap((node) => (node.kind === "ColumnReference" ? [node] : found(node.children)));
  const source = "CREATE INDEX i ON t ((d), lower(e)) WHERE s.f > 0";
  assert.deepEqual(
    found(run(indexes.decodeWithSourceMap(source)).sourceMap).map((node) =>
      node.children.map((child) => [child.kind, source.slice(child.start, child.end)]),
    ),
    [
      [["Identifier", "d"]],
      [["Identifier", "e"]],
      [
        ["Identifier", "s"],
        ["Identifier", "f"],
      ],
    ],
  );
});
