// The forms and refusals of CREATE TABLE … PARTITION OF (ADR 0056 Decisions 5.2, 5.3, 5.7 and 5.10, PGT-08-3), shared by
// `partitions.test.ts` and `native/partitions.ts`. A refusal is the statements and `Code: <what replay says before
// PostgreSQL's message>: <PostgreSQL 18's message>`; a fourth `false` says that replay's message is not PostgreSQL's.
const list = "CREATE TABLE p (a integer, b text) PARTITION BY LIST (a); ";
const range = "CREATE TABLE p (a integer) PARTITION BY RANGE (a); ";
const range2 = "CREATE TABLE p (a integer, b integer) PARTITION BY RANGE (a, b); ";
const hash = "CREATE TABLE p (a integer) PARTITION BY HASH (a); ";
const typed = (type: string, strategy = "LIST") =>
  `CREATE TABLE p (a ${type}) PARTITION BY ${strategy} (a); `;

/** Forms PostgreSQL accepts, as statements. */
export const forms: readonly (readonly [name: string, sql: string])[] = [
  [
    "a list partition keeps the columns, the NOT NULL, the default and the CHECK of its parent",
    "CREATE TABLE p (a integer NOT NULL DEFAULT 1, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1, 2, 1)",
  ],
  [
    "column options and a table constraint are the partition's own",
    `${list}CREATE TABLE c PARTITION OF p (a WITH OPTIONS NOT NULL DEFAULT 5 CHECK (a > 1), b DEFAULT 'x', CONSTRAINT cc CHECK (b <> '')) FOR VALUES IN (1)`,
  ],
  [
    "a NOT NULL on a column the parent has NOT NULL",
    "CREATE TABLE p (a integer NOT NULL, b text) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (a NOT NULL) FOR VALUES IN (1)",
  ],
  [
    "a table NOT NULL on a column the parent lacks it on",
    `${list}CREATE TABLE c PARTITION OF p (NOT NULL b) FOR VALUES IN (1)`,
  ],
  [
    "a CHECK of the parent's name and expression merges without being local",
    "CREATE TABLE p (a integer, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (CONSTRAINT pc CHECK (a > 0)) FOR VALUES IN (1)",
  ],
  [
    "a NO INHERIT NOT NULL and a NO INHERIT CHECK of the partition",
    `${list}CREATE TABLE c PARTITION OF p (b NOT NULL NO INHERIT, CONSTRAINT k CHECK (a > 0) NO INHERIT) FOR VALUES IN (1)`,
  ],
  [
    "a primary key column gives its NOT NULL",
    "CREATE TABLE p (a integer PRIMARY KEY, b text) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1)",
  ],
  [
    "a generated column of the parent, and a generation of the partition's own",
    "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a + 1) STORED, h integer GENERATED ALWAYS AS (a + 1) STORED) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (h GENERATED ALWAYS AS (a + 2) STORED) FOR VALUES IN (1)",
  ],
  [
    "a collation and a storage of the parent",
    "CREATE TABLE p (a integer, b text STORAGE EXTERNAL COLLATE \"C\") PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (b DEFAULT 'x') FOR VALUES IN (1)",
  ],
  [
    "a serial column of the parent",
    "CREATE TABLE p (id serial, t text) PARTITION BY RANGE (id); CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO (100)",
  ],
  [
    "a range with two columns, MINVALUE and MAXVALUE",
    `${range2}CREATE TABLE c PARTITION OF p FOR VALUES FROM (MINVALUE, MINVALUE) TO (1, MAXVALUE); CREATE TABLE d PARTITION OF p FOR VALUES FROM (1, MAXVALUE) TO (MAXVALUE, MAXVALUE)`,
  ],
  [
    "a range that is one MINVALUE to one MAXVALUE",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (MINVALUE) TO (MAXVALUE)`,
  ],
  [
    "a hash partition and a default list partition",
    `${hash}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 4, REMAINDER 0); CREATE TABLE d PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 1)`,
  ],
  [
    "a default partition before and after the others",
    `${list}CREATE TABLE c PARTITION OF p DEFAULT; CREATE TABLE d PARTITION OF p FOR VALUES IN (1, NULL)`,
  ],
  [
    "a range default partition",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO (5); CREATE TABLE d PARTITION OF p DEFAULT`,
  ],
  [
    "sub-partitions, a partition of a partition",
    "CREATE TABLE p (a integer NOT NULL, b text) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY RANGE (b); CREATE TABLE d PARTITION OF c FOR VALUES FROM ('a') TO ('m'); CREATE TABLE e PARTITION OF c DEFAULT",
  ],
  [
    "an unlogged partition and the storage clauses",
    `${list}CREATE UNLOGGED TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE d PARTITION OF p FOR VALUES IN (2) USING heap WITH (fillfactor = 70) TABLESPACE pg_default; CREATE TABLE e PARTITION OF p FOR VALUES IN (3) WITHOUT OIDS`,
  ],
  [
    "a parent and a partition in other schemas",
    "CREATE SCHEMA s; CREATE TABLE s.p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF s.p FOR VALUES IN (1); CREATE TABLE s.d PARTITION OF s.p FOR VALUES IN (2)",
  ],
  [
    "IF NOT EXISTS over an existing partition",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE IF NOT EXISTS c PARTITION OF p FOR VALUES IN (1)`,
  ],
  [
    "integer literals, a negative one, rounded and quoted ones",
    `${typed("integer")}CREATE TABLE c PARTITION OF p FOR VALUES IN (-5, +6, 2.5, '7', ' 8 ', 1e2, (9), 3, NULL, 3)`,
  ],
  [
    "a range of negative integers",
    `${typed("smallint", "RANGE")}CREATE TABLE c PARTITION OF p FOR VALUES FROM (-5) TO (+6)`,
  ],
  [
    "a bigint key",
    `${typed("bigint")}CREATE TABLE c PARTITION OF p FOR VALUES IN (9223372036854775807, -9223372036854775808)`,
  ],
  [
    "text values, whatever the literal",
    `${typed("text")}CREATE TABLE c PARTITION OF p FOR VALUES IN ('x', 'it''s', 5, 1.50, true, '')`,
  ],
  [
    "varchar values up to its length",
    `${typed("varchar(3)")}CREATE TABLE c PARTITION OF p FOR VALUES IN ('abc', 5)`,
  ],
  [
    "boolean values",
    `${typed("boolean")}CREATE TABLE c PARTITION OF p FOR VALUES IN (true); CREATE TABLE d PARTITION OF p FOR VALUES IN ('f')`,
  ],
  [
    "a date key, whose bounds are stored as written",
    `${typed("date", "RANGE")}CREATE TABLE c PARTITION OF p FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')`,
  ],
  [
    "a key that is an expression",
    "CREATE TABLE p (a integer) PARTITION BY LIST ((a + 1)); CREATE TABLE c PARTITION OF p FOR VALUES IN (3)",
  ],
  [
    "a partition that is dropped, and the others stay",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE d PARTITION OF p FOR VALUES IN (2); DROP TABLE c; CREATE TABLE e PARTITION OF p FOR VALUES IN (1)`,
  ],
  [
    "the parent renamed and moved",
    `CREATE SCHEMA s; ${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); ALTER TABLE p RENAME TO q; ALTER TABLE q SET SCHEMA s`,
  ],
  [
    "a partition renamed",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); ALTER TABLE c RENAME TO d; CREATE TABLE c PARTITION OF p FOR VALUES IN (2)`,
  ],
];

