// MYF-03 native facts for DECLARE EXTERNAL TABLE (ADR 0065 Decision 10.4). These probes use raw
// SQL on purpose: native-only index forms must not have to pass the schema parser or static resolver.
import type { Connection, RowDataPacket } from "mysql2/promise";

export const otherDatabase = "uncutsql_probe_external_other";

export interface ExternalKeyCase {
  readonly children: readonly {
    /** The expected errno; absent means the child creates and is dropped. */
    readonly errno?: number;
    readonly sql: string;
  }[];
  readonly name: string;
  readonly setup: string;
}

/** Additional target forms beyond ADR 0011's semantic probe 14. */
export const externalKeyCases: readonly ExternalKeyCase[] = [
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_primary (a, b))",
      },
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_primary (b, a))",
      },
    ],
    name: "composite primary key",
    setup: "CREATE TABLE p_primary (a INT NOT NULL, b INT NOT NULL, PRIMARY KEY (a, b))",
  },
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_composite (a, b))",
      },
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_composite (b, a))",
      },
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_composite (a))",
      },
      {
        sql: "CREATE TABLE c_case (x INT, y INT, z INT, FOREIGN KEY (x, y, z) REFERENCES p_composite (a, b, c))",
      },
    ],
    name: "composite unique keys",
    setup:
      "CREATE TABLE p_composite (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL, UNIQUE KEY u_ab (a, b), UNIQUE KEY u_abc (a, b, c))",
  },
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_ordered (b, a))",
      },
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_ordered (a, b))",
      },
    ],
    name: "non-lexical key order",
    setup: "CREATE TABLE p_ordered (a INT NOT NULL, b INT NOT NULL, UNIQUE KEY u_ba (b, a))",
  },
  {
    children: [
      {
        sql: `CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES ${otherDatabase}.p_cross (a, b))`,
      },
      {
        errno: 6125,
        sql: `CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES ${otherDatabase}.p_cross (b, a))`,
      },
    ],
    name: "cross-database unique key",
    setup: `CREATE DATABASE ${otherDatabase};
CREATE TABLE ${otherDatabase}.p_cross (a INT NOT NULL, b INT NOT NULL, UNIQUE KEY u_ab (a, b))`,
  },
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_desc (a))",
      },
      {
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_desc (a, b))",
      },
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_desc (b, a))",
      },
    ],
    name: "descending unique keys",
    setup:
      "CREATE TABLE p_desc (a INT NOT NULL, b INT NOT NULL, UNIQUE KEY u_a (a DESC), UNIQUE KEY u_ab (a DESC, b DESC))",
  },
  {
    children: [
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_functional (a))",
      },
    ],
    name: "pure functional unique key",
    setup: "CREATE TABLE p_functional (a INT NOT NULL, UNIQUE KEY u_func ((a + 1)))",
  },
  {
    children: [
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p_mixed (a, b))",
      },
    ],
    name: "mixed functional unique key",
    setup: "CREATE TABLE p_mixed (a INT NOT NULL, b INT NOT NULL, UNIQUE KEY u_mixed (a, (b + 1)))",
  },
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_invisible (a))",
      },
    ],
    name: "invisible unique key",
    setup:
      "CREATE TABLE p_invisible (id INT PRIMARY KEY, a INT NOT NULL, UNIQUE KEY u_a (a) INVISIBLE)",
  },
  {
    children: [
      {
        errno: 1824,
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_myisam (a)) ENGINE=InnoDB",
      },
    ],
    name: "non-InnoDB unique key",
    setup: "CREATE TABLE p_myisam (a INT NOT NULL, UNIQUE KEY u_a (a)) ENGINE=MyISAM",
  },
  {
    children: [
      {
        errno: 1506,
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_partitioned (a))",
      },
    ],
    name: "partitioned InnoDB table",
    setup:
      "CREATE TABLE p_partitioned (a INT NOT NULL, UNIQUE KEY u_a (a)) PARTITION BY HASH (a) PARTITIONS 2",
  },
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_constraint (a))",
      },
    ],
    name: "unique table constraint",
    setup: "CREATE TABLE p_constraint (a INT NOT NULL, CONSTRAINT uq_a UNIQUE (a))",
  },
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_standalone (a))",
      },
    ],
    name: "standalone unique index",
    setup:
      "CREATE TABLE p_standalone (a INT NOT NULL); CREATE UNIQUE INDEX uq_a ON p_standalone (a)",
  },
  {
    children: [
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_nonunique (a))",
      },
    ],
    name: "non-unique index",
    setup: "CREATE TABLE p_nonunique (a INT NOT NULL, KEY k_a (a))",
  },
  {
    children: [
      {
        errno: 6125,
        sql: "CREATE TABLE c_case (x VARCHAR(20), FOREIGN KEY (x) REFERENCES p_prefix (a))",
      },
    ],
    name: "prefix unique key",
    setup: "CREATE TABLE p_prefix (a VARCHAR(20) NOT NULL, UNIQUE KEY u_a (a(5)))",
  },
  {
    children: [
      {
        errno: 1824,
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_view (a))",
      },
    ],
    name: "view",
    setup:
      "CREATE TABLE p_view_base (a INT NOT NULL PRIMARY KEY); CREATE VIEW p_view AS SELECT a FROM p_view_base",
  },
];

