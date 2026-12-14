// Table inheritance (ADR 0056 Decisions 4.1, 4.5, 4.6 and 4.7, PGT-07-2): the replay of CREATE TABLE
// … INHERITS, ALTER TABLE … INHERIT and NO INHERIT and DROP TABLE of a parent, compared with
// PostgreSQL 18's catalog (`pg_inherits` in `inhseqno` order, `attislocal` and `attinhcount`,
// `conislocal` and `coninhcount` of CHECK and NOT NULL), and each refusal with PostgreSQL's message.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DatabaseSchema, DatabaseTable, SchemaDiffError } from "@uncutsql/core";

import { namedConstraints } from "../../src/migration/names.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

/** Whether this PostgreSQL build has lz4: only then does `default_toast_compression` list it. */
const supportsLz4 = async (client: Client): Promise<boolean> =>
  (
    await client.query<{ lz4: boolean }>(
      "SELECT 'lz4' = ANY (enumvals) AS lz4 FROM pg_settings WHERE name = 'default_toast_compression'",
    )
  ).rows[0]?.lz4 === true;

/** Each form: the statements, and whether the model writes back (a column order only INHERIT gives cannot). */
const forms: readonly (readonly [name: string, sql: string, writable?: false])[] = [
  [
    "single parent",
    "CREATE TABLE p (a integer NOT NULL DEFAULT 1, b text CHECK (b <> ''), c integer); CREATE TABLE c (x integer) INHERITS (p)",
  ],
  [
    "several parents, a column both give and a default they agree on",
    "CREATE TABLE p (a integer NOT NULL DEFAULT 1, b integer); CREATE TABLE q (a integer DEFAULT 1, z integer); CREATE TABLE c (a integer, x integer) INHERITS (p, q)",
  ],
  [
    "parents in another order",
    "CREATE TABLE p (a integer, b integer); CREATE TABLE q (a integer, z integer); CREATE TABLE c () INHERITS (q, p)",
  ],
  [
    "several levels",
    "CREATE TABLE p (a integer CHECK (a > 0), b integer NOT NULL); CREATE TABLE c (x integer) INHERITS (p); CREATE TABLE d (y integer, x integer) INHERITS (c)",
  ],
  [
    "a diamond",
    "CREATE TABLE p (a integer CHECK (a > 0), b integer NOT NULL); CREATE TABLE c1 () INHERITS (p); CREATE TABLE c2 () INHERITS (p); CREATE TABLE d () INHERITS (c1, c2)",
  ],
  [
    "a child that declares the column, its default and its NOT NULL",
    "CREATE TABLE p (a integer NOT NULL DEFAULT 1); CREATE TABLE c (a integer NOT NULL DEFAULT 5) INHERITS (p)",
  ],
  [
    "a child NOT NULL with another name than the parent's",
    "CREATE TABLE p (a integer CONSTRAINT pn NOT NULL); CREATE TABLE c (a integer CONSTRAINT cn NOT NULL) INHERITS (p)",
  ],
  [
    "a child NOT NULL that the parent does not have",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer NOT NULL, b integer NOT NULL) INHERITS (p)",
  ],
  [
    "a CHECK of the same name and expression merges",
    "CREATE TABLE p (a integer CONSTRAINT ck CHECK (a > 0)); CREATE TABLE c (a integer, CONSTRAINT ck CHECK (a > 0)) INHERITS (p)",
  ],
  [
    "a CHECK of the same expression and another name does not merge",
    "CREATE TABLE p (b text CHECK (b <> '')); CREATE TABLE c (b text CHECK (b <> '')) INHERITS (p)",
  ],
  [
    "a CHECK that two parents give by one name",
    "CREATE TABLE p (a integer CONSTRAINT ck CHECK (a > 0)); CREATE TABLE q (a integer CONSTRAINT ck CHECK (a > 0)); CREATE TABLE c () INHERITS (p, q)",
  ],
  [
    "NO INHERIT constraints, keys, indexes and foreign keys are not inherited",
    "CREATE TABLE r (id integer PRIMARY KEY); CREATE TABLE p (id integer PRIMARY KEY, u integer UNIQUE, n integer NOT NULL NO INHERIT, k integer CONSTRAINT pk CHECK (k > 0) NO INHERIT, f integer REFERENCES r); CREATE INDEX pi ON p (u); CREATE TABLE c () INHERITS (p)",
  ],
  [
    "a NOT ENFORCED and a NOT VALID CHECK",
    "CREATE TABLE p (a integer, CONSTRAINT ce CHECK (a > 1) NOT ENFORCED, CONSTRAINT cv CHECK (a > 0)); ALTER TABLE p ADD CONSTRAINT cn CHECK (a > 2) NOT VALID; CREATE TABLE c () INHERITS (p)",
    false,
  ],
  [
    "a generated column the child does not declare, and one it does",
    "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED, h integer GENERATED ALWAYS AS (a * 3) STORED); CREATE TABLE c (g integer, x integer) INHERITS (p)",
  ],
  [
    "an identity column gives NOT NULL, not the identity",
    "CREATE TABLE p (a integer GENERATED ALWAYS AS IDENTITY, b integer); CREATE TABLE c () INHERITS (p)",
  ],
  [
    "a child identity on a plain parent column",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer GENERATED ALWAYS AS IDENTITY) INHERITS (p)",
  ],
  [
    "a serial column gives its default",
    "CREATE TABLE p (id serial PRIMARY KEY, t text); CREATE TABLE c (extra integer) INHERITS (p)",
  ],
  [
    "storage and compression are the parent's",
    "CREATE TABLE p (a text STORAGE EXTERNAL COMPRESSION pglz, b text); CREATE TABLE c (a text STORAGE MAIN, b text STORAGE MAIN) INHERITS (p)",
  ],
  [
    "statistics and attribute options are not inherited",
    "CREATE TABLE p (a text); ALTER TABLE p ALTER COLUMN a SET STATISTICS 100, ALTER COLUMN a SET (n_distinct = 5); CREATE TABLE c () INHERITS (p)",
  ],
  [
    "a collation",
    'CREATE TABLE p (a text COLLATE "C"); CREATE TABLE c () INHERITS (p); CREATE TABLE d (a text COLLATE "C") INHERITS (p)',
  ],
  [
    "a parent and a child in other schemas",
    "CREATE SCHEMA s; CREATE TABLE p (a integer); CREATE TABLE s.c () INHERITS (public.p); CREATE TABLE s.d () INHERITS (p, s.c)",
  ],
  [
    "storage clauses with INHERITS",
    "CREATE TABLE p (a integer); CREATE UNLOGGED TABLE c (a integer) INHERITS (p) USING heap WITH (fillfactor = 70)",
  ],
  [
    "INHERIT of a table that has the columns and constraints",
    "CREATE TABLE p (a integer NOT NULL, b integer CONSTRAINT ck CHECK (b > 0)); CREATE TABLE c (a integer NOT NULL, b integer CONSTRAINT ck CHECK (b > 0), z integer); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of a child NOT NULL with another name",
    "CREATE TABLE p (a integer NOT NULL); CREATE TABLE c (a integer CONSTRAINT cn NOT NULL); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of a key column",
    "CREATE TABLE p (a integer PRIMARY KEY); CREATE TABLE c (a integer PRIMARY KEY); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of a second parent",
    "CREATE TABLE p (a integer); CREATE TABLE q (a integer, b integer); CREATE TABLE c (a integer, b integer); ALTER TABLE c INHERIT p; ALTER TABLE c INHERIT q",
  ],
  [
    "INHERIT of generated columns",
    "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED); CREATE TABLE c (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT in a list of actions",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer); ALTER TABLE c ADD COLUMN x integer, INHERIT p",
  ],
  [
    "NO INHERIT makes the columns local",
    "CREATE TABLE p (a integer NOT NULL DEFAULT 1, b integer CHECK (b > 0)); CREATE TABLE c (x integer) INHERITS (p); ALTER TABLE c NO INHERIT p",
  ],
  [
    "NO INHERIT of one of two parents",
    "CREATE TABLE p (a integer NOT NULL, b integer CHECK (b > 0)); CREATE TABLE q (a integer, c integer); CREATE TABLE d () INHERITS (p, q); ALTER TABLE d NO INHERIT p",
    false,
  ],
  [
    "NO INHERIT of the first of two parents",
    "CREATE TABLE p (a integer, b integer); CREATE TABLE q (a integer, c integer); CREATE TABLE d () INHERITS (p, q); ALTER TABLE d NO INHERIT q",
  ],
  [
    "NO INHERIT keeps what the child declared",
    "CREATE TABLE p (a integer NOT NULL, b integer); CREATE TABLE c (a integer NOT NULL, b integer) INHERITS (p); ALTER TABLE c NO INHERIT p",
  ],
  [
    "NO INHERIT of a middle table",
    "CREATE TABLE p (a integer CHECK (a > 0)); CREATE TABLE c (x integer) INHERITS (p); CREATE TABLE d () INHERITS (c); ALTER TABLE c NO INHERIT p",
    false,
  ],
  [
    "INHERIT again after NO INHERIT",
    "CREATE TABLE p (a integer NOT NULL, b integer); CREATE TABLE c (x integer) INHERITS (p); ALTER TABLE c NO INHERIT p; ALTER TABLE c INHERIT p",
    false,
  ],
  [
    "RENAME TO of a parent",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); ALTER TABLE p RENAME TO pp",
  ],
  [
    "SET SCHEMA of a parent",
    "CREATE SCHEMA s; CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); ALTER TABLE p SET SCHEMA s",
  ],
  [
    "DROP TABLE of a child",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); DROP TABLE c",
  ],
  [
    "DROP TABLE of a parent and its children in one list",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); CREATE TABLE e (a integer); DROP TABLE p, c",
  ],
  [
    "DROP TABLE … CASCADE of a parent",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); CREATE TABLE d () INHERITS (c); CREATE TABLE e (a integer); ALTER TABLE e INHERIT p; CREATE TABLE f (x integer); CREATE VIEW v AS SELECT a FROM d; DROP TABLE p CASCADE",
  ],
];

