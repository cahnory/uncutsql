// The maintenance steps after COMMIT (ADR 0075 Decision 14): VACUUM, ANALYZE, CLUSTER and REINDEX
// run, are recorded, resume and replay as `adopt` runs them; what an interrupted
// `REINDEX … CONCURRENTLY` leaves is dropped. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { formatExtractOmissions } from "@uncutsql/core";
import type { MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations, extract, rollbackMigration } from "../src/index.ts";
import { replay, withReplayDatabase } from "../src/replay.ts";
import { historyRows, rowsOf, verify } from "./migrations.ts";
import {
  progressRows,
  waitingBackend,
  whileHeld,
  withLockTimeout,
  withSession,
  withTablespace,
} from "./sessions.ts";

const server = nativeServer();

const space = `uncutsql_steps_${process.pid}`;

const urlOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

/** Migration `id`: `body` in the envelope, then `steps`. */
const migration = (
  id: number,
  body: readonly string[],
  steps: readonly string[] = [],
): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...body, "COMMIT", ...steps].map((statement) => `${statement};\n`).join(""),
  });

/** The model the dialect's replay gives for `sources`, after `declarations`. */
const modelOf = (sources: readonly MigrationSource[], declarations: readonly string[]) =>
  Effect.runPromise(
    Effect.forEach([...declarations, ...sources.map(({ sql }) => sql)], (sql) =>
      dialect.parse(sql),
    ).pipe(Effect.flatMap((parts) => dialect.toDatabaseSchema(dialect.combineSchemas!(parts)))),
  );

const apply = async (
  target: string,
  sources: readonly MigrationSource[],
  declarations: readonly string[] = [],
) =>
  Effect.runPromise(applyMigrations(target, sources, await modelOf(sources, declarations), verify));

/** A replay of the whole prefix, as `adopt` runs it, records what `apply` did. */
const replaysAs = async (client: pg.Client, sources: readonly MigrationSource[]) => {
  const url = await urlOf(client);
  const snapshots = await Effect.runPromise(
    withReplayDatabase({ session: client, url }, {}, (session) => replay(session, sources)),
  );
  assert.deepEqual(rowsOf(snapshots), await historyRows(client));
};

const column = async (client: pg.Client, sql: string) =>
  (await client.query(sql)).rows.map((row) => Object.values(row)[0]);

const clusteredIndexes = (client: pg.Client) =>
  column(
    client,
    "SELECT c.relname::text FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid WHERE x.indisclustered ORDER BY 1",
  );

const indexesIn = (client: pg.Client) =>
  column(
    client,
    `SELECT c.relname::text FROM pg_class c JOIN pg_tablespace s ON s.oid = c.reltablespace
    WHERE s.spcname = '${space}' ORDER BY 1`,
  );

const tables = [
  "CREATE TABLE public.t (id integer CONSTRAINT t_pkey PRIMARY KEY, a integer)",
  "CREATE INDEX t_a ON public.t (a)",
  "CREATE TABLE public.p (id integer, a integer) PARTITION BY RANGE (id)",
  "CREATE TABLE public.p1 PARTITION OF public.p FOR VALUES FROM (0) TO (10)",
  "CREATE TABLE public.p2 PARTITION OF public.p FOR VALUES FROM (10) TO (20)",
  "CREATE INDEX p_a ON public.p (a)",
  "CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.t",
  "CREATE INDEX m_a ON public.m (a)",
  "CREATE TABLE public.u (a integer)",
  "CREATE INDEX u_a ON public.u (a)",
];

test("every maintenance step runs after COMMIT and replays", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const sources = [
      migration(1, tables),
      migration(
        2,
        ["INSERT INTO public.t VALUES (1, 2)", "INSERT INTO public.p VALUES (1, 2), (11, 3)"],
        [
          "VACUUM ANALYZE public.t",
          "VACUUM (FULL) public.t",
          "ANALYZE",
          "CLUSTER public.p USING p_a",
          "CLUSTER public.m USING m_a",
          "CLUSTER public.t USING t_a",
          "CLUSTER",
          "REINDEX TABLE public.p",
          "REINDEX SCHEMA public",
        ],
      ),
    ];
    assert.deepEqual((await apply(target, sources)).appliedIds, [1, 2]);
    assert.deepEqual(await progressRows(client), []);
    assert.deepEqual(await clusteredIndexes(client), ["m_a", "p1_a_idx", "p2_a_idx", "t_a"]);
    await replaysAs(client, sources);
    assert.deepEqual((await apply(target, sources)).appliedIds, []);
  }),
);

