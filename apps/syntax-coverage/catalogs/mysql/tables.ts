// Tables of MySQL 8.4: CREATE TABLE (column definitions, constraints and indexes, table options,
// partitioning), ALTER TABLE (columns, indexes and constraints, options with ALGORITHM and LOCK,
// partitions), RENAME TABLE, DROP TABLE, CREATE INDEX and DROP INDEX, exhaustive over each
// command's Synopsis in the MySQL 8.4 Reference Manual. Object names are lower case and start with
// `cov_`; every setup runs on the engine only and is replayed by the analyzer when it parses.
// CREATE TABLE ... SELECT (IGNORE | REPLACE | AS query_expression) belongs to queries.ts (MYQ)
// and data types themselves to types.ts (MYE); only the table grammar is measured here.
// Excluded per the roadmap (NDB-only): ENGINE_ATTRIBUTE in five contexts — column definition,
// CREATE TABLE table option, CREATE TABLE index option, ALTER TABLE table option and CREATE INDEX
// index option. The pinned 8.4.13.1 server refuses every positive ENGINE_ATTRIBUTE probe on InnoDB
// with "Storage engine 'InnoDB' does not support ENGINE_ATTRIBUTE", and the invalid-JSON
// ENGINE_ATTRIBUTE rejects were not natively proven (the refusal comes from the engine, not from
// JSON validation), so those items and rejects are not catalogued. SECONDARY_ENGINE_ATTRIBUTE is
// accepted by InnoDB and stays catalogued.
import type { Section } from "../../src/catalog.ts";
import { doc, item } from "./setup.ts";

/** Parent table for foreign-key probes. */
const parent = "CREATE TABLE cov_p (id INT PRIMARY KEY, code INT UNIQUE);";

/** Parent tables for single-column and multi-column foreign-key probes. */
const parents = `${parent}
CREATE TABLE cov_pp (a INT, b INT, PRIMARY KEY (a, b));`;

/** Two MyISAM tables mapped as one by the MERGE table probes (UNION, INSERT_METHOD). */
const mergeMembers = `CREATE TABLE cov_m1 (a INT) ENGINE=MyISAM;
CREATE TABLE cov_m2 (a INT) ENGINE=MyISAM;`;

/** A MyISAM table for the options the manual documents as MyISAM-only. */
const myisamTable = "CREATE TABLE cov_t (a INT) ENGINE=MyISAM;";

/** A MyISAM table with a secondary index, for DISABLE | ENABLE KEYS. */
const myisamIndexed = "CREATE TABLE cov_t (a INT, b INT, INDEX cov_idx (a)) ENGINE=MyISAM;";

/** A RANGE-partitioned table with three partitions, for the ALTER TABLE partition probes. */
const rangePartitioned = `CREATE TABLE cov_t (a INT) PARTITION BY RANGE (a) (
  PARTITION cov_p0 VALUES LESS THAN (10),
  PARTITION cov_p1 VALUES LESS THAN (20),
  PARTITION cov_p2 VALUES LESS THAN MAXVALUE
);`;

/**
 * A RANGE-partitioned table with bounded partitions and no terminal MAXVALUE, so that ADD PARTITION
 * can append a higher bound; native-confirmed needed because adding after MAXVALUE is refused.
 */
const boundedRangePartitioned = `CREATE TABLE cov_t (a INT) PARTITION BY RANGE (a) (
  PARTITION cov_p0 VALUES LESS THAN (10),
  PARTITION cov_p1 VALUES LESS THAN (20)
);`;

/** A HASH-partitioned table, for the HASH/KEY-only partition operations. */
const hashPartitioned = "CREATE TABLE cov_t (a INT) PARTITION BY HASH (a) PARTITIONS 4;";

