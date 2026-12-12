import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { sqliteExecutor } from "../src/index.ts";
import { graphOf, sqliteSql } from "./fixtures.ts";
import { scenario, seedSql } from "./scenarios.ts";

test("reads and writes the graph on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await scenario(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});