test(
  "an interrupted VACUUM resumes, and a change made by hand is refused",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const target = await urlOf(client);
      const sources = [
        migration(1, tables),
        migration(
          2,
          ["INSERT INTO public.t VALUES (1, 2)"],
          ["CLUSTER public.m USING m_a", "VACUUM public.t"],
        ),
      ];
      await apply(target, sources.slice(0, 1));
      await whileHeld(target, "LOCK TABLE public.t IN SHARE UPDATE EXCLUSIVE MODE", () =>
        assert.rejects(
          apply(withLockTimeout(target, "300ms"), sources),
          /Migration 2 stopped at statement 5 of 5 \(VACUUM public\.t\): canceling statement due to lock timeout/,
        ),
      );
      const [row] = await progressRows(client);
      assert.equal(row?.steps_done, 1);
      await client.query("CREATE INDEX by_hand ON public.t (a)");
      await assert.rejects(
        apply(target, sources),
        /differs from the recorded state beyond statement 5: .*table public\.t/,
      );
      await client.query("DROP INDEX public.by_hand");
      assert.deepEqual((await apply(target, sources)).appliedIds, [2]);
      assert.deepEqual(await progressRows(client), []);
      await replaysAs(client, sources);
    }),
);

test(
  "REINDEX (TABLESPACE) moves what it reaches, resumes and replays",
  { skip: server.skip },
  (context) =>
    withTablespace(server, space, context, async (client) => {
      const target = await urlOf(client);
      const declarations = [`DECLARE EXTERNAL TABLESPACE ${space};`];
      const sources = [
        migration(1, tables),
        migration(
          2,
          ["INSERT INTO public.t VALUES (1, 2)"],
          [
            "CREATE INDEX CONCURRENTLY t_b ON public.t (a, id)",
            `REINDEX (TABLESPACE ${space}) TABLE public.t`,
            `REINDEX (TABLESPACE ${space}) INDEX public.p_a`,
            "VACUUM public.u",
          ],
        ),
      ];
      await apply(target, sources.slice(0, 1), declarations);
      await whileHeld(target, "LOCK TABLE public.u IN SHARE UPDATE EXCLUSIVE MODE", () =>
        assert.rejects(
          apply(withLockTimeout(target, "300ms"), sources, declarations),
          /statement 7 of 7 \(VACUUM public\.u\): canceling statement due to lock timeout/,
        ),
      );
      // The tablespace of an index no step reaches.
      await client.query(`ALTER INDEX public.u_a SET TABLESPACE ${space}`);
      await assert.rejects(
        apply(target, sources, declarations),
        /differs from the recorded state.*: catalog indexes, table public\.u\./,
      );
      await client.query("ALTER INDEX public.u_a SET TABLESPACE pg_default");
      assert.deepEqual((await apply(target, sources, declarations)).appliedIds, [2]);
      assert.deepEqual(await indexesIn(client), ["p1_a_idx", "p2_a_idx", "t_a", "t_b", "t_pkey"]);
      await replaysAs(client, sources);

      // The index of a partitioned key: the reach follows the partitions' cloned constraints.
      const keyed = migration(
        1,
        [
          "CREATE TABLE public.k (id integer PRIMARY KEY) PARTITION BY RANGE (id)",
          "CREATE TABLE public.k1 PARTITION OF public.k FOR VALUES FROM (0) TO (10)",
        ],
        [`REINDEX (TABLESPACE ${space}) INDEX public.k_pkey`],
      );
      const [snapshot] = await Effect.runPromise(
        withReplayDatabase({ session: client, url: target }, {}, (session) =>
          replay(session, [keyed]),
        ),
      );
      assert.equal(
        snapshot!.fingerprint.indexes.find((row) => row["name"] === "k1_pkey")?.["tablespace"],
        space,
      );
    }),
);

