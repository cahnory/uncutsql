// `CREATE SCHEMA` elements (ADR 0061 Decision 6.1, PGO-03-2): PostgreSQL runs them by kind, in the
// new schema, and refuses another schema with 42P15; the replay does the same. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const setup = `CREATE FUNCTION public.f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`;

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(`${setup}\n${sql}`), (ast) =>
    dialect.toDatabaseSchema(ast, "after"),
  );

/** Statements with the relations PostgreSQL creates for them, in creation order. */
const orders: readonly (readonly [sql: string, relations: readonly string[]])[] = [
  ["CREATE SCHEMA s1 CREATE VIEW vw AS SELECT a FROM tb CREATE TABLE tb(a int)", ["tb", "vw"]],
  ["CREATE SCHEMA s2 CREATE INDEX ix ON tb(a) CREATE TABLE tb(a int)", ["tb", "ix"]],
  [
    "CREATE SCHEMA s3 CREATE TABLE tb(a int DEFAULT nextval('sq')) CREATE SEQUENCE sq",
    ["sq", "tb"],
  ],
  [
    "CREATE SCHEMA s4 CREATE TABLE tb(a int) CREATE INDEX ix ON tb(a) CREATE VIEW vw AS SELECT a FROM tb",
    ["tb", "vw", "ix"],
  ],
  [
    "CREATE SCHEMA s5 CREATE TRIGGER tg BEFORE INSERT ON tb FOR EACH ROW EXECUTE FUNCTION public.f() CREATE TABLE tb(a int)",
    ["tb"],
  ],
];

export const createSchemaTests = (native: Native, server: NativeServer): void => {
  native("schema elements apply by kind, as the replay does", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      for (const [sql, relations] of orders) {
        await client.query(sql);
        const name = /CREATE SCHEMA (\w+)/.exec(sql)![1]!;
        const found = await values(
          client,
          `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${name}' AND c.relkind <> 'c' ORDER BY c.oid`,
        );
        assert.deepEqual(
          found
            .map(([relname]) => relname)
            .filter((relname) => !String(relname).endsWith("_a_seq")),
          relations,
          sql,
        );
        const model = await Effect.runPromise(replay(sql));
        assert.deepEqual(
          [...model.tables, ...(model.views ?? []), ...(model.sequences ?? [])]
            .filter((item) => item.identity.schema === name)
            .map((item) => item.name)
            .sort(),
          relations.filter((relname) => !relname.startsWith("ix")).sort(),
          sql,
        );
      }
    }),
  );

  native("an element of another schema is refused with the same message", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      for (const sql of [
        "CREATE SCHEMA s7 CREATE TABLE other.t(a int)",
        "CREATE SCHEMA s10 CREATE TABLE s10.t(a int) CREATE VIEW public.v AS SELECT 1",
      ]) {
        const refusal = (await client.query(sql).then(
          () => assert.fail("the schema was created"),
          (error: unknown) => error,
        )) as { code: string; message: string };
        assert.equal(refusal.code, "42P15");
        const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message]),
          [["IncompatibleChange", refusal.message]],
        );
      }
    }),
  );

  native("IF NOT EXISTS with elements is refused (0A000, not 42601)", () =>
    server.withDatabase(async (client) => {
      await assert.rejects(client.query("CREATE SCHEMA IF NOT EXISTS s CREATE TABLE t(a int)"), {
        code: "0A000",
        message: "CREATE SCHEMA IF NOT EXISTS cannot include schema elements",
      });
    }),
  );
};
