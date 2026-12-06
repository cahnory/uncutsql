import { lowercaseAscii } from "@uncutsql/core/utils";

/*
 * Name comparison rules of ADR 0009 Decision 3. The model keeps the declared spelling of
 * databases, tables and views; column, index and constraint keys fold ASCII letters to lower
 * case, since MySQL compares those names case-insensitively on every platform.
 */

/** The model key of a column, index or constraint name: ASCII letters folded to lower case. */
export const foldKey = (name: string): string => lowercaseAscii(name);

/**
 * The comparison key of a database, table or view name under `lower_case_table_names` 1 or 2.
 * Two names with equal keys and different spellings mean different objects only under 0.
 */
export const caseKey = (name: string): string => name.toLowerCase();

/** The system databases every server has, which a schema document must not create. */
export const systemDatabases: readonly string[] = Object.freeze([
  "information_schema",
  "mysql",
  "performance_schema",
  "sys",
]);

/** Whether a database name is a system database's, compared case-insensitively. */
export const isSystemDatabase = (name: string): boolean => systemDatabases.includes(caseKey(name));
