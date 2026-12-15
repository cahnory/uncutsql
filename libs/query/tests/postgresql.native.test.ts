// The scenario on the native PostgreSQL server (see @uncutsql/postgresql/native-testing).
import { test } from "node:test";

import pg from "pg";

import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { postgresqlExecutor, postgresqlPoolExecutor } from "../src/index.ts";
import { graphOf, postgresqlSql } from "./fixtures.ts";
import { locks } from "./locks.ts";
import { portability, portabilitySeed, portabilitySql } from "./portability.ts";
import { promises } from "./promises.ts";
import { relations } from "./relations.ts";
import { scenario, seedSql } from "./scenarios.ts";
import { transactions } from "./transactions.ts";

const server = nativeServer();

test("reads and writes the graph on PostgreSQL", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(postgresqlSql);
    await client.query(seedSql);
    await scenario(postgresqlExecutor(client), graphOf("postgresql", postgresqlSql));
  }),
);

test("gives the results SQLite gives (PostgreSQL)", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(portabilitySql.postgresql);
    await client.query(portabilitySeed);
    await portability(postgresqlExecutor(client), graphOf("postgresql", portabilitySql.postgresql));
  }),
);

test("writes through the relations of an update on PostgreSQL", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(postgresqlSql);
    await client.query(seedSql);
    await relations(postgresqlExecutor(client), graphOf("postgresql", postgresqlSql));
  }),
);

test("runs transactions on PostgreSQL", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(postgresqlSql);
    await client.query(seedSql);
    await transactions(postgresqlExecutor(client), graphOf("postgresql", postgresqlSql));
  }),
);

test("runs transactions on a PostgreSQL pool", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(postgresqlSql);
    await client.query(seedSql);
    const cluster = await server.cluster();
    const pool = new pg.Pool({ ...cluster.connection(client.database!), max: 3 });
    try {
      await transactions(postgresqlPoolExecutor(pool), graphOf("postgresql", postgresqlSql), true);
    } finally {
      await pool.end();
    }
  }),
);

test(
  "runs and transactions as Promises on PostgreSQL, on a client and a pool",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      await client.query(postgresqlSql);
      await client.query(seedSql);
      await promises(postgresqlExecutor(client), graphOf("postgresql", postgresqlSql));
      const cluster = await server.cluster();
      const pool = new pg.Pool({ ...cluster.connection(client.database!), max: 3 });
      try {
        await promises(postgresqlPoolExecutor(pool), graphOf("postgresql", postgresqlSql));
      } finally {
        await pool.end();
      }
    }),
);

test("locks rows and keys on PostgreSQL, between two connections", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(postgresqlSql);
    await client.query(seedSql);
    const cluster = await server.cluster();
    const pool = new pg.Pool({ ...cluster.connection(client.database!), max: 3 });
    try {
      const executor = postgresqlPoolExecutor(pool);
      await locks(executor, executor, graphOf("postgresql", postgresqlSql));
    } finally {
      await pool.end();
    }
  }),
);
