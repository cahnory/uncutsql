// Shared helpers and setups for the MySQL 8.4 probes. Object names are lower case and start with
// `cov_`; every setup runs on the engine only and is replayed by the analyzer when it parses.
import type { Item } from "../../src/catalog.ts";

export const doc = (page: string, anchor?: string) =>
  `https://dev.mysql.com/doc/refman/8.4/en/${page}.html${anchor === undefined ? "" : `#${anchor}`}`;

export const item = (
  form: string,
  reference: string,
  probes: readonly string[],
  extra: Partial<Omit<Item, "form" | "probes" | "reference">> = {},
): Item => ({ form, probes, reference, ...extra });

/** Columns used by expression probes, with keys for joins, subqueries and full-text search. */
export const expressionSetup = `CREATE TABLE cov_s (
  id INT PRIMARY KEY,
  i INT,
  n DECIMAL(10, 2),
  s VARCHAR(20),
  t TEXT,
  d DATE,
  dt DATETIME,
  j JSON
);
CREATE TABLE cov_p (id INT PRIMARY KEY, code INT UNIQUE);`;

/** Measure an expression in a view so a missing top-level SELECT does not hide it. */
export const view = (expression: string, from = false) =>
  `CREATE VIEW cov_v AS SELECT ${expression} AS x${from ? " FROM cov_s" : ""};`;

/** Measure a data type as a column type. */
export const column = (type: string) => `CREATE TABLE cov_t (c ${type});`;
