// Publications on PostgreSQL 18.7 (ADR 0073 Decision 11, PGC-08-3): `CREATE | ALTER | DROP
// PUBLICATION`, the relation-kind refusals, the deduplication, the column lists and row filters,
// the dependencies on columns, each with the engine's SQLSTATE and message; and the rows of
// `pg_publication`, `pg_publication_rel` and `pg_publication_namespace` against the model.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import type pg from "pg";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { withRoles } from "../declared-roles.ts";
import type { Native } from "./expand-contract.ts";
import { outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  /** Statements run before `sql`, on the engine and in the model; the base when absent. */
  readonly before?: string;
  /** Our diagnostic code, when we refuse. */
  readonly code?: string;
  /** What our message holds, when it is not the engine's. */
  readonly ours?: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const schemaDocument = document(schema, trivia);

const base = `CREATE TABLE t (a int, b int, c text, g int GENERATED ALWAYS AS (a + 1) STORED, v int GENERATED ALWAYS AS (a + 2) VIRTUAL);
  CREATE TABLE u (a int);
  CREATE TABLE p (a int, b int) PARTITION BY LIST (a); CREATE TABLE p1 PARTITION OF p FOR VALUES IN (1);
  CREATE TABLE par (a int, z int); CREATE TABLE chi (x int) INHERITS (par);
  CREATE SCHEMA s2; CREATE TABLE s2.w (a int);
  CREATE VIEW vw AS SELECT 1 AS a; CREATE MATERIALIZED VIEW mv AS SELECT 1 AS a; CREATE SEQUENCE sq;
  CREATE UNLOGGED TABLE ul (a int); CREATE TEMP TABLE tt (a int);
  CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w; CREATE FOREIGN TABLE ft (a int) SERVER s;`;
const withX = (sql: string) => `${base} CREATE PUBLICATION x ${sql};`;
const one = (sql: string, extra: Partial<Case> = {}): Case => ({ ...extra, sql });
const cannotAdd = (name: string, what: string): readonly [string, string] => [
  "22023",
  `cannot add relation "${name}" to publication. This operation is not supported for ${what}.`,
];
const columnListWithSchema = (name: string): readonly [string, string] => [
  "22023",
  `cannot use column list for relation "${name}" in publication "x". Column lists cannot be specified in publications containing FOR TABLES IN SCHEMA elements.`,
];
const allTables = (what: string): readonly [string, string] => [
  "55000",
  `publication "x" is defined as FOR ALL TABLES. ${what} cannot be added to or dropped from FOR ALL TABLES publications.`,
];
const refuses = (
  sql: string,
  refused: readonly [string, string],
  more: Partial<Case> = {},
): Case => ({ code: "IncompatibleChange", refused, sql, ...more });

const cases: readonly Case[] = [
  // CREATE: accepted forms.
  one("CREATE PUBLICATION x"),
  one(
    "CREATE PUBLICATION x FOR ALL TABLES WITH (publish = '', publish_via_partition_root = false)",
  ),
  one("CREATE PUBLICATION x FOR TABLE t, u, s2.w"),
  one("CREATE PUBLICATION x FOR TABLE par"),
  one("CREATE PUBLICATION x FOR TABLE ONLY par"),
  one("CREATE PUBLICATION x FOR TABLE par *"),
  one("CREATE PUBLICATION x FOR TABLE par, chi"),
  one("CREATE PUBLICATION x FOR TABLE p, p1"),
  one("CREATE PUBLICATION x FOR TABLE t (b, a)"),
  one("CREATE PUBLICATION x FOR TABLE t (a, b, c, g)"),
  one("CREATE PUBLICATION x FOR TABLE t (g)"),
  one("CREATE PUBLICATION x FOR TABLE t WHERE (a > 0 AND t.b < 3)"),
  one("CREATE PUBLICATION x FOR TABLE t WHERE (length(c) > 1 OR c LIKE 'y%')"),
  one("CREATE PUBLICATION x FOR TABLE t WHERE (a BETWEEN 1 AND 3 AND a = ANY (ARRAY[1, 2]))"),
  one("CREATE PUBLICATION x FOR TABLE par WHERE (a > 0)"),
  one("CREATE PUBLICATION x FOR TABLE t, t"),
  one("CREATE PUBLICATION x FOR TABLE t, ONLY t"),
  one("CREATE PUBLICATION x FOR TABLES IN SCHEMA CURRENT_SCHEMA, s2"),
  one("CREATE PUBLICATION x FOR TABLES IN SCHEMA s2, s2"),
  one("CREATE PUBLICATION x FOR TABLE t WHERE (a > 0), TABLES IN SCHEMA s2"),
  one("CREATE PUBLICATION x FOR TABLE p (a) WITH (publish_via_partition_root)"),
  one("CREATE PUBLICATION x FOR TABLE p1 (a)"),
  one("CREATE PUBLICATION x WITH (publish = 'Insert , UPDATE, insert')"),
  one(
    "CREATE PUBLICATION x WITH (publish_via_partition_root = 1, publish_generated_columns = stored)",
  ),
  one(
    "CREATE PUBLICATION x FOR ALL TABLES WITH (publish = insert, publish_via_partition_root = on)",
  ),
  // CREATE: refusals.
  refuses("CREATE PUBLICATION x FOR TABLE vw", cannotAdd("vw", "views")),
  refuses("CREATE PUBLICATION x FOR TABLE mv", cannotAdd("mv", "materialized views")),
  refuses("CREATE PUBLICATION x FOR TABLE sq", cannotAdd("sq", "sequences")),
  refuses("CREATE PUBLICATION x FOR TABLE ul", cannotAdd("ul", "unlogged tables")),
  refuses("CREATE PUBLICATION x FOR TABLE tt", cannotAdd("tt", "temporary tables")),
  refuses("CREATE PUBLICATION x FOR TABLE ft", cannotAdd("ft", "foreign tables")),
  {
    before: `${base} CREATE TABLE fpar (a int); CREATE FOREIGN TABLE fchi () INHERITS (fpar) SERVER s;`,
    code: "IncompatibleChange",
    refused: cannotAdd("fchi", "foreign tables"),
    sql: "CREATE PUBLICATION x FOR TABLE fpar",
  },
  {
    code: "UndeclaredTable",
    ours: 'relation "nosuch" does not exist',
    refused: ["42P01", 'relation "nosuch" does not exist'],
    sql: "CREATE PUBLICATION x FOR TABLE nosuch",
  },
  {
    code: "UndeclaredNamespace",
    ours: 'schema "nosuch" does not exist',
    refused: ["3F000", 'schema "nosuch" does not exist'],
    sql: "CREATE PUBLICATION x FOR TABLES IN SCHEMA nosuch",
  },
  {
    code: "UndeclaredColumn",
    ours: 'column "nosuch" of relation "t" does not exist',
    refused: ["42703", 'column "nosuch" of relation "t" does not exist'],
    sql: "CREATE PUBLICATION x FOR TABLE t (nosuch)",
  },
  refuses("CREATE PUBLICATION x FOR TABLE t (a, a)", [
    "42710",
    'duplicate column "a" in publication column list',
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE t (ctid)", [
    "42P10",
    'cannot use system column "ctid" in publication column list',
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE t (v)", [
    "42P10",
    'cannot use virtual generated column "v" in publication column list',
  ]),
  refuses(
    "CREATE PUBLICATION x FOR TABLE t (a), TABLES IN SCHEMA s2",
    columnListWithSchema("public.t"),
  ),
  refuses(
    "CREATE PUBLICATION x FOR TABLES IN SCHEMA s2, TABLE t (a)",
    columnListWithSchema("public.t"),
  ),
  refuses("CREATE PUBLICATION x FOR TABLE t WHERE (a > 0), t", [
    "42710",
    'conflicting or redundant WHERE clauses for table "t"',
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE t, t (a)", [
    "42710",
    'conflicting or redundant column lists for table "t"',
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE t (a), t", [
    "42710",
    'conflicting or redundant column lists for table "t"',
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE p (a)", [
    "22023",
    'cannot use column list for relation "public.p" in publication "x". Column lists cannot be specified for partitioned tables when publish_via_partition_root is false.',
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE p WHERE (a > 0)", [
    "22023",
    'cannot use publication WHERE clause for relation "p". WHERE clause cannot be used for a partitioned table when publish_via_partition_root is false.',
  ]),
  refuses("CREATE PUBLICATION x FOR TABLES IN SCHEMA pg_catalog", [
    "22023",
    'cannot add schema "pg_catalog" to publication. This operation is not supported for system schemas.',
  ]),
  {
    before: withX("FOR TABLE t"),
    code: "DuplicatePublication",
    ours: 'publication "x" already exists',
    refused: ["42710", 'publication "x" already exists'],
    sql: "CREATE PUBLICATION x",
  },
  // Row filters.
  refuses("CREATE PUBLICATION x FOR TABLE t WHERE (a)", [
    "42804",
    "argument of PUBLICATION WHERE must be type boolean, not type integer",
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE t WHERE (c)", [
    "42804",
    "argument of PUBLICATION WHERE must be type boolean, not type text",
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE t WHERE (random() > 0)", [
    "0A000",
    "invalid publication WHERE expression. User-defined or built-in mutable functions are not allowed.",
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE t WHERE (a > 0 AND now() > now())", [
    "0A000",
    "invalid publication WHERE expression. User-defined or built-in mutable functions are not allowed.",
  ]),
  {
    before: `${base} CREATE FUNCTION imm(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1';`,
    code: "IncompatibleChange",
    refused: [
      "0A000",
      "invalid publication WHERE expression. User-defined or built-in mutable functions are not allowed.",
    ],
    sql: "CREATE PUBLICATION x FOR TABLE t WHERE (imm(a) > 0)",
  },
  refuses("CREATE PUBLICATION x FOR TABLE t WHERE (a IN (SELECT a FROM u))", [
    "0A000",
    "invalid publication WHERE expression. Only columns, constants, built-in operators, built-in data types, built-in collations, and immutable built-in functions are allowed.",
  ]),
  refuses("CREATE PUBLICATION x FOR TABLE t WHERE (ctid IS NOT NULL)", [
    "0A000",
    "invalid publication WHERE expression. System columns are not allowed.",
  ]),
  {
    before: `${base} CREATE DOMAIN dm AS int; CREATE TABLE d (a dm);`,
    code: "IncompatibleChange",
    refused: ["0A000", "invalid publication WHERE expression. User-defined types are not allowed."],
    sql: "CREATE PUBLICATION x FOR TABLE d WHERE (a > 0)",
  },
  {
    code: "UndeclaredColumn",
    ours: "u",
    refused: ["42P01", 'missing FROM-clause entry for table "u"'],
    sql: "CREATE PUBLICATION x FOR TABLE t WHERE (u.a > 0)",
  },
  // Parameters: parse errors.
  ...(
    [
      ["publish = 'insert, bogus'", 'unrecognized value for publication option "publish": "bogus"'],
      ["bogus = 1", 'unrecognized publication parameter: "bogus"'],
      ["publish = 'insert', publish = 'update'", "conflicting or redundant options"],
      ["publish_via_partition_root = maybe", "publish_via_partition_root requires a Boolean value"],
      ["publish", "publish requires a parameter"],
    ] as const
  ).map(([parameters, text]): Case => ({
    code: "ParseError",
    refused: ["42601", text],
    sql: `CREATE PUBLICATION x WITH (${parameters})`,
  })),
  {
    code: "ParseError",
    refused: [
      "42601",
      'invalid value for publication parameter "publish_generated_columns": "bogus". Valid values are "none" and "stored".',
    ],
    sql: "CREATE PUBLICATION x WITH (publish_generated_columns = bogus)",
  },
  // ALTER PUBLICATION: objects.
  {
    before: withX("FOR TABLE t"),
    sql: "ALTER PUBLICATION x ADD TABLE u, TABLE ONLY par WHERE (a > 0)",
  },
  { before: withX("FOR TABLE t"), sql: "ALTER PUBLICATION x SET TABLE t, t" },
  { before: withX("FOR TABLE t"), sql: "ALTER PUBLICATION x SET TABLE t (a)" },
  { before: withX("FOR TABLE t"), sql: "ALTER PUBLICATION x SET TABLES IN SCHEMA s2" },
  { before: withX("FOR TABLE t, TABLES IN SCHEMA s2"), sql: "ALTER PUBLICATION x SET TABLE u" },
  {
    before: withX("FOR TABLE t, TABLES IN SCHEMA s2"),
    sql: "ALTER PUBLICATION x DROP TABLES IN SCHEMA s2",
  },
  {
    before: withX("FOR TABLE t WHERE (a > 0)"),
    sql: "ALTER PUBLICATION x ADD TABLES IN SCHEMA s2",
  },
  {
    before: withX("FOR TABLES IN SCHEMA s2"),
    sql: "ALTER PUBLICATION x ADD TABLE t WHERE (a > 0)",
  },
  { before: withX("FOR TABLE par"), sql: "ALTER PUBLICATION x DROP TABLE ONLY par" },
  { before: withX("FOR TABLE par"), sql: "ALTER PUBLICATION x DROP TABLE par" },
  { before: withX("FOR TABLE par"), sql: "ALTER PUBLICATION x DROP TABLE chi" },
  { before: withX("FOR TABLE chi"), sql: "ALTER PUBLICATION x ADD TABLE ONLY par" },
  { before: withX("FOR TABLE p"), sql: "ALTER PUBLICATION x ADD TABLE p1" },
  {
    before: withX("FOR TABLES IN SCHEMA public"),
    sql: "ALTER PUBLICATION x DROP TABLES IN SCHEMA CURRENT_SCHEMA",
  },
  {
    before: withX("FOR TABLE t"),
    sql: "ALTER PUBLICATION x ADD TABLE ONLY chi, TABLES IN SCHEMA s2",
  },
  refuses(
    "ALTER PUBLICATION x ADD TABLE t",
    ["42710", 'relation "t" is already member of publication "x"'],
    { before: withX("FOR TABLE t") },
  ),
  refuses(
    "ALTER PUBLICATION x ADD TABLE par",
    ["42710", 'relation "chi" is already member of publication "x"'],
    { before: withX("FOR TABLE chi") },
  ),
  refuses(
    "ALTER PUBLICATION x ADD TABLES IN SCHEMA public",
    ["42710", 'schema "public" is already member of publication "x"'],
    { before: withX("FOR TABLES IN SCHEMA public") },
  ),
  refuses(
    "ALTER PUBLICATION x ADD TABLES IN SCHEMA s2",
    [
      "22023",
      'cannot add schema to publication "x". Schemas cannot be added if any tables that specify a column list are already part of the publication.',
    ],
    { before: withX("FOR TABLE t (a)") },
  ),
  refuses("ALTER PUBLICATION x ADD TABLE t (a)", columnListWithSchema("public.t"), {
    before: withX("FOR TABLES IN SCHEMA s2"),
  }),
  refuses("ALTER PUBLICATION x ADD TABLE vw", cannotAdd("vw", "views"), {
    before: withX("FOR TABLE t"),
  }),
  refuses(
    "ALTER PUBLICATION x DROP TABLE u",
    ["42704", 'relation "u" is not part of the publication'],
    { before: withX("FOR TABLE t") },
  ),
  refuses(
    "ALTER PUBLICATION x DROP TABLE p1",
    ["42704", 'relation "p1" is not part of the publication'],
    { before: withX("FOR TABLE p") },
  ),
  refuses(
    "ALTER PUBLICATION x DROP TABLES IN SCHEMA s2",
    ["42704", 'tables from schema "s2" are not part of the publication'],
    { before: withX("FOR TABLE t") },
  ),
  refuses("ALTER PUBLICATION x ADD TABLE t", allTables("Tables"), {
    before: withX("FOR ALL TABLES"),
  }),
  refuses("ALTER PUBLICATION x SET TABLE t", allTables("Tables"), {
    before: withX("FOR ALL TABLES"),
  }),
  refuses("ALTER PUBLICATION x DROP TABLE t", allTables("Tables"), {
    before: withX("FOR ALL TABLES"),
  }),
  refuses("ALTER PUBLICATION x ADD TABLES IN SCHEMA s2", allTables("Schemas"), {
    before: withX("FOR ALL TABLES"),
  }),
  {
    before: withX("FOR TABLE t"),
    code: "UndeclaredTable",
    refused: ["42P01", 'relation "nosuch" does not exist'],
    sql: "ALTER PUBLICATION x ADD TABLE nosuch",
  },
  {
    before: withX("FOR TABLE t"),
    code: "ParseError",
    refused: ["42601", "column list must not be specified in ALTER PUBLICATION ... DROP"],
    sql: "ALTER PUBLICATION x DROP TABLE t (a)",
  },
  {
    before: withX("FOR TABLE t"),
    code: "ParseError",
    refused: ["42601", "cannot use a WHERE clause when removing a table from a publication"],
    sql: "ALTER PUBLICATION x DROP TABLE t WHERE (a > 1)",
  },
  // ALTER PUBLICATION: parameters, owner, rename; DROP PUBLICATION.
  { before: withX("FOR ALL TABLES"), sql: "ALTER PUBLICATION x SET (publish = 'insert')" },
  {
    before: withX("FOR TABLE t"),
    sql: "ALTER PUBLICATION x SET (publish = '', publish_generated_columns = stored)",
  },
  { before: withX("FOR TABLE t"), sql: "ALTER PUBLICATION x OWNER TO CURRENT_USER" },
  { before: withX(""), sql: "ALTER PUBLICATION x RENAME TO y" },
  refuses(
    "ALTER PUBLICATION x SET (publish_via_partition_root = false)",
    [
      "22023",
      'cannot set parameter "publish_via_partition_root" to false for publication "x". The publication contains a column list for partitioned table "p", which is not allowed when "publish_via_partition_root" is false.',
    ],
    { before: withX("FOR TABLE p (a) WITH (publish_via_partition_root)") },
  ),
  {
    before: withX(""),
    code: "DuplicatePublication",
    refused: ["42710", 'publication "x" already exists'],
    sql: "ALTER PUBLICATION x RENAME TO x",
  },
  {
    code: "UndeclaredPublication",
    ours: 'publication "nosuch" does not exist',
    refused: ["42704", 'publication "nosuch" does not exist'],
    sql: "ALTER PUBLICATION nosuch RENAME TO y",
  },
  { before: withX(""), sql: "DROP PUBLICATION x" },
  { before: withX(""), sql: "DROP PUBLICATION IF EXISTS nosuch, x CASCADE" },
  { before: `${withX("")} CREATE PUBLICATION y;`, sql: "DROP PUBLICATION x, y, x RESTRICT" },
  {
    before: withX(""),
    code: "UndeclaredPublication",
    ours: 'publication "nosuch" does not exist',
    refused: ["42704", 'publication "nosuch" does not exist'],
    sql: "DROP PUBLICATION x, nosuch",
  },
  // Dependencies on columns, tables and schemas (Decision 11.3).
  { before: withX("FOR TABLE t (a, b)"), sql: "ALTER TABLE t DROP COLUMN c" },
  {
    before: withX("FOR TABLE t (a, b)"),
    code: "DependentObject",
    ours: "publication of table t in publication x depends on column b",
    refused: [
      "2BP01",
      "cannot drop column b of table t because other objects depend on it. publication of table t in publication x depends on column b of table t",
    ],
    sql: "ALTER TABLE t DROP COLUMN b",
  },
  {
    before: withX("FOR TABLE t WHERE (b > 0)"),
    code: "DependentObject",
    ours: "publication of table t in publication x depends on column b",
    refused: [
      "2BP01",
      "cannot drop column b of table t because other objects depend on it. publication of table t in publication x depends on column b of table t",
    ],
    sql: "ALTER TABLE t DROP COLUMN b",
  },
  { before: withX("FOR TABLE t (a, b)"), sql: "ALTER TABLE t DROP COLUMN b CASCADE" },
  {
    before: `${withX("FOR TABLE t (a, b)")} CREATE PUBLICATION y FOR TABLE t (a, c);`,
    sql: "ALTER TABLE t DROP COLUMN b CASCADE",
  },
  { before: withX("FOR TABLE par WHERE (a > 0)"), sql: "ALTER TABLE par DROP COLUMN a CASCADE" },
  {
    before: withX("FOR TABLE t WHERE (b > 0)"),
    code: "IncompatibleChange",
    ours: 'publication of table t in publication x depends on column "b"',
    refused: [
      "0A000",
      'cannot alter type of a column used by a publication WHERE clause. publication of table t in publication x depends on column "b"',
    ],
    sql: "ALTER TABLE t ALTER COLUMN b TYPE bigint",
  },
  {
    before: withX("FOR TABLE t (a, b)"),
    code: "IncompatibleChange",
    ours: 'publication of table t in publication x depends on column "b"',
    refused: [
      "0A000",
      'cannot alter type of a column used by a publication WHERE clause. publication of table t in publication x depends on column "b"',
    ],
    sql: "ALTER TABLE t ALTER COLUMN b TYPE bigint",
  },
  {
    before: withX("FOR TABLE t WHERE (b > 0)"),
    sql: "ALTER TABLE t ALTER COLUMN c TYPE varchar(5)",
  },
  { before: withX("FOR TABLE t (a, b) WHERE (a > 0)"), sql: "ALTER TABLE t RENAME COLUMN b TO bb" },
  {
    before: withX("FOR TABLE t WHERE (t.a > 0 AND b < 5)"),
    sql: "ALTER TABLE t RENAME COLUMN a TO aa",
  },
  { before: withX("FOR TABLE t WHERE (t.a > 0)"), sql: "ALTER TABLE t RENAME TO t2" },
  { before: withX("FOR TABLE t (a, b)"), sql: "ALTER TABLE t SET SCHEMA s2" },
  { before: withX("FOR TABLE t"), sql: "DROP TABLE t" },
  { before: withX("FOR TABLE t, u"), sql: "DROP TABLE t, u" },
  { before: withX("FOR TABLES IN SCHEMA s2"), sql: "ALTER SCHEMA s2 RENAME TO s3" },
  { before: withX("FOR TABLES IN SCHEMA s2"), sql: "DROP TABLE s2.w" },
  { before: withX("FOR TABLES IN SCHEMA s2"), sql: "DROP SCHEMA s2 CASCADE" },
  {
    before: withX("FOR TABLE t"),
    code: "IncompatibleChange",
    refused: [
      "55000",
      'cannot change table "t" to unlogged because it is part of a publication. Unlogged relations cannot be replicated.',
    ],
    sql: "ALTER TABLE t SET UNLOGGED",
  },
  { before: withX("FOR ALL TABLES"), sql: "ALTER TABLE t SET UNLOGGED" },
];

export const effects = (sql: string) => {
  const parsed = Effect.runSync(Effect.result(schemaDocument.decode(withRoles(sql))));
  if (Result.isFailure(parsed)) {
    return { model: undefined, refusals: [["ParseError", String(parsed.failure)]] };
  }
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parsed.success)));
  return Result.isSuccess(result)
    ? { model: result.success, refusals: [] as string[][] }
    : {
        model: undefined,
        refusals: (result.failure as SchemaDiffError).diagnostics.map((item) => [
          item.code,
          item.message,
        ]),
      };
};