/** Each refusal: the statements and whether the replay's message is PostgreSQL's (a missing object is worded by the model). */
const refusals: readonly (readonly [name: string, sql: string, sameMessage?: false])[] = [
  [
    "a type conflict between two parents",
    "CREATE TABLE p (a integer); CREATE TABLE q (a text); CREATE TABLE c () INHERITS (p, q)",
  ],
  [
    "a collation conflict between two parents",
    'CREATE TABLE p (a text COLLATE "C"); CREATE TABLE q (a text COLLATE "POSIX"); CREATE TABLE c () INHERITS (p, q)',
  ],
  [
    "a type conflict with the child",
    "CREATE TABLE p (a integer); CREATE TABLE c (a text) INHERITS (p)",
  ],
  [
    "a typmod conflict with the child",
    "CREATE TABLE p (a varchar(10)); CREATE TABLE c (a varchar(20)) INHERITS (p)",
  ],
  [
    "a collation conflict with the child",
    'CREATE TABLE p (a text COLLATE "C"); CREATE TABLE c (a text) INHERITS (p)',
  ],
  [
    "conflicting defaults",
    "CREATE TABLE p (a integer DEFAULT 1); CREATE TABLE q (a integer DEFAULT 2); CREATE TABLE c () INHERITS (p, q)",
  ],
  [
    "conflicting generation expressions",
    "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED); CREATE TABLE q (a integer, g integer GENERATED ALWAYS AS (a * 3) STORED); CREATE TABLE c () INHERITS (p, q)",
  ],
  [
    "a generated and a plain parent column",
    "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED); CREATE TABLE q (a integer, g integer); CREATE TABLE c () INHERITS (p, q)",
  ],
  [
    "a generation expression on a plain parent column",
    "CREATE TABLE p (a integer, b integer); CREATE TABLE c (b integer GENERATED ALWAYS AS (a * 2) STORED) INHERITS (p)",
  ],
  [
    "a default on a generated parent column",
    "CREATE TABLE p (a integer GENERATED ALWAYS AS (1) STORED); CREATE TABLE c (a integer DEFAULT 1) INHERITS (p)",
  ],
  [
    "an identity on a generated parent column",
    "CREATE TABLE p (a integer GENERATED ALWAYS AS (1) STORED); CREATE TABLE c (a integer GENERATED ALWAYS AS IDENTITY) INHERITS (p)",
  ],
  [
    "a storage conflict between two parents",
    "CREATE TABLE p (a text STORAGE EXTERNAL); CREATE TABLE q (a text STORAGE MAIN); CREATE TABLE c () INHERITS (p, q)",
  ],
  [
    "a compression conflict between two parents",
    "CREATE TABLE p (a text COMPRESSION pglz); CREATE TABLE q (a text COMPRESSION lz4); CREATE TABLE c () INHERITS (p, q)",
  ],
  [
    "a CHECK of the same name and another expression between two parents",
    "CREATE TABLE p (a integer CONSTRAINT ck CHECK (a > 0)); CREATE TABLE q (a integer CONSTRAINT ck CHECK (a > 1)); CREATE TABLE c () INHERITS (p, q)",
  ],
  [
    "a CHECK of the same name and another expression in the child",
    "CREATE TABLE p (a integer CONSTRAINT ck CHECK (a > 0)); CREATE TABLE c (CONSTRAINT ck CHECK (a > 5)) INHERITS (p)",
  ],
  ["a parent twice", "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p, p)"],
  ["a parent that is a view", "CREATE VIEW v AS SELECT 1 AS a; CREATE TABLE c () INHERITS (v)"],
  ["a temporary parent", "CREATE TEMP TABLE p (a integer); CREATE TABLE c () INHERITS (p)"],
  ["a parent that is not declared", "CREATE TABLE c () INHERITS (nope)", false],
  [
    "INHERIT without a column of the parent",
    "CREATE TABLE p (a integer); CREATE TABLE c (b integer); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of another type",
    "CREATE TABLE p (a integer); CREATE TABLE c (a text); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of another collation",
    'CREATE TABLE p (a text COLLATE "C"); CREATE TABLE c (a text); ALTER TABLE c INHERIT p',
  ],
  [
    "INHERIT without a CHECK of the parent",
    "CREATE TABLE p (a integer CHECK (a > 0)); CREATE TABLE c (a integer); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of a CHECK with another definition",
    "CREATE TABLE p (a integer CONSTRAINT ck CHECK (a > 0)); CREATE TABLE c (a integer, CONSTRAINT ck CHECK (a > 5)); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT without NOT NULL",
    "CREATE TABLE p (a integer NOT NULL); CREATE TABLE c (a integer); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of a key column without NOT NULL",
    "CREATE TABLE p (a integer PRIMARY KEY); CREATE TABLE c (a integer); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of a generated column onto a plain one",
    "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED); CREATE TABLE c (a integer, g integer); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT of a plain column onto a generated one",
    "CREATE TABLE p (a integer, g integer); CREATE TABLE c (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED); ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT twice",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer); ALTER TABLE c INHERIT p; ALTER TABLE c INHERIT p",
  ],
  [
    "INHERIT in a cycle",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); ALTER TABLE p INHERIT c",
  ],
  [
    "INHERIT in a longer cycle",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); CREATE TABLE d () INHERITS (c); ALTER TABLE p INHERIT d",
  ],
  ["INHERIT of itself", "CREATE TABLE p (a integer); ALTER TABLE p INHERIT p"],
  [
    "INHERIT of a view",
    "CREATE VIEW v AS SELECT 1 AS a; CREATE TABLE c (a integer); ALTER TABLE c INHERIT v",
  ],
  [
    "INHERIT of a temporary table",
    "CREATE TEMP TABLE p (a integer); CREATE TABLE c (a integer); ALTER TABLE c INHERIT p",
  ],
  [
    "NO INHERIT of a table that is not a parent",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer); ALTER TABLE c NO INHERIT p",
  ],
  [
    "NO INHERIT twice",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); ALTER TABLE c NO INHERIT p; ALTER TABLE c NO INHERIT p",
  ],
  [
    "NO INHERIT of a view",
    "CREATE VIEW v AS SELECT 1 AS a; CREATE TABLE c (a integer); ALTER TABLE c NO INHERIT v",
  ],
  [
    "DROP TABLE of a parent",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); DROP TABLE p",
  ],
  [
    "DROP TABLE IF EXISTS of a parent",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); DROP TABLE IF EXISTS p",
  ],
  [
    "DROP TABLE of a parent of a parent",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p); CREATE TABLE d () INHERITS (c); DROP TABLE p, d",
  ],
];

