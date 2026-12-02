import assert from "node:assert/strict";
import { test } from "node:test";

import {
  accessMethodExtension,
  extensionByName,
  extensionCatalog,
  extensionDefaultOperatorClass,
  extensionFunctions,
  extensionOperatorClass,
  extensionType,
} from "../src/index.ts";

test("the extension catalog holds the initial extensions of ADR 0026", () => {
  assert.deepEqual(
    extensionCatalog.map((extension) => extension.name),
    [
      "btree_gin",
      "btree_gist",
      "citext",
      "fuzzystrmatch",
      "hstore",
      "pg_stat_statements",
      "pg_trgm",
      "pgcrypto",
      "pgstattuple",
      "uuid-ossp",
      "vector",
    ],
  );
});

test("a type, a class and a default class each have one owner across the catalog", () => {
  const unique = (keys: readonly string[]) => assert.deepEqual(keys, [...new Set(keys)]);
  const classes = extensionCatalog.flatMap((extension) => extension.operatorClasses);
  unique(extensionCatalog.flatMap((extension) => extension.types.map((type) => type.name)));
  unique(extensionCatalog.flatMap((extension) => extension.accessMethods));
  unique(classes.map((item) => `${item.method} ${item.name}`));
  unique(classes.filter((item) => item.default).map((item) => `${item.method} ${item.input}`));
});

test("the extension lookups find each object with its extension", () => {
  assert.equal(extensionByName("citext")?.name, "citext");
  assert.equal(extensionByName("postgis"), undefined);
  assert.deepEqual(extensionType("vector")?.value.modifier, {
    kind: "positive integer",
    max: 16_000,
    min: 1,
  });
  assert.equal(extensionType("citext")?.value.modifier, "none");
  assert.equal(extensionType("integer"), undefined);
  assert.deepEqual(
    extensionFunctions("gen_salt").map((found) => [
      found.extension.name,
      found.value.arguments.length,
    ]),
    [
      ["pgcrypto", 1],
      ["pgcrypto", 2],
    ],
  );
  assert.deepEqual(extensionFunctions("constructor"), []);
  assert.equal(accessMethodExtension("hnsw")?.name, "vector");
  assert.equal(accessMethodExtension("btree"), undefined);
  assert.equal(extensionOperatorClass("gin", "gin_trgm_ops")?.extension.name, "pg_trgm");
  assert.equal(extensionOperatorClass("btree", "gin_trgm_ops"), undefined);
  assert.equal(extensionDefaultOperatorClass("gist", "integer")?.value.name, "gist_int4_ops");
  assert.equal(extensionDefaultOperatorClass("gin", "text")?.value.name, "text_ops");
  assert.equal(extensionDefaultOperatorClass("hnsw", "vector"), undefined);
});