/** A table with a TOAST index. */
const toasted = [
  "CREATE TABLE public.d (id integer CONSTRAINT d_pkey PRIMARY KEY, body text)",
  "CREATE INDEX d_body ON public.d (body)",
  "CREATE TABLE public.u (a integer)",
];

/** Another session's write, which a concurrent rebuild of `d` waits for. */
const writing = "INSERT INTO public.d VALUES (100, 'held')";

const invalidIndexes = (client: pg.Client) =>
  column(
    client,
    `SELECT c.relname::text FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
    WHERE NOT (x.indisvalid AND x.indisready AND x.indislive) ORDER BY 1`,
  );

/** The leftover names without the OID of a TOAST table. */
const leftovers = async (client: pg.Client) =>
  (await invalidIndexes(client)).map((name) => String(name).replace(/toast_\d+/, "toast_N"));

test("REINDEX CONCURRENTLY runs after COMMIT and replays", { skip: server.skip }, (context) =>
  withTablespace(server, space, context, async (client) => {
    const target = await urlOf(client);
    const declarations = [`DECLARE EXTERNAL TABLESPACE ${space};`];
    const sources = [
      migration(1, tables),
      migration(
        2,
        ["INSERT INTO public.p VALUES (1, 2), (11, 3)"],
        [
          "REINDEX INDEX CONCURRENTLY public.t_a",
          "REINDEX TABLE CONCURRENTLY public.p",
          `REINDEX (TABLESPACE ${space}) TABLE CONCURRENTLY public.t`,
          "REINDEX SCHEMA CONCURRENTLY public",
          "REINDEX DATABASE CONCURRENTLY",
        ],
      ),
    ];
    assert.deepEqual((await apply(target, sources, declarations)).appliedIds, [1, 2]);
    assert.deepEqual(await progressRows(client), []);
    assert.deepEqual(await invalidIndexes(client), []);
    assert.deepEqual(await indexesIn(client), ["t_a", "t_pkey"]);
    await replaysAs(client, sources);
  }),
);

test(
  "an interrupted REINDEX CONCURRENTLY resumes without its leftovers",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const target = await urlOf(client);
      const sources = [
        migration(1, toasted),
        migration(2, [], ["REINDEX INDEX CONCURRENTLY public.d_body"]),
      ];
      await apply(target, sources.slice(0, 1));
      // The cleanup waits for the same session, so it fails too.
      await whileHeld(target, writing, () =>
        assert.rejects(
          apply(withLockTimeout(target, "300ms"), sources),
          /stopped at statement 3 of 3 .*lock timeout\..* The invalid index public\.d_body_ccnew remains; the next apply drops it\. Run apply again/,
        ),
      );
      assert.deepEqual(await leftovers(client), ["d_body_ccnew"]);

      // Invalid indexes that the step did not leave are refused while it is unfinished.
      await client.query("INSERT INTO public.u VALUES (1), (1)");
      for (const name of ["u_bad", "u_a_ccnew"]) {
        await assert.rejects(
          client.query(`CREATE UNIQUE INDEX CONCURRENTLY ${name} ON public.u (a)`),
        );
        await assert.rejects(
          apply(target, sources),
          new RegExp(`index public\\.${name} is invalid`),
        );
        await client.query(`DROP INDEX public.${name}`);
      }
      assert.deepEqual((await apply(target, sources)).appliedIds, [2]);
      assert.deepEqual(await progressRows(client), []);
      assert.deepEqual(await invalidIndexes(client), []);
      await replaysAs(client, sources);
    }),
);

test(
  "a cancelled REINDEX TABLE CONCURRENTLY drops its leftovers at once, TOAST ones included",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const target = await urlOf(client);
      const sources = [
        migration(1, toasted),
        migration(2, [], ["REINDEX TABLE CONCURRENTLY public.d"]),
      ];
      await apply(target, sources.slice(0, 1));
      let failed: Promise<void> | undefined;
      // The cleanup waits for the writer, which commits once the step is cancelled.
      await whileHeld(target, writing, async () => {
        failed = assert.rejects(
          apply(target, sources),
          /canceling statement due to user request\..* The invalid indexes pg_toast\.pg_toast_\d+_index_ccnew, public\.d_body_ccnew, public\.d_pkey_ccnew were dropped\. Run apply again/,
        );
        const pid = await waitingBackend(client, "REINDEX");
        await client.query("SELECT pg_cancel_backend($1)", [pid]);
      });
      await failed;
      assert.deepEqual(await invalidIndexes(client), []);
      assert.deepEqual((await apply(target, sources)).appliedIds, [2]);
      await replaysAs(client, sources);
    }),
);

