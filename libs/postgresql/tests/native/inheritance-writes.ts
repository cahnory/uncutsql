// Writes on an inheritance parent (ADR 0056 Decision 4.4, PGT-07-5): UPDATE, DELETE, MERGE and
// TRUNCATE without ONLY write every descendant, INSERT and ONLY the named table. Each statement
// runs on PostgreSQL 18; the rows each table holds before and after (read with ONLY) are compared
// with the flows of the lowering: a flow for every table that may change, and for the tables
// that do change the values the flow assigns. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DataFlow, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import { possible } from "./merge.ts";
import type { NativeServer } from "./server.ts";

const tables = ["p", "c", "g"] as const;
type Row = Readonly<Record<string, unknown>>;

const structure = `CREATE TABLE p (id integer, a integer, b text);
CREATE TABLE c (extra integer) INHERITS (p);
CREATE TABLE g () INHERITS (c);
CREATE TABLE z (k integer);`;
const rowsOf = `INSERT INTO p VALUES (1, 10, 'p1'), (2, 20, 'p2');
INSERT INTO c VALUES (3, 30, 'c3', 1), (4, 40, 'c4', 1);
INSERT INTO g VALUES (5, 50, 'g5', 1), (6, 60, 'g6', 1);
INSERT INTO z VALUES (1), (3), (5), (7)`;

/** Each write kind, and the tables its statement names; `exact` are the tables PostgreSQL may change. */
const cases: readonly (readonly [name: string, sql: string, changes: readonly string[]])[] = [
  ["UPDATE", "UPDATE p SET b = CAST('hit' AS text) WHERE id % 2 = 1", tables],
  ["UPDATE *", "UPDATE p * SET b = 'hit'", tables],
  ["UPDATE of a child", "UPDATE c SET b = 'hit'", ["c", "g"]],
  ["UPDATE ONLY", "UPDATE ONLY p SET b = 'hit'", ["p"]],
  ["DELETE", "DELETE FROM p WHERE id > 1", tables],
  ["DELETE ONLY", "DELETE FROM ONLY p", ["p"]],
  [
    "MERGE matched UPDATE and DELETE, NOT MATCHED INSERT",
    "MERGE INTO p USING z ON p.id = z.k WHEN MATCHED AND z.k > 3 THEN DELETE WHEN MATCHED THEN UPDATE SET b = CAST('hit' AS text) WHEN NOT MATCHED THEN INSERT (id, a, b) VALUES (z.k, 0, 'new')",
    tables,
  ],
  [
    "MERGE NOT MATCHED INSERT",
    "MERGE INTO p USING z ON p.id = z.k WHEN NOT MATCHED THEN INSERT (id, a, b) VALUES (z.k, 0, 'new')",
    ["p"],
  ],
  [
    "MERGE ONLY",
    "MERGE INTO ONLY p USING z ON p.id = z.k WHEN MATCHED THEN UPDATE SET b = CAST('hit' AS text)",
    ["p"],
  ],
  ["TRUNCATE", "TRUNCATE p", tables],
  ["TRUNCATE ONLY", "TRUNCATE ONLY p", ["p"]],
  ["INSERT", "INSERT INTO p (id, a, b) SELECT k + 100, 0, 'new' FROM z", ["p"]],
];

const flowsOf = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${structure}\n${sql};`), (ast) => dialect.toDataFlow!(ast)),
  ).filter((item): item is DataFlow => item._tag === "DataFlow");

export const inheritanceWritesTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, changes] of cases) {
    native(`inheritance writes: ${name} gives a flow for each table PostgreSQL may change`, () =>
      server.withDatabase(async (client) => {
        await client.query(structure);
        await client.query(rowsOf);
        const snapshot = async () => {
          const found: Record<string, Map<number, Row>> = {};
          for (const table of tables) {
            const { rows } = await client.query(`SELECT * FROM ONLY ${table} ORDER BY id`);
            found[table] = new Map(rows.map((row: Row) => [row["id"] as number, row]));
          }
          return found;
        };
        const before = await snapshot();
        await client.query(sql);
        const after = await snapshot();
        const flows = flowsOf(sql).filter((flow) => flow.write !== "none");
        // A flow for exactly the tables PostgreSQL may change.
        const written = [...new Set(flows.map((flow) => flow.target!.name))].toSorted();
        const kinds = new Set(flows.map((flow) => flow.write));
        const descending = kinds.has("update") || kinds.has("delete") || kinds.has("truncate");
        assert.deepEqual(
          written,
          descending ? [...changes].toSorted() : ["p"],
          `${sql}: the tables of its flows`,
        );
        for (const table of tables) {
          const changed =
            JSON.stringify([...before[table]!]) !== JSON.stringify([...after[table]!]);
          assert.ok(
            !changed || written.includes(table),
            `${sql}: PostgreSQL changed ${table}, which no flow writes`,
          );
        }
        assert.ok(
          changes.every((table) => written.includes(table)),
          sql,
        );

        for (const table of tables) {
          const own = flows.filter((flow) => flow.target!.name === table);
          const old = before[table]!;
          const now = after[table]!;
          const deleting = own.some((flow) => flow.write === "delete" || flow.write === "truncate");
          const inserting = own.some((flow) => flow.write === "insert");
          for (const [id, row] of now) {
            const previous = old.get(id);
            if (previous === undefined) {
              assert.ok(inserting, `${sql}: ${table} gained row ${id} with no insert flow`);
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
              now.has(id) || deleting,
              `${sql}: ${table} lost row ${id} with no delete flow`,
            );
          }
        }
      }),
    );
  }

  const triggers = `CREATE TABLE log (name text);
