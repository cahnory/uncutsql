// ADR 0028 Decision 6. Dialect packages cannot depend on each other, so the comparison is here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { SemanticSchemaResolution } from "@uncutsql/core";
import { dialect as mysql } from "@uncutsql/mysql";
import { dialect as postgresql } from "@uncutsql/postgresql";

const typeOf = (resolution: SemanticSchemaResolution) => {
  const [relation] = resolution.schema.relations;
  assert.ok(relation && "columns" in relation);
  return relation.columns[0]!.type;
};

const resolve = (dialect: typeof mysql | typeof postgresql, sql: string) =>
  Effect.gen(function* () {
    const model = yield* dialect.toDatabaseSchema((yield* dialect.parse(sql)) as never);
    return typeOf(yield* dialect.resolveSemanticSchema(model));
  });

test("a PostgreSQL enum and an equivalent MySQL enum resolve to equal domains", async () => {
  const left = await Effect.runPromise(
    resolve(postgresql, "CREATE TYPE plan AS ENUM ('free', 'pro'); CREATE TABLE t (plan plan);"),
  );
  const right = await Effect.runPromise(
    resolve(mysql, "CREATE TABLE t (plan enum('free', 'pro'));"),
  );
  assert.deepEqual(left, right);
  assert.deepEqual(left.declared, {
    status: "known",
    value: { kind: "text", values: ["free", "pro"] },
  });
});
