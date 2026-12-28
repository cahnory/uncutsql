// The resumption rule of ADR 0030 Decision 5 (`src/progress.ts`), without a server.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseIndex, DatabaseSchema } from "@uncutsql/core";
import { canonicalDatabaseSchema } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "../src/catalog.ts";
import { emptyFingerprint, emptySchema } from "../src/history.ts";
import {
  differsMessage,
  exemptIndexes,
  leftoverRelations,
  leftoversOf,
  resumption,
} from "../src/progress.ts";
import type { ProgressState, StepTarget } from "../src/progress.ts";
import { parseScript } from "../src/script.ts";
import { replayedModel } from "./migrations.ts";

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
        columns: [{ constraints: [], name: column }],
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
    dropInvalid: [created],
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

const target = (step: string): StepTarget =>
  Effect.runSync(parseScript(`BEGIN; COMMIT; ${step};`)).steps[0]!.target;

const maintenanceModel = async (extra = "") =>
  Effect.runPromise(
    canonicalDatabaseSchema(
      await replayedModel(
        `DECLARE EXTERNAL TABLESPACE fast;
CREATE TABLE public.t (id integer CONSTRAINT t_pkey PRIMARY KEY, a integer);
CREATE INDEX t_a ON public.t (a);
CREATE TABLE public.u (a integer);
CREATE INDEX u_a ON public.u (a);
CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.t;
CREATE INDEX m_a ON public.m (a);
${extra}`,
      ),
    ),
  );

/** A state of the replayed model, with the catalog rows that name its indexes and its view. */
const maintenanceState = async (
  extra = "",
  tablespaces: Readonly<Record<string, string>> = {},
  clustered: string | null = null,
): Promise<ProgressState> => ({
  fingerprint: {
    ...emptyFingerprint,
    indexes: ["m_a", "t_a", "t_pkey", "u_a"].map((name) => ({
      definition: name,
      name,
      schema: "public",
      table: name[0]!,
      tablespace: tablespaces[name] ?? null,
    })),
    views: [{ clustered, name: "m", schema: "public" }],
  },
  snapshot: await maintenanceModel(extra),
});

const move = (name: string) => `ALTER INDEX public.${name} SET TABLESPACE fast;`;

const resumed = (recorded: ProgressState, live: ProgressState, ...steps: readonly string[]) =>
  resumption(recorded, live, steps.map(target), 0, []);

test("VACUUM and ANALYZE ignore nothing and run again", async () => {
  const recorded = await maintenanceState();
  const moved = await maintenanceState(move("t_a"), { t_a: "fast" });
  for (const step of ["VACUUM public.t", "ANALYZE"]) {
    assert.deepEqual(resumed(recorded, recorded, step), { from: 0, kind: "resume" }, step);
    assert.equal(resumed(recorded, moved, step).kind, "differs", step);
  }
});

test("REINDEX ignores the tablespace of the indexes it reaches, and nothing else", async () => {
  const recorded = await maintenanceState();
  const step = "REINDEX (TABLESPACE fast) TABLE public.t";
  const moved = await maintenanceState(move("t_a") + move("t_pkey"), {
    t_a: "fast",
    t_pkey: "fast",
  });
  assert.deepEqual(resumed(recorded, moved, step), { from: 0, kind: "resume" });
  assert.deepEqual(
    resumed(
      recorded,
      await maintenanceState(move("m_a"), { m_a: "fast" }),
      "REINDEX (TABLESPACE fast) INDEX public.m_a",
    ),
    { from: 0, kind: "resume" },
  );
  // Without TABLESPACE nothing may change.
  assert.equal(resumed(recorded, moved, "REINDEX TABLE public.t").kind, "differs");
  // An index not reached.
  assert.deepEqual(resumed(recorded, await maintenanceState(move("u_a"), { u_a: "fast" }), step), {
    entries: ["catalog indexes", "table public.u"],
    kind: "differs",
  });
  // Another property of a reindexed index.
  assert.deepEqual(
    resumed(
      recorded,
      await maintenanceState("ALTER INDEX public.t_a SET (fillfactor = 50);"),
      step,
    ),
    { entries: ["table public.t"], kind: "differs" },
  );
});