test(
  "a role without USAGE on pg_toast leaves the TOAST leftover and completes",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const role = `uncutsql_reindex_${process.pid}`;
      await client.query(`CREATE ROLE ${role}`);
      try {
        await client.query(`GRANT CREATE ON SCHEMA public TO ${role}`);
        const url = await urlOf(client);
        const target = `${url}${url.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c role=${role}`)}`;
        const sources = [
          migration(1, toasted),
          migration(2, [], ["REINDEX TABLE CONCURRENTLY public.d"]),
        ];
        await apply(target, sources.slice(0, 1));
        await whileHeld(url, writing, () =>
          assert.rejects(
            apply(withLockTimeout(url, "300ms") + encodeURIComponent(` -c role=${role}`), sources),
            /The invalid indexes public\.d_body_ccnew, public\.d_pkey_ccnew remain; the next apply drops them\. The invalid index pg_toast\.pg_toast_\d+_index_ccnew remains: only a role with USAGE on schema pg_toast can drop it\./,
          ),
        );
        assert.deepEqual((await apply(target, sources)).appliedIds, [2]);
        assert.deepEqual(await leftovers(client), ["pg_toast_N_index_ccnew"]);
      } finally {
        await client.query(`DROP OWNED BY ${role}`);
        await client.query(`DROP ROLE ${role}`);
      }
    }),
);

test("an interrupted REINDEX CONCURRENTLY of a down script resumes", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const sources = [
      migration(1, toasted),
      migrationSource({
        down: "BEGIN;\nCOMMIT;\nREINDEX INDEX CONCURRENTLY public.d_body;\n",
        id: 2,
        up: "BEGIN;\nCOMMIT;\n",
      }),
    ];
    await apply(target, sources);
    const before = await modelOf(sources.slice(0, 1), []);
    const down = (url: string) =>
      Effect.runPromise(rollbackMigration(url, sources, before, verify));
    await whileHeld(target, writing, () =>
      assert.rejects(
        down(withLockTimeout(target, "300ms")),
        /The rollback of migration 2 stopped .* public\.d_body_ccnew remains; the next down drops it\. Run down again/,
      ),
    );
    assert.equal((await down(target)).rolledBackId, 2);
    assert.deepEqual(await invalidIndexes(client), []);
    assert.deepEqual(await progressRows(client), []);
  }),
);

// DETACH PARTITION … CONCURRENTLY (ADR 0075 Decision 14, planner decisions Y5 to Y8).

/** A range tree with what a detach changes: keys, foreign keys both ways, triggers, comments. */
const rangeTree = [
  "CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
  "CREATE TABLE public.owner (id integer CONSTRAINT owner_pkey PRIMARY KEY)",
  `CREATE TABLE public.p (id integer NOT NULL, at timestamp NOT NULL, o integer REFERENCES public.owner,
    n integer NOT NULL CHECK (n > 0), PRIMARY KEY (id, at)) PARTITION BY RANGE (at)`,
  "CREATE INDEX p_n ON public.p (n)",
  "CREATE TRIGGER tr BEFORE INSERT ON public.p FOR EACH ROW EXECUTE FUNCTION public.touch()",
  `CREATE TABLE public.p1 PARTITION OF public.p
    FOR VALUES FROM ('2024-01-01') TO ('2025-01-01') PARTITION BY RANGE (id)`,
  "CREATE TABLE public.p11 PARTITION OF public.p1 FOR VALUES FROM (0) TO (100)",
  `CREATE TABLE public.p2 PARTITION OF public.p
    FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')`,
  "CREATE INDEX p1_o ON public.p1 (o)",
  "COMMENT ON TRIGGER tr ON public.p1 IS 'A clone.'",
  "COMMENT ON INDEX public.p1_n_idx IS 'A cloned index.'",
  "COMMENT ON CONSTRAINT p1_pkey ON public.p1 IS 'A cloned key.'",
  "CREATE TABLE public.ref (i integer, a timestamp, FOREIGN KEY (i, a) REFERENCES public.p)",
];

