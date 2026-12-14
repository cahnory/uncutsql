import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { keepComments, parseExactJsonc, parseJsonc } from "../src/json.ts";

const failure = (effect: Effect.Effect<unknown, SyntaxError>) =>
  Effect.runSync(Effect.flip(effect)).message;

test("decision JSON keeps numbers exactly as written", () => {
  assert.deepEqual(
    Effect.runSync(parseExactJsonc('{"a":[0.1,1.50,1e2,-2.5E-3,0,9007199254740991,1e21]}')),
    {
      a: [0.1, 1.5, 100, -0.0025, 0, 9007199254740991, 1e21],
    },
  );
  for (const number of ["0.10000000000000001", "9007199254740993", "-0", "1e400", "1e-400"]) {
    assert.match(
      failure(parseExactJsonc(`{"fallback":{"literal": /* answered */ ${number}}}`)),
      new RegExp(`The number ${number} cannot be represented exactly`),
    );
  }
});

test("JSONC allows comments and trailing commas and refuses anything else malformed", () => {
  assert.deepEqual(
    Effect.runSync(parseJsonc('// note\n{"a": [1, 2,], /* b */ "b": {"c": null,},}\n')),
    { a: [1, 2], b: { c: null } },
  );
  for (const [text, message] of [
    ["", "value expected at line 1, column 1"],
    ['{"a": 01}', "comma expected at line 1, column 8"],
    ["{'a': 1}", "invalid symbol at line 1, column 2"],
    ['{\n  "a": 1\n  "b": 2\n}', "comma expected at line 3, column 3"],
    ['{"a": 1} {"b": 2}', "end of file expected at line 1, column 10"],
    ['{"a": "unterminated}', "unexpected end of string at line 1, column 7"],
  ] as const) {
    assert.equal(failure(parseJsonc(text)), message, text);
  }
});

test("JSONC values are built like JSON.parse builds them", () => {
  for (const text of [
    '{"__proto__": {"polluted": true}, "a": 1}',
    '{"a": 1, "b": 2, "a": 3}',
    '["\\ud800", "\\u00e9", 1e21, -1.5, true, null]',
  ]) {
    const value = Effect.runSync(parseJsonc(text));
    assert.deepStrictEqual(value, JSON.parse(text));
    assert.deepEqual(Object.keys(value as object), Object.keys(JSON.parse(text)));
  }
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

const id = (entry: unknown) =>
  typeof (entry as { id?: unknown } | null)?.id === "string"
    ? (entry as { id: string }).id
    : undefined;
const kept = (previous: string, fresh: string) => Effect.runSync(keepComments(previous, fresh, id));
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

test("a merge without comments writes the fresh rendering", () => {
  const fresh = json({ decisions: [{ id: "a" }] });
  assert.equal(kept('{"decisions": [{"id": "b"},],}', fresh), fresh);
});

test("comments follow their entries through a merge, members keep the file's order", () => {
  const previous = `// Answered over several sessions.
{
  "kind": "generate",
  "decisions": [ // all of them
    // a: renamed on purpose, see the ticket
    { "id": "a", "resolution": { "action": "rename" } }, // trailing a
    /* b: ask the team */
    {
      "id": "b", // inside b
      "candidates": ["x"],
    },
    // c goes away with its entry
    { "id": "c" },
  ],
}
`;
  const fresh = json({
    decisions: [
      { candidates: [], id: "new" },
      { candidates: ["x", "y"], id: "b" },
      { id: "a", resolution: { action: "rename" } },
    ],
    kind: "generate",
  });
  assert.equal(
    kept(previous, fresh),
    `// Answered over several sessions.
{
  "kind": "generate",
  "decisions": [ // all of them
    {
      "candidates": [],
      "id": "new"
    },
    /* b: ask the team */
    {
      "id": "b", // inside b
      "candidates": [
        "x",
        "y"
      ]
    },
    // a: renamed on purpose, see the ticket
    { "id": "a", "resolution": { "action": "rename" } } // trailing a
  ]
}
`,
  );
});

test("new entries follow the fresh layout, blank lines between one-line entries included", () => {
  const key = (entry: unknown) => (entry as { key?: string }).key;
  const previous = `{
  "decisions": [
    {"key": "1", "resolution": {"action": "pending"}},

    // check with ops first
    {"key": "2", "resolution": {"action": "accept"}}
  ]
}
`;
  const fresh = `{
  "decisions": [
    {"key":"0"},

    {"key":"2","resolution":{"action":"accept"}},

    {"key":"3"}
  ]
}
`;
  assert.equal(
    Effect.runSync(keepComments(previous, fresh, key)),
    `{
  "decisions": [
    {"key":"0"},

    // check with ops first
    {"key": "2", "resolution": {"action": "accept"}},

    {"key":"3"}
  ]
}
`,
  );
});

test("comments in empty, inline and emptied containers stay in place", () => {
  assert.equal(
    kept('{"decisions": [ // none yet\n]}', '{"decisions": [\n  {"id": "a"}\n]}'),
    '{"decisions": [ // none yet\n  {"id": "a"}\n]}',
  );
  assert.equal(
    kept('{"values": [1, /* two */ 2]}', '{"values": [3, 2, 4]}'),
    '{"values": [3, /* two */ 2, 4]}',
  );
  assert.equal(kept('{"values": [1, // one\n  2]}', '{"values": [2]}'), '{"values": [\n  2]}');
  assert.equal(kept('{"a": 1 // one\n}', '{"a": 1, "b": 2}'), '{"a": 1, // one\n "b": 2\n}');
});

test("a merge that cannot keep the comments writes nothing", () => {
  // The fresh rendering is refused like a decision file would be.
  const result = Effect.runSync(
    Effect.result(keepComments('{"a": 1 /* c */}', '{"a": 0.10000000000000001}', id)),
  );
  assert.ok(Result.isFailure(result));
  assert.match(result.failure.message, /cannot be represented exactly/);
});
