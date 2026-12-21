// `generate` and `fromDatabaseSchema` for transforms (ADR 0073 Decisions 2.5, 6.4 and 6.9, PGC-02-9):
// a transform follows its functions and precedes the routines that name it; a function on a cycle
// through transforms is staged. The native runs are the `transforms-*` migration fixtures and
// `tests/native/transforms.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const from = `CREATE FUNCTION fa(internal) RETURNS internal LANGUAGE internal STABLE AS 'int4abs';`;
const to = `CREATE FUNCTION tb(internal) RETURNS integer LANGUAGE internal STABLE AS 'int4abs';`;
const transform = `CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal));`;
const routine = `CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE integer AS 'begin return 1; end';`;
// A function on the cycle: its clause names the transform that runs it, so the script that builds it
// writes the clause last.
const plain = `CREATE FUNCTION fa(internal) RETURNS internal LANGUAGE internal STABLE AS 'int4abs';`;
const looping = `${plain} CREATE TRANSFORM FOR integer LANGUAGE internal (FROM SQL WITH FUNCTION fa(internal));
CREATE OR REPLACE FUNCTION fa(internal) RETURNS internal LANGUAGE internal STABLE TRANSFORM FOR TYPE integer AS 'int4abs';`;

const lines = (text: string): string[] =>
  text
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line))
    .map((line) => line.replace(/\(.*$/, "").replace(/ AS '.*$/, ""));

const generated = (before: string, after: string, down = false): string[] => {
  const b = modelOf(before);
  const a = modelOf(after);
  const up = upMigration(b, a);
  const migration = down ? downMigration(up) : up;
  assert.ok(typeof migration !== "string");
  return lines(Effect.runSync(down ? script(migration, a, b) : script(migration, b, a)));
};

const written = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );

test("a transform follows its function and precedes the routine that names it", () => {
  assert.deepEqual(generated("", `${from} ${transform} ${routine}`), [
    "CREATE FUNCTION public.fa",
    "CREATE TRANSFORM FOR INTEGER LANGUAGE plpgsql ",
    "CREATE FUNCTION public.r",
  ]);
  const model = modelOf(`${from} ${transform} ${routine}`);
  assert.deepEqual(modelOf(written(model)), model);
  assert.deepEqual(
    lines(written(model)).map((line) => line.slice(0, 22)),
    ["CREATE FUNCTION public", "CREATE TRANSFORM FOR I", "CREATE FUNCTION public"],
  );
});

test("a changed function is CREATE OR REPLACE, a changed type or language a drop and a create", () => {
  const both = `${from} ${to}`;
  assert.deepEqual(
    generated(
      `${both} ${transform}`,
      `${both} ${transform.replace("fa(internal)", "fa(internal), TO SQL WITH FUNCTION tb(internal)")}`,
    ),
    ["CREATE OR REPLACE TRANSFORM FOR INTEGER LANGUAGE plpgsql "],
  );
  assert.deepEqual(
    generated(`${both} ${transform}`, `${both} ${transform.replace("integer", "bigint")}`),
    [
      "CREATE TRANSFORM FOR BIGINT LANGUAGE plpgsql ",
      "DROP TRANSFORM FOR INTEGER LANGUAGE plpgsql;",
    ],
  );
});

test("a transform is dropped after its routines and before its functions", () => {
  assert.deepEqual(generated(`${from} ${transform} ${routine}`, ""), [
    "DROP FUNCTION public.r",
    "DROP TRANSFORM FOR INTEGER LANGUAGE plpgsql;",
    "DROP FUNCTION public.fa",
  ]);
  assert.deepEqual(generated("", `${from} ${transform} ${routine}`, true), [
    "DROP FUNCTION public.r",
    "DROP TRANSFORM FOR INTEGER LANGUAGE plpgsql;",
    "DROP FUNCTION public.fa",
  ]);
});

test("a function on a cycle through transforms is staged, up and down", () => {
  assert.deepEqual(generated("", looping), [
    "CREATE FUNCTION public.fa",
    "CREATE TRANSFORM FOR INTEGER LANGUAGE internal ",
    "CREATE OR REPLACE FUNCTION public.fa",
  ]);
  assert.deepEqual(generated("", looping, true), [
    "CREATE OR REPLACE FUNCTION public.fa",
    "DROP TRANSFORM FOR INTEGER LANGUAGE internal;",
    "DROP FUNCTION public.fa",
  ]);
  const model = modelOf(looping);
  const text = written(model);
  assert.deepEqual(modelOf(text), model);
  assert.equal((text.match(/TRANSFORM FOR TYPE/g) ?? []).length, 1);
  assert.equal((text.match(/CREATE OR REPLACE FUNCTION/g) ?? []).length, 1);
});
