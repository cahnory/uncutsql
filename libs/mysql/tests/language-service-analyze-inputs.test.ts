// Pure correctness pin for the named MySQL analyze benchmark inputs (MYF-01 amendment, MYF-02).
// scripts/bench/dialect-baseline.ts measures `languageService.analyze` on these explicit fixtures
// and pins their bytes, statement counts and expected parse/replay diagnostic behavior at
// measurement time; this test pins the same values continuously in the pure suite, without any
// timing, so a later analyzer or fixture change fails loudly instead of silently changing the
// measured method. Update this table and the script's `mysqlAnalyzeInputs` together. The
// deterministic synthetic input is pinned at measurement time by the script (statement count
// against the generator, clean analyze); this test deliberately does not duplicate the generator.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "../src/index.ts";
import { languageService } from "../src/language-service.ts";

const root = resolve(import.meta.dirname, "../../..");

interface ExpectedInput {
  /** Expected input size in bytes, pinning the fixture content. */
  readonly bytes: number;
  /** Expected analyze diagnostics: none for clean documents, one parse diagnostic when rejected. */
  readonly diagnostics: number;
  /** Whether the document parses, so the analysis carries an AST. */
  readonly parses: boolean;
  /** The fixture path from the repository root. */
  readonly path: string;
  /** Expected statements: the parsed count, or the one refused statement when parsing fails. */
  readonly statements: number;
}

const inputs: readonly ExpectedInput[] = [
  {
    bytes: 414,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/foreign-keys.sql",
    statements: 2,
  },
  {
    bytes: 258,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/qualified-names.sql",
    statements: 3,
  },
  {
    bytes: 628,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/indexes.sql",
    statements: 4,
  },
  {
    bytes: 244,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/checks.sql",
    statements: 1,
  },
  {
    bytes: 589,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/defaults.sql",
    statements: 1,
  },
  {
    bytes: 212,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/generated.sql",
    statements: 1,
  },
  {
    bytes: 1352,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/views.sql",
    statements: 8,
  },
  {
    bytes: 327,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/equivalence/column-actions.a.sql",
    statements: 4,
  },
  {
    bytes: 724,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/equivalence/key-actions.a.sql",
    statements: 10,
  },
  {
    bytes: 54,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/equivalence/rename-table.a.sql",
    statements: 2,
  },
  {
    bytes: 25,
    diagnostics: 1,
    parses: false,
    path: "libs/mysql/tests/fixtures/schema/rejected/invalid/trailing-comma.sql",
    statements: 1,
  },
];

test("the named MySQL analyze benchmark inputs keep their pinned behavior", () => {
  for (const input of inputs) {
    const source = readFileSync(resolve(root, input.path), "utf8");
    assert.equal(Buffer.byteLength(source), input.bytes, input.path);
    // Totality: analyze never throws and returns the contract's collections.
    const analysis = languageService.analyze(source);
    assert.ok(Array.isArray(analysis.diagnostics), input.path);
    assert.ok(Array.isArray(analysis.declarations), input.path);
    assert.ok(Array.isArray(analysis.references), input.path);
    assert.ok(Array.isArray(analysis.symbols), input.path);
    // Expected parse/replay diagnostic behavior: the count, and AST presence distinguishing a
    // parse failure (no AST) from a replay failure (AST present).
    assert.equal(analysis.diagnostics.length, input.diagnostics, input.path);
    assert.equal(analysis.ast !== undefined, input.parses, input.path);
    if (input.parses) {
      const statements = Effect.runSync(dialect.parse(source));
      assert.equal(statements.length, input.statements, input.path);
    }
  }
});
