// The forced split and `carryStatements` of ADR 0050 Decision 1. Native execution is in
// `native/expand-fill-contract.ts`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Effect } from "effect";

import { planDownMigration, StatementEditError, structuralKey } from "@uncutsql/core";
import type { CarriedSource, DatabaseMigration } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import {
  carryAfter,
  carryBefore,
  carryFill,
  dropping,
  encoded,
  phasesOf,
} from "./fixtures/carry-case.ts";

const carry = (up: string, carried: readonly CarriedSource[]) =>
  Effect.runSync(dialect.carryStatements!(up, carried));
const refusal = (up: string, carried: readonly CarriedSource[]) =>
  Effect.runSync(Effect.flip(dialect.carryStatements!(up, carried)));

const mirrored = (up: DatabaseMigration) => {
  const down = planDownMigration(up);
  assert.ok(typeof down !== "string", String(down));
  return down;
};

const table = (columns: string) => `CREATE TABLE public.t (id integer PRIMARY KEY, ${columns});`;

/** The phases of a script with one statement, which `phase` holds, and no subject line. */
const splitAround = (text: string, phase: "contract" | "expand", statement: RegExp) => {
  const split = phasesOf(text);
  assert.equal(split.fill, "", text);
  assert.match(split[phase], statement);
  assert.doesNotMatch(split[phase === "expand" ? "contract" : "expand"], statement);
  assert.doesNotMatch(text, /still holds|__uncutsql_old_/);
};

