// Virtual tables in the graph: their hidden columns are read by name, and are no part of a row.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { dialect as sqliteDialect } from "@uncutsql/sqlite";
import { mapper } from "@uncutsql/typescript";
import {
  virtualTablesSql as virtualSql,
  virtualTablesSchema,
} from "@uncutsql/typescript/virtual-tables";

import { database, run, sqliteExecutor } from "../src/index.ts";
import { derivedOf, graphOf, moduleOf } from "./fixtures.ts";
import { schema } from "./generated/virtual.ts";

test("the contract the generators' tests render is what the replay maps to", async () => {
  const mapped = await Effect.runPromise(
    Effect.gen(function* () {
      const structural = yield* sqliteDialect.toDatabaseSchema(
        yield* sqliteDialect.parse(virtualSql),
      );
      const semantic = yield* sqliteDialect.resolveSemanticSchema!(structural);
      return yield* mapper.map(yield* mapper.decodeInput(semantic.schema), {});
    }),
  );
  assert.deepEqual(mapped.schema, virtualTablesSchema);
});

test("the generated module of the virtual tables is up to date", (t) => {
  t.assert.fileSnapshot(
    moduleOf("sqlite", virtualSql),
    fileURLToPath(new URL("generated/virtual.ts", import.meta.url)),
    { serializers: [(value) => value as string] },
  );
});

test("the graph holds the hidden columns of virtual tables, read only", () => {
  const { tables } = graphOf("sqlite", virtualSql);
  assert.deepEqual(Object.keys(tables), ["docs", "boxes", "stats"]);
  const docs = tables["docs"]!;
  assert.deepEqual(docs.keys, [["rowid"]]);
  assert.deepEqual(
    Object.entries(docs.columns).map(([name, column]) => [name, column.hidden ?? false]),
    [
      ["title", false],
      ["body", false],
      ["rowid", true],
      ["docs", true],
      ["rank", true],
    ],
  );
  assert.deepEqual(docs.columns["rank"], {
    hidden: true,
    insert: "forbidden",
    nullable: true,
    type: "real",
    update: false,
  });
  assert.equal(docs.columns["docs"]!.type, "opaque");
  for (const column of Object.values(tables["stats"]!.columns)) {
    assert.equal(column.insert, "forbidden");
    assert.equal(column.update, false);
  }
});

test("the warning for a virtual table of an unknown module names it", () => {
  const { diagnostics } = derivedOf(
    "sqlite",
    `${virtualSql}CREATE VIRTUAL TABLE custom USING mystery(a);`,
  );
  assert.ok(diagnostics.some(({ message }) => message.startsWith("'custom' is left out")));
});

test("reads rank and rowid by name on SQLite, also through a cut node", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(virtualSql);
  sqlite.exec(`INSERT INTO docs (rowid, title, body) VALUES (7, 'a', 'b');`);
  const executor = sqliteExecutor(sqlite);
  const db = database(schema);
  const found = await Effect.runPromise(
    run(executor, db.query({ docs: { from: "docs", select: { id: "rowid", rank: "rank" } } }), {}),
  );
  assert.deepEqual(found, { docs: [{ id: 7, rank: null }] });
  // A node reading another node's limited rows reads them through `SELECT *`.
  const cut = await Effect.runPromise(
    run(
      executor,
      db.query({
        again: { from: "$hits", select: { id: "rowid", rank: "rank" } },
        hits: { from: "docs", limit: 1, select: { title: "title" } },
      }),
      {},
    ),
  );
  assert.deepEqual(cut.again, [{ id: 7, rank: null }]);
});
