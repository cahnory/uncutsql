// Partitioned indexes and cloned keys (ADR 0056 Decisions 5.5, 5.7, 5.8 and 6.6, PGT-08-6): CREATE INDEX on a partitioned
// table, ON ONLY, ALTER INDEX … ATTACH PARTITION, what PARTITION OF, ATTACH and DETACH do with the indexes and keys, the
// refusals, the cost and the write-back in its two shapes. `tests/native/partitioned-indexes.ts` compares the same cases
// with PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { CostItem, DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, languageService, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { flat, forms, refusals, tree } from "./fixtures/partitioned-index-cases.ts";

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

const written = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documentCodec.encode),
  );

/** The indexes of a table as `name -> attached to`. */
const attachments = (table: DatabaseTable) =>
  Object.fromEntries(
    (table.indexes ?? []).map((index) => [
      index.name,
      (index.options?.["postgresql:attachedTo"] as { name: string } | undefined)?.name ?? null,
    ]),
  );

const keys = (table: DatabaseTable) =>
  table.constraints
    .filter((item) => ["PrimaryKey", "Unique", "Exclude"].includes(item.kind))
    .map((item) => [item.kind, item.properties["name"], item.properties["inherited"]]);

test("CREATE INDEX on a partitioned table builds an attached index on every partition, recursively", () => {
  const sql = `${tree}CREATE INDEX ON p (b)`;
  assert.deepEqual(attachments(tableOf(sql, "p")), { p_b_idx: null });
  assert.deepEqual(attachments(tableOf(sql, "p1")), { p1_b_idx: "p_b_idx" });
  assert.deepEqual(attachments(tableOf(sql, "p2")), { p2_b_idx: "p_b_idx" });
  assert.deepEqual(attachments(tableOf(sql, "p2a")), { p2a_b_idx: "p2_b_idx" });
  // The partition index holds the definition and the storage of its parent, and the attachment.
  const clone = tableOf(`${flat}CREATE INDEX ON p (b) WITH (fillfactor = 50) WHERE a > 0`, "p1")
    .indexes![0]!;
  assert.deepEqual(clone.options, {
    "postgresql:attachedTo": { name: "p_b_idx", schema: "public" },
    "postgresql:parameters": ["fillfactor=50"],
  });
  assert.deepEqual(
    clone.where,
    tableOf(`${flat}CREATE INDEX ON p (b) WHERE a > 0`, "p").indexes![0]!.where,
  );
});

test("the partition indexes take the names PostgreSQL derives, with a counter on a collision", () => {
  const model = tableOf(
    `${flat}CREATE INDEX ON p (b); CREATE INDEX ON p (b); CREATE INDEX ON p (c, b)`,
    "p1",
  );
  assert.deepEqual(Object.keys(attachments(model)), ["p1_b_idx", "p1_b_idx1", "p1_c_b_idx"]);
});

test("ON ONLY builds the parent index alone; attaching an index to each partition completes it", () => {
  const only = `${flat}CREATE INDEX p_c ON ONLY p (c)`;
  assert.deepEqual(attachments(tableOf(only, "p1")), {});
  const attached = `${only}; CREATE INDEX p1_c ON p1 (c); ALTER INDEX p_c ATTACH PARTITION p1_c`;
  assert.deepEqual(attachments(tableOf(attached, "p1")), { p1_c: "p_c" });
  // `ON ONLY` is not stored: the model of the index is the plain one.
  assert.deepEqual(
    tableOf(only, "p").indexes,
    tableOf(
      `CREATE TABLE p (a integer, b integer, c text) PARTITION BY RANGE (a); CREATE INDEX p_c ON p (c)`,
      "p",
    ).indexes,
  );
});

