// The forms and refusals of partitioned indexes and cloned keys (ADR 0056 Decisions 5.5, 5.7 and 5.8, PGT-08-6),
// shared by `partitioned-indexes.test.ts` and `native/partitioned-indexes.ts`. A form is statements; the native test
// compares the replayed model with PostgreSQL's catalog (the indexes, their attachments, `indisvalid`, the clones of the
// keys) and writes it back, `false` for a form the write-back cannot express. A refusal is the statements and
// `Code: <what replay says before PostgreSQL's message>: <PostgreSQL 18's message>`; a fourth `false` says that replay's
// message is not PostgreSQL's.
export const tree =
  "CREATE TABLE p (a integer, b integer, c text) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) PARTITION BY LIST (b); CREATE TABLE p2a PARTITION OF p2 FOR VALUES IN (1); ";
export const flat =
  "CREATE TABLE p (a integer, b integer, c text) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20); ";

export const forms: readonly (readonly [name: string, sql: string, writable?: boolean])[] = [
  [
    "CREATE INDEX builds an index on every partition, recursively, with derived names",
    `${tree}CREATE INDEX ON p (b)`,
  ],
  [
    "CREATE INDEX with a method, a predicate, INCLUDE, storage parameters and NULLS NOT DISTINCT",
    `${flat}CREATE INDEX ON p USING hash (b); CREATE INDEX ON p (c) WHERE a > 0; CREATE INDEX ON p (a) INCLUDE (b); CREATE INDEX ON p (b) WITH (fillfactor = 50); CREATE INDEX ON p (a) NULLS NOT DISTINCT; CREATE INDEX ON p ((a + 1))`,
  ],
  [
    "two indexes on the same columns get the counter of a collision",
    `${flat}CREATE INDEX ON p (b); CREATE INDEX ON p (b); CREATE INDEX named_b ON p (b)`,
  ],
  ["a unique index that holds the partition key", `${flat}CREATE UNIQUE INDEX ON p (a, b)`],
  [
    "ON ONLY builds the parent index alone, which stays incomplete",
    `${flat}CREATE INDEX ON ONLY p (c)`,
  ],
  [
    "ON ONLY, then an index of each partition attached makes it complete",
    `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p1_c ON p1 (c); CREATE INDEX p2_c ON p2 (c); ALTER INDEX p_c ATTACH PARTITION p1_c; ALTER INDEX p_c ATTACH PARTITION p2_c`,
  ],
  [
    "ON ONLY with a sub-partitioned partition: attachments at two levels",
    `${tree}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p1_c ON p1 (c); CREATE INDEX p2_c ON ONLY p2 (c); CREATE INDEX p2a_c ON p2a (c); ALTER INDEX p2_c ATTACH PARTITION p2a_c; ALTER INDEX p_c ATTACH PARTITION p1_c; ALTER INDEX p_c ATTACH PARTITION p2_c`,
  ],
  [
    "an attachment that is repeated has no effect",
    `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p1_c ON p1 (c); ALTER INDEX p_c ATTACH PARTITION p1_c; ALTER INDEX p_c ATTACH PARTITION p1_c`,
  ],
  [
    "an index of a partition with another name than the derived one",
    `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX custom_name ON p1 (c); CREATE INDEX p2_c_idx ON p2 (c); ALTER INDEX p_c ATTACH PARTITION custom_name; ALTER INDEX p_c ATTACH PARTITION p2_c_idx`,
  ],
  [
    "a partition created later gets an index for each parent index, an incomplete one too",
    `${flat}CREATE INDEX ON p (b); CREATE INDEX ON ONLY p (c); CREATE TABLE p3 PARTITION OF p FOR VALUES FROM (20) TO (30)`,
  ],
  [
    "a sub-partition created later gets the indexes of its partitioned parent",
    `${tree}CREATE INDEX ON p (b); CREATE TABLE p2b PARTITION OF p2 FOR VALUES IN (2)`,
  ],
  [
    "a partitioned partition created later builds the indexes below it",
    `${flat}CREATE INDEX ON p (c); CREATE TABLE p3 PARTITION OF p FOR VALUES FROM (20) TO (30) PARTITION BY LIST (b); CREATE TABLE p3a PARTITION OF p3 FOR VALUES IN (1)`,
  ],
  [
    "ATTACH adopts an equal index of the table and builds the others",
    `${flat}CREATE INDEX ON p (b); CREATE INDEX ON p (c); CREATE TABLE t (a integer, b integer, c text); CREATE INDEX t_c_own ON t (c); CREATE INDEX t_other ON t (b, a); ALTER TABLE p ATTACH PARTITION t FOR VALUES FROM (20) TO (30)`,
    false,
  ],
  [
    "ATTACH does not adopt an index that differs in the predicate, the method or uniqueness",
    `${flat}CREATE INDEX ON p (c); CREATE TABLE t (a integer, b integer, c text); CREATE INDEX t_partial ON t (c) WHERE a > 0; CREATE INDEX t_hash ON t USING hash (c); CREATE UNIQUE INDEX t_unique ON t (c); ALTER TABLE p ATTACH PARTITION t FOR VALUES FROM (20) TO (30)`,
    false,
  ],
  [
    "DETACH keeps the indexes of the partition and no longer attaches them",
    `${tree}CREATE INDEX ON p (b); ALTER TABLE p DETACH PARTITION p2; ALTER TABLE p DETACH PARTITION p1`,
  ],
  [
    "a detached partition attached again gets its indexes again",
    `${flat}CREATE INDEX ON p (b); ALTER TABLE p DETACH PARTITION p1; ALTER TABLE p ATTACH PARTITION p1 FOR VALUES FROM (0) TO (10)`,
    false,
  ],
  [
    "an index of a partition can be renamed and the parent index too",
    `${flat}CREATE INDEX ON p (b); ALTER INDEX p1_b_idx RENAME TO first_b; ALTER INDEX p_b_idx RENAME TO parent_b`,
  ],
  [
    "SET TABLESPACE, SET STATISTICS and DEPENDS ON EXTENSION on a partitioned index",
    `${flat}CREATE INDEX ON p ((a + 1)); ALTER INDEX p_expr_idx SET TABLESPACE pg_default; ALTER INDEX p1_expr_idx ALTER COLUMN 1 SET STATISTICS 100; ALTER INDEX p1_expr_idx SET (fillfactor = 70); ALTER INDEX p1_expr_idx RESET (fillfactor)`,
  ],
  [
    "DROP INDEX of a parent index drops the indexes attached to it, without CASCADE",
    `${tree}CREATE INDEX ON p (b); CREATE INDEX ON p (c); DROP INDEX p_b_idx`,
  ],
  [
    "DROP INDEX of an index that is attached with its parent in the same statement",
    `${flat}CREATE INDEX ON p (b); DROP INDEX p1_b_idx, p_b_idx`,
  ],
  [
    "DROP TABLE of a partition leaves the parent index",
    `${flat}CREATE INDEX ON p (b); DROP TABLE p1`,
  ],
  [
    "a column renamed in the tree renames the indexes' terms",
    `${flat}CREATE INDEX ON p (b); ALTER TABLE p RENAME COLUMN b TO bb`,
  ],
  [
    "a primary key and a unique constraint of CREATE TABLE are cloned onto the partitions",
    "CREATE TABLE p (a integer PRIMARY KEY, b integer, c text, UNIQUE (a, b)) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) PARTITION BY LIST (a); CREATE TABLE p2a PARTITION OF p2 FOR VALUES IN (15)",
  ],
  [
    "ADD PRIMARY KEY, ADD UNIQUE and ADD EXCLUDE are cloned onto the partitions, recursively",
    `${flat}ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p ADD CONSTRAINT uq UNIQUE (a, b) INCLUDE (c); ALTER TABLE p ADD CONSTRAINT ex EXCLUDE USING btree (a WITH =, b WITH =)`,
  ],
  [
    "a key added to a partitioned table that has sub-partitions is cloned at every level",
    `CREATE TABLE p (a integer, b integer) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10) PARTITION BY LIST (a); CREATE TABLE p1a PARTITION OF p1 FOR VALUES IN (1); ALTER TABLE p ADD CONSTRAINT uq UNIQUE (a)`,
  ],
  [
    "an ADD UNIQUE ONLY is not cloned onto existing partitions, only onto later ones",
    `${flat}ALTER TABLE ONLY p ADD CONSTRAINT uq UNIQUE (a); CREATE TABLE p3 PARTITION OF p FOR VALUES FROM (20) TO (30)`,
    false,
  ],
  [
    "the clone names collide with other relations and take a counter",
    `${flat}CREATE INDEX p3_pkey ON p1 (b); CREATE TABLE p3 (a integer NOT NULL, b integer, c text); CREATE INDEX p3_a_key ON p3 (b); ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p ADD UNIQUE (a, b); ALTER TABLE p ATTACH PARTITION p3 FOR VALUES FROM (20) TO (30)`,
    false,
  ],
  [
    "PARTITION OF and ATTACH clone the keys; an equal key of the table is adopted",
    `${flat}ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p ADD UNIQUE (b, a); CREATE TABLE t (a integer NOT NULL, b integer, c text, PRIMARY KEY (a), UNIQUE (b, a)); ALTER TABLE p ATTACH PARTITION t FOR VALUES FROM (20) TO (30); CREATE TABLE u PARTITION OF p FOR VALUES FROM (30) TO (40)`,
    false,
  ],
  [
    "DETACH makes the cloned keys the table's own",
    `${flat}ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p ADD UNIQUE (a, b); ALTER TABLE p DETACH PARTITION p1`,
    // A detached clone keeps connoinherit false, which a table's own key never has.
    false,
  ],
  [
    "DROP CONSTRAINT of a key drops its clones, ONLY or not",
    `${flat}ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p ADD UNIQUE (a, b); ALTER TABLE ONLY p DROP CONSTRAINT p_pkey; ALTER TABLE p DROP CONSTRAINT p_a_b_key`,
  ],
  [
    "a clone can be renamed through its index or as a constraint",
    `${flat}ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p ADD UNIQUE (a, b); ALTER INDEX p1_pkey RENAME TO first_key; ALTER TABLE p2 RENAME CONSTRAINT p2_a_b_key TO second_key`,
    false,
  ],
  [
    "ALTER INDEX … ATTACH PARTITION attaches the index of a key constraint",
    `${flat}ALTER TABLE ONLY p ADD CONSTRAINT uq UNIQUE (a); ALTER TABLE p1 ADD CONSTRAINT p1_uq UNIQUE (a); ALTER INDEX uq ATTACH PARTITION p1_uq`,
    false,
  ],
  [
    "a unique index and a key together",
    `${flat}ALTER TABLE p ADD PRIMARY KEY (a); CREATE UNIQUE INDEX ON p (a, c)`,
  ],
];

