import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { postgresqlExecutor, sqliteExecutor } from "../src/index.ts";
import { catalogScenario, catalogSql } from "./catalog.ts";
import { graphOf } from "./fixtures.ts";

const server = nativeServer();

test("the catalog scenario on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(catalogSql.sqlite);
  await catalogScenario(sqliteExecutor(database), graphOf("sqlite", catalogSql.sqlite));
});

test("the catalog scenario on PostgreSQL", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(catalogSql.postgresql);
    await catalogScenario(postgresqlExecutor(client), graphOf("postgresql", catalogSql.postgresql));
  }),
);