test("a partition created or attached later gets an index for each parent index, an incomplete one too", () => {
  const sql = `${flat}CREATE INDEX ON p (b); CREATE INDEX ON ONLY p (c); CREATE TABLE p3 PARTITION OF p FOR VALUES FROM (20) TO (30)`;
  assert.deepEqual(attachments(tableOf(sql, "p3")), { p3_b_idx: "p_b_idx", p3_c_idx: "p_c_idx" });
  const adopted = `${flat}CREATE INDEX ON p (c); CREATE TABLE t (a integer, b integer, c text); CREATE INDEX t_own ON t (c); CREATE INDEX t_other ON t (b); ALTER TABLE p ATTACH PARTITION t FOR VALUES FROM (20) TO (30)`;
  assert.deepEqual(attachments(tableOf(adopted, "t")), { t_other: null, t_own: "p_c_idx" });
});

test("DETACH keeps the indexes of the partition and removes the attachment", () => {
  const sql = `${tree}CREATE INDEX ON p (b); ALTER TABLE p DETACH PARTITION p2`;
  assert.deepEqual(attachments(tableOf(sql, "p2")), { p2_b_idx: null });
  // What is attached to the partition's own index stays.
  assert.deepEqual(attachments(tableOf(sql, "p2a")), { p2a_b_idx: "p2_b_idx" });
});

test("DROP INDEX of a parent index drops what is attached to it; an attached index refuses", () => {
  const sql = `${tree}CREATE INDEX ON p (b); CREATE INDEX ON p (c); DROP INDEX p_b_idx`;
  for (const name of ["p", "p1", "p2", "p2a"]) {
    assert.ok(
      !Object.keys(attachments(tableOf(sql, name))).some((item) => item.includes("_b_")),
      name,
    );
    assert.ok(
      Object.keys(attachments(tableOf(sql, name))).some((item) => item.includes("_c_")),
      name,
    );
  }
});

test("ALTER INDEX RENAME of a parent index moves the attachments with it", () => {
  const sql = `${flat}CREATE INDEX ON p (b); ALTER INDEX p_b_idx RENAME TO parent_b`;
  assert.deepEqual(attachments(tableOf(sql, "p1")), { p1_b_idx: "parent_b" });
});

test("ALTER TABLE … SET SCHEMA of the parent moves the attachments with its indexes", () => {
  const sql = `CREATE SCHEMA s; ${flat}CREATE INDEX ON p (b); ALTER TABLE p SET SCHEMA s`;
  const index = tableOf(sql, "p1").indexes![0]!;
  assert.deepEqual(index.options?.["postgresql:attachedTo"], { name: "p_b_idx", schema: "s" });
});

test("a key of a partitioned table is cloned onto the partitions with PostgreSQL's names", () => {
  const sql = `${flat}ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p ADD UNIQUE (a, b); ALTER TABLE p ADD CONSTRAINT ex EXCLUDE USING btree (a WITH =)`;
  const clone = tableOf(sql, "p1");
  assert.deepEqual(keys(clone), [
    ["PrimaryKey", undefined, 1],
    ["Unique", undefined, 1],
    ["Exclude", undefined, 1],
  ]);
  // A clone has no `local` and no name of its own where the name is the derived one.
  assert.equal(clone.constraints[0]!.properties["local"], undefined);
  assert.deepEqual(keys(tableOf(`${sql}; ALTER TABLE p DETACH PARTITION p1`, "p1")), [
    ["PrimaryKey", undefined, undefined],
    ["Unique", undefined, undefined],
    ["Exclude", undefined, undefined],
  ]);
  const dropped = `${sql}; ALTER TABLE p DROP CONSTRAINT p_pkey`;
  assert.deepEqual(
    keys(tableOf(dropped, "p2")).map((item) => item[0]),
    ["Unique", "Exclude"],
  );
});

test("a clone whose derived name is taken has the name PostgreSQL gives it", () => {
  const sql = `${flat}CREATE INDEX p1_pkey ON p1 (b); ALTER TABLE p ADD PRIMARY KEY (a)`;
  assert.deepEqual(keys(tableOf(sql, "p1")), [["PrimaryKey", "p1_pkey1", 1]]);
});