/** `pg_publication*` of the engine, as the model gives it; the filters are told by presence. */
const catalogRows = async (client: pg.Client, text = false): Promise<readonly string[]> => {
  const publications = await client.query(
    `SELECT p.oid, p.pubname, p.puballtables, p.pubinsert, p.pubupdate, p.pubdelete, p.pubtruncate,
            p.pubviaroot, p.pubgencols
       FROM pg_publication p ORDER BY p.pubname`,
  );
  const rows: string[] = [];
  for (const row of publications.rows) {
    const tables = await client.query(
      `SELECT n.nspname AS schema, c.relname AS name,
              (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attnum = ANY (r.prattrs)) AS columns,
              pg_get_expr(r.prqual, r.prrelid) AS "where"
         FROM pg_publication_rel r JOIN pg_class c ON c.oid = r.prrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE r.prpubid = $1 ORDER BY n.nspname, c.relname`,
      [row.oid],
    );
    const schemas = await client.query(
      `SELECT n.nspname FROM pg_publication_namespace s JOIN pg_namespace n ON n.oid = s.pnnspid
        WHERE s.pnpubid = $1 ORDER BY n.nspname`,
      [row.oid],
    );
    rows.push(
      JSON.stringify({
        all: row.puballtables,
        generated: row.pubgencols,
        name: row.pubname,
        publish: `${+row.pubinsert}${+row.pubupdate}${+row.pubdelete}${+row.pubtruncate}`,
        schemas: schemas.rows.map((item) => item.nspname),
        tables: tables.rows.map((item) => ({
          columns: item.columns ?? null,
          name: item.name,
          schema: item.schema,
          where: text ? item.where : item.where !== null,
        })),
        viaRoot: row.pubviaroot,
      }),
    );
  }
  return rows;
};

