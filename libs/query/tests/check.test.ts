import assert from "node:assert/strict";
import { test } from "node:test";

import { checkMutation, checkQuery } from "../src/define.ts";
import { catalogSql } from "./catalog.ts";
import {
  catalogMutationCases,
  catalogQueryCases,
  mutationCases,
  pendingCatalogMutationCases,
  portableQueryCases,
  queryCases,
} from "./check-cases.ts";
import { graphOf, sqliteSql } from "./fixtures.ts";

const schema = graphOf("sqlite", sqliteSql);
const issuesOf = (issues: readonly { location: readonly (number | string)[]; message: string }[]) =>
  issues.map(({ location, message }) => [location.join("."), message]);

test("the checker refuses wrong queries with the messages of the types", () => {
  for (const [definition, expected] of queryCases) {
    assert.deepEqual(
      issuesOf(checkQuery(schema, definition).issues),
      expected,
      JSON.stringify(definition),
    );
  }
});

test("the checker refuses wrong queries on the catalog with the messages of the types", () => {
  const catalog = graphOf("sqlite", catalogSql.sqlite);
  for (const [definition, expected] of catalogQueryCases) {
    assert.deepEqual(
      issuesOf(checkQuery(catalog, definition).issues),
      expected,
      JSON.stringify(definition),
    );
  }
});

test("several targets refuse what each dialect writes its own way; one target accepts it", () => {
  for (const [definition, expected] of portableQueryCases) {
    const json = JSON.stringify(definition);
    assert.deepEqual(
      issuesOf(checkQuery(schema, definition, ["sqlite", "postgresql"]).issues),
      expected,
      json,
    );
    assert.deepEqual(checkQuery(schema, definition).issues, [], json);
  }
});

test("the checker refuses wrong mutations with the messages of the types", () => {
  for (const [definition, expected] of mutationCases) {
    assert.deepEqual(
      issuesOf(checkMutation(schema, definition).issues),
      expected,
      JSON.stringify(definition),
    );
  }
});

test("the checker refuses wrong mutations on the catalog with the messages of the types", () => {
  const catalog = graphOf("sqlite", catalogSql.sqlite);
  for (const [definition, expected] of catalogMutationCases) {
    assert.deepEqual(
      issuesOf(checkMutation(catalog, definition).issues),
      expected,
      JSON.stringify(definition),
    );
  }
});

test("the checker refuses a create with from under a relation (types pending)", () => {
  const catalog = graphOf("sqlite", catalogSql.sqlite);
  for (const [definition, expected] of pendingCatalogMutationCases) {
    assert.deepEqual(
      issuesOf(checkMutation(catalog, definition).issues),
      expected,
      JSON.stringify(definition),
    );
  }
});

test("params are typed by their position", () => {
  const { issues, params } = checkMutation(schema, {
    create: "users",
    values: {
      email: { param: "email" },
      first_name: { param: "name" },
      nickname: { param: "nick" },
    },
  });
  assert.deepEqual(issues, []);
  assert.deepEqual(Object.fromEntries(params), {
    email: { column: "text", nullable: false, scalar: "string" },
    name: { column: "text", nullable: false, scalar: "string" },
    nick: { column: "text", nullable: true, scalar: "string" },
  });
  // A param written where NULL is taken and where it is not must not be NULL.
  const both = checkQuery(schema, {
    u: {
      from: "users",
      select: {
        a: { isNotDistinct: ["nickname", { param: "n" }] },
        b: { eq: ["nickname", { param: "n" }] },
      },
    },
  });
  assert.deepEqual(both.params.get("n"), { column: "text", nullable: false, scalar: "string" });
});

test("a column written last needs the key of its rows", () => {
  const catalog = graphOf("sqlite", catalogSql.sqlite);
  const checked = checkMutation(catalog, {
    set: { readings: { update: { set: { note: "article/title" } } } },
    update: "articles",
    where: true,
  });
  assert.deepEqual(issuesOf(checked.issues), [
    [
      "set.readings.update.set.note",
      "✗ 'note' reads through a relation, so it is written last, after the writes through relations, by the row's key: 'readings' has none",
    ],
  ]);
});
