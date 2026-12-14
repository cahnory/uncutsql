// Reads and writes on a partition tree (ADR 0056 Decisions 4.3, 4.4 and 5.4, PGT-08-8): INSERT,
// UPDATE, DELETE, MERGE and TRUNCATE on a partitioned table give one flow per leaf partition, and
// ONLY writes nothing. Each statement runs on PostgreSQL 18; the rows each leaf holds before and
// after (read with ONLY) are compared with the flows of the lowering. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DataFlow, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import { possible } from "./merge.ts";
import type { NativeServer } from "./server.ts";

const leaves = ["l1", "l2", "r"] as const;
type Row = Readonly<Record<string, unknown>>;

// `p` by range of `a`; `m` its partition by list of `b`, with `l1` and the default `l2`; `r`.
const structure = `CREATE TABLE p (id integer, a integer, b text, n integer) PARTITION BY RANGE (a);
CREATE TABLE m PARTITION OF p FOR VALUES FROM (0) TO (100) PARTITION BY LIST (b);
CREATE TABLE l1 PARTITION OF m FOR VALUES IN ('x');
CREATE TABLE l2 PARTITION OF m DEFAULT;
CREATE TABLE r PARTITION OF p FOR VALUES FROM (100) TO (200);
CREATE TABLE z (k integer);`;
const rowsOf = `INSERT INTO p VALUES (1, 10, 'x', 0), (2, 20, 'y', 0), (3, 150, 'x', 0), (4, 160, 'y', 0), (5, 30, 'x', 0);
INSERT INTO z VALUES (1), (3), (5), (7)`;

/** Each write kind, the leaves its statement names and the leaves PostgreSQL changes. */
const cases: readonly (readonly [name: string, sql: string, changes: readonly string[]])[] = [
  ["UPDATE", "UPDATE p SET n = 7 WHERE id % 2 = 1 AND a < 100", ["l1"]],
  ["UPDATE of every leaf", "UPDATE p SET n = 10", leaves],
  ["UPDATE of a sub-partition", "UPDATE m SET n = 10", ["l1", "l2"]],
  ["UPDATE of a leaf", "UPDATE r SET n = 10", ["r"]],
  ["UPDATE that moves a row between leaves", "UPDATE p SET a = a + 100 WHERE id = 1", ["l1", "r"]],
  ["UPDATE that moves a row to the default", "UPDATE p SET b = 'q' WHERE id = 1", ["l1", "l2"]],
  ["UPDATE ONLY", "UPDATE ONLY p SET n = 0", []],
  ["DELETE", "DELETE FROM p WHERE id > 1", leaves],
  ["DELETE of a sub-partition", "DELETE FROM m", ["l1", "l2"]],
  ["DELETE ONLY", "DELETE FROM ONLY p", []],
  [
    "MERGE matched UPDATE and DELETE, NOT MATCHED INSERT",
    "MERGE INTO p USING z ON p.id = z.k WHEN MATCHED AND z.k > 3 THEN DELETE WHEN MATCHED THEN UPDATE SET n = CAST(5 AS integer) WHEN NOT MATCHED THEN INSERT (id, a, b) VALUES (z.k, 120, 'new')",
    ["l1", "r"],
  ],
  [
    "MERGE UPDATE of a key column",
    "MERGE INTO p USING z ON p.id = z.k WHEN MATCHED THEN UPDATE SET a = 150",
    ["l1", "r"],
  ],
  ["MERGE ONLY", "MERGE INTO ONLY p USING z ON p.id = z.k WHEN MATCHED THEN UPDATE SET n = 5", []],
  ["TRUNCATE", "TRUNCATE p", leaves],
  ["TRUNCATE of a sub-partition", "TRUNCATE m", ["l1", "l2"]],
  ["TRUNCATE of a leaf", "TRUNCATE l1", ["l1"]],
  ["INSERT", "INSERT INTO p (id, a, b) SELECT k + 100, 5, 'x' FROM z", ["l1"]],
  [
    "INSERT in two leaves",
    "INSERT INTO p (id, a, b) VALUES (60, 5, 'y'), (61, 130, 'x')",
    ["l2", "r"],
  ],
  [
    "INSERT ON CONFLICT",
    "INSERT INTO p (id, a, b) VALUES (60, 5, 'y') ON CONFLICT DO NOTHING",
    ["l2"],
  ],
];

