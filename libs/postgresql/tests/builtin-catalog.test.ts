import assert from "node:assert/strict";
import { test } from "node:test";

import {
  builtinAccessMethods,
  builtinCasts,
  builtinConversions,
  builtinEncodings,
  builtinFunctions,
  builtinLanguages,
  builtinOperators,
  builtinTextSearchConfigurations,
  builtinTextSearchDictionaries,
  builtinTextSearchParsers,
  builtinTextSearchTemplates,
  builtinTextSearchTokenTypes,
  builtinTypes,
  encodingName,
} from "../src/model/builtin-catalog.ts";

test("the generated catalog decodes", () => {
  const sum = builtinFunctions().filter(
    (fn) => fn.name === "sum" && fn.argumentTypes[0] === "int4",
  );
  assert.deepEqual(
    sum.map((fn) => [fn.kind, fn.result, fn.volatility, fn.setReturning]),
    [["aggregate", "int8", "immutable", false]],
  );
  const concat = builtinFunctions().find((fn) => fn.name === "concat_ws");
  assert.equal(concat?.variadic, "any");
  assert.ok(builtinFunctions().some((fn) => fn.kind === "window" && fn.name === "row_number"));
  assert.ok(builtinFunctions().some((fn) => fn.setReturning && fn.name === "generate_series"));
  assert.ok(builtinFunctions().some((fn) => fn.defaults > 0));
  assert.ok(builtinFunctions().some((fn) => fn.argumentNames.includes("delimiter")));
  const plus = builtinOperators().find(
    (op) => op.name === "+" && op.left === "int4" && op.right === "int4",
  );
  assert.equal(plus?.result, "int4");
  assert.ok(builtinOperators().some((op) => op.name === "-" && op.left === undefined));
  const cast = builtinCasts().find((c) => c.source === "int4" && c.target === "int8");
  assert.deepEqual([cast?.context, cast?.method], ["implicit", "function"]);
  const text = builtinTypes().find((type) => type.name === "text");
  assert.deepEqual(
    [text?.category, text?.preferred, text?.collatable, text?.array, text?.typtype],
    ["S", true, true, "_text", "b"],
  );
  assert.equal(builtinTypes().find((type) => type.name === "int4")?.collatable, false);
});

test("the generated languages, access methods and conversions decode", () => {
  assert.deepEqual(
    builtinLanguages().map((language) => [language.name, language.trusted]),
    [
      ["c", false],
      ["internal", false],
      ["sql", true],
    ],
  );
  const btree = builtinAccessMethods().find((method) => method.name === "btree");
  assert.deepEqual([btree?.type, btree?.handler], ["index", "bthandler"]);
  assert.equal(builtinAccessMethods().find((method) => method.name === "heap")?.type, "table");
  const conversion = builtinConversions().find((c) => c.name === "iso_8859_1_to_utf8");
  assert.deepEqual(
    [conversion?.from, conversion?.to, conversion?.function, conversion?.namespace],
    ["LATIN1", "UTF8", "iso8859_1_to_utf8", "pg_catalog"],
  );
  assert.equal(conversion?.default, true);
  assert.ok(builtinEncodings().includes("UTF8"));
  assert.ok(!builtinEncodings().includes(""));
});

test("encodingName reads names as pg_char_to_encoding does", () => {
  assert.equal(encodingName("UTF8"), "UTF8");
  assert.equal(encodingName("utf8"), "UTF8");
  assert.equal(encodingName("UTF-8"), "UTF8");
  assert.equal(encodingName("utf_8"), "UTF8");
  assert.equal(encodingName("Unicode"), "UTF8");
  assert.equal(encodingName("latin-1"), "LATIN1");
  assert.equal(encodingName("iso_8859-1"), "LATIN1");
  assert.equal(encodingName("iso88591"), "LATIN1");
  assert.equal(encodingName("Win 1251"), "WIN1251");
  assert.equal(encodingName("SQL_ASCII"), "SQL_ASCII");
  assert.equal(encodingName("sjis"), "SJIS");
  assert.equal(encodingName("EUC-JIS-2004"), "EUC_JIS_2004");
  assert.equal(encodingName("unknown"), undefined);
  assert.equal(encodingName(""), undefined);
  assert.equal(encodingName("---"), undefined);
  assert.equal(encodingName("utf8".padEnd(64, "x")), undefined);
  assert.equal(encodingName("constructor"), undefined);
});

test("the generated text search objects decode", () => {
  assert.deepEqual(builtinTextSearchParsers(), [
    {
      end: "prsd_end",
      gettoken: "prsd_nexttoken",
      headline: "prsd_headline",
      lextypes: "prsd_lextype",
      name: "default",
      start: "prsd_start",
    },
  ]);
  const simple = builtinTextSearchTemplates().find((template) => template.name === "simple");
  assert.deepEqual(simple, { init: "dsimple_init", lexize: "dsimple_lexize", name: "simple" });
  const stem = builtinTextSearchDictionaries().find((dict) => dict.name === "english_stem");
  assert.deepEqual(stem, {
    name: "english_stem",
    options: "language = 'english', stopwords = 'english'",
    template: "snowball",
  });
  assert.equal(
    builtinTextSearchDictionaries().find((dict) => dict.name === "simple")?.options,
    undefined,
  );
  const english = builtinTextSearchConfigurations().find((config) => config.name === "english");
  assert.equal(english?.parser, "default");
  assert.deepEqual(english?.mappings.slice(0, 2), [
    { dictionary: "english_stem", sequence: 1, token: "asciihword" },
    { dictionary: "english_stem", sequence: 1, token: "asciiword" },
  ]);
  assert.deepEqual(builtinTextSearchTokenTypes().slice(0, 2), [
    { alias: "asciiword", id: 1 },
    { alias: "word", id: 2 },
  ]);
  assert.equal(builtinTextSearchTokenTypes().length, 23);
});

test("the text search mappings of a configuration are sorted by token, then by sequence", () => {
  for (const config of builtinTextSearchConfigurations()) {
    const keys = config.mappings.map((mapping) => [mapping.token, mapping.sequence] as const);
    const sorted = keys.toSorted(
      ([left, leftSeq], [right, rightSeq]) =>
        (left < right ? -1 : left > right ? 1 : 0) || leftSeq - rightSeq,
    );
    assert.deepEqual(keys, sorted, config.name);
  }
});