// ALTER TABLE on a parent (ADR 0056 Decisions 4.2 and 7.3, PGT-07-3): one case per action kind, run
// on a parent with a child and a grandchild, and compared with the catalog the same way.
const family =
  "CREATE TABLE p (a integer, b text, n integer NOT NULL, k integer CONSTRAINT pk CHECK (k > 0)); CREATE TABLE c (x integer) INHERITS (p); CREATE TABLE d () INHERITS (c); ";
const diamond =
  "CREATE TABLE p (a integer CONSTRAINT ck CHECK (a > 0), b integer NOT NULL, z integer); CREATE TABLE c1 () INHERITS (p); CREATE TABLE c2 () INHERITS (p); CREATE TABLE d () INHERITS (c1, c2); ";
const local =
  "CREATE TABLE p (a integer, b text); CREATE TABLE c (b text, x integer) INHERITS (p); CREATE TABLE d () INHERITS (c); ";
const generated =
  "CREATE TABLE p (a integer, g integer GENERATED ALWAYS AS (a * 2) STORED); CREATE TABLE c () INHERITS (p); ";
const recursiveForms: readonly (readonly [name: string, sql: string, writable?: false])[] = [
  ["ADD COLUMN", family + "ALTER TABLE p ADD COLUMN z integer"],
  [
    "ADD COLUMN with NOT NULL, a default and a CHECK",
    family + "ALTER TABLE p ADD COLUMN z integer NOT NULL DEFAULT 1 CHECK (z > 0)",
  ],
  ["ADD COLUMN merges with a child column", local + "ALTER TABLE p ADD COLUMN x integer NOT NULL"],
  ["ADD COLUMN name * ", family + "ALTER TABLE p * ADD COLUMN z integer"],
  [
    "ADD COLUMN IF NOT EXISTS over an existing column",
    family + "ALTER TABLE p ADD COLUMN IF NOT EXISTS a integer",
  ],
  ["ADD COLUMN on a child", family + "ALTER TABLE c ADD COLUMN z integer"],
  ["ADD COLUMN in a diamond", diamond + "ALTER TABLE p ADD COLUMN y integer"],
  ["ADD CHECK", family + "ALTER TABLE p ADD CONSTRAINT ck CHECK (a > 0)"],
  [
    "ADD CHECK NOT VALID",
    family + "ALTER TABLE p ADD CONSTRAINT ck CHECK (a > 0) NOT VALID",
    false,
  ],
  [
    "ADD CHECK merges with a child CHECK",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer, CONSTRAINT ck CHECK (a > 0)) INHERITS (p); ALTER TABLE p ADD CONSTRAINT ck CHECK (a > 0)",
  ],
  [
    "ONLY ADD CHECK NO INHERIT",
    family + "ALTER TABLE ONLY p ADD CONSTRAINT ck CHECK (a > 0) NO INHERIT",
  ],
  ["ADD NOT NULL", family + "ALTER TABLE p ADD CONSTRAINT nn NOT NULL a"],
  ["ADD PRIMARY KEY gives NOT NULL to the children", family + "ALTER TABLE p ADD PRIMARY KEY (a)"],
  ["ADD UNIQUE stays on the parent", family + "ALTER TABLE p ADD CONSTRAINT u UNIQUE (a)"],
  ["DROP COLUMN", family + "ALTER TABLE p DROP COLUMN a"],
  ["DROP COLUMN of a column a child declares too", local + "ALTER TABLE p DROP COLUMN b"],
  ["ONLY DROP COLUMN", family + "ALTER TABLE ONLY p DROP COLUMN a"],
  ["DROP COLUMN of a child column", family + "ALTER TABLE c DROP COLUMN x"],
  ["DROP COLUMN in a diamond", diamond + "ALTER TABLE p DROP COLUMN z"],
  ["DROP COLUMN with a CHECK", diamond + "ALTER TABLE p DROP COLUMN a"],
  ["DROP CONSTRAINT", family + "ALTER TABLE p DROP CONSTRAINT pk"],
  ["ONLY DROP CONSTRAINT", family + "ALTER TABLE ONLY p DROP CONSTRAINT pk"],
  ["DROP NOT NULL", family + "ALTER TABLE p ALTER COLUMN n DROP NOT NULL"],
  ["ONLY DROP NOT NULL", family + "ALTER TABLE ONLY p ALTER COLUMN n DROP NOT NULL"],
  ["DROP NOT NULL in a diamond", diamond + "ALTER TABLE p ALTER COLUMN b DROP NOT NULL"],
  ["ALTER COLUMN TYPE", family + "ALTER TABLE p ALTER COLUMN a TYPE bigint"],
  ["ALTER COLUMN TYPE of a child column", family + "ALTER TABLE c ALTER COLUMN x TYPE bigint"],
  ["SET DEFAULT", family + "ALTER TABLE p ALTER COLUMN a SET DEFAULT 1"],
  ["ONLY SET DEFAULT", family + "ALTER TABLE ONLY p ALTER COLUMN a SET DEFAULT 1"],
  ["SET DEFAULT on a child", family + "ALTER TABLE c ALTER COLUMN a SET DEFAULT 1"],
  [
    "DROP DEFAULT",
    family.replace("a integer,", "a integer DEFAULT 3,") +
      "ALTER TABLE p ALTER COLUMN a DROP DEFAULT",
  ],
  ["SET NOT NULL", family + "ALTER TABLE p ALTER COLUMN a SET NOT NULL"],
  [
    "SET NOT NULL merges with a child NOT NULL",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer NOT NULL) INHERITS (p); ALTER TABLE p ALTER COLUMN a SET NOT NULL",
  ],
  [
    "ONLY SET NOT NULL on a parent is NO INHERIT",
    family + "ALTER TABLE ONLY p ALTER COLUMN a SET NOT NULL",
  ],
  [
    "ONLY SET NOT NULL without children",
    "CREATE TABLE p (a integer); ALTER TABLE ONLY p ALTER COLUMN a SET NOT NULL",
  ],
  ["RENAME COLUMN", family + "ALTER TABLE p RENAME COLUMN a TO aa"],
  ["RENAME COLUMN of a child column", family + "ALTER TABLE c RENAME COLUMN x TO xx"],
  ["RENAME CONSTRAINT", family + "ALTER TABLE p RENAME CONSTRAINT pk TO pk2"],
  ["SET STORAGE", family + "ALTER TABLE p ALTER COLUMN b SET STORAGE external"],
  ["ONLY SET STORAGE", family + "ALTER TABLE ONLY p ALTER COLUMN b SET STORAGE external"],
  ["SET STATISTICS", family + "ALTER TABLE p ALTER COLUMN a SET STATISTICS 100"],
  [
    "SET COMPRESSION stays on the parent",
    family + "ALTER TABLE p ALTER COLUMN b SET COMPRESSION pglz",
  ],
  [
    "SET (attribute option) stays on the parent",
    family + "ALTER TABLE p ALTER COLUMN a SET (n_distinct = 5)",
  ],
  ["SET EXPRESSION", generated + "ALTER TABLE p ALTER COLUMN g SET EXPRESSION AS (a * 3)"],
  [
    "ONLY SET EXPRESSION",
    generated + "ALTER TABLE ONLY p ALTER COLUMN g SET EXPRESSION AS (a * 3)",
  ],
  ["DROP EXPRESSION", generated + "ALTER TABLE p ALTER COLUMN g DROP EXPRESSION"],
  [
    "VALIDATE CONSTRAINT",
    "CREATE TABLE p (a integer); ALTER TABLE p ADD CONSTRAINT v CHECK (a > 0) NOT VALID; CREATE TABLE c () INHERITS (p); ALTER TABLE p VALIDATE CONSTRAINT v",
    false,
  ],
  [
    "ALTER CONSTRAINT NO INHERIT on a NOT NULL",
    "CREATE TABLE p (a integer CONSTRAINT pa NOT NULL); CREATE TABLE c () INHERITS (p); ALTER TABLE p ALTER CONSTRAINT pa NO INHERIT",
  ],
  ["SET (storage parameter) stays on the parent", family + "ALTER TABLE p SET (fillfactor = 70)"],
  ["SET UNLOGGED stays on the parent", family + "ALTER TABLE p SET UNLOGGED"],
  [
    "ENABLE ROW LEVEL SECURITY stays on the parent",
    family + "ALTER TABLE p ENABLE ROW LEVEL SECURITY",
  ],
  ["REPLICA IDENTITY stays on the parent", family + "ALTER TABLE p REPLICA IDENTITY FULL"],
  [
    "ADD IDENTITY stays on the table",
    "CREATE TABLE p (a integer NOT NULL); CREATE TABLE c () INHERITS (p); ALTER TABLE p ALTER COLUMN a ADD GENERATED ALWAYS AS IDENTITY",
  ],
  [
    "several actions in order",
    family + "ALTER TABLE p ADD COLUMN z integer, DROP COLUMN a, ALTER COLUMN b SET DEFAULT 'q'",
  ],
  ["DROP then ADD of a column", family + "ALTER TABLE p DROP COLUMN a, ADD COLUMN a bigint"],
];

