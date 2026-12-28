// The maintenance runs that the replay tests and the native tests share. The
// messages are PostgreSQL 18.7's.

/** Option combinations and ranges PostgreSQL refuses, on a table `t (a integer, b text)`. */
export const vacuumOptionRefusals: readonly (readonly [sql: string, message: string])[] = [
  ["VACUUM (FULL, PARALLEL 2) t", "VACUUM FULL cannot be performed in parallel"],
  [
    "VACUUM (FULL, DISABLE_PAGE_SKIPPING) t",
    "VACUUM option DISABLE_PAGE_SKIPPING cannot be used with FULL",
  ],
  ["VACUUM (FULL, PROCESS_TOAST false) t", "PROCESS_TOAST required with VACUUM FULL"],
  [
    "VACUUM (FULL, BUFFER_USAGE_LIMIT 0) t",
    "BUFFER_USAGE_LIMIT cannot be specified for VACUUM FULL",
  ],
  [
    "VACUUM (ONLY_DATABASE_STATS) t",
    "ONLY_DATABASE_STATS cannot be specified with a list of tables",
  ],
  ...[
    "ANALYZE",
    "FREEZE",
    "FULL",
    "SKIP_LOCKED",
    "DISABLE_PAGE_SKIPPING",
    "SKIP_DATABASE_STATS",
  ].map(
    (option) =>
      [
        `VACUUM (ONLY_DATABASE_STATS, ${option})`,
        "ONLY_DATABASE_STATS cannot be specified with other VACUUM options",
      ] as const,
  ),
  ["VACUUM t (a)", "ANALYZE option must be specified when a column list is provided"],
  ["VACUUM (PARALLEL -1) t", "parallel workers for vacuum must be between 0 and 1024"],
  ["VACUUM (PARALLEL 1025) t", "parallel workers for vacuum must be between 0 and 1024"],
  ...[
    "VACUUM (BUFFER_USAGE_LIMIT 127) t",
    "VACUUM (BUFFER_USAGE_LIMIT '17 GB') t",
    "VACUUM (BUFFER_USAGE_LIMIT -1) t",
    "ANALYZE (BUFFER_USAGE_LIMIT 'x') t",
  ].map(
    (sql) =>
      [sql, "BUFFER_USAGE_LIMIT option must be 0 or between 128 kB and 16777216 kB"] as const,
  ),
];

/** Option forms at the edge of a refusal that PostgreSQL runs, on the same table. */
export const optionRefusals: readonly string[] = [
  "VACUUM (FULL, PARALLEL 0) t",
  "VACUUM (PARALLEL 1024) t",
  "VACUUM (FULL, ANALYZE, BUFFER_USAGE_LIMIT '1MB') t (a)",
  "VACUUM (BUFFER_USAGE_LIMIT '0x100') t",
  "VACUUM (ONLY_DATABASE_STATS, VERBOSE, PROCESS_MAIN, BUFFER_USAGE_LIMIT 128)",
  "ANALYZE (BUFFER_USAGE_LIMIT 16777216) t",
];

/** Refused names on the same table: PostgreSQL's SQLSTATE and replay's diagnostic. */
export const nameRefusals: readonly (readonly [sql: string, state: string, diagnostic: string])[] =
  [
    [
      "ANALYZE nope",
      "42P01",
      'UndeclaredTable: ANALYZE public.nope: relation "nope" does not exist',
    ],
    [
      "VACUUM t, public.nope",
      "42P01",
      'UndeclaredTable: VACUUM public.nope: relation "public.nope" does not exist',
    ],
    [
      "ANALYZE t (nope), nope",
      "42P01",
      'UndeclaredTable: ANALYZE public.nope: relation "nope" does not exist',
    ],
    [
      "ANALYZE nope.t",
      "3F000",
      'UndeclaredNamespace: ANALYZE nope.t: schema "nope" does not exist',
    ],
    [
      "ANALYZE t (a, nope)",
      "42703",
      'UndeclaredColumn: ANALYZE public.t: column "nope" of relation "t" does not exist',
    ],
    [
      "VACUUM (ANALYZE) t (ctid)",
      "42703",
      'UndeclaredColumn: VACUUM public.t: column "ctid" of relation "t" does not exist',
    ],
    [
      "ANALYZE t (a, b, a)",
      "42701",
      'DuplicateColumn: ANALYZE public.t: column "a" of relation "t" appears more than once',
    ],
  ];

/** Every other kind of relation: PostgreSQL skips it with a warning and reads no column of it. */
export const skipped = {
  setup: `CREATE TABLE t (a integer PRIMARY KEY);
    CREATE INDEX i ON t (a);
    CREATE VIEW v AS SELECT a FROM t;
    CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
    CREATE SEQUENCE s;
    CREATE TYPE c AS (x integer)`,
  statements: [
    "ANALYZE v (nope), s (nope), i (nope), c (nope), t_pkey (nope), m (a), t (a)",
    "VACUUM (ANALYZE) v (nope), s, i, c, m",
    "VACUUM v, s, i, c, m, t",
  ],
};

