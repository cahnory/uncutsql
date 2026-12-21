// `COMMENT ON` of the catalog kinds in the driver (ADR 0073 Decision 2.7, PGC-09-3): `inspectDatabase`
// reads each comment as replay records it, the fingerprint covers them, and a migration runs them.
// The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { diffStructures } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const objects = `
CREATE FUNCTION obj_from_sql(internal) RETURNS internal LANGUAGE internal IMMUTABLE STRICT AS 'int4recv';
CREATE FUNCTION obj_to_sql(internal) RETURNS int LANGUAGE internal IMMUTABLE STRICT AS 'int4recv';
CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal), TO SQL WITH FUNCTION obj_to_sql(internal));
CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler;
CREATE TYPE obj_enum AS ENUM ('a');
CREATE CAST (obj_enum AS int) WITH INOUT;
CREATE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8;
CREATE FOREIGN DATA WRAPPER obj_fdw;
CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw;
CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv;
CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int);
CREATE OPERATOR FAMILY obj_opf USING btree;
CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS OPERATOR 1 <;
CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler;
CREATE TEXT SEARCH PARSER obj_prs (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);
CREATE TEXT SEARCH TEMPLATE obj_tmpl (LEXIZE = dsimple_lexize);
CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE = simple);
CREATE TEXT SEARCH CONFIGURATION obj_cfg (PARSER = default);
`;

const comments = `
COMMENT ON ACCESS METHOD obj_am IS 'access method';
COMMENT ON CAST (obj_enum AS int) IS 'cast';
COMMENT ON CONVERSION obj_conv IS 'conversion';
COMMENT ON FOREIGN DATA WRAPPER obj_fdw IS 'wrapper';
COMMENT ON FOREIGN TABLE obj_ft IS 'foreign table';
COMMENT ON OPERATOR ===(int, int) IS 'operator';
COMMENT ON OPERATOR FAMILY obj_opf USING btree IS 'family';
COMMENT ON OPERATOR CLASS obj_opc USING btree IS 'class';
COMMENT ON LANGUAGE obj_lang IS 'language';
COMMENT ON SERVER obj_srv IS 'server';
COMMENT ON TEXT SEARCH CONFIGURATION obj_cfg IS 'configuration';
COMMENT ON TEXT SEARCH DICTIONARY obj_dict IS 'dictionary';
COMMENT ON TEXT SEARCH PARSER obj_prs IS 'parser';
COMMENT ON TEXT SEARCH TEMPLATE obj_tmpl IS 'template';
COMMENT ON TRANSFORM FOR int LANGUAGE plpgsql IS 'transform';
`;

const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await inspectDatabase(client, scope).pipe(Effect.runPromise);
  await client.query("COMMIT");
  return read;
};

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("inspect reads the comments of the catalog kinds like replay", () =>
  server.withDatabase(async (client) => {
    await client.query(objects + comments);
    const read = await inspectedModel(client);
    const replayed = await Effect.runPromise(
      canonicalDatabaseSchema(
        await Effect.runPromise(
          Effect.flatMap(dialect.parse(objects + comments), dialect.toDatabaseSchema),
        ),
      ),
    );
    const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
    assert.deepEqual(diff.changes, []);
    assert.equal(read.accessMethods?.[0]?.comment, "access method");
    assert.equal(
      read.operatorFamilies?.find((item) => item.identity.name === "obj_opc")?.classes?.[0]
        ?.comment,
      "class",
    );
    assert.equal(read.tables.find((item) => item.name === "obj_ft")?.comment, "foreign table");
    assert.equal(
      (read.foreignData?.find((item) => item.kind === "server") as { comment?: string } | undefined)
        ?.comment,
      "server",
    );
  }),
);

native("the fingerprint covers the comments of the catalog kinds", () =>
  server.withDatabase(async (client) => {
    await client.query(objects);
    const bare = JSON.stringify((await fingerprintOf(client)).comments ?? []);
    await client.query(comments);
    const commented = await fingerprintOf(client);
    const kinds = new Set((commented.comments ?? []).map((row) => row["kind"]));
    for (const kind of [
      "access method",
      "cast",
      "foreign data wrapper",
      "foreign table",
      "operator class",
      "operator family",
      "server",
      "transform",
    ]) {
      assert.ok(kinds.has(kind), kind);
    }
    assert.notEqual(JSON.stringify(commented.comments), bare);
    await client.query("COMMENT ON SERVER obj_srv IS 'changed'");
    assert.notEqual(
      JSON.stringify((await fingerprintOf(client)).comments),
      JSON.stringify(commented.comments),
    );
  }),
);
