// `uncutsql codegen` writes the graph schema module with the generator of `@uncutsql/query/codegen`,
// from the contract of the project's TypeScript mapper (ADR 0059): the module `graphSchemaFromSql`
// gives for the same SQL and the same profile. The project lives under the package, so its config
// resolves `@uncutsql/query/codegen` by the package's own name.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { dialect as sqlite } from "@uncutsql/sqlite";

import { graphSchemaFromSql, renderGraphSchemaModule } from "../src/codegen.ts";
import { sqliteSql } from "./fixtures.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const cli = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));

test("uncutsql codegen writes the graph schema module from the project's mapper", (t) => {
  const project = mkdtempSync(join(here, ".codegen-"));
  t.after(() => rmSync(project, { force: true, recursive: true }));
  mkdirSync(join(project, "schema"));
  writeFileSync(join(project, "schema", "app.uncut.sql"), sqliteSql);
  const profile = { runtime: "bigint" } as const;
  writeFileSync(
    join(project, "uncutsql.config.json"),
    JSON.stringify({
      dialect: "@uncutsql/sqlite",
      generators: {
        query: { mapper: "application", output: "./generated", plugin: "@uncutsql/query/codegen" },
      },
      mappers: { application: { options: profile, plugin: "@uncutsql/typescript" } },
      schema: "./schema",
    }),
  );
  const run = spawnSync(process.execPath, [cli, "codegen"], { cwd: project, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const expected = renderGraphSchemaModule(
    Effect.runSync(graphSchemaFromSql(sqlite, sqliteSql, { typescript: profile })).schema,
  );
  assert.equal(readFileSync(join(project, "generated", "graph-schema.ts"), "utf8"), expected);
});