/** An inheritance parent, a partitioned table, a materialized view and plain tables. */
export const costTables = `CREATE TABLE t (a integer, b text);
  CREATE TABLE parent (a integer);
  CREATE TABLE child () INHERITS (parent);
  CREATE TABLE p (a integer) PARTITION BY RANGE (a);
  CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
  CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) PARTITION BY RANGE (a);
  CREATE TABLE p3 PARTITION OF p2 FOR VALUES FROM (10) TO (15);
  CREATE VIEW v AS SELECT a FROM t;
  CREATE MATERIALIZED VIEW m AS SELECT a FROM t`;

/** The relations of `costTables` that each statement rewrites, sorted. */
export const rewriteCases: readonly (readonly [sql: string, rewritten: readonly string[]])[] = [
  ["VACUUM FULL t", ["t"]],
  ["VACUUM FULL parent", ["child", "parent"]],
  ["VACUUM FULL ONLY parent", ["parent"]],
  ["VACUUM FULL p", ["p1", "p3"]],
  ["VACUUM FULL ONLY p", []],
  ["VACUUM (FULL) m, v, parent, child", ["child", "m", "parent"]],
  ["VACUUM FULL", ["child", "m", "p1", "p3", "parent", "t"]],
];

/** Tables, keys, a materialized view, partitioned relations and a schema to cluster and reindex. */
export const indexedTables = `CREATE TABLE t (a integer PRIMARY KEY, r int4range, EXCLUDE USING gist (r WITH &&));
  CREATE INDEX i ON t (a);
  CREATE INDEX part ON t (a) WHERE a > 0;
  CREATE INDEX h ON t USING hash (a);
  CREATE TABLE u (a integer);
  CREATE VIEW v AS SELECT a FROM t;
  CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
  CREATE INDEX mi ON m (a);
  CREATE TABLE p (a integer PRIMARY KEY) PARTITION BY RANGE (a);
  CREATE INDEX pi ON p (a);
  CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
  CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) PARTITION BY RANGE (a);
  CREATE TABLE p3 PARTITION OF p2 FOR VALUES FROM (10) TO (15);
  CREATE TABLE q (a integer) PARTITION BY RANGE (a);
  CREATE TABLE q1 PARTITION OF q FOR VALUES FROM (0) TO (10);
  CREATE INDEX qi ON ONLY q (a);
  CREATE SCHEMA sc;
  CREATE TABLE sc.x (a integer);
  CREATE INDEX xi ON sc.x (a)`;

/** Runs after `indexedTables` that change, or restore, clustering indexes. */
export const clusterRuns: readonly (readonly string[])[] = [
  ["CLUSTER t USING i"],
  ["CLUSTER i ON t"],
  ["CLUSTER t USING i", "CLUSTER t USING t_pkey", "CLUSTER t"],
  ["CLUSTER m USING mi", "CLUSTER m"],
  ["CLUSTER p USING pi"],
  ["CLUSTER p USING pi", "CLUSTER p USING p_pkey", "CLUSTER p1", "CLUSTER"],
  ["CLUSTER t USING i", "BEGIN", "CLUSTER t USING t_pkey", "ROLLBACK"],
];

/** Runs after `indexedTables` that move indexes into the tablespace `fast`. */
export const reindexRuns: readonly (readonly string[])[] = [
  ...[
    "INDEX i",
    "INDEX t_pkey",
    "INDEX t_r_excl",
    "INDEX pi",
    "INDEX p_pkey",
    "INDEX qi",
    "TABLE t",
    "TABLE CONCURRENTLY t",
    "TABLE m",
    "TABLE p",
    "TABLE q",
    "SCHEMA public",
    "SCHEMA CONCURRENTLY public",
    "DATABASE",
    "SYSTEM",
  ].map((target) => [`REINDEX (TABLESPACE fast) ${target}`]),
  ["REINDEX (TABLESPACE fast) TABLE t", "REINDEX (TABLESPACE pg_default) INDEX i"],
  ["BEGIN", "REINDEX (TABLESPACE fast) TABLE t", "ROLLBACK"],
];