const recursiveRefusals: readonly (readonly [name: string, sql: string, sameMessage?: false])[] = [
  ["ONLY ADD COLUMN", family + "ALTER TABLE ONLY p ADD COLUMN z integer"],
  [
    "ONLY ADD COLUMN IF NOT EXISTS of a new column",
    family + "ALTER TABLE ONLY p ADD COLUMN IF NOT EXISTS z integer",
  ],
  [
    "ADD COLUMN with another type than a child's",
    "CREATE TABLE p (a integer); CREATE TABLE c (x text) INHERITS (p); ALTER TABLE p ADD COLUMN x integer",
  ],
  [
    "ADD COLUMN with another collation than a child's",
    'CREATE TABLE p (a integer); CREATE TABLE c (z text COLLATE "C") INHERITS (p); ALTER TABLE p ADD COLUMN z text COLLATE "POSIX"',
  ],
  [
    "ADD COLUMN identity to a parent",
    family + "ALTER TABLE p ADD COLUMN z integer GENERATED ALWAYS AS IDENTITY",
  ],
  ["ONLY ADD CHECK", family + "ALTER TABLE ONLY p ADD CONSTRAINT ck CHECK (a > 0)"],
  ["ONLY ADD NOT NULL", family + "ALTER TABLE ONLY p ADD CONSTRAINT nn NOT NULL a"],
  [
    "ADD CHECK that a child holds with another definition",
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer, CONSTRAINT ck CHECK (a > 5)) INHERITS (p); ALTER TABLE p ADD CONSTRAINT ck CHECK (a > 0)",
  ],
  [
    "ONLY ADD PRIMARY KEY over a child column that is nullable",
    "CREATE TABLE p (a integer NOT NULL); CREATE TABLE c () INHERITS (p); ALTER TABLE c ALTER COLUMN a DROP NOT NULL",
  ],
  ["ONLY ALTER COLUMN TYPE", family + "ALTER TABLE ONLY p ALTER COLUMN a TYPE bigint"],
  ["ALTER COLUMN TYPE of an inherited column", family + "ALTER TABLE c ALTER COLUMN a TYPE bigint"],
  ["ONLY RENAME COLUMN", family + "ALTER TABLE ONLY p RENAME COLUMN a TO aa"],
  ["RENAME COLUMN of an inherited column", family + "ALTER TABLE c RENAME COLUMN a TO aa"],
  ["RENAME COLUMN onto a child column", family + "ALTER TABLE p RENAME COLUMN a TO x", false],
  ["ONLY RENAME CONSTRAINT", family + "ALTER TABLE ONLY p RENAME CONSTRAINT pk TO pk2"],
  [
    "RENAME CONSTRAINT of an inherited constraint",
    family + "ALTER TABLE c RENAME CONSTRAINT pk TO pk2",
  ],
  ["DROP COLUMN of an inherited column", family + "ALTER TABLE c DROP COLUMN a"],
  [
    "DROP COLUMN IF EXISTS of an inherited column",
    family + "ALTER TABLE c DROP COLUMN IF EXISTS a",
  ],
  ["DROP COLUMN of a column inherited and declared", local + "ALTER TABLE c DROP COLUMN b"],
  ["DROP CONSTRAINT of an inherited constraint", family + "ALTER TABLE c DROP CONSTRAINT pk"],
  ["DROP NOT NULL of an inherited NOT NULL", family + "ALTER TABLE c ALTER COLUMN n DROP NOT NULL"],
  ["ONLY DROP EXPRESSION", generated + "ALTER TABLE ONLY p ALTER COLUMN g DROP EXPRESSION"],
  [
    "DROP EXPRESSION of an inherited column",
    generated + "ALTER TABLE c ALTER COLUMN g DROP EXPRESSION",
  ],
  [
    "ONLY VALIDATE CONSTRAINT",
    "CREATE TABLE p (a integer); ALTER TABLE p ADD CONSTRAINT v CHECK (a > 0) NOT VALID; CREATE TABLE c () INHERITS (p); ALTER TABLE ONLY p VALIDATE CONSTRAINT v",
  ],
  [
    "ALTER CONSTRAINT NO INHERIT of an inherited NOT NULL",
    "CREATE TABLE p (a integer CONSTRAINT pa NOT NULL); CREATE TABLE c () INHERITS (p); ALTER TABLE c ALTER CONSTRAINT pa NO INHERIT",
  ],
  [
    "a refusal on a descendant refuses the whole statement",
    "CREATE TABLE p (a integer); CREATE TABLE c (z text) INHERITS (p); ALTER TABLE p ADD COLUMN y integer, ADD COLUMN z integer",
  ],
];

