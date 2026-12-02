// The resumption rule of ADR 0030 Decision 5 (`src/progress.ts`), without a server.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DatabaseIndex, DatabaseSchema } from "@uncutsql/core";

import type { CatalogFingerprint } from "../src/catalog.ts";
import { emptyFingerprint, emptySchema } from "../src/history.ts";
import { differsMessage, exemptIndexes, resumption } from "../src/progress.ts";
import type { ProgressState, StepTarget } from "../src/progress.ts";

const orders = { name: "orders", schema: "public" };
const created = { name: "orders_created_idx", schema: "public" };
const status = { name: "orders_status_idx", schema: "public" };

// The rule compares JSON only, so the models hold just what it reads.
const index = (name: string, comment?: string) =>
  ({
    ...(comment === undefined ? {} : { comment }),
    name,
  }) as unknown as DatabaseIndex;

/** A state holding `orders`, with `indexes` on it and `comments` on those indexes. */
const state = (
  indexes: readonly string[] = [],
  comments: Readonly<Record<string, string>> = {},
  column = "created_at",
): ProgressState => {
  const snapshot: DatabaseSchema = {
    ...emptySchema,
    tables: [
      {
        columns: [{ name: column }],
        constraints: [],
        identity: orders,
        ...(indexes.length ? { indexes: indexes.map((name) => index(name, comments[name])) } : {}),
        name: "orders",
        options: {},
      } as unknown as DatabaseSchema["tables"][number],
    ],
  };
  const fingerprint: CatalogFingerprint = {
    ...emptyFingerprint,
    columns: [{ name: column, relation: "orders", schema: "public" }],
    comments: Object.entries(comments).map(([name, comment]) => ({
      comment,
      kind: "index",
      name,
      schema: "public",
      sub: null,
    })),
    indexes: indexes.map((name) => ({
      definition: `CREATE INDEX ${name} ON public.orders USING btree (created_at)`,
      name,
      schema: "public",
      table: "orders",
    })),
    relations: [
      ...indexes.map((name) => ({
        kind: "i",
        name,
        persistence: "p",
        schema: "public",
      })),
      { kind: "r", name: "orders", persistence: "p", schema: "public" },
    ],
  };
  return { fingerprint, snapshot };
};

const create: StepTarget = { index: created, kind: "create", table: orders };
const comment: StepTarget = {
  comment: "Recent orders.",
  index: created,
  kind: "comment",
};
const drop: StepTarget = { index: status, kind: "drop" };

test("a create step that had no effect runs again", () => {
  assert.deepEqual(resumption(state(), state(), [create, comment], 0, []), {
    from: 0,
    kind: "resume",
  });
});

test("a create step whose index is valid on its table is recorded without running", () => {
  assert.deepEqual(resumption(state(), state([created.name]), [create, comment], 0, []), {
    from: 1,
    kind: "resume",
  });
});

test("an invalid index left by a create step is dropped, then the step runs again", () => {
  assert.deepEqual(resumption(state(), state([created.name]), [create], 0, [created]), {
    dropInvalid: created,
    from: 0,
    kind: "resume",
  });
});

test("an index of the step's name on another table is not its effect", () => {
  const other: StepTarget = {
    ...create,
    table: { name: "archive", schema: "public" },
  };
  assert.deepEqual(resumption(state(), state([created.name]), [other], 0, []), {
    from: 0,
    kind: "resume",
  });
});

test("a drop step: absent is its effect, valid or invalid runs again", () => {
  const recorded = state([status.name]);
  assert.deepEqual(resumption(recorded, state(), [drop], 0, []), {
    from: 1,
    kind: "resume",
  });
  assert.deepEqual(resumption(recorded, recorded, [drop], 0, []), {
    from: 0,
    kind: "resume",
  });
  assert.deepEqual(resumption(recorded, recorded, [drop], 0, [status]), {
    from: 0,
    kind: "resume",
  });
});

test("a comment step: the same live comment is its effect", () => {
  const recorded = state();
  const built = state([created.name]);
  const commented = state([created.name], { [created.name]: "Recent orders." });
  assert.deepEqual(resumption(recorded, commented, [create, comment], 1, []), {
    from: 2,
    kind: "resume",
  });
  assert.deepEqual(resumption(recorded, built, [create, comment], 1, []), {
    from: 1,
    kind: "resume",
  });
  // A literal that is not decoded always runs again.
  assert.deepEqual(
    resumption(recorded, commented, [create, { ...comment, comment: undefined }], 1, []),
    { from: 1, kind: "resume" },
  );
});

test("after the last step, only the comparison remains", () => {
  const done = state([created.name], { [created.name]: "Recent orders." });
  assert.deepEqual(resumption(state(), done, [create, comment], 2, []), {
    from: 2,
    kind: "resume",
  });
});

test("differences outside the steps' indexes are refused by entry", () => {
  assert.deepEqual(resumption(state(), state([], {}, "placed_at"), [create], 0, []), {
    entries: ["catalog columns", "table public.orders"],
    kind: "differs",
  });
  // The index of a later step is not among steps 1 to done + 1.
  const later: StepTarget = { index: status, kind: "create", table: orders };
  assert.deepEqual(resumption(state(), state([status.name]), [create, later], 0, []), {
    entries: ["catalog indexes", "catalog relations", "table public.orders"],
    kind: "differs",
  });
});

test("only the target of a create or drop step c + 1 is exempt from the invalid refusal", () => {
  assert.deepEqual(exemptIndexes([create, comment, drop], 0), [created]);
  assert.deepEqual(exemptIndexes([create, comment, drop], 1), []);
  assert.deepEqual(exemptIndexes([create, comment, drop], 2), [status]);
  assert.deepEqual(exemptIndexes([create, comment, drop], 3), []);
});

test("the refusal names the committed statements and the entries", () => {
  assert.equal(
    differsMessage(3, { committed: 6, total: 8 }, ["table public.orders"]),
    "Migration 3 stopped after statement 6 of 8, and the database differs from the recorded state beyond statement 7: table public.orders. Restore those objects, then run apply again.",
  );
  assert.equal(
    differsMessage(3, { committed: 8, total: 8 }, ["catalog columns"], true),
    "The rollback of migration 3 stopped after its last statement (8 of 8), and the database differs from the recorded state: catalog columns. Restore those objects, then run down again.",
  );
});
