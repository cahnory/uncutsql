// `MERGE` (ADR 0054 Decision 5.3): PostgreSQL reads what the grammar prints and refuses what it
// refuses, in the words of the replay, and stores the values the data flows say. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DataFlow, SchemaDiffError, ValueExpression } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { acceptedMergeNames, mergeStructure, refusedMergeNames } from "../fixtures/merge-cases.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const setup = `CREATE TABLE t (a integer, b text, i integer GENERATED ALWAYS AS IDENTITY);
CREATE TABLE u (a integer, b text);`;
const on = "MERGE INTO t USING u ON t.a = u.a";
const accepted = [
  `merge into only t as x using u * s on x.a = s.a when matched and s.a > 0 then update set b = s.b, (a) = row(default) when matched then delete when not matched by source then do nothing when not matched by target then insert (a, b) values (s.a, default)`,
  `${on} when not matched then insert default values`,
  `${on} when not matched then insert overriding system value values (1, 'k', 2)`,
  `merge into t using u join u as v on u.a = v.a on t.a = u.a when matched then delete`,
  `merge into t using (select a from u) s (k) on t.a = s.k when matched then delete`,
  `${on} when matched then delete returning merge_action(), lower(merge_action()), (select merge_action()), t.*`,
];
const refused = [
  `${on} WHEN MATCHED THEN INSERT VALUES (1)`,
  `${on} WHEN NOT MATCHED BY SOURCE THEN INSERT VALUES (1)`,
  `${on} WHEN NOT MATCHED THEN UPDATE SET a = 1`,
  `${on} WHEN NOT MATCHED BY TARGET THEN DELETE`,
  `${on} WHEN NOT MATCHED THEN INSERT OVERRIDING SYSTEM VALUE DEFAULT VALUES`,
  `${on} WHEN NOT MATCHED THEN INSERT (a) DEFAULT VALUES`,
  `${on} WHEN NOT MATCHED THEN INSERT VALUES (1), (2)`,
  "MERGE INTO t USING u, u AS v ON TRUE WHEN MATCHED THEN DELETE",
  "SELECT merge_action()",
  `${on} WHEN MATCHED AND merge_action() = 'x' THEN DELETE`,
];

const unreachable = `MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE WHEN MATCHED AND true THEN DO NOTHING`;

type Row = Readonly<Record<string, unknown>>;

/** The values `value` may be over `rows`, by table name; fails on what a flow does not know. */
export const possible = (
  value: ValueExpression,
  rows: Readonly<Record<string, Row>>,
): unknown[] => {
  switch (value._tag) {
    case "Column":
      return [rows[value.table.name]![value.column]];
    case "Literal":
      return [value.value];
    case "Null":
      return [null];
    case "Convert":
      return possible(value.value, rows);
    case "Case":
      return [...value.branches.map((branch) => branch.then), value.else].flatMap((item) =>
        possible(item, rows),
      );
    default:
      return assert.fail(`the flow does not know a ${value._tag}`);
  }
};

const written = `CREATE TABLE t (id integer PRIMARY KEY, qty integer DEFAULT 7, note text);
CREATE TABLE s (id integer, n integer, note text);`;
const representative = `MERGE INTO t USING s ON t.id = s.id
WHEN MATCHED AND s.n = 0 THEN DELETE
WHEN MATCHED THEN UPDATE SET note = CAST('hit' AS text)
WHEN NOT MATCHED BY SOURCE THEN UPDATE SET note = 'gone', qty = qty
WHEN NOT MATCHED AND s.n > 5 THEN INSERT (id, qty, note) VALUES (s.id, s.n, s.note)
WHEN NOT MATCHED THEN INSERT (id, qty) VALUES (s.id, DEFAULT)`;

export const mergeTests = (native: Native, server: NativeServer): void => {
  native("PostgreSQL and the replay refuse MERGE names alike", () =>
    server.withDatabase(async (client) => {
      await client.query(mergeStructure);
      const replay = (sql: string) =>
        Effect.flatMap(dialect.parse(`${mergeStructure}\n${sql};`), (ast) =>
          dialect.toDatabaseSchema(ast),
        );
      for (const { sql, sqlstate } of refusedMergeNames) {
        const refused = await client.query(sql).then(
          () => assert.fail(`PostgreSQL accepts ${sql}`),
          (error: { code: string; detail?: string; message: string }) => error,
        );
        assert.equal(refused.code, sqlstate, sql);
        const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        const { detail, message } = refused;
        assert.deepEqual(
          error.diagnostics.map((item) => item.message),
          [`MERGE INTO public.t: ${message}${detail ? `. ${detail}` : ""}`],
          sql,
        );
      }
      for (const sql of acceptedMergeNames) {
        await client.query(sql);
        await Effect.runPromise(replay(sql));
      }
      await assert.rejects(
        client.query(unreachable),
        /unreachable WHEN clause specified after unconditional/,
      );
    }),
  );

  native("a MERGE stores what its update, delete and insert flows say", () =>
    server.withDatabase(async (client) => {
      await client.query(written);
      await client.query(
        `INSERT INTO t VALUES (1, 10, 'a'), (2, 20, 'b'), (3, 30, 'c');
INSERT INTO s VALUES (1, 1, 'x'), (2, 0, 'y'), (4, 9, 'z'), (5, 1, 'w')`,
      );
      const rows = async (table: string) =>
        new Map(
          (await client.query(`SELECT * FROM ${table} ORDER BY id`)).rows.map((row: Row) => [
            row["id"] as number,
            row,
          ]),
        );
      const before = await rows("t");
      const sources = await rows("s");
      await client.query(representative);
      const after = await rows("t");

      const found = Effect.runSync(
        Effect.flatMap(dialect.parse(`${written}\n${representative};`), (ast) =>
          dialect.toDataFlow!(ast),
        ),
      ).filter((item): item is DataFlow => item._tag === "DataFlow");
      assert.deepEqual(
        found.map((flow) => flow.write),
        ["update", "delete", "insert"],
      );
      const [update, , insert] = found as [DataFlow, DataFlow, DataFlow];

      assert.deepEqual(
        [...before.keys()].filter((id) => !after.has(id)),
        [2],
      );
      assert.deepEqual(
        [...after.keys()].filter((id) => !before.has(id)),
        [4, 5],
      );
      for (const [id, row] of after) {
        const old = before.get(id);
        const flow = old ? update : insert;
        const read = old ? { t: old } : { s: sources.get(id)! };
        for (const [column, stored] of Object.entries(row)) {
          const assigned = flow.assignments.find((item) => item.column === column);
          const expected = assigned ? possible(assigned.value, read) : [old![column]];
          assert.ok(expected.includes(stored), `row ${id}, ${column}: ${String(stored)}`);
        }
      }
    }),
  );

  native("PostgreSQL reads the MERGE prints and refuses what the grammar refuses", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      for (const statement of accepted) {
        const ast = Effect.runSync(dialect.parse(statement));
        await client.query(`EXPLAIN ${Effect.runSync(dialect.format(ast))}`);
      }
      for (const statement of refused) {
        // The grammar's column is PostgreSQL's 1-based position in a one-line statement.
        const failure = String(Effect.runSync(Effect.flip(dialect.parse(statement))));
        const found = await client.query(statement).then(
          () => assert.fail(`PostgreSQL accepts ${statement}`),
          (error: { readonly code: string; readonly position: string }) => error,
        );
        assert.equal(found.code, "42601", statement);
        assert.match(failure, new RegExp(`at 1:${found.position}\\b`), statement);
      }
    }),
  );
};
