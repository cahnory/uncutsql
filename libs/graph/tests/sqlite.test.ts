import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { sqliteExecutor } from "../src/index.ts";
import { graphOf, sqliteSql } from "./fixtures.ts";
import { portability, portabilitySeed, portabilitySql } from "./portability.ts";
import { scenario, seedSql } from "./scenarios.ts";
import { transactions } from "./transactions.ts";

test("reads and writes the graph on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await scenario(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("gives the results PostgreSQL gives (SQLite)", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(portabilitySql.sqlite);
  database.exec(portabilitySeed);
  await portability(sqliteExecutor(database), graphOf("sqlite", portabilitySql.sqlite));
});

test("runs transactions on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await transactions(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});