test("an ONLY key is cloned onto later partitions only; dropping it drops every clone", () => {
  const sql = `${flat}ALTER TABLE ONLY p ADD CONSTRAINT uq UNIQUE (a); CREATE TABLE p3 PARTITION OF p FOR VALUES FROM (20) TO (30)`;
  assert.deepEqual(keys(tableOf(sql, "p1")), []);
  assert.deepEqual(keys(tableOf(sql, "p3")), [["Unique", undefined, 1]]);
  assert.deepEqual(keys(tableOf(`${sql}; ALTER TABLE ONLY p DROP CONSTRAINT uq`, "p3")), []);
});

test("an equal key of the table is adopted at ATTACH and not given a second one", () => {
  const sql = `${flat}ALTER TABLE p ADD PRIMARY KEY (a); CREATE TABLE t (a integer NOT NULL, b integer, c text, CONSTRAINT own PRIMARY KEY (a)); ALTER TABLE p ATTACH PARTITION t FOR VALUES FROM (20) TO (30)`;
  assert.deepEqual(keys(tableOf(sql, "t")), [["PrimaryKey", "own", 1]]);
});

test("ATTACH PARTITION attaches the index of a key constraint, which makes the constraint a clone", () => {
  const sql = `${flat}ALTER TABLE ONLY p ADD CONSTRAINT uq UNIQUE (a); ALTER TABLE p1 ADD CONSTRAINT p1_uq UNIQUE (a); ALTER INDEX uq ATTACH PARTITION p1_uq`;
  assert.deepEqual(keys(tableOf(sql, "p1")), [["Unique", "p1_uq", 1]]);
  assert.ok(
    failures(
      `${flat}CREATE UNIQUE INDEX p_a ON ONLY p (a); ALTER TABLE p1 ADD CONSTRAINT p1_uq UNIQUE (a); ALTER INDEX p_a ATTACH PARTITION p1_uq`,
    )
      .at(-1)!
      .startsWith("NotModelledYet: "),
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

/** The model with the indexes of each table by name: the write-back creates them in its own order. */
const byIndexName = (model: DatabaseSchema) => ({
  ...model,
  tables: model.tables.map((table) => ({
    ...table,
    indexes: (table.indexes ?? []).toSorted((left, right) => left.name.localeCompare(right.name)),
  })),
});

test("every form replays, and written back replays as itself when it can be written", () => {
  for (const [name, sql, writable] of forms) {
    const model = modelFor(sql);
    if (writable === false) {
      continue;
    }
    const text = written(model);
    assert.deepEqual(byIndexName(modelFor(text)), byIndexName(model), `${name}\n${text}`);
  }
});

test("the write-back writes CREATE INDEX on the parent when the partition indexes have derived names", () => {
  const text = written(modelFor(`${tree}CREATE INDEX ON p (b)`));
  assert.ok(text.includes("CREATE INDEX p_b_idx ON public.p (b);"), text);
  assert.ok(!text.includes("ONLY") && !text.includes("ATTACH"), text);
  // After every partition, so that PostgreSQL builds and attaches the indexes itself.
  assert.ok(text.indexOf("PARTITION OF public.p2") < text.indexOf("CREATE INDEX p_b_idx"), text);
  assert.ok(!text.includes("p1_b_idx"), text);
});

test("the write-back writes ON ONLY, the partition indexes and ATTACH when a name is not derived", () => {
  const sql = `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX custom ON p1 (c); CREATE INDEX p2_c_idx ON p2 (c); ALTER INDEX p_c ATTACH PARTITION custom; ALTER INDEX p_c ATTACH PARTITION p2_c_idx`;
  const text = written(modelFor(sql));
  assert.ok(text.includes("CREATE INDEX p_c ON ONLY public.p (c);"), text);
  assert.ok(text.includes("CREATE INDEX custom ON public.p1 (c);"), text);
  assert.ok(text.includes("ALTER INDEX public.p_c ATTACH PARTITION public.custom;"), text);
  assert.ok(text.includes("ALTER INDEX public.p_c ATTACH PARTITION public.p2_c_idx;"), text);
  // The partitions exist before the parent index, which would otherwise build an index on each.
  assert.ok(text.indexOf("PARTITION OF public.p2") < text.indexOf("ON ONLY"), text);
  assert.ok(text.indexOf("ON ONLY") < text.indexOf("ATTACH PARTITION"), text);
});

test("an incomplete parent index, and an unattached equal index, are written ON ONLY", () => {
  const incomplete = written(modelFor(`${flat}CREATE INDEX ON ONLY p (c)`));
  assert.ok(incomplete.includes("CREATE INDEX p_c_idx ON ONLY public.p (c);"), incomplete);
  const adoptable = written(
    modelFor(
      `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p1_c ON p1 (c); CREATE INDEX p1_c_idx ON p1 (c); CREATE INDEX p2_c_idx ON p2 (c); ALTER INDEX p_c ATTACH PARTITION p1_c_idx; ALTER INDEX p_c ATTACH PARTITION p2_c_idx`,
    ),
  );
  assert.ok(adoptable.includes("ON ONLY public.p (c)"), adoptable);
});

test("cloned keys are not written, the parent's are", () => {
  const text = written(
    modelFor(`${flat}ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p ADD UNIQUE (a, b)`),
  );
  assert.equal(text.match(/PRIMARY KEY/g)?.length, 1, text);
  assert.equal(text.match(/UNIQUE/g)?.length, 1, text);
});

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));

const label = (item: CostItem) => {
  const on = "table" in item && item.table ? item.table.name : "";
  return item._tag === "Lock"
    ? `lock ${item.mode} ${on}`
    : item._tag === "IndexBuild"
      ? `build ${item.index} ${on}`
      : item._tag === "Scan"
        ? `scan ${item.reason} ${on}`
        : `${item._tag} ${on}`;
};

const costs = (sql: string) => (flows(sql).at(-1)?.costs ?? []).map(label).toSorted();

test("CREATE INDEX on a partitioned table costs an IndexBuild per leaf partition index", () => {
  assert.deepEqual(costs(`${tree}CREATE INDEX ON p (b)`), [
    "build p1_b_idx p1",
    "build p2a_b_idx p2a",
    "lock SHARE p",
    "lock SHARE p1",
    "lock SHARE p2",
    "lock SHARE p2a",
  ]);
  assert.deepEqual(costs(`${flat}CREATE UNIQUE INDEX ON p (a)`), [
    "build p1_a_idx p1",
    "build p2_a_idx p2",
    "lock SHARE p",
    "lock SHARE p1",
    "lock SHARE p2",
    "scan unique p1",
    "scan unique p2",
  ]);
  // ON ONLY builds nothing and locks the parent alone.
  assert.deepEqual(costs(`${flat}CREATE INDEX ON ONLY p (b)`), ["lock SHARE p"]);
  assert.deepEqual(costs(`CREATE TABLE t (a integer); CREATE INDEX ON t (a)`), [
    "build t_a_idx t",
    "lock SHARE t",
  ]);
});

test("the language service reads the new forms without reporting them", () => {
  const source =
    "CREATE TABLE p (a int) PARTITION BY LIST (a);\nCREATE TABLE c PARTITION OF p DEFAULT;\nCREATE INDEX pi ON ONLY p (a);\nCREATE INDEX ci ON c (a);\nALTER INDEX pi ATTACH PARTITION ci;";
  const analysis = languageService.analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.ok(analysis.symbols.some((item) => item.name === "pi"));
});

test("schemas without partitions keep their model: no attachment, no clone", () => {
  const model = modelFor(
    "CREATE TABLE t (a integer PRIMARY KEY, b integer); CREATE INDEX t_b ON t (b)",
  );
  for (const table of model.tables) {
    assert.ok(!JSON.stringify(table).includes("attachedTo"));
    assert.ok(!JSON.stringify(table).includes("inherited"));
  }
});
