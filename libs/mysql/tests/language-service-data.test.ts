// The names of data statements: the target and the written columns are references, the names of
// their expressions, aliases and qualifiers are unresolved.
import assert from "node:assert/strict";
import { test } from "node:test";

import { languageService } from "../src/language-service.ts";

const { analyze } = languageService;
const create = "CREATE TABLE t (a INT, b INT);\n";

const names = (source: string) => {
  const found = analyze(source);
  const text = ({ end, start }: { end: number; start: number }) => source.slice(start, end);
  const keyOf = new Map(found.declarations.map((item) => [item.key, item.selection]));
  return {
    diagnostics: found.diagnostics,
    references: found.references.map((use) => [text(use), text(keyOf.get(use.key)!)]),
    symbols: found.symbols.length,
    unresolved: [
      ...new Set((found.unresolvedNames ?? []).map((use) => `${use.context}:${text(use)}`)),
    ],
  };
};

test("the target and the written columns are references", () => {
  for (const [source, references, unresolved] of [
    ["INSERT INTO t (b, a) VALUES (a + 1, 2)", ["t", "b", "a"], ["query:a"]],
    ["UPDATE t AS x SET x.a = x.b WHERE b = 1", ["t", "a"], ["query:x", "query:b"]],
    ["DELETE FROM t WHERE a = 1", ["t"], ["query:a"]],
    ["TRUNCATE t", ["t"], []],
  ] as const) {
    assert.deepEqual(
      names(`${create}${source};`),
      {
        diagnostics: [],
        references: references.map((name) => [name, name]),
        symbols: 1,
        unresolved,
      },
      source,
    );
  }
});

test("a refused data statement references nothing and keeps its expression names", () => {
  const found = names(`${create}UPDATE t SET nope = a;`);
  assert.deepEqual(found.references, []);
  assert.deepEqual(found.unresolved, ["query:a"]);
  assert.equal(found.diagnostics.length, 1);
});

test("a data statement on another document's table is not reported", () => {
  for (const source of [
    "INSERT INTO db.t (a) VALUES (1)",
    "UPDATE t SET a = 1",
    "DELETE FROM t",
    "TRUNCATE db.t",
  ]) {
    assert.deepEqual(analyze(source).diagnostics, [], source);
  }
});
