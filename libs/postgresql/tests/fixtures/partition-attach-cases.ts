// The forms and refusals of ALTER TABLE … ATTACH PARTITION and DETACH PARTITION (ADR 0056 Decisions 5.2, 5.6 and 5.11,
// PGT-08-4), shared by `partition-attach.test.ts` and `native/partitions.ts`. A form is statements and whether the replayed
// model, written back, gives PostgreSQL's catalog again (`false` for a table that keeps its own column order or the names
// and defaults of its own, which `PARTITION OF` cannot write). A refusal is the statements and `Code: <what replay says before PostgreSQL's message>:
// <PostgreSQL 18's message>`; a fourth `false` says that replay's message is not PostgreSQL's.
const list = "CREATE TABLE p (a integer, b text) PARTITION BY LIST (a); ";
const range = "CREATE TABLE p (a integer, b text) PARTITION BY RANGE (a); ";
const plain = "CREATE TABLE c (a integer, b text); ";

export const forms: readonly (readonly [name: string, sql: string, writable?: boolean])[] = [
  [
    "attach: a list bound",
    `${list}${plain}ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1, 2, 1)`,
  ],
  [
    "attach: a range bound with MINVALUE and MAXVALUE",
    "CREATE TABLE p (a integer, b integer) PARTITION BY RANGE (a, b); CREATE TABLE c (a integer, b integer); CREATE TABLE d (a integer, b integer); ALTER TABLE p ATTACH PARTITION c FOR VALUES FROM (MINVALUE, MINVALUE) TO (1, MAXVALUE); ALTER TABLE p ATTACH PARTITION d FOR VALUES FROM (1, MAXVALUE) TO (MAXVALUE, MAXVALUE)",
  ],
  [
    "attach: a hash bound",
    "CREATE TABLE p (a integer) PARTITION BY HASH (a); CREATE TABLE c (a integer); ALTER TABLE p ATTACH PARTITION c FOR VALUES WITH (MODULUS 4, REMAINDER 1)",
  ],
  ["attach: DEFAULT", `${list}${plain}ALTER TABLE p ATTACH PARTITION c DEFAULT`],
  [
    "attach: IF EXISTS on a parent that exists, and on one that does not",
    `${list}${plain}ALTER TABLE IF EXISTS p ATTACH PARTITION c FOR VALUES IN (1); ALTER TABLE IF EXISTS nope ATTACH PARTITION c FOR VALUES IN (2); ALTER TABLE IF EXISTS nope DETACH PARTITION c`,
  ],
  [
    "attach: ONLY and a star on the parent",
    `${list}${plain}CREATE TABLE d (a integer, b text); ALTER TABLE ONLY p ATTACH PARTITION c FOR VALUES IN (1); ALTER TABLE p* ATTACH PARTITION d FOR VALUES IN (2); ALTER TABLE ONLY p DETACH PARTITION c; ALTER TABLE p* DETACH PARTITION d`,
  ],
  [
    "attach: the table keeps its own column order",
    `${list}CREATE TABLE c (b text, a integer); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    false,
  ],
  [
    "attach: the NOT NULL and the CHECK of the parent are given and are not local",
    "CREATE TABLE p (a integer NOT NULL, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c (a integer NOT NULL, b text, CONSTRAINT pc CHECK (a > 0)); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)",
    false,
  ],
  [
    "attach: what the table declares beyond the parent stays its own",
    `${list}CREATE TABLE c (a integer, b text NOT NULL DEFAULT 'x', CONSTRAINT own CHECK (b <> '')); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
  ],
  [
    "attach: a partitioned table that has partitions",
    `${list}CREATE TABLE q (a integer, b text) PARTITION BY RANGE (b); CREATE TABLE r PARTITION OF q FOR VALUES FROM ('a') TO ('m'); ALTER TABLE p ATTACH PARTITION q FOR VALUES IN (1)`,
  ],
  [
    "attach: a generated column of the parent and of the table",
    "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a + 1) STORED) PARTITION BY LIST (a); CREATE TABLE c (a integer, g integer GENERATED ALWAYS AS (a + 2) STORED); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)",
  ],
  [
    "attach: a collation and a default of the parent",
    'CREATE TABLE p (a integer, b text COLLATE "C" DEFAULT \'x\') PARTITION BY LIST (a); CREATE TABLE c (a integer, b text COLLATE "C"); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)',
    false,
  ],
  [
    "attach: after a detach, with another bound",
    `${list}${plain}ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1); ALTER TABLE p DETACH PARTITION c; ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (7)`,
  ],
  [
    "attach: a parent that has a default partition",
    `${list}${plain}CREATE TABLE d PARTITION OF p DEFAULT; ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
  ],
  [
    "detach: a partition of PARTITION OF",
    `${list}CREATE TABLE c PARTITION OF p (b NOT NULL) FOR VALUES IN (1); ALTER TABLE p DETACH PARTITION c`,
  ],
  [
    "detach: the constraints the parent gave become the table's own",
    "CREATE TABLE p (a integer NOT NULL, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (CONSTRAINT own CHECK (b <> '')) FOR VALUES IN (1); ALTER TABLE p DETACH PARTITION c",
  ],
  [
    "detach: a default partition, and the others of a parent that has one",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE d PARTITION OF p DEFAULT; ALTER TABLE p DETACH PARTITION c; ALTER TABLE p DETACH PARTITION d`,
  ],
  [
    "detach: a partition that is partitioned keeps its partitions",
    `${list}CREATE TABLE q PARTITION OF p FOR VALUES IN (1) PARTITION BY RANGE (b); CREATE TABLE r PARTITION OF q FOR VALUES FROM ('a') TO ('m'); ALTER TABLE p DETACH PARTITION q`,
  ],
  [
    "concurrently: a list partition leaves its partition constraint",
    `${list}CREATE TABLE c1 PARTITION OF p FOR VALUES IN (1, 2); CREATE TABLE c2 PARTITION OF p FOR VALUES IN (3); CREATE TABLE c3 PARTITION OF p FOR VALUES IN (4, NULL); ALTER TABLE p DETACH PARTITION c1 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c2 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c3 CONCURRENTLY`,
  ],
  [
    "concurrently: a partition of NULL alone, a text list that needs quotes",
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (NULL); CREATE TABLE q (t text) PARTITION BY LIST (t); CREATE TABLE d PARTITION OF q FOR VALUES IN ('a b', '', 'NULL', 'x,y', 'q\\z'); CREATE TABLE e PARTITION OF q FOR VALUES IN ('it''s'); ALTER TABLE p DETACH PARTITION c CONCURRENTLY; ALTER TABLE q DETACH PARTITION d CONCURRENTLY; ALTER TABLE q DETACH PARTITION e CONCURRENTLY",
  ],
  [
    "concurrently: a boolean list, smallint and bigint keys",
    "CREATE TABLE p (a boolean) PARTITION BY LIST (a); CREATE TABLE c1 PARTITION OF p FOR VALUES IN (false); CREATE TABLE c2 PARTITION OF p FOR VALUES IN (true, NULL); CREATE TABLE q (b smallint) PARTITION BY LIST (b); CREATE TABLE d1 PARTITION OF q FOR VALUES IN (1, 2); CREATE TABLE d2 PARTITION OF q FOR VALUES IN (3); CREATE TABLE q2 (c bigint) PARTITION BY RANGE (c); CREATE TABLE e1 PARTITION OF q2 FOR VALUES FROM (MINVALUE) TO (-5); ALTER TABLE p DETACH PARTITION c1 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c2 CONCURRENTLY; ALTER TABLE q DETACH PARTITION d1 CONCURRENTLY; ALTER TABLE q DETACH PARTITION d2 CONCURRENTLY; ALTER TABLE q2 DETACH PARTITION e1 CONCURRENTLY",
  ],
  [
    "concurrently: a range on one column, with MINVALUE and MAXVALUE",
    `${range}CREATE TABLE c1 PARTITION OF p FOR VALUES FROM (1) TO (3); CREATE TABLE c2 PARTITION OF p FOR VALUES FROM (MINVALUE) TO (1); CREATE TABLE c3 PARTITION OF p FOR VALUES FROM (3) TO (MAXVALUE); ALTER TABLE p DETACH PARTITION c1 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c2 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c3 CONCURRENTLY`,
  ],
  [
    "concurrently: a range on two columns, each shape of its bounds",
    "CREATE TABLE p (a integer, b integer, c integer) PARTITION BY RANGE (a, b); CREATE TABLE c1 PARTITION OF p FOR VALUES FROM (1, MINVALUE) TO (1, 5); CREATE TABLE c2 PARTITION OF p FOR VALUES FROM (1, 5) TO (1, MAXVALUE); CREATE TABLE c3 PARTITION OF p FOR VALUES FROM (2, 1) TO (4, MINVALUE); CREATE TABLE c4 PARTITION OF p FOR VALUES FROM (4, MINVALUE) TO (6, MAXVALUE); CREATE TABLE c5 PARTITION OF p FOR VALUES FROM (7, MAXVALUE) TO (9, 3); CREATE TABLE c6 PARTITION OF p FOR VALUES FROM (10, 1) TO (12, 4); CREATE TABLE c7 PARTITION OF p FOR VALUES FROM (13, MINVALUE) TO (MAXVALUE, MAXVALUE); ALTER TABLE p DETACH PARTITION c1 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c2 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c3 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c4 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c5 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c6 CONCURRENTLY; ALTER TABLE p DETACH PARTITION c7 CONCURRENTLY",
  ],
  [
    "concurrently: the constraint of the ancestors comes first, and a hash partition has none",
    `${list}CREATE TABLE q PARTITION OF p FOR VALUES IN (1, 2) PARTITION BY RANGE (b); CREATE TABLE r PARTITION OF q FOR VALUES FROM ('a') TO ('m'); CREATE TABLE r2 PARTITION OF q FOR VALUES FROM ('m') TO ('z'); CREATE TABLE h (a integer) PARTITION BY HASH (a); CREATE TABLE h1 PARTITION OF h FOR VALUES WITH (MODULUS 4, REMAINDER 1); ALTER TABLE q DETACH PARTITION r CONCURRENTLY; ALTER TABLE h DETACH PARTITION h1 CONCURRENTLY`,
  ],
  [
    "concurrently: an expression key and a key that is not a column of a known type",
    'CREATE TABLE p ("B x" text) PARTITION BY LIST ((lower("B x"))); CREATE TABLE c PARTITION OF p FOR VALUES IN (\'x\'); ALTER TABLE p DETACH PARTITION c CONCURRENTLY',
  ],
  [
    "concurrently: a name that is taken gets a number",
    `${list}CREATE TABLE c PARTITION OF p (CONSTRAINT c_a_check CHECK (b <> '')) FOR VALUES IN (1); ALTER TABLE p DETACH PARTITION c CONCURRENTLY`,
  ],
  [
    "concurrently: a partition attached before",
    `${range}${plain}ALTER TABLE p ATTACH PARTITION c FOR VALUES FROM (1) TO (3); ALTER TABLE p DETACH PARTITION c CONCURRENTLY; ALTER TABLE p ATTACH PARTITION c FOR VALUES FROM (1) TO (3); ALTER TABLE p DETACH PARTITION c CONCURRENTLY`,
    false,
  ],
];