/** The same rows from the model. */
const modelRows = (model: DatabaseSchema): readonly string[] =>
  (model.publications ?? [])
    .toSorted((left, right) => (left.name < right.name ? -1 : 1))
    .map((item) => {
      const definition = item.definition as Record<string, unknown>;
      const publish = (definition["postgresql:publish"] as readonly string[] | undefined) ?? [
        "insert",
        "update",
        "delete",
        "truncate",
      ];
      return JSON.stringify({
        all: definition["postgresql:allTables"] === true,
        generated: definition["postgresql:generatedColumns"] === "stored" ? "s" : "n",
        name: item.name,
        publish: ["insert", "update", "delete", "truncate"]
          .map((action) => (publish.includes(action) ? 1 : 0))
          .join(""),
        schemas: definition["postgresql:schemas"] ?? [],
        tables: (
          (definition["postgresql:tables"] ?? []) as readonly {
            columns?: readonly string[];
            name: string;
            schema: string;
            where?: unknown;
          }[]
        ).map((table) => ({
          columns: table.columns ?? null,
          name: table.name,
          schema: table.schema,
          where: table.where !== undefined,
        })),
        viaRoot: definition["postgresql:viaRoot"] === true,
      });
    });

const rowSets = [
  `${base} CREATE PUBLICATION a; CREATE PUBLICATION b FOR ALL TABLES WITH (publish = 'insert, truncate', publish_via_partition_root)`,
  `${base} CREATE PUBLICATION a FOR TABLE t (b, a), par WHERE (a > 0), s2.w, TABLE p1 (a) WITH (publish_generated_columns = stored)`,
  `${base} CREATE PUBLICATION a FOR TABLE p (a, b) WITH (publish_via_partition_root); CREATE PUBLICATION b FOR TABLES IN SCHEMA s2, public, TABLE t WHERE (c IS NOT NULL)`,
  `${base} CREATE PUBLICATION a FOR TABLE t, u, chi; ALTER PUBLICATION a DROP TABLE u; ALTER PUBLICATION a ADD TABLE ONLY par, TABLES IN SCHEMA s2; ALTER PUBLICATION a SET (publish = 'update'); ALTER PUBLICATION a RENAME TO a2; ALTER PUBLICATION a2 OWNER TO CURRENT_USER`,
  `${base} CREATE PUBLICATION a FOR TABLE t (a, b), u; ALTER TABLE t RENAME COLUMN b TO bb; ALTER TABLE t RENAME TO t2; ALTER TABLE t2 SET SCHEMA s2; ALTER TABLE u RENAME TO u2`,
  `${base} CREATE PUBLICATION a FOR TABLE t WHERE (t.a > 0 AND b < 5); ALTER TABLE t RENAME COLUMN a TO aa; ALTER TABLE t RENAME TO t2`,
  `${base} CREATE PUBLICATION a FOR TABLE t (a, b), u; CREATE PUBLICATION b FOR TABLE t (a, c); ALTER TABLE t DROP COLUMN b CASCADE; DROP TABLE u`,
  `${base} CREATE PUBLICATION a FOR TABLES IN SCHEMA s2; CREATE PUBLICATION b FOR TABLES IN SCHEMA s2, public; ALTER SCHEMA s2 RENAME TO s3; DROP SCHEMA s3 CASCADE`,
];