/** A NOT NULL unique index becomes the clustered primary key when no explicit primary key exists. */
export const externalKeySetupRefusals = [
  {
    errno: 3522,
    sql: "CREATE TABLE p_invisible_primary (a INT NOT NULL, UNIQUE KEY u_a (a) INVISIBLE)",
  },
] as const;

/**
 * MYF-03 native facts for foreign-key column type alignment (user decision 2026-12-24). The
 * static generate rule (`incompatibleTypes` of src/migration/lower.ts) follows these proven
 * results for managed and external targets alike — the server sees no difference between them.
 * Raw SQL on purpose: the schema grammar refuses INT(n) display width and UNSIGNED on DECIMAL,
 * so those two proofs can only live here. Every refusal is errno 3780, the only incompatibility
 * errno the probes observed; an accepted child is created and dropped, and each case drops its
 * parent. The parent of every case carries a primary key, so a refusal is the type check and
 * never the key-eligibility check.
 */
export const externalTypeCases: readonly ExternalKeyCase[] = [
  {
    children: [
      { sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_type (id))" },
      {
        errno: 3780,
        sql: "CREATE TABLE c_case (x BIGINT, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
      {
        errno: 3780,
        sql: "CREATE TABLE c_case (x INT UNSIGNED, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
      {
        errno: 3780,
        sql: "CREATE TABLE c_case (x DECIMAL(10,2), FOREIGN KEY (x) REFERENCES p_type (id))",
      },
    ],
    name: "INT parent: same name and signedness accepted; size, signedness and family refused",
    setup: "CREATE TABLE p_type (id INT PRIMARY KEY)",
  },
  {
    children: [
      { sql: "CREATE TABLE c_case (x INT UNSIGNED, FOREIGN KEY (x) REFERENCES p_type (id))" },
      {
        errno: 3780,
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
    ],
    name: "INT UNSIGNED parent: identical accepted; reverse signedness refused",
    setup: "CREATE TABLE p_type (id INT UNSIGNED PRIMARY KEY)",
  },
  {
    children: [
      { sql: "CREATE TABLE c_case (x INT(10), FOREIGN KEY (x) REFERENCES p_type (id))" },
      { sql: "CREATE TABLE c_case (x INT(5), FOREIGN KEY (x) REFERENCES p_type (id))" },
    ],
    name: "INT(5) parent: display-width-only difference accepted (native-only proof)",
    setup: "CREATE TABLE p_type (id INT(5) PRIMARY KEY)",
  },
  {
    children: [
      { sql: "CREATE TABLE c_case (x DECIMAL(10,2), FOREIGN KEY (x) REFERENCES p_type (id))" },
      { sql: "CREATE TABLE c_case (x DECIMAL(12,2), FOREIGN KEY (x) REFERENCES p_type (id))" },
      { sql: "CREATE TABLE c_case (x DECIMAL(10,3), FOREIGN KEY (x) REFERENCES p_type (id))" },
      {
        sql: "CREATE TABLE c_case (x DECIMAL(10,2) UNSIGNED, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
      {
        errno: 3780,
        sql: "CREATE TABLE c_case (x INT, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
    ],
    name: "DECIMAL parent: precision, scale and signedness accepted; integer family refused",
    setup: "CREATE TABLE p_type (id DECIMAL(10,2) PRIMARY KEY)",
  },
  {
    children: [
      { sql: "CREATE TABLE c_case (x DECIMAL(10,2), FOREIGN KEY (x) REFERENCES p_type (id))" },
      {
        sql: "CREATE TABLE c_case (x DECIMAL(10,2) UNSIGNED, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
    ],
    name: "DECIMAL UNSIGNED parent: reverse signedness accepted (native-only proof)",
    setup: "CREATE TABLE p_type (id DECIMAL(10,2) UNSIGNED PRIMARY KEY)",
  },
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x VARCHAR(5) CHARACTER SET utf8mb4, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
      {
        sql: "CREATE TABLE c_case (x VARCHAR(9) CHARACTER SET utf8mb4, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
      {
        errno: 3780,
        sql: "CREATE TABLE c_case (x VARCHAR(5) CHARACTER SET latin1, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
    ],
    name: "VARCHAR parent: identical and length-only accepted; charset difference refused",
    setup: "CREATE TABLE p_type (id VARCHAR(5) CHARACTER SET utf8mb4 PRIMARY KEY)",
  },
  {
    children: [
      {
        sql: "CREATE TABLE c_case (x VARCHAR(5) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
      {
        errno: 3780,
        sql: "CREATE TABLE c_case (x VARCHAR(5) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci, FOREIGN KEY (x) REFERENCES p_type (id))",
      },
    ],
    name: "VARCHAR collation pair: same pair accepted; collation difference refused",
    setup:
      "CREATE TABLE p_type (id VARCHAR(5) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY)",
  },
];

const catalogQueries = {
  columns: `
    SELECT REPLACE(TABLE_SCHEMA, DATABASE(), '<default>') AS db, TABLE_NAME AS tbl,
      ORDINAL_POSITION AS position, COLUMN_NAME AS name, COLUMN_TYPE AS type,
      IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA IN (DATABASE(), '${otherDatabase}')
    ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
  statistics: `
    SELECT REPLACE(TABLE_SCHEMA, DATABASE(), '<default>') AS db, TABLE_NAME AS tbl,
      INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS position,
      COLUMN_NAME AS col, SUB_PART AS subPart, COLLATION AS collation,
      EXPRESSION AS expression, IS_VISIBLE AS visible, INDEX_TYPE AS indexType
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA IN (DATABASE(), '${otherDatabase}')
    ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
  tableConstraints: `
    SELECT REPLACE(CONSTRAINT_SCHEMA, DATABASE(), '<default>') AS db, TABLE_NAME AS tbl,
      CONSTRAINT_NAME AS name, CONSTRAINT_TYPE AS type, ENFORCED AS enforced
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA IN (DATABASE(), '${otherDatabase}')
    ORDER BY CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME`,
  tables: `
    SELECT REPLACE(TABLE_SCHEMA, DATABASE(), '<default>') AS db, TABLE_NAME AS name,
      TABLE_TYPE AS type, ENGINE AS engine, CREATE_OPTIONS AS options
    FROM INFORMATION_SCHEMA.TABLES
    WHERE TABLE_SCHEMA IN (DATABASE(), '${otherDatabase}')
    ORDER BY TABLE_SCHEMA, TABLE_NAME`,
} as const;

export type ExternalCatalog = {
  readonly [K in keyof typeof catalogQueries]: readonly Readonly<Record<string, unknown>>[];
};

/** Reads the exact four catalog shapes the external checker will compare, in key-part order. */
export const readExternalCatalog = async (client: Connection): Promise<ExternalCatalog> => {
  const entries: [string, readonly Readonly<Record<string, unknown>>[]][] = [];
  for (const [key, sql] of Object.entries(catalogQueries)) {
    const [rows] = await client.query<RowDataPacket[]>(sql);
    entries.push([key, rows]);
  }
  return Object.fromEntries(entries) as ExternalCatalog;
};
