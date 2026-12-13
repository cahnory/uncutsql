// The editor's completions, through the TypeScript language service: an object being written
// offers the keys of the grammar, a path the segments that lead somewhere.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const here = fileURLToPath(new URL(".", import.meta.url));
const file = join(here, "completions-cases.ts");
const header = [
  `import { graph } from ${JSON.stringify(join(here, "../src/index.ts"))};`,
  `import { schema } from ${JSON.stringify(join(here, "generated/schema.ts"))};`,
  "const db = graph(schema);",
  "",
].join("\n");

/** Each definition, `|` where the cursor is, names the completions hold, and names they must not. */
const cases: readonly (readonly [string, string, readonly string[], readonly string[]])[] = [
  ["a root field", `db.query({ u: { | } });`, ["from", "select", "count", "eq"], ["charAt"]],
  ["a key being typed", `db.query({ u: { fr| } });`, ["from"], ["charAt"]],
  [
    "a node after from",
    `db.query({ u: { from: "users", | } });`,
    ["select", "where", "orderBy"],
    ["eq", "count"],
  ],
  [
    "a field",
    `db.query({ u: { from: "users", select: { x: { | } } } });`,
    ["from", "count"],
    ["charAt"],
  ],
  [
    "a where",
    `db.query({ u: { from: "users", select: { id: "id" }, where: { | } } });`,
    ["eq", "and", "in"],
    ["from", "select", "charAt"],
  ],
  [
    "an and item",
    `db.query({ u: { from: "users", select: { id: "id" }, where: { and: [{ | }] } } });`,
    ["eq", "exists"],
    ["from", "charAt"],
  ],
  [
    "an orderBy item",
    `db.query({ u: { from: "users", select: { id: "id" }, orderBy: [{ | }] } });`,
    ["asc", "desc"],
    ["eq", "from"],
  ],
  ["a from", `db.query({ u: { from: "|" } });`, ["users", "posts"], []],
  [
    "a path",
    `db.query({ u: { from: "users", select: { x: "|" } } });`,
    ["first_name", "posts"],
    [],
  ],
  ["a mutation", `db.mutation({ | });`, ["create", "update", "delete"], []],
  [
    "a mutation where",
    `db.mutation({ delete: "users", where: { | } });`,
    ["eq", "in"],
    ["from", "charAt"],
  ],
];

test("objects and paths being written complete with the grammar", () => {
  const config = ts.getParsedCommandLineOfConfigFile(
    join(here, "../tsconfig.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => undefined,
    },
  );
  assert.ok(config);
  let text = "";
  let version = 0;
  const service = ts.createLanguageService({
    fileExists: (path) => path === file || ts.sys.fileExists(path),
    getCompilationSettings: () => config.options,
    getCurrentDirectory: () => here,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    getScriptFileNames: () => [file],
    getScriptSnapshot: (path) => {
      const content = path === file ? text : ts.sys.readFile(path);
      return content === undefined ? undefined : ts.ScriptSnapshot.fromString(content);
    },
    getScriptVersion: (path) => (path === file ? String(version) : "0"),
    readFile: (path) => (path === file ? text : ts.sys.readFile(path)),
  });
  const failures: string[] = [];
  for (const [name, body, expected, absent] of cases) {
    text = header + body.replace("|", "");
    version += 1;
    const names = new Set(
      (
        service.getCompletionsAtPosition(file, header.length + body.indexOf("|"), {})?.entries ?? []
      ).map((entry) => entry.name),
    );
    const missing = expected.filter((item) => !names.has(item));
    const extra = absent.filter((item) => names.has(item));
    if (extra.length > 0) {
      failures.push(`${name}: offers ${extra.join(", ")}`);
    }
    if (missing.length > 0) {
      failures.push(
        `${name}: missing ${missing.join(", ")} (got ${[...names].slice(0, 8).join(", ")})`,
      );
    }
  }
  assert.deepEqual(failures, []);
});
