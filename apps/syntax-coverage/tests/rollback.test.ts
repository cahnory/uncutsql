// ADR 0075 Decision 3.3: a rolled back statement leaves no trace. Every modelled PostgreSQL probe of
// one statement, replayed in a transaction that rolls back, gives the model of its setup alone.
// This guards against state that replay leaves out of what a rollback restores.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import type { Statement } from "@uncutsql/postgresql";

import { postgresqlCatalog } from "../catalogs/postgresql/index.ts";

/** The statements that start or end a transaction, and those PostgreSQL refuses inside one. */
const excluded = new Set<Statement["_tag"]>([
  "AlterDatabaseTablespace",
  "AlterSystem",
  // Refused inside an open transaction by replay, with a warning by PostgreSQL.
  "Begin",
  "Commit",
  "CommitPrepared",
  "CreateDatabase",
  "CreateSubscription",
  "CreateTablespace",
  "DropDatabase",
  "DropSubscription",
  "DropTablespace",
  "PrepareTransaction",
  "Rollback",
  "RollbackPrepared",
]);

const parse = (source: string) => Effect.runSync(Effect.result(dialect.parse(source)));

/** The model of `statements`, or `undefined` when replay refuses them or throws. */
const model = (statements: readonly Statement[]) => {
  try {
    const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(statements, "after")));
    return Result.isSuccess(result) ? result.success : undefined;
  } catch {
    return undefined;
  }
};

test("PostgreSQL: a modelled statement that is rolled back leaves the model of its setup", () => {
  const begin = Result.getOrThrow(parse("BEGIN;"));
  const rollback = Result.getOrThrow(parse("ROLLBACK;"));
  let compared = 0;
  for (const section of postgresqlCatalog.sections) {
    for (const item of section.items) {
      if (item.oneDocument) {
        continue;
      }
      const setup = parse(item.setup ?? "");
      if (Result.isFailure(setup)) {
        continue;
      }
      const alone = model(setup.success);
      for (const source of item.probes) {
        const probe = parse(source);
        if (alone === undefined || Result.isFailure(probe) || probe.success.length !== 1) {
          continue;
        }
        const statement = probe.success[0]!;
        if (excluded.has(statement._tag) || model([...setup.success, statement]) === undefined) {
          continue;
        }
        const whole: readonly Statement[] = [...setup.success, ...begin, statement, ...rollback];
        const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(whole, "after")));
        // PostgreSQL runs these outside a transaction block only.
        if (
          Result.isFailure(result) &&
          result.failure instanceof SchemaDiffError &&
          result.failure.diagnostics.every(({ code }) => code === "InTransactionBlock")
        ) {
          continue;
        }
        const where = `${section.title} / ${item.form}: ${source}`;
        assert.ok(Result.isSuccess(result), `${where}: ${JSON.stringify(result)}`);
        assert.deepStrictEqual(result.success, alone, where);
        compared += 1;
      }
    }
  }
  assert.ok(compared > 500, `compared ${compared}`);
});