const flowsOf = (sql: string, setup = structure) =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${setup}\n${sql};`), (ast) => dialect.toDataFlow!(ast)),
  ).filter((item): item is DataFlow => item._tag === "DataFlow");

export const partitionWritesTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, changes] of cases) {
    native(`partition writes: ${name} gives a flow for each leaf PostgreSQL may change`, () =>
      server.withDatabase(async (client) => {
        await client.query(structure);
        await client.query(rowsOf);
        const snapshot = async () => {
          const found: Record<string, Map<number, Row>> = {};
          for (const table of leaves) {
            const { rows } = await client.query(`SELECT * FROM ONLY ${table} ORDER BY id`);
            found[table] = new Map(rows.map((row: Row) => [row["id"] as number, row]));
          }
          return found;
        };
        const before = await snapshot();
        await client.query(sql);
        const after = await snapshot();
        const flows = flowsOf(sql).filter((flow) => flow.write !== "none");
        // No flow writes a table that holds no row.
        const written = [...new Set(flows.map((flow) => flow.target!.name))].toSorted();
        assert.ok(
          written.every((table) => (leaves as readonly string[]).includes(table) || table === "z"),
          `${sql}: the tables of its flows are ${written.join()}`,
        );
        for (const table of leaves) {
          const changed =
            JSON.stringify([...before[table]!]) !== JSON.stringify([...after[table]!]);
          assert.equal(
            changed,
            changes.includes(table),
            `${sql}: PostgreSQL ${changes.includes(table) ? "left" : "changed"} ${table}`,
          );
          assert.ok(
            !changed || written.includes(table),
            `${sql}: PostgreSQL changed ${table}, which no flow writes`,
          );
        }
        // Each statement that writes a partitioned table writes every leaf it names, `ONLY` none.
        const kinds = new Set(flows.map((flow) => flow.write));
        if (!/\bONLY\b/.test(sql) && !kinds.has("insert")) {
          const named = /\bm\b/.test(sql.split(" USING ")[0]!)
            ? ["l1", "l2"]
            : /\b(l1|r)\b/.test(sql.split(" USING ")[0]!)
              ? [/\bl1\b/.test(sql) ? "l1" : "r"]
              : leaves;
          assert.deepEqual(written, [...named].toSorted(), `${sql}: the leaves of its flows`);
        }
        if (/\bONLY\b/.test(sql) && !kinds.has("insert")) {
          assert.deepEqual(written, [], `${sql}: ONLY writes nothing`);
        }

        for (const table of leaves) {
          const own = flows.filter((flow) => flow.target!.name === table);
          const old = before[table]!;
          const now = after[table]!;
          const deleting = own.some((flow) => flow.write === "delete" || flow.write === "truncate");
          const inserting = own.some((flow) => flow.write === "insert");
          // A key update may move rows: its flows have rows `Opaque`.
          const moving = own.some(
            (flow) => flow.write === "update" && flow.rows.shape._tag === "Opaque",
          );
          for (const [id, row] of now) {
            const previous = old.get(id);
            if (previous === undefined) {
              assert.ok(
                inserting || moving,
                `${sql}: ${table} gained row ${id} with no insert flow`,
              );
              continue;
            }
            const updates = own.filter((flow) => flow.write === "update");
            for (const [column, stored] of Object.entries(row)) {
              if (stored === previous[column]) {
                continue;
              }
              const values = updates.flatMap((flow) => {
                const assigned = flow.assignments.find((item) => item.column === column);
                return assigned ? possible(assigned.value, { [table]: previous }) : [];
              });
              assert.ok(values.includes(stored), `${sql}: ${table}.${column} of row ${id}`);
            }
          }
          for (const id of old.keys()) {
            assert.ok(
              now.has(id) || deleting || moving,
              `${sql}: ${table} lost row ${id} with no delete flow`,
            );
          }
          // The flows of a partitioned write are kept by the bound, or opaque; a leaf named by
          // the statement is a plain write.
          for (const flow of own) {
            const direct = new RegExp(`(UPDATE|DELETE FROM|TRUNCATE|INTO) ${table}\\b`).test(sql);
            assert.ok(
              direct ||
                flow.rows.shape._tag === "Filtered" ||
                flow.rows.shape._tag === "Opaque" ||
                flow.rows.shape._tag === "MayMultiply",
              `${sql}: the rows of ${table} are ${flow.rows.shape._tag}`,
            );
          }
        }
      }),
    );
  }

  native(
    "partition writes: a key update has opaque rows on every leaf it may move rows between",
    () =>
      server.withDatabase(async (client) => {
        await client.query(structure);
        await client.query(rowsOf);
        const sql = "UPDATE p SET a = a + 100 WHERE id = 1";
        await client.query(sql);
        const moved = (await client.query("SELECT count(*)::int AS n FROM ONLY r WHERE id = 1"))
          .rows[0].n as number;
        assert.equal(moved, 1);
        assert.deepEqual(
          flowsOf(sql).map((flow) => `${flow.target!.name}:${flow.rows.shape._tag}`),
          ["r:Opaque", "l1:Opaque", "l2:Opaque"],
        );
        // A column of a sub-partition's key moves rows among its own leaves only.
        assert.deepEqual(
          flowsOf("UPDATE p SET b = 'y'").map(
            (flow) => `${flow.target!.name}:${flow.rows.shape._tag}`,
          ),
          ["r:Filtered", "l1:Opaque", "l2:Opaque"],
        );
      }),
  );

  native("partition writes: reads of a partitioned table read every partition, ONLY none", () =>
    server.withDatabase(async (client) => {
      await client.query(structure);
      await client.query(rowsOf);
      const count = async (from: string) =>
        (await client.query(`SELECT count(*)::int AS n FROM ${from}`)).rows[0].n as number;
      assert.equal(await count("p"), 5);
      assert.equal(await count("ONLY p"), 0);
      assert.equal(await count("m"), 3);
      assert.equal(await count("ONLY m"), 0);
      assert.equal(await count("l1"), 2);
      const read = (from: string) => {
        const flow = flowsOf(`INSERT INTO z SELECT id FROM ${from}`).at(-1)!;
        return {
          reads:
            flow.reads === "every table" ? [] : [...new Set(flow.reads.map((r) => r.table.name))],
          sources: flow.rows.sources.map((table) => table.name),
        };
      };
      assert.deepEqual(read("p"), {
        reads: ["l1", "l2", "m", "p", "r"],
        sources: ["l1", "l2", "r"],
      });
      assert.deepEqual(read("ONLY p"), { reads: ["p"], sources: ["p"] });
      assert.deepEqual(read("m").sources, ["l1", "l2"]);
      assert.deepEqual(read("l1"), { reads: ["l1"], sources: ["l1"] });
    }),
  );

  const triggers = `CREATE TABLE log (name text);
