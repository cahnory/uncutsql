// The migrations of the folded guard probes (ADR 0049 Decision 5, DMG-16-1): a `text` column `v`
// becomes `integer` by a `USING` conversion or by the generated column copy. Run by
// `folded-guard.ts`; checked against the script allowlist by
// `libs/postgresql-driver/tests/folded-guard.test.ts`.

export const parent = "CREATE TABLE t (v text);";

const fits = (column: string): string => `${column} ~ '^[0-9]{1,9}$'`;

const envelope = (...statements: readonly string[]): string =>
  ["BEGIN;", ...statements, "COMMIT;"].join("\n");

const using = (expression: string): string =>
  `ALTER TABLE t ALTER COLUMN v TYPE integer USING ${expression};`;

const copy = (expression: string): readonly string[] => [
  `ALTER TABLE t ADD COLUMN v integer GENERATED ALWAYS AS (${expression}) STORED;`,
  "ALTER TABLE t ALTER COLUMN v DROP EXPRESSION;",
  "ALTER TABLE t DROP COLUMN __uncutsql_old_v;",
];

const rename = "ALTER TABLE t RENAME COLUMN v TO __uncutsql_old_v;";

const folded = (column: string, otherwise: string): string =>
  `CASE WHEN ${fits(column)} THEN ${column}::integer ELSE ${otherwise} END`;

/** Each conversion with `otherwise(column)` in `ELSE`. */
export const conversions = (otherwise: (column: string) => string) => ({
  "generated copy": envelope(
    rename,
    ...copy(folded("__uncutsql_old_v", otherwise("__uncutsql_old_v"))),
  ),
  USING: envelope(using(folded("v", otherwise("v")))),
});

const checked = (column: string): readonly string[] => [
  `ALTER TABLE t ADD CONSTRAINT "fit: public.t.v" CHECK (${fits(column)}) NOT VALID;`,
  'ALTER TABLE t VALIDATE CONSTRAINT "fit: public.t.v";',
  'ALTER TABLE t DROP CONSTRAINT "fit: public.t.v";',
];

/** Each conversion after a `CHECK` added `NOT VALID` and validated. */
export const validated = {
  "generated copy": envelope(
    rename,
    ...checked("__uncutsql_old_v"),
    ...copy("__uncutsql_old_v::integer"),
  ),
  USING: envelope(...checked("v"), using("v::integer")),
};