/** Drops: the statements, after which the tables that remain are those of the catalog. */
export const drops: readonly (readonly [name: string, sql: string])[] = [
  [
    "DROP TABLE of a partitioned table drops its partitions",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); DROP TABLE p`,
  ],
  [
    "DROP TABLE of a partitioned table drops the sub-partitions",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY LIST (a); CREATE TABLE d PARTITION OF c FOR VALUES IN (1); CREATE TABLE e PARTITION OF p FOR VALUES IN (2); DROP TABLE p`,
  ],
  [
    "DROP TABLE of a partition alone",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE d PARTITION OF p FOR VALUES IN (2); DROP TABLE c`,
  ],
  [
    "DROP TABLE of a parent and its partition",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); DROP TABLE p, c`,
  ],
  [
    "DROP TABLE of a partition and its parent",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); DROP TABLE c, p`,
  ],
  [
    "DROP TABLE CASCADE drops the views of a partition",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE VIEW v AS SELECT a FROM c; DROP TABLE p CASCADE`,
  ],
  [
    "DROP TABLE CASCADE drops the foreign keys that reference a partition",
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (UNIQUE (a)) FOR VALUES IN (1); CREATE TABLE r (x integer); ALTER TABLE r ADD FOREIGN KEY (x) REFERENCES c (a); DROP TABLE p CASCADE",
  ],
  [
    "DROP TABLE IF EXISTS of a missing table and a partitioned one",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); DROP TABLE IF EXISTS nope, p`,
  ],
];

/** The refusals of CREATE TABLE … PARTITION OF and of dropping partitions. */
export const refusals: readonly (readonly [
  name: string,
  sql: string,
  expected: string,
  sameMessage?: false,
])[] = [
  [
    "a missing parent",
    "CREATE TABLE c PARTITION OF nope FOR VALUES IN (1)",
    'UndeclaredTable: CREATE TABLE public.c: relation "nope" does not exist',
    false,
  ],
  [
    "a parent that is a view",
    "CREATE VIEW v AS SELECT 1 AS a; CREATE TABLE c PARTITION OF v FOR VALUES IN (1)",
    'WrongObjectKind: CREATE TABLE public.c: inherited relation "v" is not a table or foreign table',
  ],
  [
    "a parent that is not partitioned",
    "CREATE TABLE p (a integer); CREATE TABLE c PARTITION OF p FOR VALUES IN (1)",
    'WrongObjectKind: CREATE TABLE public.c: "p" is not partitioned',
  ],
  [
    "a parent that has INHERITS",
    "CREATE TABLE q (a integer); CREATE TABLE p (a integer) INHERITS (q); CREATE TABLE c PARTITION OF p FOR VALUES IN (1)",
    'WrongObjectKind: CREATE TABLE public.c: "p" is not partitioned',
  ],
  [
    "a column the parent lacks",
    `${list}CREATE TABLE c PARTITION OF p (z WITH OPTIONS) FOR VALUES IN (1)`,
    'UndeclaredColumn: CREATE TABLE public.c: column "z" does not exist',
  ],
  [
    "a column twice",
    `${list}CREATE TABLE c PARTITION OF p (a WITH OPTIONS DEFAULT 1, a WITH OPTIONS NOT NULL) FOR VALUES IN (1)`,
    'DuplicateColumn: CREATE TABLE public.c: column "a" specified more than once',
  ],
  [
    "an identity column",
    `${list}CREATE TABLE c PARTITION OF p (a GENERATED ALWAYS AS IDENTITY) FOR VALUES IN (1)`,
    "IncompatibleChange: CREATE TABLE public.c: identity columns are not supported on partitions",
  ],
  [
    "a default on a generated column",
    "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a + 1) STORED) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (g DEFAULT 1) FOR VALUES IN (1)",
    'IncompatibleChange: CREATE TABLE public.c: column "g" inherits from generated column but specifies default',
  ],
  [
    "a CHECK of the parent's name and another expression",
    "CREATE TABLE p (a integer, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (CONSTRAINT pc CHECK (a > 5)) FOR VALUES IN (1)",
    'IncompatibleChange: CREATE TABLE public.c: constraint "pc" for relation "c" already exists',
  ],
  [
    "a NO INHERIT CHECK of the parent's name",
    "CREATE TABLE p (a integer, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (CONSTRAINT pc CHECK (a > 0) NO INHERIT) FOR VALUES IN (1)",
    'IncompatibleChange: CREATE TABLE public.c: constraint "pc" conflicts with inherited constraint on relation "c"',
  ],
  [
    "a name that is taken",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TABLE c PARTITION OF p FOR VALUES IN (2)`,
    'RelationNameCollision: CREATE TABLE public.c: relation "c" already exists',
    false,
  ],
  [
    "ON COMMIT on a permanent partition",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1) ON COMMIT DROP`,
    "InvalidTemporaryTable: CREATE TABLE public.c: ON COMMIT can only be used on temporary tables",
  ],
  [
    "a temporary partition of a permanent parent",
    `${list}CREATE TEMP TABLE c PARTITION OF p FOR VALUES IN (1)`,
    'IncompatibleChange: CREATE TABLE pg_temp.c: cannot create a temporary relation as partition of permanent relation "p"',
  ],
  [
    "a permanent partition of a temporary parent",
    "CREATE TEMP TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p FOR VALUES IN (1)",
    'IncompatibleChange: CREATE TABLE public.c: cannot create a permanent relation as partition of temporary relation "p"',
  ],
  [
    "a list bound on a range parent",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES IN (2)`,
    "IncompatibleChange: CREATE TABLE public.c: invalid bound specification for a range partition",
  ],
  [
    "a range bound on a list parent",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO (2)`,
    "IncompatibleChange: CREATE TABLE public.c: invalid bound specification for a list partition",
  ],
  [
    "a list bound on a hash parent",
    `${hash}CREATE TABLE c PARTITION OF p FOR VALUES IN (2)`,
    "IncompatibleChange: CREATE TABLE public.c: invalid bound specification for a hash partition",
  ],
  [
    "a hash bound on a range parent",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 0)`,
    "IncompatibleChange: CREATE TABLE public.c: invalid bound specification for a range partition",
  ],
  [
    "a hash bound on a list parent",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 0)`,
    "IncompatibleChange: CREATE TABLE public.c: invalid bound specification for a list partition",
  ],
  [
    "a default on a hash parent",
    `${hash}CREATE TABLE c PARTITION OF p DEFAULT`,
    "IncompatibleChange: CREATE TABLE public.c: a hash-partitioned table may not have a default partition",
  ],
  [
    "too many FROM values",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1, 2) TO (3, 4)`,
    "IncompatibleChange: CREATE TABLE public.c: FROM must specify exactly one value per partitioning column",
  ],
  [
    "too few FROM values",
    `${range2}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO (3)`,
    "IncompatibleChange: CREATE TABLE public.c: FROM must specify exactly one value per partitioning column",
  ],
  [
    "too many TO values",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO (3, 4)`,
    "IncompatibleChange: CREATE TABLE public.c: TO must specify exactly one value per partitioning column",
  ],
  [
    "a string that is no integer",
    `${typed("integer")}CREATE TABLE c PARTITION OF p FOR VALUES IN ('x')`,
    'IncompatibleChange: CREATE TABLE public.c: invalid input syntax for type integer: "x"',
  ],
  [
    "a decimal string for an integer",
    `${typed("integer")}CREATE TABLE c PARTITION OF p FOR VALUES IN ('1.5')`,
    'IncompatibleChange: CREATE TABLE public.c: invalid input syntax for type integer: "1.5"',
  ],
  [
    "an integer out of range",
    `${typed("integer")}CREATE TABLE c PARTITION OF p FOR VALUES IN (99999999999)`,
    "IncompatibleChange: CREATE TABLE public.c: integer out of range",
  ],
  [
    "a smallint out of range",
    `${typed("smallint")}CREATE TABLE c PARTITION OF p FOR VALUES IN (70000)`,
    "IncompatibleChange: CREATE TABLE public.c: smallint out of range",
  ],
  [
    "a bigint out of range",
    `${typed("bigint")}CREATE TABLE c PARTITION OF p FOR VALUES IN (99999999999999999999)`,
    "IncompatibleChange: CREATE TABLE public.c: bigint out of range",
  ],
  [
    "a string out of range",
    `${typed("integer")}CREATE TABLE c PARTITION OF p FOR VALUES IN ('99999999999')`,
    'IncompatibleChange: CREATE TABLE public.c: value "99999999999" is out of range for type integer',
  ],
  [
    "a smallint string out of range",
    `${typed("smallint")}CREATE TABLE c PARTITION OF p FOR VALUES IN ('70000')`,
    'IncompatibleChange: CREATE TABLE public.c: value "70000" is out of range for type smallint',
  ],
  [
    "a boolean for an integer",
    `${typed("integer")}CREATE TABLE c PARTITION OF p FOR VALUES IN (true)`,
    'IncompatibleChange: CREATE TABLE public.c: specified value cannot be cast to type integer for column "a"',
  ],
  [
    "a number for a boolean",
    `${typed("boolean")}CREATE TABLE c PARTITION OF p FOR VALUES IN (1)`,
    'IncompatibleChange: CREATE TABLE public.c: specified value cannot be cast to type boolean for column "a"',
  ],
  [
    "a string that is no boolean",
    `${typed("boolean")}CREATE TABLE c PARTITION OF p FOR VALUES IN ('x')`,
    'IncompatibleChange: CREATE TABLE public.c: invalid input syntax for type boolean: "x"',
  ],
  [
    "a string longer than the varchar",
    `${typed("varchar(3)")}CREATE TABLE c PARTITION OF p FOR VALUES IN ('abcd')`,
    "IncompatibleChange: CREATE TABLE public.c: value too long for type character varying(3)",
  ],
  [
    "a column in a bound",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (a)`,
    "IncompatibleChange: CREATE TABLE public.c: cannot use column reference in partition bound expression",
  ],
  [
    "MINVALUE in a list bound",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (MINVALUE)`,
    "IncompatibleChange: CREATE TABLE public.c: cannot use column reference in partition bound expression",
  ],
  [
    "NULL in a range bound",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (NULL) TO (5)`,
    "IncompatibleChange: CREATE TABLE public.c: cannot specify NULL in range bound",
  ],
  [
    "an empty range",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (5) TO (5)`,
    'IncompatibleChange: CREATE TABLE public.c: empty range bound specified for partition "c"',
  ],
  [
    "a range that goes backwards",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (6) TO (5)`,
    'IncompatibleChange: CREATE TABLE public.c: empty range bound specified for partition "c"',
  ],
  [
    "a range from MAXVALUE to MINVALUE",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (MAXVALUE) TO (MINVALUE)`,
    'IncompatibleChange: CREATE TABLE public.c: empty range bound specified for partition "c"',
  ],
  [
    "a range of two columns that is empty",
    `${range2}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1, MAXVALUE) TO (1, MINVALUE)`,
    'IncompatibleChange: CREATE TABLE public.c: empty range bound specified for partition "c"',
  ],
  [
    "a value after MAXVALUE",
    `${range2}CREATE TABLE c PARTITION OF p FOR VALUES FROM (MAXVALUE, 1) TO (MAXVALUE, 2)`,
    "IncompatibleChange: CREATE TABLE public.c: every bound following MAXVALUE must also be MAXVALUE",
  ],
  [
    "a value after MINVALUE",
    `${range2}CREATE TABLE c PARTITION OF p FOR VALUES FROM (MINVALUE, 1) TO (5, 5)`,
    "IncompatibleChange: CREATE TABLE public.c: every bound following MINVALUE must also be MINVALUE",
  ],
  [
    "a modulus of zero",
    `${hash}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 0, REMAINDER 0)`,
    "IncompatibleChange: CREATE TABLE public.c: modulus for hash partition must be an integer value greater than zero",
  ],
  [
    "a remainder that is not below the modulus",
    `${hash}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 2)`,
    "IncompatibleChange: CREATE TABLE public.c: remainder for hash partition must be less than modulus",
  ],
  [
    "moduli that do not divide each other",
    `${hash}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 0); CREATE TABLE d PARTITION OF p FOR VALUES WITH (MODULUS 3, REMAINDER 1)`,
    "IncompatibleChange: CREATE TABLE public.d: every hash partition modulus must be a factor of the next larger modulus",
  ],
  [
    "a hash partition that overlaps a smaller modulus",
    `${hash}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 0); CREATE TABLE d PARTITION OF p FOR VALUES WITH (MODULUS 4, REMAINDER 2)`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" would overlap partition "c"',
  ],
  [
    "a hash partition that overlaps a larger modulus",
    `${hash}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 4, REMAINDER 0); CREATE TABLE d PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 0)`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" would overlap partition "c"',
  ],
  [
    "the same hash partition twice",
    `${hash}CREATE TABLE c PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 0); CREATE TABLE d PARTITION OF p FOR VALUES WITH (MODULUS 2, REMAINDER 0)`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" would overlap partition "c"',
  ],
  [
    "two default partitions",
    `${list}CREATE TABLE c PARTITION OF p DEFAULT; CREATE TABLE d PARTITION OF p DEFAULT`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" conflicts with existing default partition "c"',
  ],
  [
    "list partitions that share a value",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1, 2); CREATE TABLE d PARTITION OF p FOR VALUES IN (2, 3)`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" would overlap partition "c"',
  ],
  [
    "list partitions that share NULL",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (NULL); CREATE TABLE d PARTITION OF p FOR VALUES IN (NULL)`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" would overlap partition "c"',
  ],
  [
    "list partitions that share a value written differently",
    `${typed("integer")}CREATE TABLE c PARTITION OF p FOR VALUES IN (2); CREATE TABLE d PARTITION OF p FOR VALUES IN ('2')`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" would overlap partition "c"',
  ],
  [
    "overlapping ranges",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO (5); CREATE TABLE d PARTITION OF p FOR VALUES FROM (5) TO (9); CREATE TABLE e PARTITION OF p FOR VALUES FROM (4) TO (6)`,
    'IncompatibleChange: CREATE TABLE public.e: partition "e" would overlap partition "c"',
  ],
  [
    "overlapping ranges of two columns",
    `${range2}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1, 1) TO (1, 10); CREATE TABLE d PARTITION OF p FOR VALUES FROM (1, 5) TO (2, 1)`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" would overlap partition "c"',
  ],
  [
    "a range that overlaps with MINVALUE",
    `${range}CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO (5); CREATE TABLE d PARTITION OF p FOR VALUES FROM (MINVALUE) TO (2)`,
    'IncompatibleChange: CREATE TABLE public.d: partition "d" would overlap partition "c"',
  ],
  [
    "overlap in a sub-partition",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY LIST (a); CREATE TABLE d PARTITION OF c FOR VALUES IN (1); CREATE TABLE e PARTITION OF c FOR VALUES IN (1)`,
    'IncompatibleChange: CREATE TABLE public.e: partition "e" would overlap partition "d"',
  ],
  [
    "a sub-partition key that is not a column",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY LIST (z)`,
    'UndeclaredColumn: CREATE TABLE public.c: column "z" named in partition key does not exist',
  ],
  [
    "storage parameters on a partitioned partition",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY LIST (a) WITH (fillfactor = 70)`,
    "IncompatibleChange: CREATE TABLE public.c: cannot specify storage parameters for a partitioned table",
  ],
  [
    "an unlogged partitioned partition",
    `${list}CREATE UNLOGGED TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY LIST (a)`,
    "IncompatibleChange: CREATE TABLE public.c: partitioned tables cannot be unlogged",
  ],
  [
    "a temporary partition that overlaps",
    "CREATE TEMP TABLE p (a integer) PARTITION BY LIST (a); CREATE TEMP TABLE c PARTITION OF p FOR VALUES IN (1); CREATE TEMP TABLE d PARTITION OF p FOR VALUES IN (1)",
    'IncompatibleChange: CREATE TABLE pg_temp.d: partition "d" would overlap partition "c"',
  ],
  [
    "DROP TABLE of a partition that a view reads",
    `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1); CREATE VIEW v AS SELECT a FROM c; DROP TABLE p`,
    "DependentObject: DROP TABLE public.p: view public.v depends on table public.c",
    false,
  ],
  [
    "DROP TABLE of a partition that a foreign key references",
    "CREATE TABLE p (a integer) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (UNIQUE (a)) FOR VALUES IN (1); CREATE TABLE r (x integer); ALTER TABLE r ADD FOREIGN KEY (x) REFERENCES c (a); DROP TABLE p",
    "DependentObject: DROP TABLE public.p: constraint r_x_fkey of table public.r depends on table public.c",
    false,
  ],
];