describe("a carry plan", () => {
  it("splits up and down around an added column", () => {
    const before = table("a text");
    const after = table("a text, c text");
    const up = { ...dropping(before, after), carry: true as const };
    splitAround(encoded(up, before, after), "expand", /ADD COLUMN c TEXT;/i);
    splitAround(encoded(mirrored(up), after, before), "contract", /DROP COLUMN c;/);
  });

  it("splits up and down around a dropped column", () => {
    const before = table("a text, c text");
    const after = table("a text");
    const up = { ...dropping(before, after), carry: true as const };
    splitAround(encoded(up, before, after), "contract", /DROP COLUMN c;/);
    // Core gives a down only for a removal answered `migrate`, which adds its own comment line.
    assert.equal(typeof planDownMigration(up), "string");
    const down = mirrored({
      ...up,
      migrations: [{ column: "c", table: { name: "t", schema: "public" } }],
    });
    const { expand, fill } = phasesOf(encoded(down, after, before));
    assert.match(expand, /ADD COLUMN c TEXT;/i);
    assert.equal(fill, "-- public.t.c is re-created empty.\n");
  });

  it("splits up around a type change, which has no down without migrate", () => {
    const before = table("a integer");
    const after = table("a bigint");
    const up = { ...dropping(before, after), carry: true as const };
    splitAround(encoded(up, before, after), "contract", /ALTER COLUMN a TYPE bigint/i);
    assert.equal(typeof planDownMigration(up), "string");
  });

  it("adds relaxed, and restricts after the fill", () => {
    const before = table("a text");
    const after = table("a text, c text NOT NULL DEFAULT ''");
    const text = encoded({ ...dropping(before, after), carry: true }, before, after);
    const { contract, expand } = phasesOf(text);
    assert.match(expand, /ADD COLUMN c TEXT DEFAULT '';/i);
    assert.match(contract, /ALTER COLUMN c SET NOT NULL;/);
  });

  it("keeps the steps after COMMIT", () => {
    const before = table("a text");
    const after = `${before}\nCREATE INDEX CONCURRENTLY t_a ON public.t (a);`;
    const text = encoded({ ...dropping(before, after), carry: true }, before, after);
    assert.match(text, /-- Contract\nCOMMIT;\nCREATE INDEX CONCURRENTLY t_a /);
  });

  it("has a fill point without any change", () => {
    const text = encoded({ carry: true, procedures: [] }, carryBefore, carryBefore);
    assert.equal(
      text,
      "BEGIN;\n-- Expand\n-- Fill: write the data step here.\n-- Contract\nCOMMIT;",
    );
  });

  it("leaves a plan without carry unchanged", () => {
    const plain = dropping(carryBefore, carryAfter);
    assert.equal("carry" in plain, false);
    const text = encoded(plain, carryBefore, carryAfter);
    assert.doesNotMatch(text, /-- (Expand|Fill|Contract)/);
    const lowered = Effect.runSync(
      Effect.flatMap(
        Effect.all([dialect.parse(carryBefore), dialect.parse(carryAfter)]),
        ([before, after]) =>
          Effect.flatMap(
            Effect.all([dialect.toDatabaseSchema(before), dialect.toDatabaseSchema(after)]),
            ([from, to]) => dialect.lowerMigration(plain, from, to),
          ),
      ),
    );
    assert.equal("phases" in lowered, false);
  });

  const up = { ...dropping(carryBefore, carryAfter), carry: true as const };
  const script = encoded(up, carryBefore, carryAfter);

  it("inserts the original text in order and replays to the same schema", () => {
    const second = "UPDATE public.t SET b = /* none */ 0 WHERE b IS NULL;";
    const result = carry(script, [
      { source: `-- header\nBEGIN;\n${carryFill}\nCOMMIT;`, statements: [1] },
      // The last statement of a source has no terminator.
      { source: second.slice(0, -1), statements: [0] },
    ]);
    assert.ok(result.includes(`\n${carryFill}\n${second.slice(0, -1)}\n;\n-- Contract`), result);
    assert.doesNotMatch(result, /-- Fill|-- header/);
    const replayed = (migration: string) =>
      Effect.runSync(
        Effect.flatMap(dialect.parse(`${carryBefore}\n${migration}`), (ast) =>
          dialect.toDatabaseSchema(ast),
        ),
      );
    assert.deepEqual(replayed(result), replayed(script));
  });

  it("keeps the subject lines of the fill", () => {
    const result = carry(
      "-- Fill: write the data step here.\n-- public.t.a still holds the old values.",
      [{ source: "DELETE FROM t; DELETE FROM u;", statements: [1, 0] }],
    );
    assert.equal(
      result,
      "DELETE FROM u;\nDELETE FROM t;\n-- public.t.a still holds the old values.",
    );
  });

  it("replaces a column conversion in place by an edited USING", () => {
    const flows = Effect.runSync(
      Effect.flatMap(dialect.parse(`${carryBefore}\n${script}`), (ast) => dialect.toDataFlow!(ast)),
    );
    const found = flows.flatMap(({ statement }) => {
      const key = structuralKey(flows, statement);
      return key ? [{ key, statement }] : [];
    });
    assert.deepEqual(
      found.map(({ key }) => key),
      [{ column: "b", kind: "convert", table: { name: "t", schema: "public" } }],
    );
    const original = /ALTER TABLE [^;]*ALTER COLUMN b TYPE[^;]*;/i.exec(script);
    assert.ok(original, script);
    const edited =
      "alter table public.t alter column b type bigint\n  USING coalesce(b, 0) -- no NULL\n;";
    // `carryBefore` is the statement before those of the migration.
    const inPlace = { replaces: found[0]!.statement - 1, source: edited, statement: 0 };
    const result = Effect.runSync(
      dialect.carryStatements!(script, [{ source: carryFill, statements: [0] }], [inPlace]),
    );
    assert.equal(
      result,
      script.replace("-- Fill: write the data step here.", carryFill).replace(original[0], edited),
    );
  });

  it("fails without a fill point or on a missing statement", () => {
    const source = "DELETE FROM t;";
    assert.match(
      refusal("BEGIN;\nCOMMIT;", [{ source, statements: [0] }]).message,
      /no line "-- Fill: write the data step here\."/,
    );
    for (const index of [-1, 1, 0.5]) {
      const error = refusal(script, [{ source, statements: [index] }]);
      assert.ok(error instanceof StatementEditError);
      assert.equal(error.reason, "OutOfRange");
    }
  });
});