const listTree = [
  "CREATE TABLE public.l (k text, v integer CONSTRAINT l_v CHECK (v > 0)) PARTITION BY LIST (k)",
  "CREATE TABLE public.la PARTITION OF public.l FOR VALUES IN ('a', 'b')",
  "CREATE TABLE public.lc PARTITION OF public.l FOR VALUES IN ('c')",
];

const simpleRange = [
  "CREATE TABLE public.r (k date, v integer) PARTITION BY RANGE (k)",
  "CREATE INDEX r_v ON public.r (v)",
  "CREATE TABLE public.r1 PARTITION OF public.r FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')",
  "CREATE TABLE public.r2 PARTITION OF public.r FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
];

const hashTree = [
  "CREATE TABLE public.h (id integer) PARTITION BY HASH (id)",
  "CREATE TABLE public.h0 PARTITION OF public.h FOR VALUES WITH (MODULUS 2, REMAINDER 0)",
  "CREATE TABLE public.h1 PARTITION OF public.h FOR VALUES WITH (MODULUS 2, REMAINDER 1)",
];

const detachRange = "ALTER TABLE public.p DETACH PARTITION public.p1 CONCURRENTLY";

/**
 * Applies without the comparison with the desired model: the dialect's replay does not record the
 * names and marks that `PARTITION OF` gives the `NOT NULL`s and keys of `rangeTree`. The replay of
 * `adopt` checks these.
 */
const applyOnEngine = async (target: string, sources: readonly MigrationSource[]) =>
  Effect.runPromise(
    applyMigrations(target, sources, await modelOf(sources, []), (actual, expected, stage) =>
      stage === "desired" ? Effect.void : verify(actual, expected, stage),
    ),
  );

/** Migration 1 builds `tree`; migration 2 writes a row and detaches with `steps`. */
const detaching = (tree: readonly string[], ...steps: readonly string[]) => [
  migration(1, tree),
  migration(2, ["CREATE TABLE public.note (a integer)"], steps),
];

const partitionState = async (client: pg.Client, partition: string) =>
  column(
    client,
    `SELECT inhdetachpending FROM pg_inherits WHERE inhrelid = 'public.${partition}'::regclass`,
  );

const checksOf = (client: pg.Client, table: string) =>
  column(
    client,
    `SELECT conname::text FROM pg_constraint
    WHERE conrelid = 'public.${table}'::regclass AND contype = 'c' ORDER BY 1`,
  );

/**
 * Applies `sources`, cancels the detach step while it waits for a transaction that read `parent`,
 * then the `FINALIZE` that the driver tries at once, which leaves the detach pending.
 */
const leavePending = async (
  client: pg.Client,
  target: string,
  sources: readonly MigrationSource[],
  parent = "public.p",
) => {
  let failed: Promise<void> | undefined;
  await whileHeld(target, `SELECT * FROM ${parent}`, async () => {
    failed = assert.rejects(
      applyOnEngine(target, sources),
      /canceling statement due to user request\..* The pending detach of partition public\.\w+ remains; the next apply finalizes it\. Run apply again/,
    );
    await client.query("SELECT pg_cancel_backend($1)", [
      await waitingBackend(client, "ALTER TABLE public."),
    ]);
    await client.query("SELECT pg_cancel_backend($1)", [
      await waitingBackend(client, 'ALTER TABLE "public"'),
    ]);
    await failed;
  });
};

test(
  "DETACH PARTITION CONCURRENTLY applies to list, range and hash partitions as replay does",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const target = await urlOf(client);
      const sources = detaching(
        [...simpleRange, ...listTree, ...hashTree],
        "ALTER TABLE public.r DETACH PARTITION public.r1 CONCURRENTLY",
        "ALTER TABLE IF EXISTS ONLY l DETACH PARTITION la CONCURRENTLY",
        "ALTER TABLE public.h DETACH PARTITION public.h0 CONCURRENTLY",
        "ALTER TABLE IF EXISTS gone DETACH PARTITION la CONCURRENTLY",
      );
      // The last step names no parent: replay accepts it with IF EXISTS.
      assert.deepEqual((await apply(target, sources)).appliedIds, [1, 2]);
      assert.deepEqual(await progressRows(client), []);
      for (const partition of ["r1", "la", "h0"]) {
        assert.deepEqual(await partitionState(client, partition), [], partition);
      }
      assert.deepEqual(await checksOf(client, "r1"), ["r1_k_check"]);
      assert.deepEqual(await checksOf(client, "la"), ["l_v", "la_k_check"]);
      assert.deepEqual(await checksOf(client, "h0"), []);
      await replaysAs(client, sources);
    }),
);

