import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect as sqlite } from "@uncutsql/sqlite";
import { mapper } from "@uncutsql/typescript";

import { graphSchemaFromSql } from "../src/from-sql.ts";
import { renderGraphSchemaModule } from "../src/schema-module.ts";
import { derive, graphOf, postgresqlSql, sqliteSql } from "./fixtures.ts";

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

test("a profile gives each column its representation", () => {
  const profiled = derive("sqlite", sqliteSql, { runtime: "bigint" });
  assert.deepEqual(profiled.diagnostics, []);
  const { posts } = profiled.schema.tables;
  assert.equal(posts?.columns["likes"]?.read?.as, "bigint");
  assert.equal(posts?.columns["content"]?.read?.as, "string");
  // The types are the mapper's: keys are branded, and a foreign key shares the brand of the key
  // it references; a nullable column's type leaves its null to the schema.
  const typeOf = (table: string, column: string) =>
    profiled.types.columns.find((typed) => typed.table === table && typed.column === column)?.value;
  assert.deepEqual(typeOf("posts", "id"), typeOf("comments", "post_id"));
  assert.deepEqual(typeOf("users", "nickname"), { kind: "primitive", name: "string" });
  assert.deepEqual(profiled.types.brand, { kind: "string", name: "~uncutsql/brand" });
});

test("the module declares Brand, the mapper's types and the columns' types beside the schema", () => {
  const module = Result.getOrThrow(
    renderGraphSchemaModule(derive("sqlite", sqliteSql, { runtime: "bigint" })),
  );
  assert.match(
    module,
    /\nexport type Brand<Base, Identity extends string> = Base & \{ readonly "~uncutsql\/brand": Identity; \};\n/,
  );
  assert.match(module, /\n {2}readonly "posts": \{\n {4}readonly "id": PostsId;\n/);
  assert.match(module, /\n {4}readonly "likes": bigint;\n/);
  assert.match(
    module,
    /\nexport const schema: typeof graph & \{ readonly "~columns"\?: Columns \} = graph;\n/,
  );
  // Without a profile, nothing is read with a representation: the schema alone.
  const plain = Result.getOrThrow(renderGraphSchemaModule(derive("sqlite", sqliteSql)));
  assert.doesNotMatch(plain, /Columns|Brand/);
});

test("the module binds the fragment types of @uncutsql/query to its schema", () => {
  for (const module of [
    Result.getOrThrow(renderGraphSchemaModule(derive("sqlite", sqliteSql))),
    Result.getOrThrow(renderGraphSchemaModule(derive("sqlite", sqliteSql, { runtime: "bigint" }))),
  ]) {
    assert.match(module, /\ntype Schema = \{ readonly schema: typeof schema \};\n/);
    assert.match(module, /\nexport type TableName = Query\.TableName<Schema>;\n/);
    assert.match(
      module,
      /\nexport type SelectOf<T extends TableName, Parent extends TableName = never> = Query\.SelectOf<\s*Schema,\s*T,\s*Parent\s*>;\n/,
    );
    assert.match(
      module,
      /\nexport type ParamsOfSet<T extends TableName, S> = Query\.ParamsOfSet<Schema, T, S>;\n$/,
    );
    // The database is the application's to create, with its targets.
    assert.doesNotMatch(module, /database\(/);
  }
});

test("a dialect the graph does not compile for is refused", () => {
  const result = Effect.runSync(
    Effect.result(graphSchemaFromSql({ ...sqlite, name: "mysql" }, sqliteSql, { mapper })),
  );
  assert.ok(Result.isFailure(result));
  assert.equal(
    result.failure.message,
    "the graph compiles for postgresql and sqlite, not for 'mysql'",
  );
});

// ADR 0073 Decision 9.1: a foreign table is a table whose rows another system holds. Every
// generator reads it as a table with the same columns.
test("a foreign table gives the same graph schema and module as a table with its columns", () => {
  const columns = `(id integer NOT NULL, name text, qty integer NOT NULL DEFAULT 0, note text COLLATE "C")`;
  const plain = `CREATE TABLE items ${columns}; CREATE TABLE owners (id integer PRIMARY KEY, name text NOT NULL);`;
  const foreign = `CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;
    CREATE FOREIGN TABLE items ${columns} SERVER s OPTIONS (schema_name 'remote', table_name 'things');
    CREATE TABLE owners (id integer PRIMARY KEY, name text NOT NULL);`;
  for (const typescript of [undefined, { runtime: "bigint" as const }]) {
    const expected = derive("postgresql", plain, typescript);
    const actual = derive("postgresql", foreign, typescript);
    assert.deepEqual(actual.diagnostics, expected.diagnostics);
    assert.deepEqual(actual.schema, expected.schema);
    assert.deepEqual(actual.types, expected.types);
    assert.equal(
      Result.getOrThrow(renderGraphSchemaModule(actual)),
      Result.getOrThrow(renderGraphSchemaModule(expected)),
    );
  }
});