CREATE FUNCTION lg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN INSERT INTO log VALUES (TG_NAME); RETURN NULL; END';
${["UPDATE", "DELETE", "TRUNCATE"]
  .flatMap((event) =>
    tables.flatMap((table) => [
      `CREATE TRIGGER s_${event.toLowerCase()}_${table} AFTER ${event} ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION lg();`,
      ...(event === "TRUNCATE"
        ? []
        : [
            `CREATE TRIGGER r_${event.toLowerCase()}_${table} AFTER ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION lg();`,
          ]),
    ]),
  )
  .join("\n")}`;
  for (const sql of [
    "UPDATE p SET b = 'x'",
    "UPDATE c SET b = 'x'",
    "UPDATE ONLY p SET b = 'x'",
    "DELETE FROM p",
    "TRUNCATE p",
    "TRUNCATE ONLY p",
    "TRUNCATE c",
  ]) {
    native(`inheritance writes: the triggers ${sql} fires are those of its flows`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${structure}\n${triggers}`);
        await client.query(rowsOf);
        await client.query(sql);
        const logged = (await client.query("SELECT DISTINCT name FROM log")).rows
          .map((row: Row) => row["name"] as string)
          .toSorted();
        const fired = Effect.runSync(
          Effect.flatMap(dialect.parse(`${structure}\n${triggers}\n${sql};`), (ast) =>
            dialect.toDataFlow!(ast),
          ),
        )
          .filter((item): item is DataFlow => item._tag === "DataFlow")
          .flatMap((flow) =>
            (flow.costs ?? []).flatMap((item) =>
              item._tag === "TriggersFire" ? item.triggers : [],
            ),
          );
        assert.deepEqual([...new Set(fired)].toSorted(), logged, sql);
      }),
    );
  }

  native("inheritance writes: TRUNCATE CASCADE and RESTRICT see the descendants", () =>
    server.withDatabase(async (client) => {
      const references = `${structure}
ALTER TABLE g ADD PRIMARY KEY (id);
CREATE TABLE r (gid integer REFERENCES g (id));
CREATE TABLE r2 () INHERITS (r);`;
      await client.query(references);
      await client.query(`${rowsOf}; INSERT INTO r VALUES (5); INSERT INTO r2 VALUES (6)`);
      const refused = (await client.query("TRUNCATE p").then(
        () => assert.fail("TRUNCATE p was accepted"),
        (error: unknown) => error,
      )) as { detail: string; hint: string; message: string };
      const failure = (await Effect.runPromise(
        Effect.flip(
          Effect.flatMap(dialect.parse(`${references}\nTRUNCATE p;`), (ast) =>
            dialect.toDatabaseSchema(ast),
          ),
        ),
      )) as SchemaDiffError;
      assert.deepEqual(
        failure.diagnostics.map((item) => item.message.replace(/^TRUNCATE \S+: /, "")),
        [`${refused.message}. ${refused.detail} ${refused.hint}`],
      );
      await client.query("TRUNCATE p CASCADE");
      const left = async (table: string) =>
        (await client.query(`SELECT count(*)::int AS n FROM ONLY ${table}`)).rows[0].n as number;
      const remaining: number[] = [];
      for (const table of ["p", "c", "g", "r", "r2"]) {
        remaining.push(await left(table));
      }
      assert.deepEqual(remaining, [0, 0, 0, 0, 1]);
      const found: DataFlow[] = Effect.runSync(
        Effect.flatMap(dialect.parse(`${references}\nTRUNCATE p CASCADE;`), (ast) =>
          dialect.toDataFlow!(ast),
        ),
      ).filter((item): item is DataFlow => item._tag === "DataFlow");
      assert.deepEqual(
        found.map((flow) => flow.target!.name),
        ["p", "c", "g", "r"],
      );
    }),
  );

  native(
    "inheritance writes: a view over a parent writes the descendants unless it says ONLY",
    () =>
      server.withDatabase(async (client) => {
        await client.query(structure);
        await client.query(
          "CREATE VIEW v AS SELECT id, b FROM p; CREATE VIEW vo AS SELECT id, b FROM ONLY p",
        );
        for (const [view, changed] of [
          ["v", tables],
          ["vo", ["p"]],
        ] as const) {
          await client.query("TRUNCATE p");
          await client.query(rowsOf);
          const sql = `UPDATE ${view} SET b = 'x'`;
          await client.query(sql);
          const updated: string[] = [];
          for (const table of tables) {
            const { rows } = await client.query(
              `SELECT count(*)::int AS n FROM ONLY ${table} WHERE b = 'x'`,
            );
            if (rows[0].n > 0) {
              updated.push(table);
            }
          }
          assert.deepEqual(updated, changed, sql);
          const flows = Effect.runSync(
            Effect.flatMap(
              dialect.parse(
                `${structure}\nCREATE VIEW v AS SELECT id, b FROM p; CREATE VIEW vo AS SELECT id, b FROM ONLY p;\n${sql};`,
              ),
              (ast) => dialect.toDataFlow!(ast),
            ),
          ).filter((item): item is DataFlow => item._tag === "DataFlow");
          assert.deepEqual(
            flows.map((flow) => flow.target!.name),
            [...changed],
          );
        }
      }),
  );
};
