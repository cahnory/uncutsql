// The forms and refusals of ALTER TABLE on a partitioned table and on a partition (ADR 0056 Decisions 4.2, 5.9 and 7.3,
// PGT-08-5), shared by `partition-alter.test.ts` and `native/partitions.ts`. The tree is `p` (list on `a`), its partition
// `c` (itself partitioned by `b`) with the sub-partition `d`, and its partition `e`. A refusal is the statements and
// `Code: <what replay says before PostgreSQL's message>: <PostgreSQL 18's message>`.
export const tree =
  "CREATE TABLE p (a integer, b text, n integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY LIST (b); CREATE TABLE d PARTITION OF c FOR VALUES IN ('x'); CREATE TABLE e PARTITION OF p FOR VALUES IN (2); ";

/** Each form: the statements run after the tree. */
export const forms: readonly (readonly [name: string, sql: string, writable?: boolean])[] = [
  ["ADD COLUMN reaches every partition", "ALTER TABLE p ADD COLUMN z integer"],
  [
    "ADD COLUMN IF NOT EXISTS of a column the tree has",
    "ALTER TABLE ONLY p ADD COLUMN IF NOT EXISTS n integer",
  ],
  [
    "ADD COLUMN with NOT NULL, a default and a CHECK",
    "ALTER TABLE p ADD COLUMN z integer NOT NULL DEFAULT 1 CONSTRAINT zc CHECK (z > 0)",
  ],
  ["DROP COLUMN reaches every partition", "ALTER TABLE p DROP COLUMN n"],
  ["ADD CHECK reaches every partition", "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0)"],
  [
    "ADD CHECK NOT VALID, then VALIDATE CONSTRAINT",
    "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0) NOT VALID; ALTER TABLE p VALIDATE CONSTRAINT nc",
  ],
  [
    "DROP CONSTRAINT reaches every partition",
    "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0); ALTER TABLE p DROP CONSTRAINT nc",
  ],
  ["SET NOT NULL reaches every partition", "ALTER TABLE p ALTER COLUMN n SET NOT NULL"],
  [
    "DROP NOT NULL reaches every partition",
    "ALTER TABLE p ALTER COLUMN n SET NOT NULL; ALTER TABLE p ALTER COLUMN n DROP NOT NULL",
  ],
  ["ADD NOT NULL reaches every partition", "ALTER TABLE p ADD CONSTRAINT nn NOT NULL n"],
  ["ADD PRIMARY KEY makes the key columns NOT NULL below", "ALTER TABLE p ADD PRIMARY KEY (a, b)"],
  ["ADD UNIQUE is the table's own", "ALTER TABLE p ADD UNIQUE (a, b)"],
  ["ALTER COLUMN TYPE reaches every partition", "ALTER TABLE p ALTER COLUMN n TYPE bigint"],
  ["SET DEFAULT reaches every partition", "ALTER TABLE p ALTER COLUMN n SET DEFAULT 5"],
  [
    "DROP DEFAULT reaches every partition",
    "ALTER TABLE p ALTER COLUMN n SET DEFAULT 5; ALTER TABLE p ALTER COLUMN n DROP DEFAULT",
  ],
  [
    "ONLY SET DEFAULT is the named table's",
    "ALTER TABLE ONLY p ALTER COLUMN n SET DEFAULT 5",
    false,
  ],
  ["SET DEFAULT on a partition is its own", "ALTER TABLE e ALTER COLUMN n SET DEFAULT 7"],
  [
    "SET DEFAULT on a sub-partitioned partition reaches its partitions",
    "ALTER TABLE c ALTER COLUMN n SET DEFAULT 7",
  ],
  ["SET STORAGE reaches every partition", "ALTER TABLE p ALTER COLUMN b SET STORAGE EXTERNAL"],
  ["SET STATISTICS reaches every partition", "ALTER TABLE p ALTER COLUMN b SET STATISTICS 50"],
  ["RENAME COLUMN reaches every partition", "ALTER TABLE p RENAME COLUMN n TO m"],
  [
    "RENAME CONSTRAINT reaches every partition",
    "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0); ALTER TABLE p RENAME CONSTRAINT nc TO mc",
  ],
  [
    "DROP NOT NULL of a partition's own NOT NULL",
    "ALTER TABLE e ALTER COLUMN n SET NOT NULL; ALTER TABLE e ALTER COLUMN n DROP NOT NULL",
  ],
  ["ADD CHECK on a partition is its own", "ALTER TABLE e ADD CONSTRAINT own CHECK (n > 0)"],
  [
    "ADD CHECK NO INHERIT on a partition",
    "ALTER TABLE e ADD CONSTRAINT own CHECK (n > 0) NO INHERIT",
  ],
  ["SET NOT NULL on a partition is its own", "ALTER TABLE e ALTER COLUMN n SET NOT NULL"],
  ["ONLY on a partition", "ALTER TABLE ONLY e ALTER COLUMN n SET DEFAULT 3"],
  [
    "a partition's table properties",
    "ALTER TABLE e SET (fillfactor = 70); ALTER TABLE e REPLICA IDENTITY FULL; ALTER TABLE e ENABLE ROW LEVEL SECURITY",
  ],
  [
    "a partitioned table's own properties",
    "ALTER TABLE p REPLICA IDENTITY FULL; ALTER TABLE p ENABLE ROW LEVEL SECURITY",
  ],
  [
    "a partition's access method and logging",
    "ALTER TABLE e SET ACCESS METHOD heap; ALTER TABLE e SET UNLOGGED",
  ],
];