/** Detaches `p1` from `p` and `p11` from `p1` in one migration, in the order of `steps`. */
const nestedDetach = (name: string, steps: readonly string[], checks: Record<string, string[]>) =>
  test(name, { skip: server.skip }, () =>
    server.withDatabase(async (client) => {
      const target = await urlOf(client);
      const sources = detaching(rangeTree, ...steps);
      assert.deepEqual((await applyOnEngine(target, sources)).appliedIds, [1, 2]);
      assert.deepEqual(await progressRows(client), []);
      for (const partition of ["p1", "p11"]) {
        assert.deepEqual(await partitionState(client, partition), [], partition);
      }
      for (const [table, expected] of Object.entries(checks)) {
        assert.deepEqual(await checksOf(client, table), expected, table);
      }
      await replaysAs(client, sources);
    }),
  );

nestedDetach(
  "nested detaches, p1 then p11: each partition's new CHECK is chosen from p1's",
  [
    "ALTER TABLE public.p DETACH PARTITION public.p1 CONCURRENTLY",
    "ALTER TABLE public.p1 DETACH PARTITION public.p11 CONCURRENTLY",
  ],
  {
    p1: ["p1_at_check", "p_n_check"],
    p11: ["p11_id_check", "p1_at_check", "p_n_check"],
  },
);

nestedDetach(
  "nested detaches, p11 then p1: p11 keeps its own CHECK, p1 gets its CHECK only",
  [
    "ALTER TABLE public.p1 DETACH PARTITION public.p11 CONCURRENTLY",
    "ALTER TABLE public.p DETACH PARTITION public.p1 CONCURRENTLY",
  ],
  {
    p1: ["p1_at_check", "p_n_check"],
    p11: ["p11_check", "p_n_check"],
  },
);

test(
  "a cancelled detach is left pending, refuses a change by hand and resumes through FINALIZE",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const target = await urlOf(client);
      const sources = detaching(rangeTree, detachRange);
      await applyOnEngine(target, sources.slice(0, 1));
      await leavePending(client, target, sources);
      assert.deepEqual(await partitionState(client, "p1"), [true]);
      await client.query("ALTER TABLE public.p2 ADD CONSTRAINT by_hand CHECK (n > 1)");
      await assert.rejects(
        applyOnEngine(target, sources),
        /differs from the recorded state.*public\.p2/,
      );
      await client.query("ALTER TABLE public.p2 DROP CONSTRAINT by_hand");
      assert.deepEqual((await applyOnEngine(target, sources)).appliedIds, [2]);
      assert.deepEqual(await partitionState(client, "p1"), []);
      assert.deepEqual(await checksOf(client, "p1"), ["p1_at_check", "p_n_check"]);
      assert.deepEqual(await checksOf(client, "p11"), ["p1_at_check", "p_n_check"]);
      assert.deepEqual(await progressRows(client), []);
      await replaysAs(client, sources);
    }),
);

test("a detach that fails is finalized at once when nothing blocks", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const sources = detaching(rangeTree, detachRange);
    await applyOnEngine(target, sources.slice(0, 1));
    let failed: Promise<void> | undefined;
    // The holder commits once the step is cancelled, so the FINALIZE that follows runs.
    await whileHeld(target, "SELECT * FROM public.p", async () => {
      failed = assert.rejects(
        applyOnEngine(target, sources),
        /canceling statement due to user request\..* The pending detach of partition public\.p1 was finalized\. Run apply again/,
      );
      await client.query("SELECT pg_cancel_backend($1)", [
        await waitingBackend(client, "ALTER TABLE public."),
      ]);
      await waitingBackend(client, 'ALTER TABLE "public"');
    });
    await failed;
    assert.deepEqual(await partitionState(client, "p1"), []);
    // The step is recorded without running; a column added by hand is refused.
    await client.query("ALTER TABLE public.p1 ADD COLUMN by_hand integer");
    await assert.rejects(
      applyOnEngine(target, sources),
      /differs from the recorded state.*public\.p1/,
    );
    await client.query("ALTER TABLE public.p1 DROP COLUMN by_hand");
    assert.deepEqual((await applyOnEngine(target, sources)).appliedIds, [2]);
    await replaysAs(client, sources);
  }),
);