export const refusals: readonly (
  | readonly [name: string, sql: string, expected: string]
  | readonly [name: string, sql: string, expected: string, sameMessage: boolean]
)[] = [
  [
    "CREATE INDEX CONCURRENTLY on a partitioned table",
    `${flat}CREATE INDEX CONCURRENTLY ON p (b)`,
    'IncompatibleChange: CREATE INDEX public.p_b_idx: cannot create index on partitioned table "p" concurrently',
  ],
  [
    "CREATE INDEX CONCURRENTLY … ON ONLY",
    `${flat}CREATE INDEX CONCURRENTLY ON ONLY p (b)`,
    'IncompatibleChange: CREATE INDEX public.p_b_idx: cannot create index on partitioned table "p" concurrently',
  ],
  [
    "a unique index without the partition key",
    `${flat}CREATE UNIQUE INDEX ON p (b)`,
    "IncompatibleChange: CREATE INDEX public.p_b_idx: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "a unique index that holds the key of the parent and not of a sub-partitioned partition",
    `${tree}CREATE UNIQUE INDEX ON p (a)`,
    "IncompatibleChange: CREATE INDEX public.p_a_idx: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "ATTACH of an index that is not on a partition of the parent's table",
    `${flat}CREATE TABLE q (a integer, b integer, c text); CREATE INDEX qc ON q (c); CREATE INDEX p_c ON ONLY p (c); ALTER INDEX p_c ATTACH PARTITION qc`,
    'IncompatibleChange: ALTER INDEX public.p_c ATTACH PARTITION qc: cannot attach index "qc" as a partition of index "p_c"',
  ],
  [
    "ATTACH of an index of the parent's own table",
    `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p_b ON ONLY p (b); ALTER INDEX p_c ATTACH PARTITION p_b`,
    'IncompatibleChange: ALTER INDEX public.p_c ATTACH PARTITION p_b: cannot attach index "p_b" as a partition of index "p_c"',
  ],
  [
    "ATTACH of an index to itself",
    `${flat}CREATE INDEX p_c ON ONLY p (c); ALTER INDEX p_c ATTACH PARTITION p_c`,
    'IncompatibleChange: ALTER INDEX public.p_c ATTACH PARTITION p_c: cannot attach index "p_c" as a partition of index "p_c"',
  ],
  [
    "ATTACH of an index with another definition",
    `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p1_b ON p1 (b); ALTER INDEX p_c ATTACH PARTITION p1_b`,
    'IncompatibleChange: ALTER INDEX public.p_c ATTACH PARTITION p1_b: cannot attach index "p1_b" as a partition of index "p_c"',
  ],
  [
    "ATTACH of a partial index to a plain one",
    `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p1_c ON p1 (c) WHERE a > 1; ALTER INDEX p_c ATTACH PARTITION p1_c`,
    'IncompatibleChange: ALTER INDEX public.p_c ATTACH PARTITION p1_c: cannot attach index "p1_c" as a partition of index "p_c"',
  ],
  [
    "ATTACH of an index that is attached to another index",
    `${flat}CREATE INDEX p_b ON ONLY p (b); CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p1_b ON p1 (b); ALTER INDEX p_b ATTACH PARTITION p1_b; ALTER INDEX p_c ATTACH PARTITION p1_b`,
    'IncompatibleChange: ALTER INDEX public.p_c ATTACH PARTITION p1_b: cannot attach index "p1_b" as a partition of index "p_c"',
  ],
  [
    "ATTACH of a second index of a partition to the same parent index",
    `${flat}CREATE INDEX p_c ON ONLY p (c); CREATE INDEX p1_c ON p1 (c); CREATE INDEX p1_c2 ON p1 (c); ALTER INDEX p_c ATTACH PARTITION p1_c; ALTER INDEX p_c ATTACH PARTITION p1_c2`,
    'IncompatibleChange: ALTER INDEX public.p_c ATTACH PARTITION p1_c2: cannot attach index "p1_c2" as a partition of index "p_c"',
  ],
  [
    "ATTACH to an index of a table that is not partitioned",
    `${flat}CREATE INDEX p1_c ON p1 (c); CREATE INDEX p1_c2 ON p1 (c); ALTER INDEX p1_c ATTACH PARTITION p1_c2`,
    'WrongObjectKind: ALTER INDEX public.p1_c ATTACH PARTITION p1_c2: ALTER action ATTACH PARTITION cannot be performed on relation "p1_c"',
  ],
  [
    "ATTACH of a table",
    `${flat}CREATE INDEX p_c ON ONLY p (c); ALTER INDEX p_c ATTACH PARTITION p1`,
    'IncompatibleChange: ALTER INDEX public.p_c ATTACH PARTITION p1: "p1" is not an index',
  ],
  [
    "ATTACH to something that is not an index",
    `${flat}CREATE INDEX p1_c ON p1 (c); ALTER INDEX p ATTACH PARTITION p1_c`,
    'WrongObjectKind: ALTER INDEX public.p ATTACH PARTITION p1_c: "p" is not an index',
  ],
  [
    "ATTACH of an index that does not exist",
    `${flat}CREATE INDEX p_c ON ONLY p (c); ALTER INDEX p_c ATTACH PARTITION nosuch`,
    'UndeclaredIndex: ALTER INDEX public.p_c ATTACH PARTITION nosuch: relation "nosuch" does not exist',
  ],
  [
    "ATTACH to an index that does not exist",
    `${flat}CREATE INDEX p1_c ON p1 (c); ALTER INDEX nosuch ATTACH PARTITION p1_c`,
    'UndeclaredIndex: ALTER INDEX public.nosuch ATTACH PARTITION p1_c: relation "nosuch" does not exist',
  ],
  [
    "ATTACH of a plain index to the index of a key",
    `${flat}ALTER TABLE ONLY p ADD CONSTRAINT uq UNIQUE (a); CREATE UNIQUE INDEX p1_a ON p1 (a); ALTER INDEX uq ATTACH PARTITION p1_a`,
    'IncompatibleChange: ALTER INDEX public.uq ATTACH PARTITION p1_a: cannot attach index "p1_a" as a partition of index "uq"',
  ],
  [
    "DROP INDEX of an attached index",
    `${tree}CREATE INDEX ON p (c); DROP INDEX p1_c_idx`,
    "DependentObject: DROP INDEX public.p1_c_idx: cannot drop index p1_c_idx because index p_c_idx requires it",
  ],
  [
    "DROP INDEX … CASCADE of an attached index",
    `${tree}CREATE INDEX ON p (c); DROP INDEX p2a_c_idx CASCADE`,
    "DependentObject: DROP INDEX public.p2a_c_idx: cannot drop index p2a_c_idx because index p2_c_idx requires it",
  ],
  [
    "SET on a partitioned index",
    `${flat}CREATE INDEX ON p (b); ALTER INDEX p_b_idx SET (fillfactor = 50)`,
    'WrongObjectKind: ALTER INDEX public.p_b_idx SET (fillfactor = 50): ALTER action SET cannot be performed on relation "p_b_idx"',
    false,
  ],
  [
    "RESET on a partitioned index",
    `${flat}CREATE INDEX ON p (b); ALTER INDEX p_b_idx RESET (fillfactor)`,
    'WrongObjectKind: ALTER INDEX public.p_b_idx RESET (fillfactor): ALTER action RESET cannot be performed on relation "p_b_idx"',
    false,
  ],
  [
    "DROP CONSTRAINT of a cloned key",
    `${flat}ALTER TABLE p ADD PRIMARY KEY (a); ALTER TABLE p1 DROP CONSTRAINT p1_pkey`,
    'IncompatibleChange: ALTER TABLE public.p1 DROP CONSTRAINT p1_pkey: cannot drop inherited constraint "p1_pkey" of relation "p1"',
  ],
  [
    "ADD of a key to a partitioned table whose sub-partition key is not held by it",
    `${tree}ALTER TABLE p ADD PRIMARY KEY (a)`,
    "IncompatibleChange: ALTER TABLE public.p ADD PRIMARY KEY: unique constraint on partitioned table must include all partitioning columns",
    false,
  ],
  [
    "PARTITION OF that cannot clone the key of the parent",
    `CREATE TABLE p (a integer, b integer, PRIMARY KEY (a)) PARTITION BY RANGE (a); CREATE TABLE c PARTITION OF p FOR VALUES FROM (0) TO (10) PARTITION BY LIST (b)`,
    "IncompatibleChange: CREATE TABLE public.c: unique constraint on partitioned table must include all partitioning columns",
  ],
];