test("CLUSTER ignores the clustering index of the relations it reaches", async () => {
  const recorded = await maintenanceState();
  const live = await maintenanceState("CLUSTER public.m USING m_a;", {}, "m_a");
  assert.deepEqual(resumed(recorded, live, "CLUSTER public.m USING m_a"), {
    from: 0,
    kind: "resume",
  });
  assert.deepEqual(resumed(recorded, live, "CLUSTER public.t USING t_a"), {
    entries: ["catalog view m", "view public.m"],
    kind: "differs",
  });
});

test("a later step's changes are refused, an earlier step's are ignored", async () => {
  const recorded = await maintenanceState();
  const moved = await maintenanceState(move("t_a"), { t_a: "fast" });
  const steps = [target("VACUUM"), target("REINDEX (TABLESPACE fast) INDEX public.t_a")];
  assert.equal(resumption(recorded, moved, steps, 0, []).kind, "differs");
  assert.deepEqual(resumption(recorded, moved, steps, 1, []), { from: 1, kind: "resume" });
  assert.deepEqual(resumption(recorded, moved, steps, 2, []), { from: 2, kind: "resume" });
  assert.deepEqual(exemptIndexes(steps, 1), []);
});

const named = (name: string, schema = "public") => ({ name, schema });

test("a leftover has a REINDEX CONCURRENTLY name and is not in the recorded state", async () => {
  const shortened = `${"i".repeat(56)}_ccnew1`;
  const invalid = [
    "t_a_ccnew",
    "t_a_ccold",
    "t_a_ccnew12",
    shortened,
    "t_a",
    "t_a_ccnew_b",
    "t_a_ccnewx",
    "t_a_cc",
  ].map((name) => named(name));
  const recorded = await maintenanceState();
  assert.deepEqual(
    leftoversOf(recorded, invalid).map(({ name }) => name),
    ["t_a_ccnew", "t_a_ccold", "t_a_ccnew12", shortened],
  );

  // An index the recorded state holds under such a name is never a leftover.
  const own = await maintenanceState("CREATE INDEX u_ccnew ON public.u (a);");
  const withOwn: ProgressState = {
    ...own,
    fingerprint: {
      ...own.fingerprint,
      indexes: [...own.fingerprint.indexes, { name: "u_ccnew", schema: "public", table: "u" }],
    },
  };
  assert.deepEqual(leftoversOf(withOwn, [named("u_ccnew"), named("u_ccnew1")]), [
    named("u_ccnew1"),
  ]);
});

test("the relations of a leftover are what REINDEX CONCURRENTLY reaches", async () => {
  const { snapshot } = await maintenanceState();
  const of = (...steps: readonly string[]) =>
    leftoverRelations(snapshot, steps.map(target), steps.length - 1)
      .map(({ name }) => name)
      .toSorted();
  const driver = ["__uncutsql_migrations", "__uncutsql_progress"];
  assert.deepEqual(of("REINDEX TABLE CONCURRENTLY public.t"), ["t"]);
  assert.deepEqual(of("REINDEX INDEX CONCURRENTLY public.u_a"), ["u"]);
  assert.deepEqual(of("REINDEX SCHEMA CONCURRENTLY public"), [...driver, "m", "t", "u"]);
  assert.deepEqual(of("REINDEX DATABASE CONCURRENTLY"), [...driver, "m", "t", "u"]);
  assert.deepEqual(of("REINDEX SCHEMA CONCURRENTLY other"), []);
  // An index that an earlier step creates.
  assert.deepEqual(
    of("CREATE INDEX CONCURRENTLY t_b ON public.t (a)", "REINDEX INDEX CONCURRENTLY t_b"),
    ["t"],
  );
  assert.deepEqual(of("REINDEX TABLE public.t"), []);
  assert.deepEqual(of("VACUUM"), []);
});

test("the leftovers of an interrupted REINDEX CONCURRENTLY are ignored and dropped", () => {
  const steps = [target("REINDEX INDEX CONCURRENTLY public.orders_created_idx")];
  const recorded = state([created.name]);
  const leftover = named(`${created.name}_ccnew`);
  const live = state([created.name, leftover.name], { [leftover.name]: "Half built." });
  assert.equal(resumption(recorded, live, steps, 0, [leftover]).kind, "differs");
  assert.deepEqual(resumption(recorded, live, steps, 0, [leftover], [leftover]), {
    dropInvalid: [leftover],
    from: 0,
    kind: "resume",
  });
  assert.deepEqual(resumption(recorded, recorded, steps, 0, []), { from: 0, kind: "resume" });
});