test("a detach finished by hand is a lost progress update", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const sources = detaching(rangeTree, detachRange);
    await applyOnEngine(target, sources.slice(0, 1));
    await leavePending(client, target, sources);
    await client.query("ALTER TABLE public.p DETACH PARTITION public.p1 FINALIZE");
    assert.deepEqual((await applyOnEngine(target, sources)).appliedIds, [2]);
    assert.deepEqual(await progressRows(client), []);
    await replaysAs(client, sources);
  }),
);

test(
  "a pending detach made by hand is refused by apply and reported by extract",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const target = await urlOf(client);
      const sources = [migration(1, listTree)];
      await apply(target, sources);
      await whileHeld(target, "SELECT * FROM public.l", () =>
        withSession(target, async (worker) => {
          const running = assert.rejects(
            worker.query("ALTER TABLE public.l DETACH PARTITION public.la CONCURRENTLY"),
          );
          await client.query("SELECT pg_cancel_backend($1)", [
            await waitingBackend(client, "ALTER TABLE"),
          ]);
          await running;
        }),
      );
      const refusal =
        'of public.l is pending detach (an interrupted DETACH PARTITION ... CONCURRENTLY): run ALTER TABLE "public"."l" DETACH PARTITION "public"."la" FINALIZE';
      await assert.rejects(apply(target, [...sources, migration(2, [])]), (error: Error) =>
        error.message.includes(`partition public.la ${refusal}`),
      );
      const { omitted } = await Effect.runPromise(extract(target, { managedSchemas: ["public"] }));
      assert.ok(
        formatExtractOmissions(omitted).includes(`unsupported partition public.la (${refusal})`),
        formatExtractOmissions(omitted).join("\n"),
      );
    }),
);

/** The acceptance migration of PGS-09: data in the transaction, then three kinds of step. */
const maintenance = [
  migration(1, [
    ...simpleRange,
    "CREATE TABLE public.t (id integer, a integer)",
    "CREATE INDEX t_a ON public.t (a)",
  ]),
  migration(
    2,
    ["INSERT INTO public.t VALUES (1, 2)", "INSERT INTO public.r VALUES ('2024-06-01', 3)"],
    [
      "VACUUM ANALYZE public.t",
      "REINDEX INDEX CONCURRENTLY public.t_a",
      "ALTER TABLE public.r DETACH PARTITION public.r1 CONCURRENTLY",
    ],
  ),
];

for (const interrupted of [false, true]) {
  test(
    `maintenance and detach steps ${interrupted ? "resume after each is interrupted" : "apply"}`,
    { skip: server.skip },
    () =>
      server.withDatabase(async (client) => {
        const target = await urlOf(client);
        await apply(target, maintenance.slice(0, 1));
        if (interrupted) {
          for (const [holding, statement] of [
            ["LOCK TABLE public.t IN SHARE UPDATE EXCLUSIVE MODE", "VACUUM"],
            ["INSERT INTO public.t VALUES (9, 9)", "REINDEX"],
            ["SELECT * FROM public.r", "ALTER TABLE"],
          ] as const) {
            await whileHeld(target, holding, () =>
              assert.rejects(
                apply(withLockTimeout(target, "300ms"), maintenance),
                new RegExp(`stopped at statement \\d of 7 \\(${statement} .*lock timeout`),
              ),
            );
          }
          assert.deepEqual(await partitionState(client, "r1"), [true]);
        }
        assert.deepEqual((await apply(target, maintenance)).appliedIds, [2]);
        assert.deepEqual(await progressRows(client), []);
        assert.deepEqual(await invalidIndexes(client), []);
        assert.deepEqual(await partitionState(client, "r1"), []);
        await replaysAs(client, maintenance);
      }),
  );
}
