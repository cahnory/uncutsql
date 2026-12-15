// The modules the type tests import are written by @uncutsql/generator-query, as an application's
// codegen writes them: they must stay what it writes from the fixtures' SQL.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { renderGraphSchemaModule } from "@uncutsql/generator-query";

import { catalogSql } from "./catalog.ts";
import { graphOf, sqliteSql } from "./fixtures.ts";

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
