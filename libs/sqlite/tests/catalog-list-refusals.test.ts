// ADR 0073 Decision 2.1: SQLite refuses languages, transforms, access methods and conversions by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const refuses = (model: DatabaseSchema, message: string, code: string) => {
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(written));
  assert.equal((written.failure as Error).message, message);
  const lowered = Effect.runSync(
    Effect.result(lowerMigration({ procedures: [] }, { tables: [] }, model)),
  );
  assert.ok(Result.isFailure(lowered));
  const error = lowered.failure as Error & { diagnostics?: { code: string; message: string }[] };
  assert.equal(error.diagnostics?.[0]?.code, code);
  assert.ok(error.diagnostics?.[0]?.message.includes(message.split(" cannot be written")[0] ?? ""));
};

test("SQLite refuses a language by name", () => {
  refuses(
    { languages: [{ definition: { trusted: true }, name: "plv8" }], tables: [] },
    "Language plv8 cannot be written: the SQLite subset has no procedural languages",
    "UnsupportedLanguage",
  );
});

test("SQLite refuses a transform by type and language", () => {
  refuses(
    {
      tables: [],
      transforms: [{ definition: {}, language: "plpgsql", type: { name: "int" } }],
    },
    'Transform for {"name":"int"} language plpgsql cannot be written: the SQLite subset has no transforms',
    "UnsupportedTransform",
  );
});

test("SQLite refuses a publication by name", () => {
  refuses(
    { publications: [{ definition: {}, name: "pub" }], tables: [] },
    "Publication pub cannot be written: the SQLite subset has no publications yet; remove it",
    "UnsupportedPublication",
  );
});

test("SQLite refuses a security label by its object", () => {
  refuses(
    {
      securityLabels: [
        {
          label: "classified",
          provider: "sepgsql",
          target: { identity: { name: "t", schema: "public" }, kind: "table" },
        },
      ],
      tables: [],
    },
    "Security label on table public.t cannot be written: the SQLite subset has no security labels yet; remove it",
    "UnsupportedSecurityLabel",
  );
});

test("SQLite refuses a SetSecurityLabel procedure by its object", () => {
  const lowered = Effect.runSync(
    Effect.result(
      lowerMigration(
        {
          procedures: [
            {
              _tag: "SetSecurityLabel",
              after: "classified",
              provider: "sepgsql",
              target: { identity: { name: "t", schema: "public" }, kind: "table" },
            },
          ],
        },
        { tables: [] },
        { tables: [] },
      ),
    ),
  );
  assert.ok(Result.isFailure(lowered));
  const error = lowered.failure as Error & { diagnostics?: { code: string; message: string }[] };
  assert.equal(error.diagnostics?.[0]?.code, "UnsupportedSecurityLabel");
  assert.ok(error.diagnostics?.[0]?.message.startsWith("Security label on table public.t"));
});

test("SQLite refuses a subscription by name", () => {
  refuses(
    { subscriptions: [{ definition: {}, name: "sub" }], tables: [] },
    "Subscription sub cannot be written: the SQLite subset has no subscriptions yet; remove it",
    "UnsupportedSubscription",
  );
});

test("SQLite refuses an access method by name", () => {
  refuses(
    { accessMethods: [{ definition: {}, kind: "table", name: "columnar" }], tables: [] },
    "Access method columnar cannot be written: the SQLite subset has no access methods",
    "UnsupportedAccessMethod",
  );
});

test("SQLite refuses a conversion by name", () => {
  refuses(
    {
      conversions: [
        {
          definition: {},
          identity: { name: "latin", schema: "public" },
          name: "latin",
        },
      ],
      tables: [],
    },
    "Conversion latin cannot be written: the SQLite subset has no conversions",
    "UnsupportedConversion",
  );
});

test("SQLite refuses an operator by its label", () => {
  refuses(
    {
      operators: [
        {
          definition: {},
          identity: { name: "+", schema: "public" },
          left: { name: "int" },
          right: { name: "int" },
        },
      ],
      tables: [],
    },
    'Operator public.+({"name":"int"}, {"name":"int"}) cannot be written: the SQLite subset has no operators',
    "UnsupportedOperator",
  );
});

test("SQLite refuses an operator family by its label", () => {
  refuses(
    {
      operatorFamilies: [
        { definition: {}, identity: { name: "ops", schema: "public" }, method: "btree" },
      ],
      tables: [],
    },
    "Operator family public.ops USING btree cannot be written: the SQLite subset has no operator families",
    "UnsupportedOperatorFamily",
  );
});

test("SQLite refuses a text search object by its label", () => {
  refuses(
    {
      tables: [],
      textSearch: [
        { definition: {}, identity: { name: "english", schema: "public" }, kind: "configuration" },
      ],
    },
    "Text search configuration public.english cannot be written: the SQLite subset has no text search objects yet; remove it",
    "UnsupportedTextSearch",
  );
});

test("SQLite refuses foreign data by its label", () => {
  refuses(
    {
      foreignData: [
        {
          definition: { handler: { name: "postgres_fdw" } },
          kind: "foreignDataWrapper",
          name: "remote",
        },
      ],
      tables: [],
    },
    "foreign-data wrapper remote cannot be written: the SQLite subset has no foreign data yet; remove it",
    "UnsupportedForeignData",
  );
  refuses(
    {
      foreignData: [{ definition: {}, kind: "userMapping", role: "reader", server: "origin" }],
      tables: [],
    },
    "user mapping for reader server origin cannot be written: the SQLite subset has no foreign data yet; remove it",
    "UnsupportedForeignData",
  );
});

test("SQLite refuses a cast by its source and target types", () => {
  refuses(
    {
      casts: [
        {
          definition: { context: "assignment" },
          source: { name: "int" },
          target: { name: "text" },
        },
      ],
      tables: [],
    },
    'Cast from type {"name":"int"} to type {"name":"text"} cannot be written: the SQLite subset has no casts',
    "UnsupportedCast",
  );
});
