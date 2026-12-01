// The MariaDB schema corpus shared by the grammar, model and native checks (ADR 0012 Decision 5):
// MySQL's valid fixtures that the MariaDB subset accepts, then MariaDB's own valid fixtures.
// Exported in development only as `@uncutsql/mariadb/conformance`.
import { globSync, readFileSync } from "node:fs";

import type { SchemaFixture } from "@uncutsql/conformance";
import { schemas as mysqlFixtures } from "@uncutsql/mysql/conformance";

/**
 * MySQL's valid fixtures that the MariaDB subset rejects, by file name, with the reason. The
 * conformance test checks that these and only these fail to parse.
 */
export const excludedMysqlFixtures: Readonly<Record<string, string>> = {
  "checks.sql":
    "`CONSTRAINT hi_positive CHECK` on a column: MariaDB names a column check after its column (P12)",
  "defaults.sql": "a `JSON` column: MariaDB's JSON is an alias the subset does not model (row 9)",
  "generated.sql":
    "`STORED NOT NULL`: MariaDB refuses NULL and NOT NULL on a generated column (P11)",
  "indexes.sql": "a functional key part `(lower(handle))`: not in MariaDB's grammar (row 17)",
  "keys.sql": "a functional key part `(lower(email))`: not in MariaDB's grammar (row 17)",
};

const fileName = (fixture: SchemaFixture): string =>
  fixture.file.slice(fixture.file.lastIndexOf("/") + 1);

/** MySQL's accepted fixtures, with paths relative to this package. */
export const mysqlSchemas: readonly SchemaFixture[] = mysqlFixtures
  .filter((fixture) => !Object.hasOwn(excludedMysqlFixtures, fileName(fixture)))
  .map((fixture) => ({ file: `../mysql/${fixture.file}`, text: fixture.text }));

const valid = new URL("../fixtures/schema/valid/", import.meta.url);

/** `tests/fixtures/schema/valid/*.sql`. */
export const mariadbSchemas: readonly SchemaFixture[] = globSync("*.sql", { cwd: valid })
  .toSorted()
  .map((file) => ({
    file: `tests/fixtures/schema/valid/${file}`,
    text: readFileSync(new URL(file, valid), "utf8"),
  }));

/** The whole corpus: MySQL's accepted fixtures, then MariaDB's. */
export const schemas: readonly SchemaFixture[] = [...mysqlSchemas, ...mariadbSchemas];
