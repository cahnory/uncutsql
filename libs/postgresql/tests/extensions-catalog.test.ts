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
  fixedExtensionSchema,
} from "../src/index.ts";

test("the extension catalog holds the initial extensions of ADR 0026", () => {
  assert.deepEqual(
    extensionCatalog.map((extension) => extension.name),
    [
      "btree_gin",
      "btree_gist",
      "citext",
      "dblink",
      "dict_int",
      "dict_xsyn",
      "file_fdw",
      "fuzzystrmatch",
      "hstore",
      "pg_stat_statements",
      "pg_trgm",
      "pgcrypto",
      "pgstattuple",
      "plperl",
      "plperlu",
      "plpython3u",
      "pltcl",
      "pltclu",
      "postgres_fdw",
      "unaccent",
      "uuid-ossp",
      "vector",
    ],
  );
});

test("only the procedural language entries fix a schema (ADR 0073 Decision 15.3)", () => {
  const fixed = extensionCatalog.filter((extension) => extension.schema !== undefined);
  assert.deepEqual(
    fixed.map((extension) => [extension.name, extension.schema, extension.relocatable]),
    ["plperl", "plperlu", "plpython3u", "pltcl", "pltclu"].map((name) => [
      name,
      "pg_catalog",
      false,
    ]),
  );
  assert.equal(fixedExtensionSchema("plpgsql"), "pg_catalog");
  assert.equal(fixedExtensionSchema("plperl"), "pg_catalog");
  assert.equal(fixedExtensionSchema("citext"), undefined);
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

test("the catalog lists functions with an internal argument (ADR 0073 Decision 15.5)", () => {
  const [inline] = extensionFunctions("plperl_inline_handler");
  assert.equal(inline?.extension.name, "plperl");
  assert.deepEqual(inline?.value.arguments, ["internal"]);
  assert.equal(inline?.value.result, "void");
  assert.deepEqual(
    ["plperlu_inline_handler", "plpython3_inline_handler"].map(
      (name) => extensionFunctions(name)[0]?.extension.name,
    ),
    ["plperlu", "plpython3u"],
  );
  assert.deepEqual(extensionFunctions("pltcl_inline_handler"), []);
  assert.equal(extensionFunctions("dintdict_init")[0]?.extension.name, "dict_int");
  assert.deepEqual(extensionFunctions("dintdict_init")[0]?.value.arguments, ["internal"]);
});