export const tableSections: Section[] = [
  {
    items: [
      item(
        "CREATE TABLE tbl_name (create_definition, ...)",
        doc("create-table", "create-table-name"),
        ["CREATE TABLE cov_ct (a INT, b VARCHAR(20))", "CREATE TABLE cov_db.cov_ct (a INT)"],
        {
          note: "Rejection probes: SELECT is a reserved word; without ANSI_QUOTES (the pinned sql_mode excludes it) a double-quoted name is a string literal, not an identifier; a trailing comma is refused.",
          rejects: [
            "CREATE TABLE select (a INT)",
            'CREATE TABLE "cov_ct" (a INT)',
            "CREATE TABLE cov_ct (a INT,)",
          ],
        },
      ),
      item(
        "CREATE TEMPORARY TABLE tbl_name (create_definition, ...)",
        doc("create-temporary-table"),
        ["CREATE TEMPORARY TABLE cov_tmp (a INT, b VARCHAR(20))"],
        {
          note: "TEMPORARY tables are session-scoped; the native check opens a fresh session per probe, so the table dies with the session. InnoDB refuses ROW_FORMAT=COMPRESSED and KEY_BLOCK_SIZE on temporary tables (innodb_strict_mode is on by default), so neither is probed here.",
        },
      ),
      item(
        "CREATE TABLE IF NOT EXISTS tbl_name (create_definition, ...)",
        doc("create-table", "create-table-name"),
        ["CREATE TABLE IF NOT EXISTS cov_t (a INT)", "CREATE TABLE IF NOT EXISTS cov_u (b INT)"],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "CREATE TABLE tbl_name { LIKE old_tbl_name | (LIKE old_tbl_name) }",
        doc("create-table-like"),
        [
          "CREATE TABLE cov_ct LIKE cov_src",
          "CREATE TABLE cov_ct (LIKE cov_src)",
          "CREATE TEMPORARY TABLE cov_tmp LIKE cov_src",
        ],
        {
          note: "The LIKE form takes no column list of its own (create-table.html Synopsis), so both rejection probes are refused. CREATE TEMPORARY TABLE ... LIKE is the documented way to copy a table into a temporary one (create-table-like.html).",
          rejects: [
            "CREATE TABLE cov_ct (a INT) LIKE cov_src",
            "CREATE TABLE cov_ct (a INT, LIKE cov_src)",
          ],
          setup: "CREATE TABLE cov_src (a INT, b VARCHAR(20), KEY cov_src_idx (a));",
        },
      ),
    ],
    title: "CREATE TABLE",
  },
  {
    items: [
      item(
        "CREATE TABLE ... column ... [NOT NULL | NULL]",
        doc("create-table", "create-table-types-attributes"),
        ["CREATE TABLE cov_ct (a INT NOT NULL)", "CREATE TABLE cov_ct (a INT NULL)"],
        { note: "With neither keyword the column is treated as NULL (create-table.html)." },
      ),
      item(
        "CREATE TABLE ... column ... DEFAULT literal",
        doc("create-table", "create-table-types-attributes"),
        [
          "CREATE TABLE cov_ct (a INT DEFAULT 0)",
          "CREATE TABLE cov_ct (a VARCHAR(20) DEFAULT 'x')",
          "CREATE TABLE cov_ct (a INT DEFAULT NULL)",
          "CREATE TABLE cov_ct (ts TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
        ],
      ),
      item(
        "CREATE TABLE ... column ... DEFAULT (expr)",
        doc("data-type-defaults"),
        [
          "CREATE TABLE cov_ct (a INT DEFAULT (1 + 1))",
          "CREATE TABLE cov_ct (a VARCHAR(20) DEFAULT (CONCAT('a', 'b')))",
          "CREATE TABLE cov_ct (a DECIMAL(10, 2) DEFAULT (1.5 * 2))",
        ],
        {
          note: "Expression defaults must be parenthesized and deterministic built-ins only; nondeterministic functions and subqueries are refused (data-type-defaults.html), so the probes stay deterministic.",
        },
      ),
      item(
        "CREATE TABLE ... column ... [VISIBLE | INVISIBLE]",
        doc("invisible-columns"),
        ["CREATE TABLE cov_ct (a INT VISIBLE)", "CREATE TABLE cov_ct (a INT INVISIBLE, b INT)"],
        {
          note: "A table must have at least one visible column, so the all-invisible rejection probe is refused (invisible-columns.html).",
          rejects: ["CREATE TABLE cov_ct (a INT INVISIBLE)"],
        },
      ),
      item(
        "CREATE TABLE ... column ... AUTO_INCREMENT",
        doc("create-table", "create-table-types-attributes"),
        [
          "CREATE TABLE cov_ct (a INT AUTO_INCREMENT PRIMARY KEY)",
          "CREATE TABLE cov_ct (a INT AUTO_INCREMENT, PRIMARY KEY (a))",
        ],
        {
          note: "One AUTO_INCREMENT column per table, it must be indexed and cannot have a DEFAULT value (create-table.html); each rejection probe violates one of those rules.",
          rejects: [
            "CREATE TABLE cov_ct (a INT AUTO_INCREMENT)",
            "CREATE TABLE cov_ct (a INT AUTO_INCREMENT PRIMARY KEY, b INT AUTO_INCREMENT UNIQUE)",
            "CREATE TABLE cov_ct (a INT AUTO_INCREMENT DEFAULT 5 PRIMARY KEY)",
          ],
        },
      ),
      item(
        "CREATE TABLE ... column ... UNIQUE [KEY]",
        doc("create-table", "create-table-types-attributes"),
        ["CREATE TABLE cov_ct (a INT UNIQUE)", "CREATE TABLE cov_ct (a INT UNIQUE KEY)"],
      ),
      item(
        "CREATE TABLE ... column ... [PRIMARY] KEY",
        doc("create-table", "create-table-types-attributes"),
        ["CREATE TABLE cov_ct (a INT PRIMARY KEY)", "CREATE TABLE cov_ct (a INT KEY)"],
        {
          note: "KEY in a column definition means PRIMARY KEY (create-table.html); two primary keys are refused.",
          rejects: ["CREATE TABLE cov_ct (a INT PRIMARY KEY, b INT KEY)"],
        },
      ),
      item(
        "CREATE TABLE ... column ... COMMENT 'string'",
        doc("create-table", "create-table-types-attributes"),
        ["CREATE TABLE cov_ct (a INT COMMENT 'column comment')"],
      ),
      item(
        "CREATE TABLE ... column ... COLLATE collation_name",
        doc("create-table", "create-table-types-attributes"),
        ["CREATE TABLE cov_ct (a VARCHAR(20) COLLATE utf8mb4_bin)"],
        {
          note: "CHARACTER SET on a column is part of the data type syntax and is measured in types.ts (MYE), not here.",
        },
      ),
      item(
        "CREATE TABLE ... column ... COLUMN_FORMAT {FIXED | DYNAMIC | DEFAULT}",
        doc("create-table", "create-table-types-attributes"),
        [
          "CREATE TABLE cov_ct (a INT COLUMN_FORMAT FIXED)",
          "CREATE TABLE cov_ct (a INT COLUMN_FORMAT DYNAMIC)",
          "CREATE TABLE cov_ct (a INT COLUMN_FORMAT DEFAULT)",
        ],
        {
          note: "COLUMN_FORMAT is silently ignored on non-NDB engines (create-table.html). The column STORAGE {DISK | MEMORY} clause of the same grammar rule has its own item below.",
        },
      ),
      item(
        "CREATE TABLE ... column ... STORAGE {DISK | MEMORY}",
        doc("create-table", "create-table-types-attributes"),
        ["CREATE TABLE cov_ct (a INT STORAGE DISK)", "CREATE TABLE cov_ct (a INT STORAGE MEMORY)"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: the community build accepts column STORAGE DISK and STORAGE MEMORY, contrary to create-table.html, which states the STORAGE keyword is recognized only in NDB Cluster builds and causes a syntax error elsewhere. The clause is accepted and has no effect on InnoDB.",
        },
      ),
      item(
        "CREATE TABLE ... column ... SECONDARY_ENGINE_ATTRIBUTE [=] 'string'",
        doc("create-table", "create-table-types-attributes"),
        [
          `CREATE TABLE cov_ct (a INT SECONDARY_ENGINE_ATTRIBUTE='{"k":"v"}')`,
          "CREATE TABLE cov_ct (a INT SECONDARY_ENGINE_ATTRIBUTE '')",
        ],
      ),
      item(
        "CREATE TABLE ... column ... REFERENCES tbl_name (key_part, ...) (inline reference_definition)",
        doc("create-table", "create-table-reference-definition"),
        [
          "CREATE TABLE cov_ct (a INT REFERENCES cov_p (id))",
          "CREATE TABLE cov_ct (a INT REFERENCES cov_p (id) ON DELETE CASCADE)",
        ],
        {
          note: "MySQL parses but ignores inline REFERENCES specifications; only a separate FOREIGN KEY specification is enforced (create-table.html, reference_definition). Native-confirmed on the pinned 8.4.13.1 server: the inline form is accepted without error.",
          setup: parent,
        },
      ),
      item(
        "CREATE TABLE ... column ... [CONSTRAINT [symbol]] CHECK (expr) [[NOT] ENFORCED] (column constraint)",
        doc("create-table-check-constraints"),
        [
          "CREATE TABLE cov_ct (a INT CHECK (a > 0))",
          "CREATE TABLE cov_ct (a INT CONSTRAINT cov_chk CHECK (a > 0))",
          "CREATE TABLE cov_ct (a INT CHECK (a > 0) NOT ENFORCED)",
        ],
        {
          note: "A column CHECK constraint can refer only to the column being defined (create-table-check-constraints.html); native-confirmed on the pinned 8.4.13.1 server: the rejection probe is refused.",
          rejects: ["CREATE TABLE cov_ct (a INT CHECK (b > 0), b INT)"],
        },
      ),
      item(
        "CREATE TABLE ... column ... [GENERATED ALWAYS] AS (expr) [VIRTUAL | STORED]",
        doc("create-table-generated-columns"),
        [
          "CREATE TABLE cov_ct (a INT, b INT GENERATED ALWAYS AS (a + 1) VIRTUAL)",
          "CREATE TABLE cov_ct (a INT, b INT GENERATED ALWAYS AS (a + 1) STORED)",
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) VIRTUAL)",
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1))",
        ],
        {
          note: "Generated columns refuse AUTO_INCREMENT (as attribute or base column), subqueries, nondeterministic functions and forward references to later generated columns (create-table-generated-columns.html); all five rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server. With neither VIRTUAL nor STORED the column is VIRTUAL.",
          rejects: [
            "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) AUTO_INCREMENT)",
            "CREATE TABLE cov_ct (a INT AUTO_INCREMENT PRIMARY KEY, b INT AS (a + 1))",
            "CREATE TABLE cov_ct (a INT, b INT AS ((SELECT 1)))",
            "CREATE TABLE cov_ct (a INT, b INT AS (RAND()))",
            "CREATE TABLE cov_ct (a INT, b INT AS (c + 1), c INT AS (a + 1))",
          ],
        },
      ),
      item(
        "CREATE TABLE ... generated column ... [NOT NULL | NULL]",
        doc("create-table-generated-columns"),
        [
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) STORED NOT NULL)",
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) VIRTUAL NULL)",
        ],
      ),
      item(
        "CREATE TABLE ... generated column ... [VISIBLE | INVISIBLE]",
        doc("create-table-generated-columns"),
        [
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) VIRTUAL INVISIBLE)",
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) STORED VISIBLE)",
        ],
      ),
      item(
        "CREATE TABLE ... generated column ... [UNIQUE [KEY]] [[PRIMARY] KEY]",
        doc("create-table-generated-columns"),
        [
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) STORED UNIQUE)",
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) STORED PRIMARY KEY)",
        ],
        {
          note: "A primary key requires the generated column to be STORED (create-index.html, functional key parts); native-confirmed on the pinned 8.4.13.1 server: the virtual rejection probe is refused.",
          rejects: ["CREATE TABLE cov_ct (a INT, b INT AS (a + 1) PRIMARY KEY)"],
        },
      ),
      item(
        "CREATE TABLE ... generated column ... COMMENT 'string'",
        doc("create-table-generated-columns"),
        ["CREATE TABLE cov_ct (a INT, b INT AS (a + 1) VIRTUAL COMMENT 'generated')"],
      ),
      item(
        "CREATE TABLE ... generated column ... COLLATE collation_name (before AS)",
        doc("create-table-generated-columns"),
        [
          "CREATE TABLE cov_ct (a INT, b VARCHAR(20) COLLATE utf8mb4_bin AS (CONCAT(a, 'x')) VIRTUAL)",
        ],
        {
          note: "The column_definition grammar places COLLATE before GENERATED ALWAYS AS (create-table.html Synopsis); native-confirmed on the pinned 8.4.13.1 server: this position is accepted.",
        },
      ),
    ],
    title: "CREATE TABLE: column definitions",
  },
  {
    items: [
      item(
        "CREATE TABLE ... {INDEX | KEY} [index_name] (key_part, ...)",
        doc("create-table", "create-table-indexes-keys"),
        [
          "CREATE TABLE cov_ct (a INT, INDEX (a))",
          "CREATE TABLE cov_ct (a INT, KEY (a))",
          "CREATE TABLE cov_ct (a INT, INDEX cov_idx (a))",
          "CREATE TABLE cov_ct (a INT, KEY cov_idx (a))",
          "CREATE TABLE cov_ct (a INT, b INT, INDEX (a, b))",
        ],
        { rejects: ["CREATE TABLE cov_ct (a INT, INDEX (z))"] },
      ),
      item(
        "CREATE TABLE ... index ... key_part: col_name [(length)] [ASC | DESC]",
        doc("create-index", "create-index-column-prefixes"),
        [
          "CREATE TABLE cov_ct (a INT, b VARCHAR(20), INDEX (b(10)))",
          "CREATE TABLE cov_ct (t TEXT, INDEX (t(10)))",
          "CREATE TABLE cov_ct (a INT, INDEX (a ASC))",
          "CREATE TABLE cov_ct (a INT, INDEX (a DESC))",
        ],
        {
          note: "A prefix length is optional for CHAR/VARCHAR/BINARY/VARBINARY and required for BLOB/TEXT key parts (create-index.html).",
        },
      ),
      item(
        "CREATE TABLE ... index ... key_part: (expr) (functional key part)",
        doc("create-index", "create-index-functional-key-parts"),
        [
          "CREATE TABLE cov_ct (a INT, INDEX ((a + 1)))",
          "CREATE TABLE cov_ct (a INT, b INT, INDEX ((a + b) DESC))",
        ],
        {
          note: "Functional key part expressions must be enclosed in parentheses and cannot consist solely of a column name (create-index.html); both rejection probes are refused for exactly those rules.",
          rejects: [
            "CREATE TABLE cov_ct (a INT, b INT, INDEX (a + b))",
            "CREATE TABLE cov_ct (a INT, INDEX ((a)))",
          ],
        },
      ),
      item(
        "CREATE TABLE ... index ... index_type: USING {BTREE | HASH}",
        doc("create-index", "create-index-options"),
        [
          "CREATE TABLE cov_ct (a INT, INDEX (a) USING BTREE)",
          "CREATE TABLE cov_ct (a INT, INDEX USING BTREE (a))",
          "CREATE TABLE cov_ct (a INT, INDEX (a) USING HASH) ENGINE=MEMORY",
        ],
        {
          note: "USING after the column list is the preferred position; before the column list it is deprecated but still supported in 8.4 (create-table.html). HASH is probed on a MEMORY table, the engine that supports it.",
        },
      ),
      item(
        "CREATE TABLE ... index ... index_option: KEY_BLOCK_SIZE [=] value",
        doc("create-index", "create-index-options"),
        [
          "CREATE TABLE cov_ct (a INT, INDEX (a) KEY_BLOCK_SIZE=1024) ENGINE=MyISAM",
          "CREATE TABLE cov_ct (a INT, INDEX (a) KEY_BLOCK_SIZE 1024) ENGINE=MyISAM",
        ],
        {
          note: "Index-level KEY_BLOCK_SIZE is supported for MyISAM and not supported at the index level for InnoDB (create-index.html), so the probes use a MyISAM table.",
        },
      ),
      item(
        "CREATE TABLE ... FULLTEXT index ... index_option: WITH PARSER parser_name",
        doc("create-index", "create-index-options"),
        ["CREATE TABLE cov_ct (a TEXT, FULLTEXT INDEX cov_ft (a) WITH PARSER ngram)"],
        {
          note: "WITH PARSER is valid only for FULLTEXT indexes. ngram is the built-in full-text parser plugin, so no plugin install is needed; other parser names would need a plugin.",
        },
      ),
      item(
        "CREATE TABLE ... index ... index_option: COMMENT 'string'",
        doc("create-index", "create-index-options"),
        ["CREATE TABLE cov_ct (a INT, INDEX (a) COMMENT 'index comment')"],
      ),
      item(
        "CREATE TABLE ... index ... index_option: {VISIBLE | INVISIBLE}",
        doc("invisible-indexes"),
        [
          "CREATE TABLE cov_ct (a INT, INDEX (a) VISIBLE)",
          "CREATE TABLE cov_ct (a INT, INDEX (a) INVISIBLE)",
        ],
        { note: "Index visibility does not apply to primary keys (invisible-indexes.html)." },
      ),
      item(
        "CREATE TABLE ... index ... index_option: SECONDARY_ENGINE_ATTRIBUTE [=] 'string'",
        doc("create-table", "create-table-indexes-keys"),
        [`CREATE TABLE cov_ct (a INT, INDEX (a) SECONDARY_ENGINE_ATTRIBUTE='{"k":"v"}')`],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: InnoDB accepts SECONDARY_ENGINE_ATTRIBUTE at the index level, unlike ENGINE_ATTRIBUTE.",
        },
      ),
      item(
        "CREATE TABLE ... {FULLTEXT | SPATIAL} [INDEX | KEY] [index_name] (key_part, ...)",
        doc("create-table", "create-table-indexes-keys"),
        [
          "CREATE TABLE cov_ct (a TEXT, FULLTEXT (a))",
          "CREATE TABLE cov_ct (a TEXT, FULLTEXT INDEX cov_ft (a))",
          "CREATE TABLE cov_ct (a VARCHAR(20), FULLTEXT KEY cov_ft (a))",
          "CREATE TABLE cov_ct (g GEOMETRY NOT NULL, SPATIAL (g))",
          "CREATE TABLE cov_ct (g GEOMETRY NOT NULL, SPATIAL INDEX cov_sp (g))",
        ],
        {
          note: "SPATIAL indexes need a NOT NULL spatial column (create-index.html, Spatial Indexes); both rejection probes violate that rule. FULLTEXT indexes cover CHAR, VARCHAR and TEXT columns only.",
          rejects: [
            "CREATE TABLE cov_ct (g GEOMETRY, SPATIAL INDEX (g))",
            "CREATE TABLE cov_ct (a INT, SPATIAL INDEX (a))",
          ],
        },
      ),
      item(
        "CREATE TABLE ... [CONSTRAINT [symbol]] PRIMARY KEY [index_type] (key_part, ...) [index_option] ...",
        doc("create-table", "create-table-indexes-keys"),
        [
          "CREATE TABLE cov_ct (a INT, PRIMARY KEY (a))",
          "CREATE TABLE cov_ct (a INT, CONSTRAINT cov_pk PRIMARY KEY (a))",
          "CREATE TABLE cov_ct (a INT, CONSTRAINT PRIMARY KEY (a))",
          "CREATE TABLE cov_ct (a INT, b INT, PRIMARY KEY (a, b))",
          "CREATE TABLE cov_ct (a INT, PRIMARY KEY (a) USING BTREE)",
        ],
        {
          note: "A table can have only one PRIMARY KEY, whose name is always PRIMARY (create-table.html).",
          rejects: ["CREATE TABLE cov_ct (a INT, b INT, PRIMARY KEY (a), PRIMARY KEY (b))"],
        },
      ),
      item(
        "CREATE TABLE ... [CONSTRAINT [symbol]] UNIQUE [INDEX | KEY] [index_name] [index_type] (key_part, ...) [index_option] ...",
        doc("create-table", "create-table-indexes-keys"),
        [
          "CREATE TABLE cov_ct (a INT, UNIQUE (a))",
          "CREATE TABLE cov_ct (a INT, UNIQUE INDEX (a))",
          "CREATE TABLE cov_ct (a INT, UNIQUE KEY cov_uq (a))",
          "CREATE TABLE cov_ct (a INT, CONSTRAINT cov_uq UNIQUE (a))",
          "CREATE TABLE cov_ct (a INT, CONSTRAINT UNIQUE INDEX (a))",
        ],
      ),
      item(
        "CREATE TABLE ... [CONSTRAINT [symbol]] FOREIGN KEY [index_name] (col_name, ...) reference_definition",
        doc("create-table-foreign-keys"),
        [
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id))",
          "CREATE TABLE cov_ct (a INT, CONSTRAINT cov_fk FOREIGN KEY (a) REFERENCES cov_p (id))",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY cov_fk (a) REFERENCES cov_p (id))",
          "CREATE TABLE cov_ct (x INT, y INT, FOREIGN KEY (x, y) REFERENCES cov_pp (a, b))",
        ],
        { setup: parents },
      ),
      item(
        "CREATE TABLE ... reference_definition: REFERENCES ... [MATCH FULL | MATCH PARTIAL | MATCH SIMPLE] [ON DELETE reference_option] [ON UPDATE reference_option]",
        doc("create-table", "create-table-reference-definition"),
        [
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) ON DELETE CASCADE)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) ON DELETE SET NULL)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) ON DELETE RESTRICT)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) ON DELETE NO ACTION)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) ON UPDATE CASCADE)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) MATCH FULL)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) MATCH PARTIAL)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) MATCH SIMPLE)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) ON DELETE SET DEFAULT)",
          "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id) ON UPDATE SET DEFAULT)",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: no storage engine recognizes or enforces MATCH — the clause is parsed and ignored (create-table.html) — and ON DELETE/UPDATE SET DEFAULT are accepted, contrary to create-table-foreign-keys.html, which states that InnoDB and NDB reject table definitions containing them. reference_option values are RESTRICT | CASCADE | SET NULL | NO ACTION | SET DEFAULT (create-table-reference-option).",
          setup: parent,
        },
      ),
      item(
        "CREATE TABLE ... [CONSTRAINT [symbol]] CHECK (expr) [[NOT] ENFORCED] (table constraint)",
        doc("create-table-check-constraints"),
        [
          "CREATE TABLE cov_ct (a INT, b INT, CHECK (a > b))",
          "CREATE TABLE cov_ct (a INT, CONSTRAINT cov_chk CHECK (a > 0))",
          "CREATE TABLE cov_ct (a INT, CHECK (a > 0) ENFORCED)",
          "CREATE TABLE cov_ct (a INT, CHECK (a > 0) NOT ENFORCED)",
        ],
        {
          note: "Constraint symbols must be unique per schema and constraint type, and a CHECK constraint cannot refer to a non-existing column (create-table-check-constraints.html); both rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE TABLE cov_ct (a INT, CONSTRAINT cov_chk CHECK (a > 0), CONSTRAINT cov_chk CHECK (a < 100))",
            "CREATE TABLE cov_ct (a INT, CHECK (z > 0))",
          ],
        },
      ),
    ],
    title: "CREATE TABLE: constraints and indexes",
  },
  {
    items: [
      item(
        "CREATE TABLE ... table_options: table_option [[,] table_option] ...",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) ENGINE=InnoDB ROW_FORMAT=DYNAMIC",
          "CREATE TABLE cov_ct (a INT) ENGINE=InnoDB, ROW_FORMAT=DYNAMIC",
        ],
        {
          note: "Table options are separated by commas or by whitespace (create-table.html Synopsis).",
        },
      ),
      item(
        "CREATE TABLE ... AUTOEXTEND_SIZE [=] value",
        doc("innodb-tablespace-autoextend-size"),
        [
          "CREATE TABLE cov_ct (a INT) AUTOEXTEND_SIZE=4M",
          "CREATE TABLE cov_ct (a INT) AUTOEXTEND_SIZE 8M",
        ],
        {
          note: "The setting must be a multiple of 4M; any other value returns an error (innodb-tablespace-autoextend-size.html).",
          rejects: ["CREATE TABLE cov_ct (a INT) AUTOEXTEND_SIZE=1M"],
        },
      ),
      item(
        "CREATE TABLE ... AUTO_INCREMENT [=] value",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT AUTO_INCREMENT PRIMARY KEY) AUTO_INCREMENT=100",
          "CREATE TABLE cov_ct (a INT AUTO_INCREMENT PRIMARY KEY) AUTO_INCREMENT 100",
        ],
      ),
      item(
        "CREATE TABLE ... AVG_ROW_LENGTH [=] value",
        doc("create-table", "create-table-options"),
        ["CREATE TABLE cov_ct (a INT) ENGINE=MyISAM AVG_ROW_LENGTH=100"],
        {
          note: "Documented for MyISAM sizing (create-table.html), so the probe uses a MyISAM table.",
        },
      ),
      item(
        "CREATE TABLE ... [DEFAULT] CHARACTER SET [=] charset_name",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) DEFAULT CHARACTER SET=utf8mb4",
          "CREATE TABLE cov_ct (a INT) CHARACTER SET utf8mb4",
          "CREATE TABLE cov_ct (a INT) CHARSET=utf8mb4",
        ],
        { note: "CHARSET is a synonym for CHARACTER SET (create-table.html, Table Options)." },
      ),
      item(
        "CREATE TABLE ... CHECKSUM [=] {0 | 1}",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) ENGINE=MyISAM CHECKSUM=1",
          "CREATE TABLE cov_ct (a INT) ENGINE=MyISAM CHECKSUM=0",
        ],
        { note: "MyISAM only (create-table.html), so the probes use a MyISAM table." },
      ),
      item(
        "CREATE TABLE ... [DEFAULT] COLLATE [=] collation_name",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) COLLATE=utf8mb4_bin",
          "CREATE TABLE cov_ct (a INT) DEFAULT COLLATE utf8mb4_bin",
        ],
      ),
      item("CREATE TABLE ... COMMENT [=] 'string'", doc("create-table", "create-table-options"), [
        "CREATE TABLE cov_ct (a INT) COMMENT='table comment'",
        "CREATE TABLE cov_ct (a INT) COMMENT 'table comment'",
      ]),
      item(
        "CREATE TABLE ... COMPRESSION [=] {'ZLIB' | 'LZ4'}",
        doc("innodb-page-compression"),
        [
          "CREATE TABLE cov_ct (a INT) COMPRESSION='ZLIB'",
          "CREATE TABLE cov_ct (a INT) COMPRESSION='LZ4'",
        ],
        {
          skipNative:
            "Compression failed with the following error : Punch hole not supported by the filesystem or the tablespace page size is not large enough — the exact native error on the pinned 8.4.13.1 server on darwin arm64; InnoDB page compression needs sparse-file and hole-punching support (Linux, Windows), which darwin lacks (innodb-page-compression.html).",
        },
      ),
      item(
        "CREATE TABLE ... COMPRESSION [=] 'NONE'",
        doc("innodb-page-compression"),
        ["CREATE TABLE cov_ct (a INT) COMPRESSION='NONE'"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: COMPRESSION='NONE' is accepted on darwin arm64, where the ZLIB and LZ4 variants fail with the punch-hole error (see the skipNative item above).",
        },
      ),
      item(
        "CREATE TABLE ... CONNECTION [=] 'connect_string'",
        doc("create-table", "create-table-options"),
        ["CREATE TABLE cov_ct (a INT) CONNECTION='mysql://user:pass@host/db/tbl'"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: CONNECTION is the FEDERATED connection string, but the option is accepted and remembered on the default InnoDB engine (create-table.html, Table Options); a FEDERATED table itself cannot be created without a reachable remote server.",
        },
      ),
      item(
        "CREATE TABLE ... {DATA | INDEX} DIRECTORY [=] 'absolute path'",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) DATA DIRECTORY='/tmp/cov_data'",
          "CREATE TABLE cov_ct (a INT) INDEX DIRECTORY='/tmp/cov_index'",
        ],
        {
          skipNative:
            "Needs an absolute directory outside the data directory that exists on the host, plus the FILE privilege; the exact path must be decided with a native experiment (create-table.html forbids paths containing the data directory).",
        },
      ),
      item(
        "CREATE TABLE ... DELAY_KEY_WRITE [=] {0 | 1}",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) ENGINE=MyISAM DELAY_KEY_WRITE=1",
          "CREATE TABLE cov_ct (a INT) ENGINE=MyISAM DELAY_KEY_WRITE=0",
        ],
        { note: "MyISAM only (create-table.html), so the probes use a MyISAM table." },
      ),
      item(
        "CREATE TABLE ... ENCRYPTION [=] 'N'",
        doc("innodb-data-encryption"),
        ["CREATE TABLE cov_ct (a INT) ENCRYPTION='N'"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: ENCRYPTION='N' is accepted without a configured keyring (innodb-data-encryption.html).",
        },
      ),
      item(
        "CREATE TABLE ... ENCRYPTION [=] 'Y'",
        doc("innodb-data-encryption"),
        ["CREATE TABLE cov_ct (a INT) ENCRYPTION='Y'"],
        {
          skipNative:
            "Can't find master key from keyring, please check in the server log if a keyring is loaded and initialized successfully. — the exact native error on the pinned 8.4.13.1 server: no keyring is configured, so ENCRYPTION='Y' cannot run natively here. This is a missing-keyring refusal, not a syntax rejection (innodb-data-encryption.html).",
        },
      ),
      item(
        "CREATE TABLE ... ENGINE [=] engine_name",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) ENGINE=InnoDB",
          "CREATE TABLE cov_ct (a INT) ENGINE MyISAM",
          "CREATE TABLE cov_ct (a INT) ENGINE='MEMORY'",
          "CREATE TABLE cov_ct (a INT) ENGINE=MEMORY",
        ],
        {
          note: "The engine name can be unquoted or quoted (create-table.html). The rejection probes rely on the pinned sql_mode including NO_ENGINE_SUBSTITUTION: an unavailable engine (unknown name, or NDB in the community build) is refused instead of substituted.",
          rejects: [
            "CREATE TABLE cov_ct (a INT) ENGINE=cov_no_such_engine",
            "CREATE TABLE cov_ct (a INT) ENGINE=NDB",
          ],
        },
      ),
      item(
        "CREATE TABLE ... SECONDARY_ENGINE_ATTRIBUTE [=] 'string'",
        doc("create-table", "create-table-options"),
        [
          `CREATE TABLE cov_ct (a INT) SECONDARY_ENGINE_ATTRIBUTE='{"k":"v"}'`,
          "CREATE TABLE cov_ct (a INT) SECONDARY_ENGINE_ATTRIBUTE=''",
        ],
      ),
      item(
        "CREATE TABLE ... INSERT_METHOD [=] {NO | FIRST | LAST}",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) ENGINE=MERGE UNION=(cov_m1, cov_m2) INSERT_METHOD=FIRST",
          "CREATE TABLE cov_ct (a INT) ENGINE=MERGE UNION=(cov_m1, cov_m2) INSERT_METHOD=LAST",
          "CREATE TABLE cov_ct (a INT) ENGINE=MERGE UNION=(cov_m1, cov_m2) INSERT_METHOD=NO",
        ],
        {
          note: "INSERT_METHOD is useful for MERGE tables only (create-table.html), so the probes create a MERGE table over two MyISAM members.",
          setup: mergeMembers,
        },
      ),
      item(
        "CREATE TABLE ... KEY_BLOCK_SIZE [=] value",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) KEY_BLOCK_SIZE=8",
          "CREATE TABLE cov_ct (a INT) ROW_FORMAT=COMPRESSED KEY_BLOCK_SIZE=8",
        ],
        {
          note: "Table-level KEY_BLOCK_SIZE is supported by InnoDB (page size of compressed tables) and MyISAM; index-level KEY_BLOCK_SIZE is probed in the constraints and indexes section (create-table.html).",
        },
      ),
      item("CREATE TABLE ... MAX_ROWS [=] value", doc("create-table", "create-table-options"), [
        "CREATE TABLE cov_ct (a INT) MAX_ROWS=1000000",
      ]),
      item("CREATE TABLE ... MIN_ROWS [=] value", doc("create-table", "create-table-options"), [
        "CREATE TABLE cov_ct (a INT) MIN_ROWS=100",
      ]),
      item(
        "CREATE TABLE ... PACK_KEYS [=] {0 | 1 | DEFAULT}",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) ENGINE=MyISAM PACK_KEYS=1",
          "CREATE TABLE cov_ct (a INT) ENGINE=MyISAM PACK_KEYS=0",
          "CREATE TABLE cov_ct (a INT) ENGINE=MyISAM PACK_KEYS=DEFAULT",
        ],
        { note: "Takes effect only with MyISAM tables (create-table.html)." },
      ),
      item(
        "CREATE TABLE ... PASSWORD [=] 'string'",
        doc("create-table", "create-table-options"),
        ["CREATE TABLE cov_ct (a INT) PASSWORD='secret'"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: the manual says this option is unused, but it is still accepted under the 8.4 table_option grammar (create-table.html).",
        },
      ),
      item(
        "CREATE TABLE ... ROW_FORMAT [=] {DEFAULT | DYNAMIC | FIXED | COMPRESSED | REDUNDANT | COMPACT}",
        doc("innodb-row-format", "innodb-row-format-defining"),
        [
          "CREATE TABLE cov_ct (a INT) ROW_FORMAT=DYNAMIC",
          "CREATE TABLE cov_ct (a INT) ROW_FORMAT=COMPACT",
          "CREATE TABLE cov_ct (a INT) ROW_FORMAT=REDUNDANT",
          "CREATE TABLE cov_ct (a INT) ROW_FORMAT=COMPRESSED",
          "CREATE TABLE cov_ct (a INT) ROW_FORMAT=DEFAULT",
          "CREATE TABLE cov_ct (a INT) ENGINE=MyISAM ROW_FORMAT=FIXED",
        ],
        {
          note: "ROW_FORMAT=FIXED is not supported by InnoDB and returns an error while innodb_strict_mode is enabled, which is the default (create-table.html); it is valid for MyISAM, hence the MyISAM probe.",
          rejects: ["CREATE TABLE cov_ct (a INT) ROW_FORMAT=FIXED"],
        },
      ),
      item(
        "CREATE TABLE ... START TRANSACTION",
        doc("create-table", "create-table-options"),
        ["CREATE TABLE cov_ct (a INT) START TRANSACTION"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: an internal-use table option that lets CREATE TABLE ... SELECT be logged as a single atomic transaction in the binary log (create-table.html, Table Options); only BINLOG, COMMIT and ROLLBACK may follow it. The plain CREATE TABLE probe is accepted.",
        },
      ),
      item(
        "CREATE TABLE ... STATS_AUTO_RECALC [=] {DEFAULT | 0 | 1}",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) STATS_AUTO_RECALC=DEFAULT",
          "CREATE TABLE cov_ct (a INT) STATS_AUTO_RECALC=0",
          "CREATE TABLE cov_ct (a INT) STATS_AUTO_RECALC=1",
        ],
      ),
      item(
        "CREATE TABLE ... STATS_PERSISTENT [=] {DEFAULT | 0 | 1}",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) STATS_PERSISTENT=DEFAULT",
          "CREATE TABLE cov_ct (a INT) STATS_PERSISTENT=0",
          "CREATE TABLE cov_ct (a INT) STATS_PERSISTENT=1",
        ],
      ),
      item(
        "CREATE TABLE ... STATS_SAMPLE_PAGES [=] value",
        doc("create-table", "create-table-options"),
        ["CREATE TABLE cov_ct (a INT) STATS_SAMPLE_PAGES=10"],
      ),
      item(
        "CREATE TABLE ... tablespace_option: TABLESPACE tablespace_name [STORAGE DISK] | [TABLESPACE tablespace_name] STORAGE MEMORY",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) TABLESPACE=innodb_file_per_table",
          "CREATE TABLE cov_ct (a INT) TABLESPACE innodb_system",
          "CREATE TABLE cov_ct (a INT) STORAGE MEMORY",
          "CREATE TABLE cov_ct (a INT) TABLESPACE=innodb_file_per_table STORAGE DISK",
        ],
        {
          note: "innodb_file_per_table and innodb_system are the tablespaces a community server can name without a CREATE TABLESPACE (create-table.html). Native-confirmed on the pinned 8.4.13.1 server: STORAGE MEMORY and TABLESPACE=innodb_file_per_table STORAGE DISK are accepted, contrary to create-table.html, which states the STORAGE keyword is employed only with NDB tables and causes a syntax error on non-NDB builds.",
        },
      ),
      item(
        "CREATE TABLE ... UNION [=] (tbl_name [, tbl_name] ...)",
        doc("create-table", "create-table-options"),
        [
          "CREATE TABLE cov_ct (a INT) ENGINE=MERGE UNION=(cov_m1, cov_m2)",
          "CREATE TABLE cov_ct (a INT) ENGINE=MERGE UNION=(cov_m1)",
        ],
        {
          note: "UNION maps identical MyISAM tables as one MERGE table (create-table.html).",
          setup: mergeMembers,
        },
      ),
    ],
    title: "CREATE TABLE: table options",
  },
  {
    items: [
      item(
        "CREATE TABLE ... PARTITION BY [LINEAR] HASH (expr) [PARTITIONS num]",
        doc("partitioning-hash"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY HASH (a) PARTITIONS 2",
          "CREATE TABLE cov_ct (a INT) PARTITION BY LINEAR HASH (a) PARTITIONS 2",
          "CREATE TABLE cov_ct (a INT, b DATETIME) PARTITION BY HASH (YEAR(b)) PARTITIONS 2",
        ],
        {
          note: "Rejection probes, each a rule of partitioning-limitations.html and create-table.html: partitioned InnoDB tables cannot have foreign keys; every unique key must include all partitioning columns (partitioning-limitations-partitioning-keys-unique-keys.html); the partitioning expression cannot refer to columns not in the table; PARTITIONS num must be a positive nonzero integer; VALUES LESS THAN is not permitted with HASH.",
          rejects: [
            "CREATE TABLE cov_ct (a INT, FOREIGN KEY (a) REFERENCES cov_p (id)) PARTITION BY HASH (a) PARTITIONS 2",
            "CREATE TABLE cov_ct (a INT UNIQUE, b INT) PARTITION BY HASH (b) PARTITIONS 2",
            "CREATE TABLE cov_ct (a INT) PARTITION BY HASH (b) PARTITIONS 2",
            "CREATE TABLE cov_ct (a INT) PARTITION BY HASH (a) PARTITIONS 0",
            "CREATE TABLE cov_ct (a INT) PARTITION BY HASH (a) (PARTITION cov_p0 VALUES LESS THAN (10))",
          ],
          setup: parent,
        },
      ),
      item(
        "CREATE TABLE ... PARTITION BY [LINEAR] KEY [ALGORITHM={1 | 2}] (column_list) [PARTITIONS num]",
        doc("partitioning-key"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY KEY (a) PARTITIONS 2",
          "CREATE TABLE cov_ct (a INT) PARTITION BY LINEAR KEY (a) PARTITIONS 2",
          "CREATE TABLE cov_ct (a INT) PARTITION BY KEY ALGORITHM=1 (a) PARTITIONS 2",
          "CREATE TABLE cov_ct (a INT) PARTITION BY KEY ALGORITHM=2 (a) PARTITIONS 2",
          "CREATE TABLE cov_ct (a INT, d DATE) PARTITION BY KEY (d) PARTITIONS 2",
        ],
        {
          note: "KEY partitioning hashes the column list with the server's own function, so non-integer columns such as DATE are permitted (partitioning-types.html). ALGORITHM=1 selects the MySQL 5.1 key-hashing functions and is still in the 8.4 grammar (create-table.html).",
        },
      ),
      item(
        "CREATE TABLE ... PARTITION BY RANGE (expr) (partition_definition, ...)",
        doc("partitioning-range"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10), PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a + 1) (PARTITION cov_p0 VALUES LESS THAN (10), PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
        ],
        {
          note: "VALUES IN is not permitted with RANGE; PARTITIONS num must equal the number of declared partitions; VALUES LESS THAN clauses must increase and MAXVALUE must come last (create-table.html).",
          rejects: [
            "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES IN (1, 2))",
            "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) PARTITIONS 3 (PARTITION cov_p0 VALUES LESS THAN (10), PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
            "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN MAXVALUE, PARTITION cov_p1 VALUES LESS THAN (10))",
          ],
        },
      ),
      item(
        "CREATE TABLE ... PARTITION BY RANGE COLUMNS (column_list) (partition_definition, ...)",
        doc("partitioning-columns-range"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE COLUMNS (a) (PARTITION cov_p0 VALUES LESS THAN (10), PARTITION cov_p1 VALUES LESS THAN (MAXVALUE))",
          "CREATE TABLE cov_ct (a INT, b INT) PARTITION BY RANGE COLUMNS (a, b) (PARTITION cov_p0 VALUES LESS THAN (10, 5), PARTITION cov_p1 VALUES LESS THAN (20, MAXVALUE), PARTITION cov_p2 VALUES LESS THAN (MAXVALUE, MAXVALUE))",
          "CREATE TABLE cov_ct (s VARCHAR(10)) PARTITION BY RANGE COLUMNS (s) (PARTITION cov_p0 VALUES LESS THAN ('m'), PARTITION cov_p1 VALUES LESS THAN (MAXVALUE))",
        ],
        {
          note: "RANGE COLUMNS permits integer, string and date/time columns but not floating-point, BLOB, TEXT, SET, ENUM, BIT or spatial columns, and each VALUES LESS THAN list must match the column count (create-table.html).",
          rejects: [
            "CREATE TABLE cov_ct (a FLOAT) PARTITION BY RANGE COLUMNS (a) (PARTITION cov_p0 VALUES LESS THAN (10))",
            "CREATE TABLE cov_ct (a INT, b INT) PARTITION BY RANGE COLUMNS (a, b) (PARTITION cov_p0 VALUES LESS THAN (10))",
          ],
        },
      ),
      item(
        "CREATE TABLE ... PARTITION BY LIST (expr) (partition_definition, ...)",
        doc("partitioning-list"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY LIST (a) (PARTITION cov_p0 VALUES IN (1, 5), PARTITION cov_p1 VALUES IN (2, 6))",
          "CREATE TABLE cov_ct (a INT, b INT AS (a + 1) STORED) PARTITION BY LIST (b) (PARTITION cov_p0 VALUES IN (2), PARTITION cov_p1 VALUES IN (3))",
        ],
        {
          note: "VALUES LESS THAN is not permitted with LIST (create-table.html). The second probe partitions by a stored generated column, which the manual permits (create-table.html, Partitioning by Generated Columns).",
          rejects: [
            "CREATE TABLE cov_ct (a INT) PARTITION BY LIST (a) (PARTITION cov_p0 VALUES LESS THAN (10))",
          ],
        },
      ),
      item(
        "CREATE TABLE ... PARTITION BY LIST COLUMNS (column_list) (partition_definition, ...)",
        doc("partitioning-columns-list"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY LIST COLUMNS (a) (PARTITION cov_p0 VALUES IN (1), PARTITION cov_p1 VALUES IN (2))",
          "CREATE TABLE cov_ct (a INT, b INT) PARTITION BY LIST COLUMNS (a, b) (PARTITION cov_p0 VALUES IN ((0, 0), (NULL, NULL)), PARTITION cov_p1 VALUES IN ((0, 1), (1, 1)))",
        ],
        {
          note: "With LIST COLUMNS each VALUES IN element is a set of column values, NULL is permitted but MAXVALUE is not (create-table.html).",
          rejects: [
            "CREATE TABLE cov_ct (a INT) PARTITION BY LIST COLUMNS (a) (PARTITION cov_p0 VALUES IN (MAXVALUE))",
          ],
        },
      ),
      item(
        "CREATE TABLE ... SUBPARTITION BY [LINEAR] HASH | [LINEAR] KEY ( ...) [SUBPARTITIONS num]",
        doc("partitioning-subpartitions"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) SUBPARTITION BY HASH (a) SUBPARTITIONS 2 (PARTITION cov_p0 VALUES LESS THAN (10), PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
          "CREATE TABLE cov_ct (a INT) PARTITION BY LIST (a) SUBPARTITION BY LINEAR KEY (a) SUBPARTITIONS 2 (PARTITION cov_p0 VALUES IN (1), PARTITION cov_p1 VALUES IN (2))",
        ],
        {
          note: "Subpartitioning can be done only by HASH or KEY, never by LIST or RANGE (create-table.html).",
          rejects: [
            "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) SUBPARTITION BY LIST (a) (PARTITION cov_p0 VALUES LESS THAN (10))",
          ],
        },
      ),
      item(
        "CREATE TABLE ... PARTITION name ... [STORAGE] ENGINE [=] engine_name",
        doc("create-table", "create-table-partitioning"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10) ENGINE=InnoDB, PARTITION cov_p1 VALUES LESS THAN MAXVALUE ENGINE=InnoDB)",
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10) STORAGE ENGINE=InnoDB, PARTITION cov_p1 VALUES LESS THAN MAXVALUE ENGINE=InnoDB)",
        ],
        {
          note: "All partitions of a table must use the same storage engine (create-table.html). Native-confirmed on the pinned 8.4.13.1 server: both positions are accepted — ENGINE=InnoDB with and without the optional STORAGE keyword before ENGINE.",
        },
      ),
      item(
        "CREATE TABLE ... PARTITION name ... COMMENT [=] 'string'",
        doc("create-table", "create-table-partitioning"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10) COMMENT='first partition', PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
        ],
      ),
      item(
        "CREATE TABLE ... PARTITION name ... MAX_ROWS [=] value",
        doc("create-table", "create-table-partitioning"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10) MAX_ROWS=1000, PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
        ],
        {
          note: "Per-partition MAX_ROWS and MIN_ROWS act only as suggestions to the server (create-table.html).",
        },
      ),
      item(
        "CREATE TABLE ... PARTITION name ... MIN_ROWS [=] value",
        doc("create-table", "create-table-partitioning"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10) MIN_ROWS=10, PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
        ],
      ),
      item(
        "CREATE TABLE ... PARTITION name ... TABLESPACE [=] tablespace_name",
        doc("create-table", "create-table-partitioning"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10) TABLESPACE=innodb_file_per_table, PARTITION cov_p1 VALUES LESS THAN MAXVALUE TABLESPACE=innodb_file_per_table)",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: the manual permits designating innodb_file_per_table for each partition but not shared tablespaces (create-table.html, partition_definition), and the probe is accepted.",
        },
      ),
      item(
        "CREATE TABLE ... PARTITION name ... {DATA | INDEX} DIRECTORY [=] 'path'",
        doc("create-table", "create-table-partitioning"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10) DATA DIRECTORY='/tmp/cov_data', PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10) INDEX DIRECTORY='/tmp/cov_index', PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
        ],
        {
          skipNative:
            "Needs an absolute directory outside the data directory that exists on the host, plus the FILE privilege; the exact path must be decided with a native experiment (create-table.html, partition_definition).",
        },
      ),
      item(
        "CREATE TABLE ... partition_definition ... (subpartition_definition, ...)",
        doc("create-table", "create-table-partitioning"),
        [
          "CREATE TABLE cov_ct (a INT) PARTITION BY RANGE (a) SUBPARTITION BY HASH (a) (PARTITION cov_p0 VALUES LESS THAN (10) (SUBPARTITION cov_s0, SUBPARTITION cov_s1), PARTITION cov_p1 VALUES LESS THAN MAXVALUE (SUBPARTITION cov_s2, SUBPARTITION cov_s3))",
        ],
        {
          note: "Explicit SUBPARTITION definitions replace the SUBPARTITIONS num clause; a subpartition definition takes the same options as a partition definition (create-table.html).",
        },
      ),
    ],
    title: "CREATE TABLE: partitioning",
  },
  {
    items: [
      item(
        "ALTER TABLE ... ADD [COLUMN] col_name column_definition [FIRST | AFTER col_name]",
        doc("alter-table", "alter-table-add-drop-column"),
        [
          "ALTER TABLE cov_t ADD COLUMN b INT",
          "ALTER TABLE cov_t ADD b INT",
          "ALTER TABLE cov_t ADD COLUMN b INT FIRST",
          "ALTER TABLE cov_t ADD COLUMN b INT AFTER a",
        ],
        {
          note: "COLUMN is optional except for RENAME COLUMN (alter-table.html). The rejection probes are a duplicate column name and the mutually exclusive FIRST and AFTER positions.",
          rejects: [
            "ALTER TABLE cov_t ADD COLUMN a INT",
            "ALTER TABLE cov_t ADD COLUMN b INT FIRST AFTER a",
          ],
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... ADD [COLUMN] (col_name column_definition, ...)",
        doc("alter-table", "alter-table-add-drop-column"),
        ["ALTER TABLE cov_t ADD COLUMN (b INT, c INT)", "ALTER TABLE cov_t ADD (b INT, c INT)"],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "ALTER TABLE ... ALTER [COLUMN] col_name SET DEFAULT {literal | (expr)}",
        doc("alter-table", "alter-table-redefine-column"),
        [
          "ALTER TABLE cov_t ALTER COLUMN a SET DEFAULT 5",
          "ALTER TABLE cov_t ALTER a SET DEFAULT (1 + 1)",
          "ALTER TABLE cov_t ALTER COLUMN b SET DEFAULT 'x'",
        ],
        { setup: "CREATE TABLE cov_t (a INT, b VARCHAR(20));" },
      ),
      item(
        "ALTER TABLE ... ALTER [COLUMN] col_name SET {VISIBLE | INVISIBLE}",
        doc("alter-table", "alter-table-redefine-column"),
        ["ALTER TABLE cov_t ALTER COLUMN a SET INVISIBLE", "ALTER TABLE cov_t ALTER a SET VISIBLE"],
        {
          note: "A table must have at least one visible column (invisible-columns.html), so making every column invisible is refused.",
          rejects: ["ALTER TABLE cov_t ALTER COLUMN a SET INVISIBLE, ALTER COLUMN b SET INVISIBLE"],
          setup: "CREATE TABLE cov_t (a INT, b INT);",
        },
      ),
      item(
        "ALTER TABLE ... ALTER [COLUMN] col_name DROP DEFAULT",
        doc("alter-table", "alter-table-redefine-column"),
        ["ALTER TABLE cov_t ALTER COLUMN a DROP DEFAULT", "ALTER TABLE cov_t ALTER a DROP DEFAULT"],
        { setup: "CREATE TABLE cov_t (a INT DEFAULT 0, b INT);" },
      ),
      item(
        "ALTER TABLE ... CHANGE [COLUMN] old_col_name new_col_name column_definition [FIRST | AFTER col_name]",
        doc("alter-table", "alter-table-redefine-column"),
        [
          "ALTER TABLE cov_t CHANGE COLUMN a b INT",
          "ALTER TABLE cov_t CHANGE a b BIGINT NOT NULL",
          "ALTER TABLE cov_t CHANGE COLUMN a b INT FIRST",
          "ALTER TABLE cov_t CHANGE COLUMN a b INT AFTER c",
        ],
        { setup: "CREATE TABLE cov_t (a INT, c INT);" },
      ),
      item(
        "ALTER TABLE ... MODIFY [COLUMN] col_name column_definition [FIRST | AFTER col_name]",
        doc("alter-table", "alter-table-redefine-column"),
        [
          "ALTER TABLE cov_t MODIFY COLUMN a BIGINT",
          "ALTER TABLE cov_t MODIFY a BIGINT FIRST",
          "ALTER TABLE cov_t MODIFY COLUMN a BIGINT AFTER b",
        ],
        { setup: "CREATE TABLE cov_t (a INT, b INT);" },
      ),
      item(
        "ALTER TABLE ... DROP [COLUMN] col_name",
        doc("alter-table", "alter-table-add-drop-column"),
        ["ALTER TABLE cov_t DROP COLUMN a", "ALTER TABLE cov_t DROP a"],
        {
          note: "A table with only one column cannot lose it (alter-table.html), and dropping a non-existing column is refused.",
          rejects: ["ALTER TABLE cov_s DROP COLUMN a", "ALTER TABLE cov_t DROP COLUMN z"],
          setup: "CREATE TABLE cov_t (a INT, b INT);\nCREATE TABLE cov_s (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... RENAME COLUMN old_col_name TO new_col_name",
        doc("alter-table", "alter-table-redefine-column"),
        [
          "ALTER TABLE cov_t RENAME COLUMN a TO c",
          "ALTER TABLE cov_t RENAME COLUMN a TO b, RENAME COLUMN b TO a",
        ],
        {
          note: "COLUMN is required here to distinguish the operation from renaming the table (alter-table.html), so the rejection probe without COLUMN is refused. The second probe swaps two names in one statement, which the manual shows as valid.",
          rejects: ["ALTER TABLE cov_t RENAME a TO c"],
          setup: "CREATE TABLE cov_t (a INT, b INT);",
        },
      ),
    ],
    title: "ALTER TABLE: columns",
  },
  {
    items: [
      item(
        "ALTER TABLE ... ADD {INDEX | KEY} [index_name] [index_type] (key_part, ...) [index_option] ...",
        doc("alter-table", "alter-table-index"),
        [
          "ALTER TABLE cov_t ADD INDEX (a)",
          "ALTER TABLE cov_t ADD KEY cov_idx (a)",
          "ALTER TABLE cov_t ADD INDEX cov_idx (a) USING BTREE",
          "ALTER TABLE cov_t ADD INDEX (b(10))",
          "ALTER TABLE cov_t ADD INDEX ((a + 1))",
        ],
        {
          rejects: ["ALTER TABLE cov_t ADD INDEX (z)"],
          setup: "CREATE TABLE cov_t (a INT, b VARCHAR(20));",
        },
      ),
      item(
        "ALTER TABLE ... ADD {FULLTEXT | SPATIAL} [INDEX | KEY] [index_name] (key_part, ...) [index_option] ...",
        doc("alter-table", "alter-table-index"),
        [
          "ALTER TABLE cov_t ADD FULLTEXT (b)",
          "ALTER TABLE cov_t ADD FULLTEXT INDEX cov_ft (b)",
          "ALTER TABLE cov_t ADD SPATIAL INDEX cov_sp (g)",
        ],
        { setup: "CREATE TABLE cov_t (a INT, b VARCHAR(20), g GEOMETRY NOT NULL);" },
      ),
      item(
        "ALTER TABLE ... ADD [CONSTRAINT [symbol]] PRIMARY KEY [index_type] (key_part, ...) [index_option] ...",
        doc("alter-table", "alter-table-index"),
        [
          "ALTER TABLE cov_t ADD PRIMARY KEY (a)",
          "ALTER TABLE cov_t ADD CONSTRAINT cov_pk PRIMARY KEY (a, b)",
        ],
        {
          note: "A table can have only one primary key, so adding one to cov_pk, which has one, is refused (alter-table.html).",
          rejects: ["ALTER TABLE cov_pk ADD PRIMARY KEY (b)"],
          setup:
            "CREATE TABLE cov_t (a INT, b INT);\nCREATE TABLE cov_pk (a INT PRIMARY KEY, b INT);",
        },
      ),
      item(
        "ALTER TABLE ... ADD [CONSTRAINT [symbol]] UNIQUE [INDEX | KEY] [index_name] [index_type] (key_part, ...) [index_option] ...",
        doc("alter-table", "alter-table-index"),
        [
          "ALTER TABLE cov_t ADD UNIQUE (a)",
          "ALTER TABLE cov_t ADD UNIQUE INDEX cov_uq (a)",
          "ALTER TABLE cov_t ADD CONSTRAINT cov_uq UNIQUE KEY (a, b)",
        ],
        { setup: "CREATE TABLE cov_t (a INT, b INT);" },
      ),
      item(
        "ALTER TABLE ... ADD [CONSTRAINT [symbol]] FOREIGN KEY [index_name] (col_name, ...) reference_definition",
        doc("alter-table", "alter-table-foreign-key"),
        [
          "ALTER TABLE cov_t ADD FOREIGN KEY (a) REFERENCES cov_p (id)",
          "ALTER TABLE cov_t ADD CONSTRAINT cov_fk FOREIGN KEY (a) REFERENCES cov_p (id)",
          "ALTER TABLE cov_t ADD FOREIGN KEY cov_fk (a) REFERENCES cov_p (id) ON DELETE CASCADE",
        ],
        {
          note: "For ALTER TABLE, unlike CREATE TABLE, ADD FOREIGN KEY ignores a given index_name and uses an automatically generated foreign key name (alter-table.html); the CONSTRAINT symbol is the way to name it.",
          setup: `${parent}\nCREATE TABLE cov_t (a INT, b INT);`,
        },
      ),
      item(
        "ALTER TABLE ... ADD [CONSTRAINT [symbol]] CHECK (expr) [[NOT] ENFORCED]",
        doc("alter-table", "alter-table-foreign-key"),
        [
          "ALTER TABLE cov_t ADD CHECK (a > 0)",
          "ALTER TABLE cov_t ADD CONSTRAINT cov_chk CHECK (a > b)",
          "ALTER TABLE cov_t ADD CHECK (a > 0) NOT ENFORCED",
        ],
        { setup: "CREATE TABLE cov_t (a INT, b INT);" },
      ),
      item(
        "ALTER TABLE ... DROP {CHECK | CONSTRAINT} symbol",
        doc("alter-table", "alter-table-foreign-key"),
        ["ALTER TABLE cov_t DROP CHECK cov_chk", "ALTER TABLE cov_t DROP CONSTRAINT cov_chk"],
        { setup: "CREATE TABLE cov_t (a INT, CONSTRAINT cov_chk CHECK (a > 0));" },
      ),
      item(
        "ALTER TABLE ... ALTER {CHECK | CONSTRAINT} symbol [NOT] ENFORCED",
        doc("alter-table", "alter-table-foreign-key"),
        [
          "ALTER TABLE cov_t ALTER CHECK cov_chk NOT ENFORCED",
          "ALTER TABLE cov_t ALTER CONSTRAINT cov_chk ENFORCED",
        ],
        {
          note: "Only CHECK constraints can be altered to be unenforced; all other constraint types are always enforced (alter-table.html).",
          setup: "CREATE TABLE cov_t (a INT, CONSTRAINT cov_chk CHECK (a > 0));",
        },
      ),
      item(
        "ALTER TABLE ... DROP {INDEX | KEY} index_name",
        doc("alter-table", "alter-table-index"),
        ["ALTER TABLE cov_t DROP INDEX cov_idx", "ALTER TABLE cov_t DROP KEY cov_idx"],
        {
          rejects: ["ALTER TABLE cov_t DROP INDEX cov_nope"],
          setup: "CREATE TABLE cov_t (a INT, INDEX cov_idx (a));",
        },
      ),
      item(
        "ALTER TABLE ... DROP PRIMARY KEY",
        doc("alter-table", "alter-table-index"),
        ["ALTER TABLE cov_t DROP PRIMARY KEY"],
        {
          note: "Dropping a primary key when there is none is refused (alter-table.html).",
          rejects: ["ALTER TABLE cov_np DROP PRIMARY KEY"],
          setup:
            "CREATE TABLE cov_t (a INT PRIMARY KEY, b INT);\nCREATE TABLE cov_np (a INT, b INT);",
        },
      ),
      item(
        "ALTER TABLE ... DROP FOREIGN KEY fk_symbol",
        doc("alter-table", "alter-table-foreign-key"),
        ["ALTER TABLE cov_t DROP FOREIGN KEY cov_fk"],
        {
          setup: `${parent}\nCREATE TABLE cov_t (a INT, CONSTRAINT cov_fk FOREIGN KEY (a) REFERENCES cov_p (id));`,
        },
      ),
      item(
        "ALTER TABLE ... RENAME {INDEX | KEY} old_index_name TO new_index_name",
        doc("alter-table", "alter-table-index"),
        [
          "ALTER TABLE cov_t RENAME INDEX cov_idx TO cov_idx2",
          "ALTER TABLE cov_t RENAME KEY cov_idx TO cov_idx2",
        ],
        {
          note: "The cov_nope rejection probe proves only a nonexistent index. Neither index name can be PRIMARY (alter-table.html): both PRIMARY rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server with \"Incorrect index name 'PRIMARY'\".",
          rejects: [
            "ALTER TABLE cov_t RENAME INDEX cov_nope TO cov_idx2",
            "ALTER TABLE cov_t RENAME INDEX `PRIMARY` TO cov_idx2",
            "ALTER TABLE cov_t RENAME INDEX cov_idx TO `PRIMARY`",
          ],
          setup: "CREATE TABLE cov_t (a INT PRIMARY KEY, b INT, INDEX cov_idx (b));",
        },
      ),
      item(
        "ALTER TABLE ... ALTER INDEX index_name {VISIBLE | INVISIBLE}",
        doc("alter-table", "alter-table-index"),
        [
          "ALTER TABLE cov_t ALTER INDEX cov_idx INVISIBLE",
          "ALTER TABLE cov_t ALTER INDEX cov_idx VISIBLE",
        ],
        {
          note: "Index visibility does not apply to primary keys, explicit or implicit (alter-table.html); PRIMARY is a reserved word and must be quoted.",
          rejects: ["ALTER TABLE cov_t ALTER INDEX `PRIMARY` INVISIBLE"],
          setup: "CREATE TABLE cov_t (a INT PRIMARY KEY, b INT, INDEX cov_idx (b));",
        },
      ),
      item(
        "ALTER TABLE ... {DISABLE | ENABLE} KEYS",
        doc("alter-table", "alter-table-index"),
        ["ALTER TABLE cov_t DISABLE KEYS", "ALTER TABLE cov_t ENABLE KEYS"],
        {
          note: "Key updating control is documented for MyISAM tables (alter-table.html), so the setup uses a MyISAM table with a nonunique index.",
          setup: myisamIndexed,
        },
      ),
    ],
    title: "ALTER TABLE: indexes and constraints",
  },
  {
    items: [
      item(
        "ALTER TABLE ... ENGINE [=] engine_name",
        doc("alter-table", "alter-table-options"),
        [
          "ALTER TABLE cov_t ENGINE=InnoDB",
          "ALTER TABLE cov_t ENGINE MyISAM",
          "ALTER TABLE cov_t ENGINE=MEMORY",
          "ALTER TABLE cov_t ENGINE=MERGE",
          "ALTER TABLE cov_t ENGINE=BLACKHOLE",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: ENGINE=MERGE and ENGINE=BLACKHOLE are accepted, contrary to alter-table.html, which states ALTER TABLE cannot change the storage engine of a table to MERGE or BLACKHOLE. An unavailable engine is still refused under the pinned NO_ENGINE_SUBSTITUTION sql_mode (the remaining rejection probe). ALTER TABLE ... ENGINE=InnoDB on an InnoDB table is the documented null ALTER TABLE.",
          rejects: ["ALTER TABLE cov_t ENGINE=cov_no_such_engine"],
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... AUTO_INCREMENT [=] value",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t AUTO_INCREMENT=100", "ALTER TABLE cov_t AUTO_INCREMENT 100"],
        { setup: "CREATE TABLE cov_t (a INT AUTO_INCREMENT PRIMARY KEY);" },
      ),
      item(
        "ALTER TABLE ... AVG_ROW_LENGTH [=] value",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t AVG_ROW_LENGTH=100"],
        {
          note: "Documented for MyISAM sizing, so the setup uses a MyISAM table.",
          setup: myisamTable,
        },
      ),
      item(
        "ALTER TABLE ... [DEFAULT] CHARACTER SET [=] charset_name [COLLATE [=] collation_name]",
        doc("alter-table", "alter-table-character-set"),
        [
          "ALTER TABLE cov_t CHARACTER SET=utf8mb4",
          "ALTER TABLE cov_t DEFAULT CHARACTER SET utf8mb4 COLLATE=utf8mb4_bin",
        ],
        { setup: "CREATE TABLE cov_t (a INT, b VARCHAR(20));" },
      ),
      item(
        "ALTER TABLE ... CONVERT TO CHARACTER SET charset_name [COLLATE collation_name]",
        doc("alter-table", "alter-table-character-set"),
        [
          "ALTER TABLE cov_t CONVERT TO CHARACTER SET utf8mb4",
          "ALTER TABLE cov_t CONVERT TO CHARACTER SET latin1 COLLATE latin1_bin",
        ],
        {
          note: "CONVERT TO changes the default character set and all character columns (alter-table.html).",
          setup: "CREATE TABLE cov_t (a INT, b VARCHAR(20));",
        },
      ),
      item(
        "ALTER TABLE ... [DEFAULT] COLLATE [=] collation_name",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t COLLATE=utf8mb4_bin", "ALTER TABLE cov_t DEFAULT COLLATE utf8mb4_bin"],
        { setup: "CREATE TABLE cov_t (a INT, b VARCHAR(20));" },
      ),
      item(
        "ALTER TABLE ... CHECKSUM [=] {0 | 1}",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t CHECKSUM=1", "ALTER TABLE cov_t CHECKSUM=0"],
        { note: "MyISAM only, so the setup uses a MyISAM table.", setup: myisamTable },
      ),
      item(
        "ALTER TABLE ... COMMENT [=] 'string'",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t COMMENT='new comment'", "ALTER TABLE cov_t COMMENT 'new comment'"],
        {
          note: "ALTER TABLE ... COMMENT replaces any existing comment (alter-table.html).",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... COMPRESSION [=] {'ZLIB' | 'LZ4' | 'NONE'}",
        doc("innodb-page-compression"),
        [
          "ALTER TABLE cov_t COMPRESSION='ZLIB'",
          "ALTER TABLE cov_t COMPRESSION='LZ4'",
          "ALTER TABLE cov_t COMPRESSION='NONE'",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: all three ALTER TABLE ... COMPRESSION probes ('ZLIB', 'LZ4' and 'NONE') are accepted on darwin arm64, unlike the CREATE TABLE ... COMPRESSION='ZLIB'/'LZ4' probes, which fail there with the punch-hole error and are skipNative in the CREATE TABLE: table options section.",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... DELAY_KEY_WRITE [=] {0 | 1}",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t DELAY_KEY_WRITE=1", "ALTER TABLE cov_t DELAY_KEY_WRITE=0"],
        { note: "MyISAM only, so the setup uses a MyISAM table.", setup: myisamTable },
      ),
      item(
        "ALTER TABLE ... ENCRYPTION [=] 'N'",
        doc("innodb-data-encryption"),
        ["ALTER TABLE cov_t ENCRYPTION='N'"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: ENCRYPTION='N' is accepted without a configured keyring (innodb-data-encryption.html).",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... ENCRYPTION [=] 'Y'",
        doc("innodb-data-encryption"),
        ["ALTER TABLE cov_t ENCRYPTION='Y'"],
        {
          setup: "CREATE TABLE cov_t (a INT);",
          skipNative:
            "Can't find master key from keyring, please check in the server log if a keyring is loaded and initialized successfully. — the exact native error on the pinned 8.4.13.1 server: no keyring is configured, so ENCRYPTION='Y' cannot run natively here. This is a missing-keyring refusal, not a syntax rejection (innodb-data-encryption.html).",
        },
      ),
      item(
        "ALTER TABLE ... SECONDARY_ENGINE_ATTRIBUTE [=] 'string'",
        doc("alter-table", "alter-table-options"),
        [`ALTER TABLE cov_t SECONDARY_ENGINE_ATTRIBUTE='{"k":"v"}'`],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "ALTER TABLE ... INSERT_METHOD [=] {NO | FIRST | LAST}",
        doc("alter-table", "alter-table-options"),
        [
          "ALTER TABLE cov_t INSERT_METHOD=FIRST",
          "ALTER TABLE cov_t INSERT_METHOD=LAST",
          "ALTER TABLE cov_t INSERT_METHOD=NO",
        ],
        {
          note: "INSERT_METHOD is useful for MERGE tables only, so the setup creates one. Native-confirmed on the pinned 8.4.13.1 server: FIRST, LAST and NO are all accepted with the MERGE setup.",
          setup: `${mergeMembers}\nCREATE TABLE cov_t (a INT) ENGINE=MERGE UNION=(cov_m1, cov_m2);`,
        },
      ),
      item(
        "ALTER TABLE ... KEY_BLOCK_SIZE [=] value",
        doc("alter-table", "alter-table-options"),
        [
          "ALTER TABLE cov_t KEY_BLOCK_SIZE=8",
          "ALTER TABLE cov_t ROW_FORMAT=COMPRESSED KEY_BLOCK_SIZE=8",
        ],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "ALTER TABLE ... MAX_ROWS [=] value",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t MAX_ROWS=1000000"],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "ALTER TABLE ... MIN_ROWS [=] value",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t MIN_ROWS=100"],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "ALTER TABLE ... PACK_KEYS [=] {0 | 1 | DEFAULT}",
        doc("alter-table", "alter-table-options"),
        [
          "ALTER TABLE cov_t PACK_KEYS=0",
          "ALTER TABLE cov_t PACK_KEYS=1",
          "ALTER TABLE cov_t PACK_KEYS=DEFAULT",
        ],
        {
          note: "Takes effect only with MyISAM tables. Native-confirmed on the pinned 8.4.13.1 server: 0, 1 and DEFAULT are all accepted with the MyISAM setup.",
          setup: myisamTable,
        },
      ),
      item(
        "ALTER TABLE ... PASSWORD [=] 'string'",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t PASSWORD='secret'"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: the manual says this option is unused, but it is still accepted under the 8.4 ALTER TABLE table_option grammar (alter-table.html).",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... ROW_FORMAT [=] {DEFAULT | DYNAMIC | FIXED | COMPRESSED | REDUNDANT | COMPACT}",
        doc("alter-table", "alter-table-options"),
        [
          "ALTER TABLE cov_t ROW_FORMAT=DYNAMIC",
          "ALTER TABLE cov_t ROW_FORMAT=COMPRESSED",
          "ALTER TABLE cov_t ROW_FORMAT=DEFAULT",
          "ALTER TABLE cov_t ROW_FORMAT=REDUNDANT",
          "ALTER TABLE cov_t ROW_FORMAT=COMPACT",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: DYNAMIC, COMPRESSED, DEFAULT, REDUNDANT and COMPACT are accepted on InnoDB, while ROW_FORMAT=FIXED is refused with \"Table storage engine 'InnoDB' does not support the create option 'ROW_TYPE'\" under the default innodb_strict_mode, as for CREATE TABLE (innodb-row-format.html). FIXED is therefore a rejection probe, not a positive InnoDB probe.",
          rejects: ["ALTER TABLE cov_t ROW_FORMAT=FIXED"],
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... STATS_AUTO_RECALC [=] {DEFAULT | 0 | 1}",
        doc("alter-table", "alter-table-options"),
        [
          "ALTER TABLE cov_t STATS_AUTO_RECALC=0",
          "ALTER TABLE cov_t STATS_AUTO_RECALC=1",
          "ALTER TABLE cov_t STATS_AUTO_RECALC=DEFAULT",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: 0, 1 and DEFAULT are all accepted.",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... STATS_PERSISTENT [=] {DEFAULT | 0 | 1}",
        doc("alter-table", "alter-table-options"),
        [
          "ALTER TABLE cov_t STATS_PERSISTENT=0",
          "ALTER TABLE cov_t STATS_PERSISTENT=1",
          "ALTER TABLE cov_t STATS_PERSISTENT=DEFAULT",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: 0, 1 and DEFAULT are all accepted.",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... STATS_SAMPLE_PAGES [=] value",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t STATS_SAMPLE_PAGES=10"],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "ALTER TABLE ... TABLESPACE [=] tablespace_name",
        doc("alter-table", "alter-table-options"),
        [
          "ALTER TABLE cov_t TABLESPACE=innodb_file_per_table",
          "ALTER TABLE cov_t TABLESPACE=innodb_system",
          "ALTER TABLE cov_t TABLESPACE=innodb_file_per_table STORAGE DISK",
        ],
        {
          note: "ALTER TABLE ... TABLESPACE moves InnoDB tables between file-per-table, general and system tablespaces and always rebuilds (alter-table.html). Native-confirmed on the pinned 8.4.13.1 server: TABLESPACE=innodb_file_per_table STORAGE DISK is accepted, contrary to the NDB-only reading of the STORAGE keyword (see the CREATE TABLE: table options section).",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... UNION [=] (tbl_name [, tbl_name] ...)",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t UNION=(cov_m1)"],
        {
          setup: `${mergeMembers}\nCREATE TABLE cov_t (a INT) ENGINE=MERGE UNION=(cov_m1, cov_m2);`,
        },
      ),
      item(
        "ALTER TABLE ... ALGORITHM [=] {DEFAULT | INSTANT | INPLACE | COPY}",
        doc("alter-table", "alter-table-performance"),
        [
          "ALTER TABLE cov_t ADD COLUMN b INT, ALGORITHM=INSTANT",
          "ALTER TABLE cov_t ADD COLUMN b INT, ALGORITHM=INPLACE",
          "ALTER TABLE cov_t ADD COLUMN b INT, ALGORITHM=COPY",
          "ALTER TABLE cov_t ADD COLUMN b INT, ALGORITHM=DEFAULT",
          "ALTER TABLE cov_t ENGINE=InnoDB, ALGORITHM=INPLACE",
        ],
        {
          note: "Specifying an ALGORITHM clause requires the operation to support it or fail (alter-table.html); native-confirmed on the pinned 8.4.13.1 server: the rejection probe asking for INSTANT on a column type change, which only COPY supports, is refused.",
          rejects: ["ALTER TABLE cov_t MODIFY COLUMN a BIGINT, ALGORITHM=INSTANT"],
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... LOCK [=] {DEFAULT | NONE | SHARED | EXCLUSIVE}",
        doc("alter-table", "alter-table-concurrency"),
        [
          "ALTER TABLE cov_t ADD INDEX cov_idx (a), LOCK=NONE",
          "ALTER TABLE cov_t ADD INDEX cov_idx (a), LOCK=SHARED",
          "ALTER TABLE cov_t ADD INDEX cov_idx (a), LOCK=EXCLUSIVE",
          "ALTER TABLE cov_t ADD INDEX cov_idx (a), LOCK=DEFAULT",
        ],
        {
          note: "Only LOCK=DEFAULT is permitted for operations that use ALGORITHM=INSTANT (alter-table.html), hence the rejection probe. Adding a secondary index is an INPLACE operation that supports every LOCK value, hence the probes.",
          rejects: ["ALTER TABLE cov_t ADD COLUMN b INT, ALGORITHM=INSTANT, LOCK=NONE"],
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... FORCE",
        doc("alter-table", "alter-table-options"),
        ["ALTER TABLE cov_t FORCE"],
        {
          note: "FORCE performs a null ALTER TABLE that rebuilds the table (alter-table.html).",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... ORDER BY col_name [, col_name] ...",
        doc("alter-table", "alter-table-row-order"),
        ["ALTER TABLE cov_t ORDER BY a", "ALTER TABLE cov_t ORDER BY a DESC, b"],
        {
          note: "ORDER BY creates the new table with rows in a specific order and is documented for MyISAM; only column names, optionally with ASC or DESC, are permitted (alter-table.html).",
          setup: "CREATE TABLE cov_t (a INT, b INT) ENGINE=MyISAM;",
        },
      ),
      item(
        "ALTER TABLE ... DISCARD TABLESPACE",
        doc("alter-table", "alter-table-import"),
        ["ALTER TABLE cov_t DISCARD TABLESPACE"],
        {
          note: "DISCARD TABLESPACE discards the file-per-table tablespace of an InnoDB table (alter-table.html); the fresh per-probe database makes it safe to run.",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... IMPORT TABLESPACE",
        doc("alter-table", "alter-table-import"),
        ["ALTER TABLE cov_t IMPORT TABLESPACE"],
        {
          setup: "CREATE TABLE cov_t (a INT);\nALTER TABLE cov_t DISCARD TABLESPACE;",
          skipNative:
            "IMPORT TABLESPACE needs the transported .ibd and .cfg files of a previously discarded tablespace, copied from another server or a backup; the per-probe fresh database cannot provide them.",
        },
      ),
      item(
        "ALTER TABLE ... {WITHOUT | WITH} VALIDATION",
        doc("alter-table-generated-columns"),
        [
          "ALTER TABLE cov_t MODIFY COLUMN b INT AS (a + 2) VIRTUAL, WITHOUT VALIDATION",
          "ALTER TABLE cov_t MODIFY COLUMN b INT AS (a + 2) VIRTUAL, WITH VALIDATION",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: the alter_option grammar lists {WITHOUT | WITH} VALIDATION as a comma-separated alter_option, and that placement is accepted (the manual's prose gives no example statement). VALIDATION is permitted only with ADD COLUMN, CHANGE COLUMN and MODIFY COLUMN, so the ENGINE rejection probe is refused (alter-table-generated-columns.html).",
          rejects: ["ALTER TABLE cov_t ENGINE=InnoDB, WITH VALIDATION"],
          setup: "CREATE TABLE cov_t (a INT, b INT AS (a + 1) VIRTUAL);",
        },
      ),
    ],
    title: "ALTER TABLE: options, ALGORITHM and LOCK",
  },
  {
    items: [
      item(
        "ALTER TABLE ... ADD PARTITION (partition_definition) | ADD PARTITION PARTITIONS num",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t ADD PARTITION (PARTITION cov_p3 VALUES LESS THAN (30))",
          "ALTER TABLE cov_h ADD PARTITION PARTITIONS 2",
        ],
        {
          note: "RANGE and LIST tables add a defined partition; HASH and KEY tables add partitions with ADD PARTITION PARTITIONS num (partitioning-management-hash-key.html). The setup uses bounded partitions without a terminal MAXVALUE because native validation showed that adding a partition after a MAXVALUE partition is refused ('MAXVALUE can only be used in last partition definition'). ADD PARTITION supports no IF [NOT] EXISTS, and partition operations cannot be combined with other alter specifications (alter-table-partition-operations.html); both rejection probes are native-confirmed refusals.",
          rejects: [
            "ALTER TABLE cov_t ADD PARTITION IF NOT EXISTS (PARTITION cov_p3 VALUES LESS THAN (30))",
            "ALTER TABLE cov_t ADD PARTITION (PARTITION cov_p3 VALUES LESS THAN (30)), ADD COLUMN b INT",
          ],
          setup: `${boundedRangePartitioned}\nCREATE TABLE cov_h (a INT) PARTITION BY HASH (a) PARTITIONS 2;`,
        },
      ),
      item(
        "ALTER TABLE ... DROP PARTITION partition_names",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t DROP PARTITION cov_p0",
          "ALTER TABLE cov_t DROP PARTITION cov_p0, cov_p1",
        ],
        {
          note: "DROP PARTITION works only for RANGE and LIST partitions; HASH and KEY partitions are reduced with COALESCE PARTITION instead (alter-table-partition-operations.html). cov_h's partitions are auto-named p0, p1.",
          rejects: ["ALTER TABLE cov_h DROP PARTITION p0"],
          setup: `${rangePartitioned}\nCREATE TABLE cov_h (a INT) PARTITION BY HASH (a) PARTITIONS 2;`,
        },
      ),
      item(
        "ALTER TABLE ... DISCARD PARTITION {partition_names | ALL} TABLESPACE",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t DISCARD PARTITION cov_p0 TABLESPACE",
          "ALTER TABLE cov_t DISCARD PARTITION ALL TABLESPACE",
        ],
        { setup: rangePartitioned },
      ),
      item(
        "ALTER TABLE ... IMPORT PARTITION {partition_names | ALL} TABLESPACE",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t IMPORT PARTITION cov_p0 TABLESPACE",
          "ALTER TABLE cov_t IMPORT PARTITION ALL TABLESPACE",
        ],
        {
          setup: `${rangePartitioned}\nALTER TABLE cov_t DISCARD PARTITION ALL TABLESPACE;`,
          skipNative:
            "IMPORT PARTITION needs the transported .ibd and .cfg files of the previously discarded partition tablespaces, copied from another server or a backup; the per-probe fresh database cannot provide them, so neither the named-partition probe nor the ALL probe can run natively here. The setup discards ALL partitions before the import, and the ALL probe has not been run natively.",
        },
      ),
      item(
        "ALTER TABLE ... TRUNCATE PARTITION {partition_names | ALL}",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t TRUNCATE PARTITION cov_p0",
          "ALTER TABLE cov_t TRUNCATE PARTITION cov_p0, cov_p2",
          "ALTER TABLE cov_t TRUNCATE PARTITION ALL",
        ],
        { setup: rangePartitioned },
      ),
      item(
        "ALTER TABLE ... COALESCE PARTITION number",
        doc("alter-table-partition-operations"),
        ["ALTER TABLE cov_t COALESCE PARTITION 2"],
        {
          note: "COALESCE PARTITION works only on HASH and KEY tables, and removing more partitions than the table has (here all 4) is refused with 'Cannot remove all partitions' (partitioning-management-hash-key.html).",
          rejects: [
            "ALTER TABLE cov_r COALESCE PARTITION 1",
            "ALTER TABLE cov_t COALESCE PARTITION 4",
          ],
          setup: `${hashPartitioned}\nCREATE TABLE cov_r (a INT) PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10), PARTITION cov_p1 VALUES LESS THAN MAXVALUE);`,
        },
      ),
      item(
        "ALTER TABLE ... REORGANIZE PARTITION partition_names INTO (partition_definitions)",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t REORGANIZE PARTITION cov_p0 INTO (PARTITION cov_p0 VALUES LESS THAN (5), PARTITION cov_p5 VALUES LESS THAN (10))",
          "ALTER TABLE cov_t REORGANIZE PARTITION cov_p0, cov_p1 INTO (PARTITION cov_p01 VALUES LESS THAN (20))",
        ],
        {
          note: "REORGANIZE PARTITION splits one partition into several or merges several into one (alter-table-partition-operations.html).",
          setup: rangePartitioned,
        },
      ),
      item(
        "ALTER TABLE ... EXCHANGE PARTITION partition_name WITH TABLE tbl_name [{WITH | WITHOUT} VALIDATION]",
        doc("partitioning-management-exchange"),
        [
          "ALTER TABLE cov_t EXCHANGE PARTITION cov_p0 WITH TABLE cov_x",
          "ALTER TABLE cov_t EXCHANGE PARTITION cov_p0 WITH TABLE cov_x WITH VALIDATION",
          "ALTER TABLE cov_t EXCHANGE PARTITION cov_p0 WITH TABLE cov_x WITHOUT VALIDATION",
        ],
        {
          note: "The non-partitioned table must have the same structure as the partitioned table (partitioning-management-exchange.html).",
          setup: `${rangePartitioned}\nCREATE TABLE cov_x (a INT);`,
        },
      ),
      item(
        "ALTER TABLE ... ANALYZE PARTITION {partition_names | ALL}",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t ANALYZE PARTITION cov_p0",
          "ALTER TABLE cov_t ANALYZE PARTITION ALL",
          "ALTER TABLE cov_np ANALYZE PARTITION cov_p0",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: ANALYZE PARTITION on a table that is not partitioned (cov_np) is accepted, contrary to alter-table-partition-operations.html, which states the partition maintenance options are not supported for tables that are not partitioned. Only a single instance of each option can appear in one ALTER TABLE statement, so the repeated-ANALYZE rejection probe remains a native-confirmed refusal.",
          rejects: ["ALTER TABLE cov_t ANALYZE PARTITION cov_p0, ANALYZE PARTITION cov_p1"],
          setup: `${rangePartitioned}\nCREATE TABLE cov_np (a INT);`,
        },
      ),
      item(
        "ALTER TABLE ... CHECK PARTITION {partition_names | ALL}",
        doc("alter-table-partition-operations"),
        ["ALTER TABLE cov_t CHECK PARTITION cov_p0", "ALTER TABLE cov_t CHECK PARTITION ALL"],
        { setup: rangePartitioned },
      ),
      item(
        "ALTER TABLE ... OPTIMIZE PARTITION {partition_names | ALL}",
        doc("alter-table-partition-operations"),
        ["ALTER TABLE cov_t OPTIMIZE PARTITION cov_p0", "ALTER TABLE cov_t OPTIMIZE PARTITION ALL"],
        {
          note: "InnoDB does not support per-partition optimization; OPTIMIZE PARTITION rebuilds and analyzes the entire table with a warning (alter-table-partition-operations.html), so the statement still succeeds.",
          setup: rangePartitioned,
        },
      ),
      item(
        "ALTER TABLE ... REBUILD PARTITION {partition_names | ALL}",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t REBUILD PARTITION cov_p0",
          "ALTER TABLE cov_t REBUILD PARTITION ALL",
          "ALTER TABLE cov_s REBUILD PARTITION cov_p0",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: REBUILD PARTITION on a subpartitioned table (cov_s) is accepted, contrary to alter-table-partition-operations.html, which states REBUILD is expressly disallowed with subpartitions and causes ALTER TABLE to fail.",
          setup: `${rangePartitioned}\nCREATE TABLE cov_s (a INT) PARTITION BY RANGE (a) SUBPARTITION BY HASH (a) SUBPARTITIONS 2 (PARTITION cov_p0 VALUES LESS THAN (10), PARTITION cov_p1 VALUES LESS THAN MAXVALUE);`,
        },
      ),
      item(
        "ALTER TABLE ... REPAIR PARTITION {partition_names | ALL}",
        doc("alter-table-partition-operations"),
        ["ALTER TABLE cov_t REPAIR PARTITION cov_p0", "ALTER TABLE cov_t REPAIR PARTITION ALL"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: REPAIR PARTITION runs on an InnoDB partitioned table, even though REPAIR TABLE works only for MyISAM, ARCHIVE and CSV tables (repair-table.html) while 8.4 partitioning is available only for InnoDB and NDB (partitioning-limitations-storage-engines.html).",
          setup: rangePartitioned,
        },
      ),
      item(
        "ALTER TABLE ... REMOVE PARTITIONING",
        doc("alter-table-partition-operations"),
        ["ALTER TABLE cov_t REMOVE PARTITIONING"],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: simple REMOVE PARTITIONING is accepted, but the combined form is a syntax error near 'REMOVE PARTITIONING', contrary to alter-table.html, which states REMOVE PARTITIONING can be combined with other alter specifications if specified last; the combined statement is therefore a rejection probe.",
          rejects: ["ALTER TABLE cov_t ADD COLUMN b INT, REMOVE PARTITIONING"],
          setup: "CREATE TABLE cov_t (a INT) PARTITION BY HASH (a) PARTITIONS 2;",
        },
      ),
      item(
        "ALTER TABLE ... PARTITION BY ... (partition or repartition an existing table)",
        doc("alter-table-partition-operations"),
        [
          "ALTER TABLE cov_t PARTITION BY HASH (a) PARTITIONS 4",
          "ALTER TABLE cov_t2 PARTITION BY KEY (a) PARTITIONS 3",
          "ALTER TABLE cov_t PARTITION BY RANGE (a) (PARTITION cov_p0 VALUES LESS THAN (10), PARTITION cov_p1 VALUES LESS THAN MAXVALUE)",
        ],
        {
          note: "A partition_options clause beginning with PARTITION BY repartitions the table and can partition a table that is not already partitioned; it must be specified last after any other alter specifications (alter-table.html), hence the rejection probe.",
          rejects: ["ALTER TABLE cov_t PARTITION BY HASH (a) PARTITIONS 2, ADD COLUMN b INT"],
          setup:
            "CREATE TABLE cov_t (a INT);\nCREATE TABLE cov_t2 (a INT) PARTITION BY HASH (a) PARTITIONS 2;",
        },
      ),
    ],
    title: "ALTER TABLE: partitions",
  },
  {
    items: [
      item(
        "RENAME TABLE tbl_name TO new_tbl_name [, tbl_name TO new_tbl_name] ...",
        doc("rename-table"),
        ["RENAME TABLE cov_t TO cov_t2", "RENAME TABLE cov_t TO cov_t2, cov_u TO cov_u2"],
        {
          note: "Renaming a non-existing table, or to a name that already exists, is refused and no changes are made (rename-table.html).",
          rejects: ["RENAME TABLE cov_nope TO cov_x", "RENAME TABLE cov_t TO cov_u"],
          setup: "CREATE TABLE cov_t (a INT);\nCREATE TABLE cov_u (a INT);",
        },
      ),
      item(
        "RENAME TABLE current_db.tbl_name TO other_db.tbl_name (move to another database)",
        doc("rename-table"),
        ["RENAME TABLE cov_t TO cov_db2.cov_t2"],
        {
          note: "RENAME TABLE moves a table between databases; the native check drops databases that were not there when it started, so cov_db2 needs no cleanup (rename-table.html).",
          setup: "CREATE DATABASE cov_db2;\nCREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "ALTER TABLE ... RENAME [TO | AS] new_tbl_name",
        doc("rename-table"),
        [
          "ALTER TABLE cov_t RENAME cov_t2",
          "ALTER TABLE cov_t RENAME TO cov_t2",
          "ALTER TABLE cov_t RENAME AS cov_t2",
        ],
        {
          note: "Placed in this section because rename-table.html documents it as equivalent to RENAME TABLE; it is the table-renaming alter_option of ALTER TABLE.",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "DROP TABLE tbl_name [, tbl_name] ...",
        doc("drop-table"),
        ["DROP TABLE cov_t", "DROP TABLE cov_t, cov_u"],
        {
          note: "Without IF EXISTS, naming a table that does not exist fails and no changes are made (drop-table.html).",
          rejects: ["DROP TABLE cov_nope"],
          setup: "CREATE TABLE cov_t (a INT);\nCREATE TABLE cov_u (a INT);",
        },
      ),
      item(
        "DROP TABLE IF EXISTS tbl_name [, tbl_name] ...",
        doc("drop-table"),
        ["DROP TABLE IF EXISTS cov_t", "DROP TABLE IF EXISTS cov_nope"],
        {
          note: "With IF EXISTS a non-existing table produces only a NOTE diagnostic, not an error (drop-table.html).",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item("DROP TEMPORARY TABLE tbl_name", doc("drop-table"), ["DROP TEMPORARY TABLE cov_tmp"], {
        note: "The TEMPORARY keyword drops only TEMPORARY tables and causes no implicit commit (drop-table.html).",
        setup: "CREATE TEMPORARY TABLE cov_tmp (a INT);",
      }),
      item(
        "DROP TABLE ... [RESTRICT | CASCADE]",
        doc("drop-table"),
        ["DROP TABLE cov_t RESTRICT", "DROP TABLE cov_t CASCADE"],
        {
          note: "RESTRICT and CASCADE do nothing; they are permitted to make porting from other database systems easier (drop-table.html).",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
    ],
    title: "RENAME TABLE and DROP TABLE",
  },
  {
    items: [
      item(
        "CREATE INDEX index_name ON tbl_name (key_part, ...)",
        doc("create-index"),
        [
          "CREATE INDEX cov_idx ON cov_t (a)",
          "CREATE INDEX cov_idx ON cov_t (a, b)",
          "CREATE INDEX cov_idx ON cov_t (b(10))",
          "CREATE INDEX cov_idx ON cov_t (t(10))",
          "CREATE INDEX cov_idx ON cov_t (a DESC)",
          "CREATE INDEX cov_idx ON cov_t ((a + 1))",
        ],
        {
          note: "Key parts are columns with an optional prefix length, optionally ASC or DESC, or parenthesized expressions (functional key parts); a prefix length is required for TEXT (create-index.html).",
          setup: "CREATE TABLE cov_t (a INT, b VARCHAR(20), t TEXT);",
        },
      ),
      item(
        "CREATE UNIQUE INDEX index_name ON tbl_name (key_part, ...)",
        doc("create-index", "create-index-unique"),
        ["CREATE UNIQUE INDEX cov_uq ON cov_t (a)", "CREATE UNIQUE INDEX cov_uq ON cov_t (a, b)"],
        { setup: "CREATE TABLE cov_t (a INT, b INT);" },
      ),
      item(
        "CREATE FULLTEXT INDEX index_name ON tbl_name (key_part, ...)",
        doc("create-index", "create-index-fulltext"),
        ["CREATE FULLTEXT INDEX cov_ft ON cov_t (b)", "CREATE FULLTEXT INDEX cov_ft ON cov_t (t)"],
        {
          note: "FULLTEXT indexes cover CHAR, VARCHAR and TEXT columns only, over the entire column (create-index.html).",
          setup: "CREATE TABLE cov_t (a INT, b VARCHAR(20), t TEXT);",
        },
      ),
      item(
        "CREATE SPATIAL INDEX index_name ON tbl_name (key_part, ...)",
        doc("create-index", "create-index-spatial"),
        ["CREATE SPATIAL INDEX cov_sp ON cov_t (g)"],
        {
          note: "A spatial index needs a single NOT NULL spatial column; the cov_n rejection probe indexes a nullable one and is refused (create-index.html, Spatial Indexes). Native-confirmed on the pinned 8.4.13.1 server: explicit USING RTREE is a syntax error in the SPATIAL forms — before ON and after the columns — while the plain probe without USING succeeds and uses RTREE implicitly.",
          rejects: [
            "CREATE SPATIAL INDEX cov_sp ON cov_n (g)",
            "CREATE SPATIAL INDEX cov_sp USING RTREE ON cov_t (g)",
            "CREATE SPATIAL INDEX cov_sp ON cov_t (g) USING RTREE",
          ],
          setup: "CREATE TABLE cov_t (g GEOMETRY NOT NULL);\nCREATE TABLE cov_n (g GEOMETRY);",
        },
      ),
      item(
        "CREATE INDEX ... index_type: USING {BTREE | HASH} | TYPE type_name (before ON or after the key parts)",
        doc("create-index", "create-index-options"),
        [
          "CREATE INDEX cov_idx USING BTREE ON cov_t (a)",
          "CREATE INDEX cov_idx ON cov_t (a) USING BTREE",
          "CREATE INDEX cov_idx ON cov_m (a) USING HASH",
          "CREATE INDEX cov_idx ON cov_t (a) TYPE BTREE",
        ],
        {
          note: 'USING before ON is deprecated but still supported; TYPE is recognized as a synonym for USING (create-index.html) and is native-confirmed accepted in this position on the pinned 8.4.13.1 server. RTREE: the parser recognizes RTREE as a type name and RTREE implies a spatial index, so the existing rejection probe (USING RTREE on an INT column, without SPATIAL) is refused natively with "A SPATIAL index may only contain a geometrical type column". The explicit SPATIAL ... USING RTREE forms tested on the pinned server are syntax errors in every position (before ON, after ON and after the columns; and in CREATE TABLE before/after the columns) — see the CREATE SPATIAL INDEX item — while a plain spatial index uses RTREE implicitly. HASH is probed on a MEMORY table.',
          rejects: ["CREATE INDEX cov_idx ON cov_t (a) USING RTREE"],
          setup: "CREATE TABLE cov_t (a INT);\nCREATE TABLE cov_m (a INT) ENGINE=MEMORY;",
        },
      ),
      item(
        "CREATE INDEX ... index_option: KEY_BLOCK_SIZE [=] value",
        doc("create-index", "create-index-options"),
        ["CREATE INDEX cov_idx ON cov_t (a) KEY_BLOCK_SIZE=1024"],
        {
          note: "Index-level KEY_BLOCK_SIZE is supported for MyISAM and not supported at the index level for InnoDB (create-index.html), so the setup uses a MyISAM table.",
          setup: myisamTable,
        },
      ),
      item(
        "CREATE INDEX ... index_option: WITH PARSER parser_name",
        doc("create-index", "create-index-options"),
        ["CREATE FULLTEXT INDEX cov_ft ON cov_t (t) WITH PARSER ngram"],
        {
          note: "WITH PARSER is valid only for FULLTEXT indexes; ngram is the built-in parser plugin.",
          setup: "CREATE TABLE cov_t (t TEXT);",
        },
      ),
      item(
        "CREATE INDEX ... index_option: COMMENT 'string'",
        doc("create-index", "create-index-options"),
        ["CREATE INDEX cov_idx ON cov_t (a) COMMENT 'index comment'"],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "CREATE INDEX ... index_option: {VISIBLE | INVISIBLE}",
        doc("invisible-indexes"),
        [
          "CREATE INDEX cov_idx ON cov_t (a) VISIBLE",
          "CREATE INDEX cov_idx ON cov_t (a) INVISIBLE",
        ],
        { setup: "CREATE TABLE cov_t (a INT);" },
      ),
      item(
        "CREATE INDEX ... index_option: SECONDARY_ENGINE_ATTRIBUTE [=] 'string'",
        doc("create-index", "create-index-options"),
        [`CREATE INDEX cov_idx ON cov_t (a) SECONDARY_ENGINE_ATTRIBUTE='{"k":"v"}'`],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: InnoDB accepts SECONDARY_ENGINE_ATTRIBUTE at the index level, unlike ENGINE_ATTRIBUTE.",
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "CREATE INDEX ... multi-valued key part: (CAST json_path AS type ARRAY)",
        doc("create-index", "create-index-multi-valued"),
        ["CREATE INDEX cov_mv ON cov_t ((CAST(j->'$.zip' AS UNSIGNED ARRAY)))"],
        {
          note: "A multi-valued index casts a JSON array to an SQL data type array with CAST(... AS ... ARRAY) in a functional key part (create-index.html).",
          setup: "CREATE TABLE cov_t (j JSON);",
        },
      ),
      item(
        "CREATE INDEX ... [algorithm_option | lock_option] ...",
        doc("create-index", "create-index-copying"),
        [
          "CREATE INDEX cov_idx ON cov_t (a) ALGORITHM=INPLACE",
          "CREATE INDEX cov_idx ON cov_t (a) ALGORITHM=COPY",
          "CREATE INDEX cov_idx ON cov_t (a) ALGORITHM=DEFAULT",
          "CREATE INDEX cov_idx ON cov_t (a) LOCK=NONE",
          "CREATE INDEX cov_idx ON cov_t (a) LOCK=SHARED",
          "CREATE INDEX cov_idx ON cov_t (a) LOCK=EXCLUSIVE",
          "CREATE INDEX cov_idx ON cov_t (a) LOCK=DEFAULT",
          "CREATE INDEX cov_idx ON cov_t (a) ALGORITHM=INPLACE LOCK=NONE",
        ],
        {
          note: "CREATE INDEX's algorithm_option is ALGORITHM [=] {DEFAULT | INPLACE | COPY}; INSTANT is not in that grammar, hence the rejection probe (create-index.html Synopsis).",
          rejects: ["CREATE INDEX cov_idx ON cov_t (a) ALGORITHM=INSTANT"],
          setup: "CREATE TABLE cov_t (a INT);",
        },
      ),
      item(
        "DROP INDEX index_name ON tbl_name",
        doc("drop-index"),
        ["DROP INDEX cov_idx ON cov_t"],
        {
          note: "DROP INDEX is mapped to an ALTER TABLE statement that drops the index (drop-index.html).",
          rejects: ["DROP INDEX cov_nope ON cov_t"],
          setup: "CREATE TABLE cov_t (a INT, INDEX cov_idx (a));",
        },
      ),
      item(
        "DROP INDEX index_name ON tbl_name [algorithm_option | lock_option] ...",
        doc("drop-index"),
        [
          "DROP INDEX cov_idx ON cov_t ALGORITHM=INPLACE",
          "DROP INDEX cov_idx ON cov_t LOCK=NONE",
          "DROP INDEX cov_idx ON cov_t ALGORITHM=COPY LOCK=EXCLUSIVE",
        ],
        {
          note: "DROP INDEX's algorithm_option is ALGORITHM [=] {DEFAULT | INPLACE | COPY}; INSTANT is not in that grammar, hence the rejection probe (drop-index.html Synopsis).",
          rejects: ["DROP INDEX cov_idx ON cov_t ALGORITHM=INSTANT"],
          setup: "CREATE TABLE cov_t (a INT, INDEX cov_idx (a));",
        },
      ),
      item(
        "DROP INDEX `PRIMARY` ON tbl_name (drop the primary key)",
        doc("drop-index"),
        ["DROP INDEX `PRIMARY` ON cov_t"],
        {
          note: "To drop a primary key the index name is always PRIMARY, which must be specified as a quoted identifier because PRIMARY is a reserved word (drop-index.html).",
          setup: "CREATE TABLE cov_t (a INT PRIMARY KEY, b INT);",
        },
      ),
    ],
    title: "CREATE INDEX and DROP INDEX",
  },
];
