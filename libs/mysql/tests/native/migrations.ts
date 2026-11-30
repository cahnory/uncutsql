// Native migration cases of ADR 0010 Decision 8. Item 1: the CHECK, foreign-key and
// supporting-index names MySQL assigns equal `src/migration/names.ts`'s.
import type { DatabaseSchema } from "@uncutsql/core";

import { constraintNames, supportIndexes } from "../../src/migration/names.ts";
import { defaultDatabase } from "./catalog.ts";
import type { CatalogSnapshot } from "./catalog.ts";

/**
 * Schemas beyond the fixtures that exercise the naming rules: unnamed checks among named ones,
 * column and table checks, constraint names over index names, `_2` suffixes, and foreign keys
 * that a primary key or a model index covers or that a prefix or DESC column does not.
 */
export const namingCases: readonly { readonly name: string; readonly sql: string }[] = [
  {
    name: "checks are numbered per table in model order",
    sql: `CREATE TABLE ck (a INT CHECK (a > 0), b INT CONSTRAINT named CHECK (b > 0) CHECK (b < 9),
        CHECK (a < b), CONSTRAINT other CHECK (a <> 5), CHECK (a <> 7));
      CREATE TABLE ck2 (a INT, CHECK (a > 0))`,
  },
  {
    name: "supporting indexes take the constraint, index or column name, with suffixes",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE (k), UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, d INT, e INT, f INT, INDEX a (b), INDEX ix (c DESC, a),
        INDEX e (f),
        CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id),
        FOREIGN KEY (b) REFERENCES p (id),
        FOREIGN KEY (c) REFERENCES p (id),
        FOREIGN KEY (d, e) REFERENCES p (id, k),
        FOREIGN KEY ie (e) REFERENCES p (id),
        FOREIGN KEY (f) REFERENCES p (id));
      CREATE TABLE g (a INT, b INT, INDEX a (b), FOREIGN KEY (a) REFERENCES p (id))`,
  },
  {
    name: "primary keys and prefix indexes",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, s VARCHAR(20), UNIQUE (s));
      CREATE TABLE c (id INT, s VARCHAR(20), t VARCHAR(20), PRIMARY KEY (id, s), INDEX t (t(4)),
        FOREIGN KEY (id) REFERENCES p (id), FOREIGN KEY (s) REFERENCES p (s),
        FOREIGN KEY (t) REFERENCES p (s))`,
  },
  // The DIA-10-14 divergences, resolved by ADR 0010 fact 5.
  {
    name: "a later foreign key on the same columns covers an earlier one (fa + ib on (a))",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id),
        FOREIGN KEY ib (a) REFERENCES p (id));
      CREATE TABLE r (a INT, FOREIGN KEY ib (a) REFERENCES p (id),
        CONSTRAINT fr FOREIGN KEY ia (a) REFERENCES p (id))`,
  },
  {
    name: "a longer foreign key covers a shorter one, in either order",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (d INT, e INT, FOREIGN KEY (d) REFERENCES p (id),
        FOREIGN KEY (d, e) REFERENCES p (id, k));
      CREATE TABLE r (d INT, e INT, FOREIGN KEY (d, e) REFERENCES p (id, k),
        FOREIGN KEY (d) REFERENCES p (id))`,
  },
  {
    name: "a CREATE INDEX covers a foreign key",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
      CREATE INDEX a ON c (a, b)`,
  },
  {
    name: "foreign-key keys take part in naming UNIQUE keys, in either order",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, FOREIGN KEY (a, b) REFERENCES p (id, k), UNIQUE (a));
      CREATE TABLE r (a INT, b INT, UNIQUE (a), FOREIGN KEY (a, b) REFERENCES p (id, k));
      CREATE TABLE s (d INT, e INT, b INT, FOREIGN KEY (d) REFERENCES p (id), KEY d (b),
        FOREIGN KEY (d, e) REFERENCES p (id, k))`,
  },
];

/**
 * Schemas `toDatabaseSchema` rejects for a foreign key's index name, with the diagnostic and the
 * server error each gives. The form-dependent one builds, with names other than `supportIndexes`.
 */
export const refusalCases: readonly {
  readonly code: string;
  readonly equivalent?: string;
  readonly error?: string;
  readonly sql: string;
}[] = [
  {
    code: "DuplicateIndex",
    error: "ER_DUP_KEYNAME",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, b INT, KEY a (b), CONSTRAINT a FOREIGN KEY (a) REFERENCES p (id))`,
  },
  {
    code: "DuplicateIndex",
    error: "ER_DUP_KEYNAME",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), KEY a (b))`,
  },
  {
    code: "DuplicateIndex",
    error: "ER_DUP_KEYNAME",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, FOREIGN KEY (a, b) REFERENCES p (id, k), UNIQUE (a),
        KEY a_2 (c))`,
  },
  {
    code: "DuplicateIndex",
    error: "ER_DUP_KEYNAME",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
      CREATE INDEX a ON c (b)`,
  },
  {
    code: "ReservedIndexName",
    error: "ER_WRONG_NAME_FOR_INDEX",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, FOREIGN KEY \`primary\` (a) REFERENCES p (id))`,
  },
  {
    code: "FormDependentIndexName",
    // The same model, with the index declared inside CREATE TABLE.
    equivalent: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, d INT, KEY x (a, b, d),
        FOREIGN KEY (a, b) REFERENCES p (id, k), FOREIGN KEY (a, c) REFERENCES p (id, k))`,
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, d INT, FOREIGN KEY (a, b) REFERENCES p (id, k),
        FOREIGN KEY (a, c) REFERENCES p (id, k));
      CREATE INDEX x ON c (a, b, d)`,
  },
];

/** `[database, table, kind, name]` of every CHECK, foreign key and supporting index, as JSON. */
export const derivedNames = (model: DatabaseSchema): readonly string[] =>
  model.tables
    .flatMap((table) => {
      const database = table.identity.schema ?? defaultDatabase;
      return [
        ...constraintNames(table).map((item) => [database, table.name, item.kind, item.name]),
        ...supportIndexes(table).map((index) => [database, table.name, "Index", index.name]),
      ];
    })
    .map((item) => JSON.stringify(item))
    .toSorted();

/**
 * The same for a catalog: the CHECK and FOREIGN KEY constraints, and every index but PRIMARY
 * that the model does not declare.
 */
export const catalogNames = (
  catalog: CatalogSnapshot,
  model: DatabaseSchema,
): readonly string[] => {
  const declared = new Set(
    model.tables.flatMap((table) =>
      (table.indexes ?? []).map((index) =>
        JSON.stringify([table.identity.schema ?? defaultDatabase, table.name, index.name]),
      ),
    ),
  );
  const kinds: Readonly<Record<string, string>> = { CHECK: "Check", "FOREIGN KEY": "ForeignKey" };
  const constraints = catalog.tableConstraints.flatMap((row) => {
    const kind = kinds[String(row["type"])];
    return kind === undefined ? [] : [[row["schema"], row["table"], kind, row["name"]]];
  });
  const indexes = catalog.statistics
    .filter(
      (row) =>
        row["name"] !== "PRIMARY" &&
        !declared.has(JSON.stringify([row["schema"], row["table"], row["name"]])),
    )
    .map((row) => [row["schema"], row["table"], "Index", row["name"]]);
  return [...new Set([...constraints, ...indexes].map((item) => JSON.stringify(item)))].toSorted();
};
