// Native checks of the dialect side of `extract` (ADR 0031 Decisions 5 and 6), registered by
// `native.test.ts` so that one cluster serves the file. Every fixture is loaded, its definitions
// are read under `search_path = pg_catalog`, restored into its canonical model and written as
// parts. H1: every deparsed text parses back. H2: `fromDatabaseSchema` accepts the result.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import { functionKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  restoreDefinitions,
  schema,
  schemaParts,
  toDatabaseSchema,
} from "../../src/index.ts";
import type { ExtractDefinitions, SchemaPart } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { modelOf } from "../workflow.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { CatalogSnapshot } from "./catalog.ts";
import type { NativeServer } from "./server.ts";

type Native = (name: string, body: (t: TestContext) => Promise<void>) => void;

type Client = Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0];

const schemaDocument = document(schema, trivia);
const run = Effect.runSync;

const userSchema = "n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'";

const relationMember = `
  JOIN pg_class c ON c.oid = o.relation JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE ${userSchema}`;

const queries = {
  checks: `SELECT n.nspname AS schema, c.relname AS "table", o.name, o.text
    FROM (SELECT conrelid AS relation, conname AS name, pg_get_constraintdef(oid) AS text
      FROM pg_constraint WHERE contype = 'c') o ${relationMember}`,
  columns: `SELECT n.nspname AS schema, c.relname AS "table", o.column, o.text
    FROM (SELECT d.adrelid AS relation, a.attname AS column,
        pg_get_expr(d.adbin, d.adrelid) AS text
      FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum) o
    ${relationMember}`,
  functionBodies: `SELECT n.nspname AS schema, p.proname AS name, p.pronargs::integer AS inputs,
      pg_get_function_sqlbody(p.oid) AS text
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prosqlbody IS NOT NULL AND ${userSchema}`,
  functions: `SELECT n.nspname AS schema, p.proname AS name, p.pronargs::integer AS inputs,
      pg_get_expr(p.proargdefaults, 0) AS text
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proargdefaults IS NOT NULL AND ${userSchema}`,
  indexes: `SELECT n.nspname AS schema, c.relname AS name, pg_get_indexdef(c.oid) AS text
    FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${userSchema}`,
  triggers: `SELECT n.nspname AS schema, c.relname AS "table", o.name, o.text
    FROM (SELECT tgrelid AS relation, tgname AS name, pg_get_triggerdef(oid) AS text
      FROM pg_trigger WHERE NOT tgisinternal) o ${relationMember}`,
  views: `SELECT n.nspname AS schema, c.relname AS name, pg_get_viewdef(c.oid) AS text
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm') AND ${userSchema}`,
};

/** The definitions of every user object, read as the driver will read them. */
const readDefinitions = async (client: Client, model: DatabaseSchema) => {
  await client.query("BEGIN; SET LOCAL search_path = pg_catalog");
  const rows = async (sql: string) => (await client.query(sql)).rows as never[];
  const keyed = async (sql: string, strict: boolean) =>
    ((await rows(sql)) as { inputs: number; name: string; schema: string; text: string }[]).flatMap(
      ({ inputs, name, schema: schemaName, text }) => {
        const matches = (model.functions ?? []).filter(
          (fn) =>
            fn.identity.schema === schemaName && fn.name === name && fn.signature.length === inputs,
        );
        // Functions of extensions are not in the model.
        if (!strict && matches.length === 0) {
          return [];
        }
        assert.equal(matches.length, 1, `one model function for ${schemaName}.${name}`);
        return [{ key: functionKey(matches[0]!), text }];
      },
    );
  const functions = await keyed(queries.functions, true);
  const functionBodies = await keyed(queries.functionBodies, false);
  const definitions: ExtractDefinitions = {
    checks: await rows(queries.checks),
    columns: await rows(queries.columns),
    functionBodies,
    functions,
    indexes: await rows(queries.indexes),
    triggers: await rows(queries.triggers),
    views: await rows(queries.views),
  };
  await client.query("COMMIT");
  return definitions;
};

const canonicalOf = (sql: string): DatabaseSchema => run(canonicalDatabaseSchema(modelOf(sql)));

/**
 * Runs the parts in order. Foreign keys are inline (Decision 7), so a part that reads a table of a
 * later one runs after it; schema files are declarations, not scripts.
 */
const load = async (client: Client, parts: readonly SchemaPart[]) => {
  // `DECLARE EXTERNAL` is UncutSQL syntax: the setup creates those objects.
  let pending = parts.filter((part) => part.path[0] !== "3-externals");
  while (pending.length) {
    const failed: { error: unknown; part: SchemaPart }[] = [];
    for (const part of pending) {
      try {
        await client.query(`SET check_function_bodies = off;\n${part.sql}`);
      } catch (error) {
        failed.push({ error, part });
      }
    }
    if (failed.length === pending.length) {
      throw new Error(`${failed[0]!.part.name} does not load: ${String(failed[0]!.error)}`);
    }
    pending = failed.map(({ part }) => part);
  }
};

/**
 * The model holds no name for a `NOT NULL` constraint (ADR 0004 Decision 5), so a declared one is
 * written back with PostgreSQL's default name: those names are not compared.
 */
const comparable = (snapshot: CatalogSnapshot) => ({
  ...snapshot,
  constraints: (snapshot.constraints as readonly { name: string; type: string }[])
    .map((item) => (item.type === "n" ? { ...item, name: "" } : item))
    .map((item) => JSON.stringify(item))
    .toSorted(),
});

export const extractTests = (
  native: Native,
  server: NativeServer,
  fixtures: readonly {
    readonly name: string;
    /** The setup, then the document without its `DECLARE` statements. */
    readonly runnable: string;
    readonly setup: string;
    readonly text: string;
  }[],
  execute: (client: Client, sql: string) => Promise<void>,
): void => {
  for (const fixture of fixtures) {
    native(`extract restores and writes ${fixture.name}`, async () => {
      const declared = modelOf(fixture.text);
      const expected = canonicalOf(fixture.text);
      const { definitions, snapshot } = await server.withDatabase(async (client) => {
        await execute(client, fixture.runnable);
        return {
          definitions: await readDefinitions(client, expected),
          snapshot: await catalogSnapshot(client),
        };
      });
      // `extract` adds the externals that the managed objects use (Decision 8).
      const input = {
        ...expected,
        ...(declared.externals === undefined ? {} : { externals: declared.externals }),
      };
      const { model, refusals } = run(restoreDefinitions(input, definitions));
      assert.deepEqual(refusals, []);
      const parts = run(schemaParts(model));
      for (const part of parts) {
        assert.equal(
          run(Effect.flatMap(schemaDocument.decode(part.sql), schemaDocument.encode)),
          part.sql,
        );
      }
      const byPath = parts.toSorted((left, right) =>
        left.path.join("/") < right.path.join("/") ? -1 : 1,
      );
      for (const ordered of [parts, byPath]) {
        const sql = ordered.map((part) => part.sql).join("\n");
        assert.equal(run(Effect.flatMap(schemaDocument.decode(sql), schemaDocument.encode)), sql);
        const read = run(
          Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)),
        );
        assert.deepEqual(run(canonicalDatabaseSchema(read)), expected);
      }
      // The written definitions mean what the live ones mean.
      await server.withDatabase(async (client) => {
        await execute(client, fixture.setup);
        await load(client, parts);
        await client.query("RESET check_function_bodies");
        assert.deepEqual(comparable(await catalogSnapshot(client)), comparable(snapshot));
      });
    });
  }
};