/** A data statement on a published table (Decision 11.4): the engine's refusal and ours. */
interface DataCase {
  readonly before: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}
const dataBase = `CREATE TABLE nr (a int NOT NULL, b int, c int); CREATE TABLE pk (a int PRIMARY KEY, b int, c int);
  CREATE UNLOGGED TABLE ul (a int); CREATE TEMP TABLE tmp (a int); CREATE TABLE ins (a int);
  CREATE UNIQUE INDEX nr_a ON nr (a);
  CREATE TABLE p (a int, b int) PARTITION BY LIST (a); CREATE TABLE p1 PARTITION OF p FOR VALUES IN (1);
  CREATE TABLE pp (a int PRIMARY KEY, b int) PARTITION BY LIST (a); CREATE TABLE pp1 PARTITION OF pp FOR VALUES IN (1);
  CREATE VIEW v AS SELECT a, b FROM nr; CREATE SCHEMA s2; CREATE TABLE s2.w (a int);`;
const noIdentity = (name: string, verb: "delete" | "update"): readonly [string, string] => [
  "55000",
  verb === "update"
    ? `cannot update table "${name}" because it does not have a replica identity and publishes updates`
    : `cannot delete from table "${name}" because it does not have a replica identity and publishes deletes`,
];
const badFilter = (name: string, verb: "delete" | "update"): readonly [string, string] => [
  "42P10",
  `cannot ${verb === "update" ? "update" : "delete from"} table "${name}". Column used in the publication WHERE expression is not part of the replica identity.`,
];
const badColumns = (name: string, verb: "delete" | "update"): readonly [string, string] => [
  "42P10",
  `cannot ${verb === "update" ? "update" : "delete from"} table "${name}". Column list used by the publication does not cover the replica identity.`,
];
const on = (publication: string, sql: string, refused?: readonly [string, string]): DataCase => ({
  before: `${dataBase} ${publication};`,
  ...(refused === undefined ? {} : { refused }),
  sql,
});
const all = "CREATE PUBLICATION x FOR ALL TABLES";
const dataCases: readonly DataCase[] = [
  on(all, "UPDATE nr SET b = 1", noIdentity("nr", "update")),
  on(all, "UPDATE nr SET b = 1 WHERE false", noIdentity("nr", "update")),
  on(all, "DELETE FROM nr", noIdentity("nr", "delete")),
  on(all, "DELETE FROM nr WHERE false", noIdentity("nr", "delete")),
  on(all, "UPDATE pk SET b = 1"),
  on(all, "DELETE FROM pk"),
  on(all, "INSERT INTO nr VALUES (1)"),
  on(all, "INSERT INTO nr VALUES (1) ON CONFLICT DO NOTHING"),
  on(
    all,
    "INSERT INTO nr VALUES (1) ON CONFLICT (a) DO UPDATE SET b = 1",
    noIdentity("nr", "update"),
  ),
  on(
    all,
    "INSERT INTO nr SELECT 1 WHERE false ON CONFLICT (a) DO UPDATE SET b = 1",
    noIdentity("nr", "update"),
  ),
  on(all, "INSERT INTO pk VALUES (1) ON CONFLICT (a) DO UPDATE SET b = 1"),
  on(
    all,
    "MERGE INTO nr USING pk ON nr.a = pk.a WHEN MATCHED THEN UPDATE SET b = 1",
    noIdentity("nr", "update"),
  ),
  on(
    all,
    "MERGE INTO nr USING pk ON nr.a = pk.a WHEN MATCHED THEN DELETE",
    noIdentity("nr", "delete"),
  ),
  on(
    all,
    "MERGE INTO nr USING pk ON nr.a = pk.a WHEN MATCHED AND false THEN DELETE",
    noIdentity("nr", "delete"),
  ),
  on(all, "MERGE INTO nr USING pk ON nr.a = pk.a WHEN NOT MATCHED THEN INSERT (a) VALUES (pk.a)"),
  on(
    all,
    "MERGE INTO nr USING pk ON nr.a = pk.a WHEN MATCHED THEN DO NOTHING WHEN NOT MATCHED THEN INSERT (a) VALUES (pk.a)",
  ),
  on(all, "TRUNCATE nr"),
  on(all, "SELECT * FROM nr FOR UPDATE"),
  on(all, "UPDATE ul SET a = 1"),
  on(all, "UPDATE tmp SET a = 1"),
  on(all, "UPDATE v SET b = 1", noIdentity("nr", "update")),
  on(all, "DELETE FROM v", noIdentity("nr", "delete")),
  on(
    all,
    "WITH x AS (UPDATE nr SET b = 1 RETURNING a) SELECT * FROM x",
    noIdentity("nr", "update"),
  ),
  on(
    all,
    "WITH x AS (DELETE FROM nr RETURNING a) INSERT INTO ins SELECT a FROM x",
    noIdentity("nr", "delete"),
  ),
  on(all, "WITH x AS (SELECT 1) UPDATE nr SET b = 1", noIdentity("nr", "update")),
  on(all, "UPDATE p SET b = 1", noIdentity("p1", "update")),
  on(all, "DELETE FROM p", noIdentity("p1", "delete")),
  on(all, "UPDATE pp SET b = 1"),
  on(all, "INSERT INTO p VALUES (1) ON CONFLICT DO NOTHING"),
  // Other publications and actions.
  on("CREATE PUBLICATION x FOR TABLE nr", "UPDATE nr SET b = 1", noIdentity("nr", "update")),
  on("CREATE PUBLICATION x FOR TABLE nr", "UPDATE pk SET b = 1"),
  on(
    "CREATE PUBLICATION x FOR TABLES IN SCHEMA s2",
    "UPDATE s2.w SET a = 1",
    noIdentity("w", "update"),
  ),
  on("CREATE PUBLICATION x FOR TABLES IN SCHEMA s2", "UPDATE nr SET b = 1"),
  on(
    "CREATE PUBLICATION x FOR ALL TABLES WITH (publish = 'insert, truncate')",
    "UPDATE nr SET b = 1",
  ),
  on("CREATE PUBLICATION x FOR ALL TABLES WITH (publish = 'insert, update')", "DELETE FROM nr"),
  on(
    "CREATE PUBLICATION x FOR ALL TABLES WITH (publish = 'insert, update')",
    "UPDATE nr SET b = 1",
    noIdentity("nr", "update"),
  ),
  on("CREATE PUBLICATION x FOR ALL TABLES WITH (publish = 'delete')", "UPDATE nr SET b = 1"),
  on(
    `${all}; CREATE PUBLICATION y FOR TABLE nr WITH (publish = 'insert')`,
    "UPDATE nr SET b = 1",
    noIdentity("nr", "update"),
  ),
  // Replica identities.
  {
    before: `${dataBase} ${all}; ALTER TABLE nr REPLICA IDENTITY USING INDEX nr_a;`,
    sql: "UPDATE nr SET b = 1",
  },
  { before: `${dataBase} ${all}; ALTER TABLE nr REPLICA IDENTITY FULL;`, sql: "DELETE FROM nr" },
  {
    before: `${dataBase} ${all}; ALTER TABLE pk REPLICA IDENTITY NOTHING;`,
    refused: noIdentity("pk", "update"),
    sql: "UPDATE pk SET b = 1",
  },
  {
    before: `${dataBase} ${all}; ALTER TABLE nr REPLICA IDENTITY USING INDEX nr_a; ALTER TABLE nr REPLICA IDENTITY DEFAULT;`,
    refused: noIdentity("nr", "update"),
    sql: "UPDATE nr SET b = 1",
  },
  {
    before: `${dataBase} CREATE TABLE dk (a int, b int, PRIMARY KEY (a) DEFERRABLE); ${all};`,
    refused: noIdentity("dk", "update"),
    sql: "UPDATE dk SET b = 1",
  },
  {
    before: `${dataBase} ${all}; ALTER TABLE p1 REPLICA IDENTITY FULL;`,
    sql: "UPDATE p SET b = 1",
  },
  {
    before: `${dataBase} ${all}; ALTER TABLE p REPLICA IDENTITY FULL;`,
    refused: noIdentity("p1", "update"),
    sql: "UPDATE p SET b = 1",
  },
  // Row filters and column lists.
  on(
    "CREATE PUBLICATION x FOR TABLE pk WHERE (b > 0)",
    "UPDATE pk SET c = 1",
    badFilter("pk", "update"),
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE pk WHERE (b > 0)",
    "DELETE FROM pk",
    badFilter("pk", "delete"),
  ),
  on("CREATE PUBLICATION x FOR TABLE pk WHERE (a > 0)", "UPDATE pk SET c = 1"),
  on(
    "CREATE PUBLICATION x FOR TABLE pk WHERE (b > 0) WITH (publish = 'insert')",
    "UPDATE pk SET c = 1",
  ),
  on("CREATE PUBLICATION x FOR TABLE pk WHERE (b > 0) WITH (publish = 'update')", "DELETE FROM pk"),
  on(
    "CREATE PUBLICATION x FOR TABLE pk WHERE (b > 0) WITH (publish = 'delete')",
    "UPDATE pk SET c = 1",
  ),
  on(
    `CREATE PUBLICATION x FOR TABLE pk WHERE (b > 0) WITH (publish = 'delete'); CREATE PUBLICATION y FOR TABLE pk`,
    "UPDATE pk SET c = 1",
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE nr WHERE (a > 0)",
    "UPDATE nr SET b = 1",
    badFilter("nr", "update"),
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE nr WHERE (true)",
    "UPDATE nr SET b = 1",
    noIdentity("nr", "update"),
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE nr WHERE (b > 0)",
    "UPDATE nr SET b = 1",
    badFilter("nr", "update"),
  ),
  {
    before: `${dataBase} CREATE PUBLICATION x FOR TABLE nr WHERE (b > 0); ALTER TABLE nr REPLICA IDENTITY FULL;`,
    sql: "UPDATE nr SET c = 1",
  },
  {
    before: `${dataBase} CREATE PUBLICATION x FOR TABLE nr WHERE (b > 0); ALTER TABLE nr REPLICA IDENTITY USING INDEX nr_a;`,
    refused: badFilter("nr", "update"),
    sql: "UPDATE nr SET c = 1",
  },
  on("CREATE PUBLICATION x FOR TABLE pk (b)", "UPDATE pk SET c = 1", badColumns("pk", "update")),
  on("CREATE PUBLICATION x FOR TABLE pk (b)", "DELETE FROM pk", badColumns("pk", "delete")),
  on("CREATE PUBLICATION x FOR TABLE pk (a, b)", "UPDATE pk SET c = 1"),
  on("CREATE PUBLICATION x FOR TABLE pk (b) WITH (publish = 'insert')", "UPDATE pk SET c = 1"),
  on("CREATE PUBLICATION x FOR TABLE pk (b) WITH (publish = 'delete')", "UPDATE pk SET c = 1"),
  on("CREATE PUBLICATION x FOR TABLE nr (b)", "UPDATE nr SET c = 1", noIdentity("nr", "update")),
  {
    before: `${dataBase} CREATE PUBLICATION x FOR TABLE nr (a, b); ALTER TABLE nr REPLICA IDENTITY FULL;`,
    refused: badColumns("nr", "update"),
    sql: "UPDATE nr SET c = 1",
  },
  {
    before: `${dataBase} CREATE PUBLICATION x FOR TABLE nr (a, b, c); ALTER TABLE nr REPLICA IDENTITY FULL;`,
    refused: badColumns("nr", "update"),
    sql: "UPDATE nr SET c = 1",
  },
  // Partitions.
  on("CREATE PUBLICATION x FOR TABLE p", "UPDATE p SET b = 1", noIdentity("p1", "update")),
  on(
    "CREATE PUBLICATION x FOR TABLE p WITH (publish_via_partition_root)",
    "UPDATE p SET b = 1",
    noIdentity("p1", "update"),
  ),
  on("CREATE PUBLICATION x FOR TABLE p1", "UPDATE p SET b = 1", noIdentity("p1", "update")),
  on("CREATE PUBLICATION x FOR TABLE p1", "UPDATE p1 SET b = 1", noIdentity("p1", "update")),
  on("CREATE PUBLICATION x FOR TABLE p1 WHERE (b > 0)", "UPDATE pp SET b = 1"),
  on(
    "CREATE PUBLICATION x FOR TABLE pp1 WHERE (b > 0)",
    "UPDATE pp1 SET b = 1",
    badFilter("pp1", "update"),
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE pp1 WHERE (b > 0)",
    "UPDATE pp SET b = 1",
    badFilter("pp1", "update"),
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE pp WHERE (b > 0) WITH (publish_via_partition_root)",
    "UPDATE pp SET b = 1",
    badFilter("pp1", "update"),
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE pp (b) WITH (publish_via_partition_root)",
    "UPDATE pp SET b = 1",
    badColumns("pp1", "update"),
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE pp (a) WITH (publish_via_partition_root)",
    "UPDATE pp SET b = 1",
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE pp WHERE (a > 0), pp1 WHERE (b > 0) WITH (publish_via_partition_root)",
    "UPDATE pp SET b = 1",
  ),
  on(
    "CREATE PUBLICATION x FOR TABLE pp1 WHERE (b > 0) WITH (publish_via_partition_root)",
    "UPDATE pp SET b = 1",
    badFilter("pp1", "update"),
  ),
  {
    before: `${dataBase} CREATE TABLE q (a int, b int) PARTITION BY LIST (a); CREATE TABLE q1 PARTITION OF q FOR VALUES IN (1); CREATE UNIQUE INDEX ON q (a); ${all};`,
    refused: noIdentity("q1", "update"),
    sql: "INSERT INTO q VALUES (1) ON CONFLICT (a) DO UPDATE SET b = 1",
  },
  // Rules and functions.
  {
    before: `${dataBase} ${all}; CREATE RULE r AS ON INSERT TO ins DO ALSO UPDATE nr SET b = 1;`,
    refused: noIdentity("nr", "update"),
    sql: "INSERT INTO ins VALUES (1)",
  },
  {
    before: `${dataBase} ${all}; CREATE RULE r AS ON UPDATE TO nr DO INSTEAD INSERT INTO ins VALUES (1);`,
    sql: "UPDATE nr SET b = 1",
  },
  {
    before: `${dataBase} ${all}; CREATE RULE r AS ON UPDATE TO nr DO ALSO INSERT INTO ins VALUES (1);`,
    refused: noIdentity("nr", "update"),
    sql: "UPDATE nr SET b = 1",
  },
  {
    before: `${dataBase} ${all}; CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC UPDATE nr SET b = 1; END;`,
    sql: "SELECT 1",
  },
  {
    before: `${dataBase} ${all}; CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC UPDATE nr SET b = 1; END;`,
    refused: noIdentity("nr", "update"),
    sql: "SELECT f()",
  },
  {
    before: `${dataBase} ${all}; CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC DELETE FROM nr; END; CREATE FUNCTION g() RETURNS void LANGUAGE sql BEGIN ATOMIC SELECT f(); END;`,
    refused: noIdentity("nr", "delete"),
    sql: "SELECT g()",
  },
];

