// Parity: every negative case of the checker, written as a literal, must fail the types with the
// same message. The types report it at the leaf; the checker adds the valid suggestions.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import {
  catalogMutationCases,
  catalogQueryCases,
  mutationCases,
  portableQueryCases,
  queryCases,
} from "./check-cases.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

const flatten = (message: string | ts.DiagnosticMessageChain): string =>
  typeof message === "string"
    ? message
    : [message.messageText, ...(message.next ?? []).map(flatten)].join("\n");

test("the types refuse what the checker refuses, with the same messages", () => {
  const directory = mkdtempSync(join(tmpdir(), "graph-types-"));
  try {
    const cases = [
      ...queryCases.map(([definition, expected]) => ["query", definition, expected] as const),
      ...mutationCases.map(([definition, expected]) => ["mutation", definition, expected] as const),
      ...portableQueryCases.map(
        ([definition, expected]) => ["portable.query", definition, expected] as const,
      ),
      ...catalogMutationCases.map(
        ([definition, expected]) => ["catalog.mutation", definition, expected] as const,
      ),
      ...catalogQueryCases.map(
        ([definition, expected]) => ["catalog.query", definition, expected] as const,
      ),
    ];
    const file = join(directory, "cases.ts");
    const lines = [
      `import { database } from ${JSON.stringify(join(here, "../src/index.ts"))};`,
      `import { schema } from ${JSON.stringify(join(here, "generated/schema.ts"))};`,
      "const db = database(schema);",
      'const portable = database(schema, { targets: ["sqlite", "postgresql"] });',
      `import { schema as catalogSchema } from ${JSON.stringify(join(here, "generated/catalog.ts"))};`,
      "const catalog = database(catalogSchema);",
      ...cases.map(([kind, definition]) =>
        kind.includes(".")
          ? `${kind}(${JSON.stringify(definition)});`
          : `db.${kind}(${JSON.stringify(definition)});`,
      ),
    ];
    writeFileSync(file, lines.join("\n"));
    const config = ts.getParsedCommandLineOfConfigFile(
      join(here, "../tsconfig.json"),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: () => undefined,
      },
    );
    assert.ok(config);
    const program = ts.createProgram([file], { ...config.options, noEmit: true });
    const diagnostics = ts.getPreEmitDiagnostics(program).filter((d) => d.file?.fileName === file);
    const source = program.getSourceFile(file)!;
    const byLine = new Map<number, string[]>();
    for (const diagnostic of diagnostics) {
      const { line } = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      byLine.set(line, [...(byLine.get(line) ?? []), flatten(diagnostic.messageText)]);
    }
    const failures: string[] = [];
    cases.forEach(([, definition, expected], index) => {
      // TypeScript prints string literal types with their quotes escaped.
      const found = (byLine.get(index + 6) ?? []).join("\n").replaceAll('\\"', '"');
      // A case the checker accepts, the types accept too.
      if (expected.length === 0 && found !== "") {
        failures.push(
          `${JSON.stringify(definition)}\n  expected: no error\n  types said: ${found}`,
        );
      }
      for (const [, message] of expected) {
        const text = message.replace(/ \(valid: .*\)$/, "");
        if (!found.includes(text)) {
          failures.push(
            `${JSON.stringify(definition)}\n  expected: ${text}\n  types said: ${found || "(nothing)"}`,
          );
        }
      }
    });
    assert.deepEqual(failures, []);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