/** A partition `p1` of `p`, with what a concurrent detach changes, as inspection reads it. */
const partitioned = (
  detach: "attached" | "detached" | "pending",
  change?: "check" | "column",
): ProgressState => {
  const attached = detach !== "detached";
  const check = (name: string) => ({ kind: "Check", properties: { name } });
  const table = (name: string, constraints: readonly unknown[], options: object = {}) => ({
    columns: [
      {
        constraints:
          attached && name === "p1" ? [{ kind: "Inherited", properties: { count: 1 } }] : [],
        name: "a",
      },
      ...(change === "column" && name === "p1" ? [{ constraints: [], name: "by_hand" }] : []),
    ],
    constraints,
    identity: { name, schema: "public" },
    name,
    options,
  });
  const reference = (referenced: string, name: string, inherited: object = {}) => ({
    kind: "ForeignKey",
    properties: { columns: ["a"], name, schema: "public", table: referenced, ...inherited },
  });
  const trigger = (name: string, inherited: boolean) => ({
    definition: inherited ? { inherited } : {},
    name: "tr",
    target: { name, schema: "public" },
  });
  const added = [
    ...(detach === "attached" ? [] : ["p1_a_check"]),
    ...(change === "check" ? ["by_hand"] : []),
  ];
  const clones = attached ? [reference("p1", "ref_a_fkey_1", { inherited: 1 })] : [];
  const snapshot = {
    ...emptySchema,
    tables: [
      table("p", []),
      table(
        "p1",
        [
          {
            kind: "PrimaryKey",
            properties: { name: "p1_pkey", ...(attached ? { inherited: 1 } : {}) },
          },
          ...added.map(check),
        ],
        attached ? { "postgresql:partitionOf": { bound: {}, name: "p", schema: "public" } } : {},
      ),
      table("ref", [reference("p", "ref_a_fkey"), ...clones]),
    ],
    triggers: [trigger("p", false), ...(attached ? [trigger("p1", true)] : [])],
  } as unknown as DatabaseSchema;
  const constraints = [
    ...added.map((name) => ({ name, schema: "public", table: "p1", type: "c" })),
    ...["ref_a_fkey", ...(attached ? ["ref_a_fkey_1"] : [])].map((name) => ({
      name,
      schema: "public",
      table: "ref",
      type: "f",
    })),
  ];
  const triggers = (attached ? ["p", "p1"] : ["p"]).map((name) => ({
    name: "tr",
    schema: "public",
    table: name,
  }));
  return { fingerprint: { ...emptyFingerprint, constraints, triggers }, snapshot };
};

const detachStep = target("ALTER TABLE p DETACH PARTITION p1 CONCURRENTLY");

test("a detach step runs again, is finalized or is recorded as its partition says", () => {
  const recorded = partitioned("attached");
  const resume = (state: "attached" | "detached" | "pending") =>
    resumption(recorded, partitioned(state), [detachStep], 0, [], [], state);
  assert.deepEqual(resume("attached"), { from: 0, kind: "resume" });
  assert.deepEqual(resume("pending"), { finalize: detachStep, from: 0, kind: "resume" });
  assert.deepEqual(resume("detached"), { from: 1, kind: "resume" });
  // Nothing of an attached partition may differ.
  assert.equal(
    resumption(recorded, partitioned("pending"), [detachStep], 0, [], [], "attached").kind,
    "differs",
  );
  // A step that has run is done.
  assert.deepEqual(resumption(recorded, partitioned("detached"), [detachStep], 1, []), {
    from: 1,
    kind: "resume",
  });
  // Where the recorded state does not have the partition attached, the step just runs.
  const gone = partitioned("detached");
  assert.deepEqual(resumption(gone, gone, [detachStep], 0, [], [], "detached"), {
    from: 0,
    kind: "resume",
  });
});