export const publicationTests = (native: Native, server: NativeServer): void => {
  native("publications: acceptance and messages match the engine", async () => {
    const failures: string[] = [];
    for (const item of cases) {
      try {
        const before = `${item.before ?? base};`;
        await server.withDatabase(async (client) => {
          await client.query(before);
          const engine = await outcome(client, item.sql);
          const ours = effects(`${before}${item.sql}`);
          if (item.refused === undefined) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            return;
          }
          assert.deepEqual(
            engine && [engine.code, engine.text],
            item.refused,
            `engine refuses ${item.sql}`,
          );
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${item.sql}`);
          assert.equal(first[0], item.code, item.sql);
          if (item.code !== "ParseError") {
            assert.ok(first[1]!.includes(item.ours ?? item.refused[1]), `${item.sql}: ${first[1]}`);
          }
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .filter(
              (line) =>
                line.startsWith("+ ") ||
                line.startsWith("- ") ||
                line.includes("accepts") ||
                line.includes("refuses"),
            )
            .slice(0, 6)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("publications: data statements without a usable replica identity", async () => {
    const failures: string[] = [];
    for (const item of dataCases) {
      try {
        await server.withDatabase(async (client) => {
          await client.query(item.before);
          const engine = await outcome(client, item.sql);
          const ours = effects(`${item.before} ${item.sql}`);
          if (item.refused === undefined) {
            assert.equal(
              engine,
              undefined,
              `engine accepts ${item.sql}: ${JSON.stringify(engine)}`,
            );
            assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            return;
          }
          assert.deepEqual(
            engine && [engine.code, engine.text],
            item.refused,
            `engine refuses ${item.sql}: ${JSON.stringify(engine)}`,
          );
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${item.sql}`);
          assert.equal(first[0], "IncompatibleChange", item.sql);
          assert.ok(first[1]!.includes(item.refused[1]), `${item.sql}: ${first[1]}`);
        });
      } catch (error) {
        failures.push(
          `${item.sql} [${item.before.slice(dataBase.length, dataBase.length + 120)}]: ${String(
            (error as Error).message,
          )
            .split("\n")
            .filter((line) => /accepts|refuses/.test(line))
            .slice(0, 4)
            .join(" | ")}`,
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("publications: the model holds the rows of pg_publication*", async () => {
    const failures: string[] = [];
    const run = async (sql: string) => {
      try {
        await server.withDatabase(async (client) => {
          await client.query(`${sql};`);
          const { model, refusals } = effects(sql);
          const tail = sql.slice(base.length);
          if (refusals.length > 0) {
            failures.push(`${tail}: model refuses ${JSON.stringify(refusals)}`);
            return;
          }
          const expected = JSON.stringify(await catalogRows(client));
          const actual = JSON.stringify(modelRows(model!));
          if (actual !== expected) {
            failures.push(`${tail}\n  model  ${actual}\n  engine ${expected}`);
          }
        });
      } catch (error) {
        failures.push(String((error as Error).message).slice(0, 300));
      }
    };
    for (const sql of rowSets) {
      await run(sql);
    }
    for (const item of cases.filter((entry) => entry.refused === undefined)) {
      await run(`${item.before ?? base}; ${item.sql}`);
    }
    assert.deepEqual(failures, []);
  });

  native("publications: the written model creates the same publications", async () => {
    const failures: string[] = [];
    for (const sql of rowSets) {
      try {
        const { model, refusals } = effects(sql);
        if (model === undefined) {
          failures.push(`${sql.slice(base.length)}: model refuses ${JSON.stringify(refusals)}`);
          continue;
        }
        const statements = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(model))));
        const written = Effect.runSync(schemaDocument.encode(statements));
        await server.withDatabase(async (client) => {
          await client.query(`${sql};`);
          const expected = await catalogRows(client, true);
          const restored = await server.withDatabase(async (other) => {
            await other.query(written);
            return catalogRows(other, true);
          });
          if (JSON.stringify(restored) !== JSON.stringify(expected)) {
            failures.push(
              `${written.slice(-400)}\n  written ${JSON.stringify(restored)}\n  engine  ${JSON.stringify(expected)}`,
            );
          }
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 6)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("publications: the members of an external publication", async () => {
    // The publication exists before the schema: a setup script creates it, the document declares it.
    const setup = `${base} CREATE PUBLICATION ext;`;
    const model = (sql: string) => effects(`DECLARE EXTERNAL PUBLICATION ext; ${base} ${sql}`);
    const failures: string[] = [];
    const cases: readonly (readonly [string, readonly [string, string] | undefined, string?])[] = [
      ["ALTER PUBLICATION ext ADD TABLE t, ONLY u, s2.w", undefined],
      ["ALTER PUBLICATION ext ADD TABLE t (a, c) WHERE (a > 0)", undefined],
      ["ALTER PUBLICATION ext ADD TABLE par", undefined],
      ["ALTER PUBLICATION ext ADD TABLE t; ALTER PUBLICATION ext SET TABLE u", undefined],
      ["ALTER PUBLICATION ext ADD TABLE t, u; ALTER PUBLICATION ext DROP TABLE t", undefined],
      [
        "ALTER PUBLICATION ext ADD TABLE t; ALTER PUBLICATION ext ADD TABLE t",
        ["42710", 'relation "t" is already member of publication "ext"'],
      ],
      [
        "ALTER PUBLICATION ext DROP TABLE t",
        ["42704", 'relation "t" is not part of the publication'],
      ],
      ["ALTER PUBLICATION ext ADD TABLE vw", cannotAdd("vw", "views")],
      ["ALTER PUBLICATION ext ADD TABLE ul", cannotAdd("ul", "unlogged tables")],
      ["ALTER PUBLICATION ext ADD TABLE ft", cannotAdd("ft", "foreign tables")],
      [
        "ALTER PUBLICATION ext ADD TABLE t (zz)",
        ["42703", 'column "zz" of relation "t" does not exist'],
      ],
      [
        "ALTER PUBLICATION ext ADD TABLE t, t (a)",
        ["42710", 'conflicting or redundant column lists for table "t"'],
      ],
      [
        "ALTER PUBLICATION ext ADD TABLE t (b); ALTER TABLE t DROP COLUMN b",
        ["2BP01", "cannot drop column b of table t because other objects depend on it"],
        "publication of table t in publication ext depends on column b",
      ],
      ["ALTER PUBLICATION ext ADD TABLE t (b); ALTER TABLE t DROP COLUMN b CASCADE", undefined],
      ["ALTER PUBLICATION ext ADD TABLE t; ALTER TABLE t RENAME TO t2; DROP TABLE t2", undefined],
      [
        "ALTER PUBLICATION ext ADD TABLE u; UPDATE u SET a = 1",
        [
          "55000",
          'cannot update table "u" because it does not have a replica identity and publishes updates',
        ],
      ],
      ["ALTER PUBLICATION ext ADD TABLE u; INSERT INTO u VALUES (1)", undefined],
    ];
    for (const [sql, refused, text] of cases) {
      try {
        await server.withDatabase(async (client) => {
          await client.query(`${setup};`);
          const engine = await outcome(client, sql);
          const ours = model(sql);
          if (refused === undefined) {
            assert.equal(engine, undefined, `engine accepts ${sql}: ${JSON.stringify(engine)}`);
            assert.deepEqual(ours.refusals, [], `model accepts ${sql}`);
            return;
          }
          assert.equal(engine?.code, refused[0], sql);
          assert.ok(engine?.text.includes(refused[1]), `${sql}: ${engine?.text}`);
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${sql}`);
          assert.ok(first[1]!.includes(text ?? refused[1]), `${sql}: ${first[1]}`);
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 6)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });
};
