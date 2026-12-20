// MYF-03 S2a: external tables are a MySQL-only capability in this roadmap. MariaDB's grammar
// refuses `DECLARE EXTERNAL TABLE` (grammar.test.ts); the model refuses it too, so a caller that
// bypasses the grammar hook and hands the model a declaration AST directly is still refused.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";
import type { DeclareExternalTable } from "@uncutsql/mysql";

import { toDatabaseSchema } from "../src/index.ts";
import { mariadbModelProfile } from "../src/model.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

/** A declaration AST, qualified by `database` when one is given, as a bypassing caller builds it. */
const declaration = (database?: string): DeclareExternalTable => ({
  _tag: "DeclareExternalTable",
  ...(database === undefined ? {} : { database }),
  elements: [{ _tag: "Column", name: "id", type: { name: "int" } }],
  name: "t",
});

test("the profile closes external tables", () => {
  assert.equal(mariadbModelProfile.supportsExternalTables, false);
});

test("the model refuses a declaration AST handed to it directly", () => {
  for (const ast of [declaration("app"), declaration()]) {
    const result = run(Effect.result(toDatabaseSchema([ast])));
    assert.ok(Result.isFailure(result), "the declaration is accepted");
    const diagnostics = (result.failure as SchemaDiffError).diagnostics;
    assert.deepEqual(
      diagnostics.map(({ code, statement, table }) => ({ code, statement, table })),
      [
        {
          code: "UnsupportedExternal",
          statement: 0,
          table: ast.database === undefined ? { name: "t" } : { name: "t", schema: "app" },
        },
      ],
    );
    assert.match(
      diagnostics[0]!.message,
      /DECLARE EXTERNAL TABLE (app\.)?t is not supported yet by the MariaDB model/,
    );
  }
});