/**
 * The recursive forms whose result `generate` cannot write yet (PGT-07-7): a child that declares a
 * column before the parent's added one, or a child column whose default, storage, compression or
 * constraint marks differ from its parent's.
 */
const writtenByGenerate = new Set([
  "ADD COLUMN",
  "ADD COLUMN with NOT NULL, a default and a CHECK",
  "ADD COLUMN merges with a child column",
  "ADD COLUMN name * ",
  "ONLY DROP COLUMN",
  "ONLY DROP NOT NULL",
  "ONLY SET DEFAULT",
  "SET DEFAULT on a child",
  "ONLY SET STORAGE",
  "SET COMPRESSION stays on the parent",
  "ONLY SET EXPRESSION",
  "ALTER CONSTRAINT NO INHERIT on a NOT NULL",
  "several actions in order",
  "DROP then ADD of a column",
]);

type Row = { readonly [key: string]: unknown };

/** The inheritance rows that a replayed model implies, as the catalog snapshot reports them. */
export const expectedRows = (model: DatabaseSchema) => {
  const inherits: Row[] = [];
  const columns = new Map<string, Row>();
  const constraints = new Map<string, Row>();
  for (const table of model.tables as readonly DatabaseTable[]) {
    const schema = table.identity.schema!;
    const parents = (table.options?.["postgresql:inherits"] ?? []) as readonly {
      readonly name: string;
      readonly schema: string;
    }[];
    parents.forEach((parent, at) =>
      inherits.push({
        parent: parent.name,
        parentSchema: parent.schema,
        position: at + 1,
        schema,
        table: table.name,
      }),
    );
    for (const column of table.columns) {
      const entry = column.constraints.find((item) => item.kind === "Inherited");
      columns.set(`${schema}.${table.name}.${column.name}`, {
        inheritCount: entry?.properties["count"] ?? 0,
        local: entry === undefined || entry.properties["local"] === true,
      });
    }
    for (const item of namedConstraints(table)) {
      if (item.kind !== "Check" && item.kind !== "NotNull") {
        continue;
      }
      const source =
        item.constraint ??
        table.columns
          .find((column) => column.name === item.column)
          ?.constraints.find((entry) => entry.kind === "NotNull");
      const count = source?.properties["inherited"];
      constraints.set(`${schema}.${table.name}.${item.name}`, {
        inheritCount: count ?? 0,
        local: count === undefined || source?.properties["local"] === true,
      });
    }
  }
  return { columns, constraints, inherits };
};