/** Refusals after `indexedTables`: PostgreSQL's SQLSTATE and replay's diagnostic. */
export const indexRefusals: readonly (readonly [sql: string, state: string, diagnostic: string])[] =
  [
    ...[
      ["u", "u"],
      ["p", "p"],
      ["m", "m"],
    ].map(
      ([name]) =>
        [
          `CLUSTER ${name}`,
          "42704",
          `UndeclaredIndex: CLUSTER public.${name}: there is no previously clustered index for table "${name}"`,
        ] as const,
    ),
    [
      "CLUSTER nope",
      "42P01",
      'UndeclaredTable: CLUSTER public.nope: relation "nope" does not exist',
    ],
    [
      "CLUSTER nope.t",
      "3F000",
      'UndeclaredNamespace: CLUSTER nope.t: schema "nope" does not exist',
    ],
    [
      "CLUSTER v USING i",
      "42809",
      'WrongObjectKind: CLUSTER public.v: "v" is not a table or materialized view',
    ],
    [
      "CLUSTER i",
      "42809",
      'WrongObjectKind: CLUSTER public.i: "i" is not a table or materialized view',
    ],
    [
      "CLUSTER u USING i",
      "42809",
      'IncompatibleChange: CLUSTER public.u: "i" is not an index for table "u"',
    ],
    [
      "CLUSTER u USING nope",
      "42704",
      'UndeclaredIndex: CLUSTER public.u: index "nope" for table "u" does not exist',
    ],
    [
      "CLUSTER t USING part",
      "0A000",
      'IncompatibleChange: CLUSTER public.t: cannot cluster on partial index "part"',
    ],
    [
      "CLUSTER t USING h",
      "0A000",
      'IncompatibleChange: CLUSTER public.t: cannot cluster on index "h" because access method does not support clustering',
    ],
    [
      "CLUSTER q USING qi",
      "0A000",
      'IncompatibleChange: CLUSTER public.q: cannot cluster on invalid index "qi"',
    ],
    [
      "REINDEX INDEX nope",
      "42P01",
      'UndeclaredIndex: REINDEX INDEX public.nope: relation "nope" does not exist',
    ],
    ["REINDEX INDEX t", "42809", 'WrongObjectKind: REINDEX INDEX public.t: "t" is not an index'],
    [
      "REINDEX INDEX nope.i",
      "3F000",
      'UndeclaredNamespace: REINDEX INDEX nope.i: schema "nope" does not exist',
    ],
    [
      "REINDEX TABLE nope",
      "42P01",
      'UndeclaredTable: REINDEX TABLE public.nope: relation "nope" does not exist',
    ],
    [
      "REINDEX TABLE i",
      "42809",
      'WrongObjectKind: REINDEX TABLE public.i: "i" is not a table or materialized view',
    ],
    [
      "REINDEX SCHEMA nope",
      "3F000",
      'UndeclaredNamespace: REINDEX SCHEMA nope: schema "nope" does not exist',
    ],
    [
      "REINDEX SYSTEM CONCURRENTLY",
      "0A000",
      "IncompatibleChange: REINDEX SYSTEM: cannot reindex system catalogs concurrently",
    ],
    [
      "REINDEX (TABLESPACE nope) INDEX nope",
      "42704",
      'UndeclaredTablespace: REINDEX INDEX nope: tablespace "nope" does not exist',
    ],
    [
      "REINDEX (TABLESPACE pg_global) TABLE t",
      "22023",
      "IncompatibleChange: REINDEX TABLE public.t: only shared relations can be placed in pg_global tablespace",
    ],
    [
      "REINDEX (TABLESPACE pg_global) TABLE CONCURRENTLY t",
      "0A000",
      'IncompatibleChange: REINDEX TABLE public.t: cannot move non-shared relation to tablespace "pg_global"',
    ],
    [
      "REINDEX INDEX CONCURRENTLY t_r_excl",
      "0A000",
      "IncompatibleChange: REINDEX INDEX public.t_r_excl: concurrent index creation for exclusion constraints is not supported",
    ],
  ];

/** Accepted forms at the edge of a refusal. */
export const indexAccepted: readonly string[] = [
  "REINDEX (TABLESPACE pg_global) TABLE u",
  "REINDEX (TABLESPACE pg_global) SYSTEM",
  "REINDEX (TABLESPACE pg_default) SYSTEM",
  "REINDEX SCHEMA pg_catalog",
];

/** What PostgreSQL says of each form in a transaction block. */
export const blockedRuns: readonly (readonly [sql: string, what: string])[] = [
  ["CLUSTER", "CLUSTER"],
  ["CLUSTER p USING pi", "CLUSTER"],
  ["CLUSTER q USING qi", "CLUSTER"],
  ["REINDEX SCHEMA public", "REINDEX SCHEMA"],
  ["REINDEX SCHEMA nope", "REINDEX SCHEMA"],
  ["REINDEX DATABASE", "REINDEX DATABASE"],
  ["REINDEX SYSTEM", "REINDEX SYSTEM"],
  ["REINDEX TABLE CONCURRENTLY t", "REINDEX CONCURRENTLY"],
  ["REINDEX (TABLESPACE nope) TABLE CONCURRENTLY t", "REINDEX CONCURRENTLY"],
  ["REINDEX INDEX pi", "REINDEX INDEX"],
  ["REINDEX TABLE p", "REINDEX TABLE"],
  ["REINDEX (TABLESPACE pg_global) TABLE p", "REINDEX TABLE"],
];

/** In a block, the refusals PostgreSQL gives before the block one. */
export const beforeBlock: readonly string[] = [
  "CLUSTER p",
  "CLUSTER p USING nope",
  "CLUSTER nope",
  "REINDEX TABLE nope",
  "REINDEX (TABLESPACE nope) SCHEMA public",
];

/** Statements whose locks replay can compare with `pg_locks`. */
export const lockRuns: readonly string[] = [
  "REINDEX INDEX i",
  "REINDEX INDEX t_pkey",
  "REINDEX TABLE t",
  "REINDEX TABLE u",
  "REINDEX TABLE m",
  "CLUSTER t USING i",
];