/** Refusals, which each need their own database: statements, the replay line and PostgreSQL's message. */
export const refusals: readonly (
  | readonly [name: string, sql: string, expected: string]
  | readonly [name: string, sql: string, expected: string, sameMessage: boolean]
)[] = [
  [
    "an ATTACH to a table that is not partitioned",
    `${plain}CREATE TABLE d (a integer, b text); ALTER TABLE d ATTACH PARTITION c FOR VALUES IN (1)`,
    'WrongObjectKind: ALTER TABLE public.d ATTACH PARTITION c: ALTER action ATTACH PARTITION cannot be performed on relation "d"',
  ],
  [
    "a DETACH from a table that is not partitioned",
    `${plain}ALTER TABLE c DETACH PARTITION c`,
    'WrongObjectKind: ALTER TABLE public.c DETACH PARTITION c: ALTER action DETACH PARTITION cannot be performed on relation "c"',
  ],
  [
    "an ATTACH of a table that does not exist",
    `${list}ALTER TABLE p ATTACH PARTITION nope FOR VALUES IN (1)`,
    'UndeclaredTable: ALTER TABLE public.p ATTACH PARTITION nope: relation "nope" does not exist',
    false,
  ],
  [
    "an ATTACH of a table that does not exist, IF EXISTS on the parent",
    `${list}ALTER TABLE IF EXISTS p ATTACH PARTITION nope FOR VALUES IN (1)`,
    'UndeclaredTable: ALTER TABLE public.p ATTACH PARTITION nope: relation "nope" does not exist',
    false,
  ],
  [
    "a DETACH of a table that does not exist",
    `${list}ALTER TABLE p DETACH PARTITION nope`,
    'UndeclaredTable: ALTER TABLE public.p DETACH PARTITION nope: relation "nope" does not exist',
    false,
  ],
  [
    "an ATTACH of a view",
    `${list}CREATE VIEW v AS SELECT 1 AS a, 'x' AS b; ALTER TABLE p ATTACH PARTITION v FOR VALUES IN (4)`,
    'WrongObjectKind: ALTER TABLE public.p ATTACH PARTITION v: ALTER action ATTACH PARTITION cannot be performed on relation "v"',
    false,
  ],
  [
    "an ATTACH of a table that is a partition already",
    `${list}${plain}ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (2)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: "c" is already a partition',
  ],
  [
    "an ATTACH of an inheritance child",
    `${list}CREATE TABLE c0 (a integer, b text); CREATE TABLE c () INHERITS (c0); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    "IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: cannot attach inheritance child as partition",
  ],
  [
    "an ATTACH of an inheritance parent",
    `${list}CREATE TABLE c0 (a integer, b text); CREATE TABLE c () INHERITS (c0); ALTER TABLE p ATTACH PARTITION c0 FOR VALUES IN (1)`,
    "IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c0: cannot attach inheritance parent as partition",
  ],
  [
    "an ATTACH of a temporary table to a permanent parent",
    `${list}CREATE TEMP TABLE t (a integer, b text); ALTER TABLE p ATTACH PARTITION t FOR VALUES IN (1)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION t: cannot attach a temporary relation as partition of permanent relation "p"',
  ],
  [
    "an ATTACH of a parent to its own partition",
    `${list}CREATE TABLE q (a integer, b text) PARTITION BY LIST (a); ALTER TABLE p ATTACH PARTITION q FOR VALUES IN (1); ALTER TABLE q ATTACH PARTITION p FOR VALUES IN (7)`,
    "IncompatibleChange: ALTER TABLE public.q ATTACH PARTITION p: circular inheritance not allowed",
  ],
  [
    "an ATTACH of a partitioned table to itself",
    `${list}ALTER TABLE p ATTACH PARTITION p DEFAULT`,
    "IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION p: circular inheritance not allowed",
  ],
  [
    "an ATTACH of a table with an identity column",
    `${list}CREATE TABLE c (a integer, b text, z integer GENERATED BY DEFAULT AS IDENTITY); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: table "c" being attached contains an identity column "z"',
  ],
  [
    "an ATTACH of a table with a column the parent lacks",
    `${list}CREATE TABLE c (a integer, b text, z integer); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: table "c" contains column "z" not found in parent "p"',
  ],
  [
    "an ATTACH of a table that lacks a column",
    `${list}CREATE TABLE c (a integer); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: child table is missing column "b"',
  ],
  [
    "an ATTACH of a table with another type",
    `${list}CREATE TABLE c (a bigint, b text); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: child table "c" has different type for column "a"',
  ],
  [
    "an ATTACH of a table with another collation",
    `${list}CREATE TABLE c (a integer, b text COLLATE "C"); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: child table "c" has different collation for column "b"',
  ],
  [
    "an ATTACH of a table whose column is generated and the parent's is not",
    `${list}CREATE TABLE c (a integer, b text GENERATED ALWAYS AS (a::text) STORED); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: column "b" in child table must not be a generated column',
  ],
  [
    "an ATTACH of a table that lacks the NOT NULL of the parent",
    "CREATE TABLE p (a integer NOT NULL, b text) PARTITION BY LIST (a); CREATE TABLE c (a integer, b text); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)",
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: column "a" in child table "c" must be marked NOT NULL',
  ],
  [
    "an ATTACH of a table that lacks a CHECK of the parent",
    "CREATE TABLE p (a integer, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c (a integer, b text); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)",
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: child table is missing constraint "pc"',
  ],
  [
    "an ATTACH of a table whose CHECK of the parent's name differs",
    "CREATE TABLE p (a integer, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c (a integer, b text, CONSTRAINT pc CHECK (a > 5)); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)",
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: child table "c" has different definition for check constraint "pc"',
  ],
  [
    "an ATTACH of a table whose CHECK of the parent's name is NO INHERIT",
    "CREATE TABLE p (a integer, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c (a integer, b text, CONSTRAINT pc CHECK (a > 0) NO INHERIT); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)",
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: constraint "pc" conflicts with non-inherited constraint on child table "c"',
  ],
  [
    "an ATTACH with a bound of another strategy",
    `${list}${plain}ALTER TABLE p ATTACH PARTITION c FOR VALUES FROM (1) TO (2)`,
    "IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: invalid bound specification for a list partition",
  ],
  [
    "an ATTACH with a bound that overlaps",
    `${list}${plain}CREATE TABLE d (a integer, b text); ALTER TABLE p ATTACH PARTITION d FOR VALUES IN (1, 2); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (2)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: partition "c" would overlap partition "d"',
  ],
  [
    "an ATTACH of a second DEFAULT",
    `${list}${plain}CREATE TABLE d (a integer, b text); ALTER TABLE p ATTACH PARTITION d DEFAULT; ALTER TABLE p ATTACH PARTITION c DEFAULT`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: partition "c" conflicts with existing default partition "d"',
  ],
  [
    "an ATTACH with a DEFAULT to a hash parent",
    `CREATE TABLE p (a integer) PARTITION BY HASH (a); CREATE TABLE c (a integer); ALTER TABLE p ATTACH PARTITION c DEFAULT`,
    "IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION c: a hash-partitioned table may not have a default partition",
  ],
  [
    "an ATTACH with a bound that is wrong, before the columns are compared",
    `${list}${plain}CREATE TABLE d (a text); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1); ALTER TABLE p ATTACH PARTITION d FOR VALUES IN (1)`,
    'IncompatibleChange: ALTER TABLE public.p ATTACH PARTITION d: partition "d" would overlap partition "c"',
  ],
  [
    "a DETACH of a table that is not a partition",
    `${list}${plain}ALTER TABLE p DETACH PARTITION c`,
    'IncompatibleChange: ALTER TABLE public.p DETACH PARTITION c: relation "c" is not a partition of relation "p"',
  ],
  [
    "a DETACH of a partition of another parent",
    `${list}${plain}CREATE TABLE q (a integer, b text) PARTITION BY LIST (a); ALTER TABLE q ATTACH PARTITION c FOR VALUES IN (1); ALTER TABLE p DETACH PARTITION c`,
    'IncompatibleChange: ALTER TABLE public.p DETACH PARTITION c: relation "c" is not a partition of relation "p"',
  ],
  [
    "a DETACH CONCURRENTLY with a default partition",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE d PARTITION OF p DEFAULT; ALTER TABLE p DETACH PARTITION c CONCURRENTLY`,
    "IncompatibleChange: ALTER TABLE public.p DETACH PARTITION c CONCURRENTLY: cannot detach partitions concurrently when a default partition exists",
  ],
  [
    "a DETACH CONCURRENTLY of a table that does not exist, with a default partition",
    `${list}CREATE TABLE d PARTITION OF p DEFAULT; ALTER TABLE p DETACH PARTITION nope CONCURRENTLY`,
    "IncompatibleChange: ALTER TABLE public.p DETACH PARTITION nope CONCURRENTLY: cannot detach partitions concurrently when a default partition exists",
  ],
];