/** Refusals, which each need their own database: statements after the tree, the replay line and PostgreSQL's message. */
export const refusals: readonly (
  | readonly [name: string, sql: string, expected: string]
  | readonly [name: string, sql: string, expected: string, sameMessage: boolean]
)[] = [
  [
    "ADD COLUMN on a partition",
    "ALTER TABLE e ADD COLUMN z integer",
    "IncompatibleChange: ALTER TABLE public.e ADD COLUMN z: cannot add column to a partition",
  ],
  [
    "ADD COLUMN on a sub-partitioned partition",
    "ALTER TABLE c ADD COLUMN z integer",
    "IncompatibleChange: ALTER TABLE public.c ADD COLUMN z: cannot add column to a partition",
  ],
  [
    "ADD COLUMN IF NOT EXISTS of an existing column on a partition",
    "ALTER TABLE e ADD COLUMN IF NOT EXISTS n integer",
    "IncompatibleChange: ALTER TABLE public.e ADD COLUMN n: cannot add column to a partition",
  ],
  [
    "ALTER CONSTRAINT NO INHERIT of a NOT NULL on a partitioned table",
    "ALTER TABLE p ALTER COLUMN n SET NOT NULL; ALTER TABLE p ALTER CONSTRAINT p_n_not_null NO INHERIT",
    'IncompatibleChange: ALTER TABLE public.p ALTER CONSTRAINT p_n_not_null NO INHERIT: not-null constraint "p_n_not_null" on partitioned table "p" cannot be NO INHERIT',
  ],
  [
    "ONLY ADD COLUMN on a partitioned table",
    "ALTER TABLE ONLY p ADD COLUMN z integer",
    "IncompatibleChange: ALTER TABLE public.p ADD COLUMN z: column must be added to child tables too",
  ],
  [
    "ADD CHECK NO INHERIT on a partitioned table",
    "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0) NO INHERIT",
    'IncompatibleChange: ALTER TABLE public.p ADD CONSTRAINT nc: cannot add NO INHERIT constraint to partitioned table "p"',
  ],
  [
    "ADD NOT NULL NO INHERIT on a partitioned table",
    "ALTER TABLE p ADD CONSTRAINT nn NOT NULL n NO INHERIT",
    "IncompatibleChange: ALTER TABLE public.p ADD CONSTRAINT nn: not-null constraints on partitioned tables cannot be NO INHERIT",
  ],
  [
    "ONLY ADD CHECK on a partitioned table",
    "ALTER TABLE ONLY p ADD CONSTRAINT nc CHECK (n > 0)",
    "IncompatibleChange: ALTER TABLE public.p ADD CONSTRAINT nc: constraint must be added to child tables too",
  ],
  [
    "ONLY ADD NOT NULL on a partitioned table",
    "ALTER TABLE ONLY p ADD CONSTRAINT nn NOT NULL n",
    "IncompatibleChange: ALTER TABLE public.p ADD CONSTRAINT nn: constraint must be added to child tables too",
  ],
  [
    "ONLY SET NOT NULL on a partitioned table",
    "ALTER TABLE ONLY p ALTER COLUMN n SET NOT NULL",
    "IncompatibleChange: ALTER TABLE public.p ALTER COLUMN n SET NOT NULL: constraint must be added to child tables too",
  ],
  [
    "DROP NOT NULL on a partition of a NOT NULL parent",
    "ALTER TABLE p ALTER COLUMN n SET NOT NULL; ALTER TABLE e ALTER COLUMN n DROP NOT NULL",
    'IncompatibleChange: ALTER TABLE public.e ALTER COLUMN n DROP NOT NULL: column "n" is marked NOT NULL in parent table',
  ],
  [
    "DROP COLUMN of an inherited column of a partition",
    "ALTER TABLE e DROP COLUMN n",
    'IncompatibleChange: ALTER TABLE public.e DROP COLUMN n: cannot drop inherited column "n"',
  ],
  [
    "RENAME COLUMN of an inherited column of a partition",
    "ALTER TABLE e RENAME COLUMN n TO m",
    'IncompatibleChange: ALTER TABLE public.e RENAME COLUMN n TO m: cannot rename inherited column "n"',
  ],
  [
    "ALTER COLUMN TYPE of an inherited column of a partition",
    "ALTER TABLE e ALTER COLUMN n TYPE bigint",
    'IncompatibleChange: ALTER TABLE public.e ALTER COLUMN n TYPE: cannot alter inherited column "n"',
  ],
  [
    "ONLY RENAME COLUMN on a partitioned table",
    "ALTER TABLE ONLY p RENAME COLUMN n TO m",
    'IncompatibleChange: ALTER TABLE public.p RENAME COLUMN n TO m: inherited column "n" must be renamed in child tables too',
  ],
  [
    "ONLY ALTER COLUMN TYPE on a partitioned table",
    "ALTER TABLE ONLY p ALTER COLUMN n TYPE bigint",
    'IncompatibleChange: ALTER TABLE public.p ALTER COLUMN n TYPE: type of inherited column "n" must be changed in child tables too',
  ],
  [
    "ONLY DROP COLUMN on a partitioned table",
    "ALTER TABLE ONLY p DROP COLUMN n",
    "IncompatibleChange: ALTER TABLE public.p DROP COLUMN n: cannot drop column from only the partitioned table when partitions exist",
  ],
  [
    "DROP CONSTRAINT of a CHECK the parent gives, on a partition",
    "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0); ALTER TABLE e DROP CONSTRAINT nc",
    'IncompatibleChange: ALTER TABLE public.e DROP CONSTRAINT nc: cannot drop inherited constraint "nc" of relation "e"',
  ],
  [
    "RENAME CONSTRAINT of a CHECK the parent gives, on a partition",
    "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0); ALTER TABLE e RENAME CONSTRAINT nc TO mc",
    'IncompatibleChange: ALTER TABLE public.e RENAME CONSTRAINT nc TO mc: cannot rename inherited constraint "nc"',
  ],
  [
    "ONLY RENAME CONSTRAINT on a partitioned table",
    "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0); ALTER TABLE ONLY p RENAME CONSTRAINT nc TO mc",
    'IncompatibleChange: ALTER TABLE public.p RENAME CONSTRAINT nc TO mc: inherited constraint "nc" must be renamed in child tables too',
  ],
  [
    "ONLY VALIDATE CONSTRAINT on a partitioned table",
    "ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0) NOT VALID; ALTER TABLE ONLY p VALIDATE CONSTRAINT nc",
    "IncompatibleChange: ALTER TABLE public.p VALIDATE CONSTRAINT nc: constraint must be validated on child tables too",
  ],
  [
    "INHERIT on a partition",
    "CREATE TABLE q (a integer, b text, n integer); ALTER TABLE e INHERIT q",
    "IncompatibleChange: ALTER TABLE public.e INHERIT q: cannot change inheritance of a partition",
  ],
  [
    "NO INHERIT on a partition",
    "CREATE TABLE q (a integer, b text, n integer); ALTER TABLE e NO INHERIT p",
    "IncompatibleChange: ALTER TABLE public.e NO INHERIT p: cannot change inheritance of a partition",
  ],
  [
    "INHERIT of a partitioned table as parent",
    "CREATE TABLE q (a integer, b text, n integer); ALTER TABLE q INHERIT p",
    'IncompatibleChange: ALTER TABLE public.q INHERIT p: cannot inherit from partitioned table "p"',
  ],
  [
    "INHERIT on a partitioned table",
    "CREATE TABLE q (a integer, b text, n integer); ALTER TABLE p INHERIT q",
    "IncompatibleChange: ALTER TABLE public.p INHERIT q: cannot change inheritance of partitioned table",
  ],
  [
    "SET UNLOGGED on a partitioned table",
    "ALTER TABLE p SET UNLOGGED",
    'WrongObjectKind: ALTER TABLE public.p SET UNLOGGED: ALTER action SET UNLOGGED cannot be performed on relation "p"',
  ],
];