/** The inheritance facts of the catalog snapshot, in the shape of `expectedRows`. */
export const facts = (snapshot: Awaited<ReturnType<typeof catalogSnapshot>>) => ({
  columns: new Map(
    (snapshot.columns as readonly Row[]).map((row) => [
      `${row["schema"]}.${row["relation"]}.${row["name"]}`,
      { inheritCount: row["inheritCount"], local: row["local"] },
    ]),
  ),
  constraints: new Map(
    (snapshot.constraints as readonly Row[])
      .filter((row) => row["type"] === "c" || row["type"] === "n")
      .map((row) => [
        `${row["schema"]}.${row["table"]}.${row["name"]}`,
        { inheritCount: row["inheritCount"], local: row["local"] },
      ]),
  ),
  inherits: snapshot.inherits as readonly Row[],
});

export const inheritanceTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, writable] of [...forms, ...recursiveForms]) {
    native(`inheritance: ${name} replays as PostgreSQL's catalog and writes back`, () =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        const model = (await Effect.runPromise(replay(sql))) as DatabaseSchema;
        const expected = expectedRows(model);
        const actual = facts(direct);
        assert.deepEqual(expected.inherits, actual.inherits, `${sql}: pg_inherits`);
        // A table the model holds has the marks of the catalog; the snapshot may hold more tables.
        for (const [key, row] of expected.columns) {
          assert.deepEqual(actual.columns.get(key), row, `${sql}: column ${key}`);
        }
        for (const [key, row] of expected.constraints) {
          assert.deepEqual(actual.constraints.get(key), row, `${sql}: constraint ${key}`);
        }
        for (const key of actual.constraints.keys()) {
          assert.ok(
            expected.constraints.has(key) ||
              !(model.tables as readonly DatabaseTable[]).some((table) =>
                key.startsWith(`${table.identity.schema}.${table.name}.`),
              ),
            `${sql}: constraint ${key} of the catalog is not in the model`,
          );
        }
        if (writable === false || writtenByGenerate.has(name)) {
          return;
        }
        const written = await throughModel(sql);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  for (const [name, sql, sameMessage] of [...refusals, ...recursiveRefusals]) {
    native(`inheritance: ${name} is refused as PostgreSQL refuses it`, (t) =>
      server.withDatabase(async (client) => {
        // Some PostgreSQL builds (the Linux embedded one) lack lz4: they refuse the method itself first.
        if (sql.includes("lz4") && !(await supportsLz4(client))) {
          t.skip("this PostgreSQL build has no lz4 support");
          return;
        }
        const error = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (cause: unknown) => cause,
        )) as { code: string; detail?: string; message: string };
        const failure = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        const last = failure.diagnostics.at(-1)!;
        assert.ok(
          sameMessage === false ||
            last.message.endsWith(`: ${error.message}`) ||
            (error.detail !== undefined &&
              last.message.replaceAll("public.", "").endsWith(`: ${error.detail}`)),
          `${sql}: ${last.message} is not PostgreSQL's ${error.message} (${error.detail})`,
        );
        const expectedCode = {
          "2BP01": "DependentObject",
          "42701": "DuplicateColumn",
          "42809": last.code === "WrongObjectKind" ? "WrongObjectKind" : "IncompatibleChange",
          "42P01": last.code === "UndeclaredTable" ? "UndeclaredTable" : "IncompatibleChange",
        }[error.code];
        assert.equal(last.code, expectedCode ?? "IncompatibleChange", `${sql}: ${error.code}`);
      }),
    );
  }
};