test("a change by hand beyond what the detach does is refused", () => {
  const recorded = partitioned("attached");
  for (const detach of ["pending", "detached"] as const) {
    for (const change of ["column", "check"] as const) {
      const live = partitioned(detach, change);
      assert.equal(
        resumption(recorded, live, [detachStep], 0, [], [], detach).kind,
        "differs",
        `${detach} ${change}`,
      );
    }
  }
});

/**
 * `p`, `p1` a partition of `p` and `p11` a partition of `p1`, on `at` and `id`, as inspection
 * reads them; `attached` says which partitions still have their parent, `checks` their new checks.
 */
const nested = (
  attached: { readonly p1: boolean; readonly p11: boolean },
  checks: { readonly p1: readonly string[]; readonly p11: readonly string[] },
): ProgressState => {
  const table = (name: string, parent: string | undefined, names: readonly string[]) => ({
    columns: [
      { constraints: [], name: "at" },
      { constraints: [], name: "id" },
    ],
    constraints: names.map((checked) => ({ kind: "Check", properties: { name: checked } })),
    identity: { name, schema: "public" },
    name,
    options:
      parent === undefined ? {} : { "postgresql:partitionOf": { name: parent, schema: "public" } },
  });
  const tables = [
    table("p", undefined, []),
    table("p1", attached.p1 ? "p" : undefined, checks.p1),
    table("p11", attached.p11 ? "p1" : undefined, checks.p11),
  ];
  const constraints = (["p1", "p11"] as const).flatMap((name) =>
    checks[name].map((checked) => ({ name: checked, schema: "public", table: name, type: "c" })),
  );
  return {
    fingerprint: { ...emptyFingerprint, constraints },
    snapshot: { ...emptySchema, tables } as unknown as DatabaseSchema,
  };
};

const detachP1 = target("ALTER TABLE p DETACH PARTITION p1 CONCURRENTLY");
const detachP11 = target("ALTER TABLE p1 DETACH PARTITION p11 CONCURRENTLY");
const nestedAttached = { p1: true, p11: true };
const nestedNone = { p1: [], p11: [] };

test("nested detaches: each order's new checks are chosen from the root's", () => {
  const recorded = nested(nestedAttached, nestedNone);
  // p1 then p11: `p1_at_check` on p1 and p11, then `p11_id_check` on p11, which keeps the first.
  const first = nested(
    { p1: false, p11: false },
    { p1: ["p1_at_check"], p11: ["p1_at_check", "p11_id_check"] },
  );
  assert.deepEqual(resumption(recorded, first, [detachP1, detachP11], 2, [], [], "detached"), {
    from: 2,
    kind: "resume",
  });
  // p11 then p1: `p11_check` on p11, then `p1_at_check` on p1 only.
  const second = nested({ p1: false, p11: false }, { p1: ["p1_at_check"], p11: ["p11_check"] });
  assert.deepEqual(resumption(recorded, second, [detachP11, detachP1], 2, [], [], "detached"), {
    from: 2,
    kind: "resume",
  });
});

test("nested detaches: a pending second step is finalized", () => {
  const recorded = nested(nestedAttached, nestedNone);
  // p1 is detached; p11 is still attached to p1 with its pending detach and its check.
  const live = nested(
    { p1: false, p11: true },
    { p1: ["p1_at_check"], p11: ["p1_at_check", "p11_id_check"] },
  );
  assert.deepEqual(resumption(recorded, live, [detachP1, detachP11], 1, [], [], "pending"), {
    finalize: detachP11,
    from: 1,
    kind: "resume",
  });
});

test("nested detaches: a check added by hand on the nested partition is refused", () => {
  const recorded = nested(nestedAttached, nestedNone);
  const first = nested(
    { p1: false, p11: false },
    { p1: ["p1_at_check"], p11: ["p1_at_check", "p11_id_check", "by_hand"] },
  );
  assert.equal(
    resumption(recorded, first, [detachP1, detachP11], 2, [], [], "detached").kind,
    "differs",
  );
  const second = nested(
    { p1: false, p11: false },
    { p1: ["p1_at_check"], p11: ["p11_check", "by_hand"] },
  );
  assert.equal(
    resumption(recorded, second, [detachP11, detachP1], 2, [], [], "detached").kind,
    "differs",
  );
});