CREATE FUNCTION lg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN INSERT INTO log VALUES (TG_NAME); RETURN NULL; END';
${["INSERT", "UPDATE", "DELETE", "TRUNCATE"]
  .flatMap((event) =>
    ["p", "m", "l1", "r"].flatMap((table) => [
      `CREATE TRIGGER s_${event.toLowerCase()}_${table} AFTER ${event} ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION lg();`,
      ...(event === "TRUNCATE" || table === "m" || table === "l1" || table === "r"
        ? []
        : [
            `CREATE TRIGGER r_${event.toLowerCase()}_${table} AFTER ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION lg();`,
          ]),
    ]),
  )
  .join("\n")}`;
  for (const sql of [
    "UPDATE p SET n = 0",
    "UPDATE m SET n = 0",
    "UPDATE ONLY p SET n = 0",
    "DELETE FROM p",
    "INSERT INTO p VALUES (50, 5, 'x'), (51, 130, 'x')",
    "TRUNCATE p",
    "TRUNCATE m",
    "TRUNCATE l1",
  ]) {
    native(`partition writes: the triggers ${sql} fires are those of its flows`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${structure}\n${triggers}`);
        await client.query(rowsOf);
        await client.query("TRUNCATE log");
        await client.query(sql);
        const logged = (await client.query("SELECT DISTINCT name FROM log")).rows
          .map((row: Row) => row["name"] as string)
          .toSorted();
        const fired = flowsOf(sql, `${structure}\n${triggers}`).flatMap((flow) =>
          (flow.costs ?? []).flatMap((item) => (item._tag === "TriggersFire" ? item.triggers : [])),
        );
        assert.deepEqual([...new Set(fired)].toSorted(), logged, sql);
      }),
    );
  }

  native(
    "partition writes: TRUNCATE ONLY of a partitioned table is refused as PostgreSQL does",
    () =>
      server.withDatabase(async (client) => {
        await client.query(structure);
        const refused = (await client.query("TRUNCATE ONLY p").then(
          () => assert.fail("TRUNCATE ONLY p was accepted"),
          (error: unknown) => error,
        )) as { hint: string; message: string };
        const failure = (await Effect.runPromise(
          Effect.flip(
            Effect.flatMap(dialect.parse(`${structure}\nTRUNCATE ONLY p;`), (ast) =>
              dialect.toDatabaseSchema(ast),
            ),
          ),
        )) as SchemaDiffError;
        assert.deepEqual(
          failure.diagnostics.map((item) => item.message.replace(/^TRUNCATE \S+: /, "")),
          [`${refused.message}. ${refused.hint}`],
        );
        await client.query("TRUNCATE ONLY l1");
      }),
  );

  native(
    "partition writes: TRUNCATE CASCADE and RESTRICT through a key to a partitioned table",
    () =>
      server.withDatabase(async (client) => {
        const references = `CREATE TABLE p (id integer, a integer, b text, PRIMARY KEY (id, a, b)) PARTITION BY RANGE (a);
CREATE TABLE m PARTITION OF p FOR VALUES FROM (0) TO (100) PARTITION BY LIST (b);
CREATE TABLE l1 PARTITION OF m FOR VALUES IN ('x');
CREATE TABLE l2 PARTITION OF m DEFAULT;
CREATE TABLE r PARTITION OF p FOR VALUES FROM (100) TO (200);
CREATE TABLE rf (pid integer, pa integer, pb text, FOREIGN KEY (pid, pa, pb) REFERENCES p (id, a, b));`;
        await client.query(references);
        await client.query(
          "INSERT INTO p VALUES (1, 10, 'x'), (2, 20, 'y'), (3, 150, 'x'); INSERT INTO rf VALUES (1, 10, 'x')",
        );
        const refused = (await client.query("TRUNCATE p").then(
          () => assert.fail("TRUNCATE p was accepted"),
          (error: unknown) => error,
        )) as { message: string };
        const failure = (await Effect.runPromise(
          Effect.flip(
            Effect.flatMap(dialect.parse(`${references}\nTRUNCATE p;`), (ast) =>
              dialect.toDatabaseSchema(ast),
            ),
          ),
        )) as SchemaDiffError;
        assert.equal(failure.diagnostics.length, 1);
        assert.ok(
          failure.diagnostics[0]!.message.includes(refused.message),
          `${failure.diagnostics[0]!.message} says ${refused.message}`,
        );
        await client.query("TRUNCATE p CASCADE");
        const left = async (table: string) =>
          (await client.query(`SELECT count(*)::int AS n FROM ONLY ${table}`)).rows[0].n as number;
        const remaining: number[] = [];
        for (const table of ["l1", "l2", "r", "rf"]) {
          remaining.push(await left(table));
        }
        assert.deepEqual(remaining, [0, 0, 0, 0]);
        const found = flowsOf("TRUNCATE p CASCADE", references);
        assert.deepEqual(found.map((flow) => flow.target!.name).toSorted(), [
          "l1",
          "l2",
          "r",
          "rf",
        ]);
      }),
  );

  native("partition writes: a temporary partition tree follows the same rules", () =>
    server.withDatabase(async (client) => {
      const temporary = `CREATE TEMPORARY TABLE tp (id integer, a integer) PARTITION BY RANGE (a);
CREATE TEMPORARY TABLE t1 PARTITION OF tp FOR VALUES FROM (0) TO (10);
CREATE TEMPORARY TABLE t2 PARTITION OF tp FOR VALUES FROM (10) TO (20);`;
      await client.query(temporary);
      await client.query("INSERT INTO tp VALUES (1, 1), (2, 11)");
      await client.query("UPDATE tp SET id = id + 1");
      const rows = (
        await client.query("SELECT id FROM ONLY t1 UNION ALL SELECT id FROM ONLY t2 ORDER BY id")
      ).rows.map((row: Row) => row["id"]);
      assert.deepEqual(rows, [2, 3]);
      const flows = flowsOf("UPDATE tp SET id = id + 1", temporary);
      assert.deepEqual(
        flows.map((flow) => `${flow.write} ${flow.target!.name}:${flow.rows.shape._tag}`),
        ["update t1:Filtered", "update t2:Filtered"],
      );
    }),
  );
};
