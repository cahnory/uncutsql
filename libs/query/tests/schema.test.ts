import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect as sqlite } from "@uncutsql/sqlite";
import { mapper } from "@uncutsql/typescript";

import { graphSchemaWith } from "../src/from-sql.ts";
import { renderGraphSchemaModule } from "../src/schema-module.ts";
import { catalogSql } from "./catalog.ts";
import { graphOf, postgresqlSql, sqliteSql } from "./fixtures.ts";

for (const [dialect, sql] of [
  ["sqlite", sqliteSql],
  ["postgresql", postgresqlSql],
] as const) {
  test(`derives the graph schema from the SQL (${dialect})`, () => {
    const { dialect: replayedBy, tables } = graphOf(dialect, sql);
    assert.equal(replayedBy, dialect);
    assert.deepEqual(Object.keys(tables), ["users", "posts", "comments"]);

    // Relations: the constraint names the side that holds the key, the table names the other.
    assert.deepEqual(tables["posts"]!.relations, {
      author: {
        cardinality: "one",
        foreignKey: "local",
        nullable: false,
        on: [["user_id", "id"]],
        table: "users",
      },
      comments: {
        cardinality: "many",
        foreignKey: "target",
        nullable: false,
        on: [["id", "post_id"]],
        table: "comments",
      },
    });
    assert.deepEqual(tables["comments"]!.relations, {
      author: {
        cardinality: "one",
        foreignKey: "local",
        nullable: false,
        on: [["user_id", "id"]],
        table: "users",
      },
      comments: {
        cardinality: "many",
        foreignKey: "target",
        nullable: false,
        on: [["id", "parent_id"]],
        table: "comments",
      },
      parent: {
        cardinality: "one",
        foreignKey: "local",
        nullable: true,
        on: [["parent_id", "id"]],
        table: "comments",
      },
      post: {
        cardinality: "one",
        foreignKey: "local",
        nullable: false,
        on: [["post_id", "id"]],
        table: "posts",
      },
    });
    assert.deepEqual(Object.keys(tables["users"]!.relations), ["posts", "comments"]);

    // Writing: what an insert must, may or cannot write; keys for upserts and reads after writes.
    const posts = tables["posts"]!.columns;
    assert.equal(posts["user_id"]!.insert, "required");
    assert.equal(posts["likes"]!.insert, "optional");
    assert.equal(posts["slug"]!.insert, "forbidden");
    assert.equal(posts["slug"]!.update, false);
    assert.equal(posts["id"]!.insert, "optional");
    assert.deepEqual(tables["users"]!.keys, [["id"], ["email"]]);
    assert.equal(tables["users"]!.columns["nickname"]!.nullable, true);
    assert.equal(tables["users"]!.columns["first_name"]!.type, "text");
    assert.equal(posts["likes"]!.type, "integer");
  });
}

test("a reverse relation whose foreign key is a key is a nullable one", () => {
  const { tables } = graphOf(
    "sqlite",
    `CREATE TABLE users (id INTEGER PRIMARY KEY) STRICT;
     CREATE TABLE profiles (user_id INTEGER PRIMARY KEY REFERENCES users (id), bio TEXT) STRICT;`,
  );
  assert.deepEqual(tables["users"]!.relations["profiles"], {
    cardinality: "one",
    foreignKey: "target",
    nullable: true,
    on: [["id", "user_id"]],
    table: "profiles",
  });
  assert.deepEqual(tables["profiles"]!.relations["user"], {
    cardinality: "one",
    foreignKey: "local",
    nullable: false,
    on: [["user_id", "id"]],
    table: "users",
  });
});

test("two foreign keys to the same table name their reverse sides apart", () => {
  const { tables } = graphOf(
    "sqlite",
    `CREATE TABLE users (id INTEGER PRIMARY KEY) STRICT;
     CREATE TABLE posts (
       id INTEGER PRIMARY KEY,
       author_id INTEGER NOT NULL REFERENCES users (id),
       editor_id INTEGER REFERENCES users (id)
     ) STRICT;`,
  );
  assert.deepEqual(Object.keys(tables["posts"]!.relations), ["author", "editor"]);
  assert.deepEqual(Object.keys(tables["users"]!.relations), ["postsByAuthor", "postsByEditor"]);
  assert.equal(tables["posts"]!.relations["editor"]!.nullable, true);
});

test("the generated schema module of the tests is up to date", () => {
  const expected = renderGraphSchemaModule(graphOf("sqlite", sqliteSql), "../../src/index.ts");
  assert.equal(readFileSync(new URL("generated/schema.ts", import.meta.url), "utf8"), expected);
});

test("the generated catalog module of the tests is up to date", () => {
  const expected = renderGraphSchemaModule(
    graphOf("sqlite", catalogSql.sqlite),
    "../../src/index.ts",
  );
  assert.equal(readFileSync(new URL("generated/catalog.ts", import.meta.url), "utf8"), expected);
});

test("a dialect the graph does not compile for is refused", () => {
  const result = Effect.runSync(
    Effect.result(graphSchemaWith(mapper, { ...sqlite, name: "mysql" }, sqliteSql)),
  );
  assert.ok(Result.isFailure(result));
  assert.equal(
    result.failure.message,
    "the graph compiles for postgresql and sqlite, not for 'mysql'",
  );
});
