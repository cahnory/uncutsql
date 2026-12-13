// The refusals of PARTITION BY and of what a partitioned table cannot have (ADR 0056 Decisions 5.1 and
// 5.9, PGT-08-2), shared by `partitioned-tables.test.ts` and `native/partitioned-tables.ts`: each is the
// statements and `Code: <what replay says before PostgreSQL's message>: <PostgreSQL 18's message>`.
const cols = "(a INTEGER, b TEXT, c INTEGER, d INTEGER)";

export const refusals: readonly (readonly [name: string, sql: string, expected: string])[] = [
  [
    "a missing column",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (z)`,
    'UndeclaredColumn: CREATE TABLE public.t: column "z" named in partition key does not exist',
  ],
  [
    "a missing column in an expression",
    `CREATE TABLE t ${cols} PARTITION BY RANGE ((z + 1))`,
    'UndeclaredColumn: CREATE TABLE public.t: column "z" does not exist',
  ],
  [
    "a system column",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (xmin)`,
    'IncompatibleChange: CREATE TABLE public.t: cannot use system column "xmin" in partition key',
  ],
  [
    "a generated column",
    "CREATE TABLE t (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED) PARTITION BY RANGE (g)",
    "IncompatibleChange: CREATE TABLE public.t: cannot use generated column in partition key",
  ],
  [
    "a generated column in an expression",
    "CREATE TABLE t (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED) PARTITION BY RANGE ((g + 1))",
    "IncompatibleChange: CREATE TABLE public.t: cannot use generated column in partition key",
  ],
  [
    "a constant",
    `CREATE TABLE t ${cols} PARTITION BY RANGE ((1))`,
    "IncompatibleChange: CREATE TABLE public.t: cannot use constant expression as partition key",
  ],
  [
    "a built-in function that is not immutable",
    `CREATE TABLE t ${cols} PARTITION BY RANGE ((random()))`,
    "IncompatibleChange: CREATE TABLE public.t: functions in partition key expression must be marked IMMUTABLE",
  ],
  [
    "an operator class of another type",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a text_ops)`,
    'IncompatibleChange: CREATE TABLE public.t: operator class "text_ops" does not accept data type integer',
  ],
  [
    "a type without a default operator class",
    "CREATE TABLE t (p json) PARTITION BY RANGE (p)",
    'IncompatibleChange: CREATE TABLE public.t: data type json has no default operator class for access method "btree"',
  ],
  [
    "a type without a hash operator class",
    "CREATE TABLE t (p json) PARTITION BY HASH (p)",
    'IncompatibleChange: CREATE TABLE public.t: data type json has no default operator class for access method "hash"',
  ],
  [
    "a collation on a type that has none",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a COLLATE "C")`,
    "IncompatibleChange: CREATE TABLE public.t: collations are not supported by type integer",
  ],
  [
    "two columns in a list key",
    `CREATE TABLE t ${cols} PARTITION BY LIST (a, c)`,
    'IncompatibleChange: CREATE TABLE public.t: cannot use "list" partition strategy with more than one column',
  ],
  [
    "a primary key without the key column",
    "CREATE TABLE t (a integer, b integer PRIMARY KEY) PARTITION BY RANGE (a)",
    "IncompatibleChange: CREATE TABLE public.t: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "a unique constraint without every key column",
    "CREATE TABLE t (a integer, b integer, UNIQUE (a, b)) PARTITION BY RANGE (a, (b + 1))",
    "IncompatibleChange: CREATE TABLE public.t: unsupported UNIQUE constraint with partition key definition",
  ],
  [
    "a unique constraint on a key that has an expression",
    "CREATE TABLE t (a integer, b integer, PRIMARY KEY (a, b)) PARTITION BY RANGE ((a + 1))",
    "IncompatibleChange: CREATE TABLE public.t: unsupported PRIMARY KEY constraint with partition key definition",
  ],
  [
    "an exclusion constraint without the key column",
    "CREATE TABLE t (a integer, b integer, EXCLUDE (b WITH =)) PARTITION BY RANGE (a)",
    "IncompatibleChange: CREATE TABLE public.t: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "an exclusion constraint on a key that has an expression",
    "CREATE TABLE t (a integer, b integer, EXCLUDE (a WITH =, b WITH =)) PARTITION BY RANGE ((a + 1))",
    "IncompatibleChange: CREATE TABLE public.t: unsupported EXCLUDE constraint with partition key definition",
  ],
  [
    "a unique constraint of another collation than the key's",
    `CREATE TABLE t (a text, UNIQUE (a)) PARTITION BY RANGE (a COLLATE "C")`,
    "IncompatibleChange: CREATE TABLE public.t: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "an exclusion constraint on the key column with another operator",
    "CREATE TABLE t (r int4range, EXCLUDE USING gist (r WITH &&)) PARTITION BY RANGE (r)",
    'IncompatibleChange: CREATE TABLE public.t: cannot match partition key to index on column "r" using non-equal operator "&&"',
  ],
  [
    "an unlogged table",
    `CREATE UNLOGGED TABLE t ${cols} PARTITION BY RANGE (a)`,
    "IncompatibleChange: CREATE TABLE public.t: partitioned tables cannot be unlogged",
  ],
  [
    "storage parameters",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a) WITH (fillfactor = 70)`,
    "IncompatibleChange: CREATE TABLE public.t: cannot specify storage parameters for a partitioned table",
  ],
  [
    "the default tablespace",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a) TABLESPACE pg_default`,
    "IncompatibleChange: CREATE TABLE public.t: cannot specify default tablespace for partitioned relations",
  ],
  [
    "a NO INHERIT check",
    `CREATE TABLE t (a integer, CONSTRAINT c CHECK (a > 0) NO INHERIT) PARTITION BY RANGE (a)`,
    'IncompatibleChange: CREATE TABLE public.t: cannot add NO INHERIT constraint to partitioned table "t"',
  ],
  [
    "a NO INHERIT not-null constraint",
    `CREATE TABLE t (a integer NOT NULL NO INHERIT) PARTITION BY RANGE (a)`,
    "IncompatibleChange: CREATE TABLE public.t: not-null constraints on partitioned tables cannot be NO INHERIT",
  ],
  [
    "INHERITS",
    `CREATE TABLE p ${cols}; CREATE TABLE t () INHERITS (p) PARTITION BY RANGE (a)`,
    "IncompatibleChange: CREATE TABLE public.t: cannot create partitioned table as inheritance child",
  ],
  [
    "a partitioned parent",
    `CREATE TABLE p ${cols} PARTITION BY RANGE (a); CREATE TABLE t () INHERITS (p)`,
    'IncompatibleChange: CREATE TABLE public.t: cannot inherit from partitioned table "p"',
  ],
  [
    "INHERIT of a partitioned parent",
    `CREATE TABLE p ${cols} PARTITION BY RANGE (a); CREATE TABLE t ${cols}; ALTER TABLE t INHERIT p`,
    'IncompatibleChange: ALTER TABLE public.t INHERIT p: cannot inherit from partitioned table "p"',
  ],
  [
    "INHERIT of a partitioned table",
    `CREATE TABLE p ${cols}; CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t INHERIT p`,
    "IncompatibleChange: ALTER TABLE public.t INHERIT p: cannot change inheritance of partitioned table",
  ],
  [
    "NO INHERIT of a partitioned parent",
    `CREATE TABLE p ${cols} PARTITION BY RANGE (a); CREATE TABLE t ${cols}; ALTER TABLE t NO INHERIT p`,
    'IncompatibleChange: ALTER TABLE public.t NO INHERIT p: relation "t" is not a partition of relation "p"',
  ],
  [
    "DROP COLUMN of a key column",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t DROP COLUMN a`,
    'IncompatibleChange: ALTER TABLE public.t DROP COLUMN a: cannot drop column "a" because it is part of the partition key of relation "t"',
  ],
  [
    "DROP COLUMN of a column an expression reads",
    `CREATE TABLE t ${cols} PARTITION BY RANGE ((c + 1)); ALTER TABLE t DROP COLUMN c`,
    'IncompatibleChange: ALTER TABLE public.t DROP COLUMN c: cannot drop column "c" because it is part of the partition key of relation "t"',
  ],
  [
    "ALTER COLUMN TYPE of a key column",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ALTER COLUMN a TYPE bigint`,
    'IncompatibleChange: ALTER TABLE public.t ALTER COLUMN a TYPE: cannot alter column "a" because it is part of the partition key of relation "t"',
  ],
  [
    "ADD PRIMARY KEY without the key column",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ADD PRIMARY KEY (b)`,
    "IncompatibleChange: ALTER TABLE public.t ADD PRIMARY KEY: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "ADD UNIQUE without the key column",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ADD UNIQUE (b)`,
    "IncompatibleChange: ALTER TABLE public.t ADD UNIQUE: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "ADD COLUMN with a unique constraint",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ADD COLUMN e integer UNIQUE`,
    "IncompatibleChange: ALTER TABLE public.t ADD COLUMN e: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "ADD EXCLUDE without the key column",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ADD CONSTRAINT x EXCLUDE (b WITH =)`,
    "IncompatibleChange: ALTER TABLE public.t ADD EXCLUDE: unique constraint on partitioned table must include all partitioning columns",
  ],
  [
    "ADD CHECK NO INHERIT",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ADD CONSTRAINT x CHECK (a > 0) NO INHERIT`,
    'IncompatibleChange: ALTER TABLE public.t ADD CHECK: cannot add NO INHERIT constraint to partitioned table "t"',
  ],
  [
    "ADD … USING INDEX",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD UNIQUE USING INDEX i`,
    "IncompatibleChange: ALTER TABLE public.t ADD UNIQUE USING INDEX i: ALTER TABLE / ADD CONSTRAINT USING INDEX is not supported on partitioned tables",
  ],
  [
    "SET LOGGED",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t SET LOGGED`,
    'WrongObjectKind: ALTER TABLE public.t SET LOGGED: ALTER action SET LOGGED cannot be performed on relation "t"',
  ],
  [
    "SET UNLOGGED",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t SET UNLOGGED`,
    'WrongObjectKind: ALTER TABLE public.t SET UNLOGGED: ALTER action SET UNLOGGED cannot be performed on relation "t"',
  ],
  [
    "SET (…)",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t SET (fillfactor = 50)`,
    "IncompatibleChange: ALTER TABLE public.t SET (…): cannot specify storage parameters for a partitioned table",
  ],
  [
    "CLUSTER ON",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); CREATE INDEX i ON t (b); ALTER TABLE t CLUSTER ON i`,
    "IncompatibleChange: ALTER TABLE public.t CLUSTER ON i: cannot mark index clustered in partitioned table",
  ],
];
