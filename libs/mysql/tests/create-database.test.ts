import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { createDatabase, schema } from "../src/index.ts";
import type { CreateDatabase } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const databases = document(createDatabase, trivia);

const roundTrip = (source: string, expected: string): CreateDatabase => {
  const value = run(databases.decode(source));
  const rendered = run(databases.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(databases.decode(rendered)), value, source);
  assert.equal(run(databases.encode(JSON.parse(JSON.stringify(value)))), rendered, source);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(databases.decode(source)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

test("CREATE DATABASE and CREATE SCHEMA keep their spelling", () => {
  assert.deepEqual(roundTrip("create database d", "CREATE DATABASE d"), {
    _tag: "CreateDatabase",
    ifNotExists: false,
    keyword: "DATABASE",
    name: "d",
    options: [],
  });
  assert.equal(
    roundTrip("CREATE SCHEMA IF NOT EXISTS `Shop`", "CREATE SCHEMA IF NOT EXISTS Shop").keyword,
    "SCHEMA",
  );
});

test("charset and collation options read every spelling and write one", () => {
  const value = roundTrip(
    "CREATE DATABASE d DEFAULT CHARSET = UTF8MB4 DEFAULT COLLATE 'utf8mb4_bin' CHARACTER SET latin1",
    "CREATE DATABASE d CHARACTER SET = utf8mb4 COLLATE = utf8mb4_bin CHARACTER SET = latin1",
  );
  assert.deepEqual(value.options, [
    { _tag: "CharacterSet", charset: "utf8mb4" },
    { _tag: "Collate", collation: "utf8mb4_bin" },
    { _tag: "CharacterSet", charset: "latin1" },
  ]);
});

test("ENCRYPTION and READ ONLY are named errors", () => {
  for (const source of [
    "CREATE DATABASE d ENCRYPTION = 'Y'",
    "CREATE DATABASE d DEFAULT ENCRYPTION 'N'",
    "CREATE DATABASE d CHARSET utf8mb4 ENCRYPTION 'N'",
  ]) {
    assert.match(failure(source), /ENCRYPTION is not supported/, source);
  }
  assert.match(failure("CREATE DATABASE d READ ONLY = 1"), /READ ONLY is not supported/);
});

test("a database name has one part and is required", () => {
  assert.ok(failure("CREATE DATABASE a.b").length > 0);
  assert.ok(failure("CREATE DATABASE").length > 0);
  assert.ok(failure("CREATE DATABASE select").length > 0);
});

test("the schema dispatches DATABASE and SCHEMA to the same codec", () => {
  const statements = run(document(schema, trivia).decode("CREATE SCHEMA a; CREATE DATABASE b;"));
  assert.deepEqual(
    statements.map((statement) => statement._tag === "CreateDatabase" && statement.keyword),
    ["SCHEMA", "DATABASE"],
  );
});
