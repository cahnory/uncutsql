// The scenario on the native PostgreSQL server (see @uncutsql/postgresql/native-testing).
import { test } from "node:test";

import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { postgresqlExecutor } from "../src/index.ts";
import { graphOf, postgresqlSql } from "./fixtures.ts";
import { scenario, seedSql } from "./scenarios.ts";

const server = nativeServer();

test("reads and writes the graph on PostgreSQL", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(postgresqlSql);
    await client.query(seedSql);
    await scenario(postgresqlExecutor(client), graphOf("postgresql", postgresqlSql));
  }),
);
