import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { verifyGenerated } from "../src/apply.ts";
import { validateMigrationPair } from "../src/finalize.ts";
import type { MigrationPairText } from "../src/finalize.ts";
import { generateMigration, readBaseline } from "../src/generate.ts";
import { schemaDigest } from "../src/lock.ts";

// The CLI does not depend on the dialects, so they are loaded from their source.
const loaders = {
  postgresql: () => import(new URL("../../postgresql/src/index.ts", import.meta.url).href),
  sqlite: () => import(new URL("../../sqlite/src/index.ts", import.meta.url).href),
};

const schema = "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, label text);";

for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: validateMigrationPair`, async () => {
    const { dialect } = (await loaders[name]()) as {
      dialect: Parameters<typeof generateMigration>[0];
    };
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-finalize-"));
    try {
      const empty = join(directory, "empty");
      const generated = join(directory, "generated");
      const ast = await Effect.runPromise(dialect.parse(schema) as Effect.Effect<never>);
      const generate = await Effect.runPromise(
        generateMigration(dialect, ast as never, generated) as unknown as Effect.Effect<{
          migrationPath?: string;
        }>,
      );
      const upPath = generate.migrationPath!;
      const downPath = upPath.replace(".up.", ".down.");
      const after = await Effect.runPromise(
        dialect.toDatabaseSchema(ast as never, "after") as Effect.Effect<DatabaseSchema>,
      );
      const generatedPair: MigrationPairText = {
        down: readFileSync(downPath, "utf8"),
        downPath,
        up: readFileSync(upPath, "utf8"),
        upPath,
      };
      const parent = await Effect.runPromise(readBaseline(empty, dialect) as Effect.Effect<never>);
      const validate = (pair: MigrationPairText, expected?: DatabaseSchema) =>
        validateMigrationPair(dialect, empty, parent, pair, expected) as unknown as Effect.Effect<
          DatabaseSchema,
          Error
        >;
      // The generator's header digest is the schema files' schema; finalize's is the replay's.
      const target = await Effect.runPromise(validate(generatedPair, after));
      const good: MigrationPairText = {
        ...generatedPair,
        up: generatedPair.up.replace(/ [a-f0-9]{64}\n/, ` ${schemaDigest(target)}\n`),
      };
      const check = (pair: Partial<MigrationPairText>, expected?: DatabaseSchema) =>
        Effect.runPromise(Effect.result(validate({ ...good, ...pair }, expected)));
      const refused = async (pair: Partial<MigrationPairText>, pattern: RegExp) => {
        const result = await check(pair);
        assert.equal(result._tag, "Failure", "expected a refusal");
        assert.match((result as { failure: Error }).failure.message, pattern);
      };
      const lines = good.up.split("\n");
      const decisions = `-- uncutsql-decisions: {"decisions":[],"version":1}`;

      const ok = await check({});
      assert.equal(ok._tag, "Success", JSON.stringify(ok));
      assert.equal(
        (await check({ up: generatedPair.up }, after))._tag,
        "Success",
        "the pair as generated",
      );
      // A generated pair whose header names another schema than the one it was generated for.
      const wrong = await check({ up: generatedPair.up }, { ...after, tables: [] });
      assert.equal(wrong._tag, "Failure");
      assert.match((wrong as { failure: Error }).failure.message, /does not reach the schema/);

      // `verify` only warns about a statement that does not parse.
      await refused({ up: `${good.up}SELEKT nothing;\n` }, /000001\.up\.sql(:\d+)?: /);

      const other = lines[0]!.replace(/ [a-f0-9]{64}$/, ` ${"0".repeat(64)}`);
      await refused(
        { up: [other, ...lines.slice(1)].join("\n") },
        /000001\.up\.sql: the up does not reach the schema of its chain header.*TableAdded/s,
      );

      await refused(
        { down: `${good.down}${name === "sqlite" ? "" : ""}CREATE TABLE extra (id integer);\n` },
        /000001\.down\.sql: the down does not return to the parent schema: .*TableAdded/s,
      );

      await refused(
        {
          up: [lines[0], decisions, ...lines.slice(1, 3), decisions, ...lines.slice(3)].join("\n"),
        },
        /000001\.up\.sql: decisions lines 2 and 5; delete them and rerun `finalize --write-decisions`/,
      );
      await refused(
        { up: [lines[0], lines[1], decisions, ...lines.slice(2)].join("\n") },
        /000001\.up\.sql: decisions line on line 3, expected on line 2/,
      );
      await refused(
        { down: `-- note\n${decisions}\n${good.down}` },
        /000001\.down\.sql: decisions line on line 2, expected on line 1/,
      );
      await refused(
        { up: [lines[0], lines[0], ...lines.slice(1)].join("\n") },
        /000001\.up\.sql: chain header on lines 1 and 2/,
      );
      await refused({ up: lines.slice(1).join("\n") }, /invalid migration chain header/);

      // A decisions line that does not validate against the parent and the reached schema.
      await refused(
        { up: [lines[0], decisions, ...lines.slice(1)].join("\n") },
        /000001\.up\.sql: line 2: Stale migration decisions/,
      );
      await refused(
        { up: [lines[0], "-- uncutsql-decisions: {nope", ...lines.slice(1)].join("\n") },
        /line 2: the decisions line is not valid JSON/,
      );

      // The unavailable-down record needs no return to the parent.
      assert.equal(
        (await check({ down: "-- uncutsql-down unavailable: by hand\n" }))._tag,
        "Success",
      );
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
}

test("postgresql: a chain whose second migration changes a function body passes validation and verify", async () => {
  const { dialect } = (await loaders.postgresql()) as {
    dialect: Parameters<typeof generateMigration>[0];
  };
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-finalize-"));
  const functionSql = (body: string) =>
    `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS '${body}';`;
  const run = <T>(effect: unknown) => Effect.runPromise(effect as Effect.Effect<T, Error>);
  const parse = (sql: string) => run<never>(dialect.parse(sql));
  try {
    await run(generateMigration(dialect, await parse(functionSql("SELECT a")), directory));
    const parent = await run<never>(readBaseline(directory, dialect));
    const second = await run<{ migrationPath?: string }>(
      generateMigration(dialect, await parse(functionSql("SELECT a + 1")), directory),
    );
    const upPath = second.migrationPath!;
    const downPath = upPath.replace(".up.", ".down.");
    assert.match(readFileSync(upPath, "utf8"), /CREATE OR REPLACE FUNCTION/);
    // Finalize's call: no generated schema, the header digest is the replay's.
    await run(
      validateMigrationPair(dialect, directory, parent, {
        down: readFileSync(downPath, "utf8"),
        downPath,
        up: readFileSync(upPath, "utf8"),
        upPath,
      }),
    );
    const verified = await run<{ count: number }>(verifyGenerated(directory, dialect));
    assert.equal(verified.count, 2);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
