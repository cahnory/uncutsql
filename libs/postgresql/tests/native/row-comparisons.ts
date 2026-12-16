// Subquery, row and array comparisons (ADR 0057 Decision 2, PGE-06-5): every form is accepted by
// PostgreSQL and by the parser, and where PostgreSQL refuses a form the replay refuses it with the
// engine's message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { acceptedRun, refusedRun } from "./special-syntax.ts";

const setup = `CREATE TABLE s (i integer, k integer, t text, a integer[], c boolean);
CREATE TYPE pair AS (x integer, y integer);
CREATE TABLE p (v pair);`;

const accepted: readonly string[] = [
  "SELECT t LIKE ANY (ARRAY['a%', 'b%']), t NOT ILIKE ANY (ARRAY['a%']), t ~ ANY (ARRAY['^a']) FROM s",
  "SELECT t NOT LIKE ALL (ARRAY['a%']), t ILIKE ALL (ARRAY['%a%']), t ~* SOME (ARRAY['a']) FROM s",
  "SELECT i OPERATOR(pg_catalog.=) ANY (a), i OPERATOR(pg_catalog.<) ALL (a) FROM s",
  "SELECT t LIKE ANY (SELECT 'a%'), t NOT LIKE ALL (SELECT 'a%'), i != ALL (SELECT k FROM s) FROM s",
  "SELECT (i, k) = (SELECT 1, 2), ROW(i, k) < (SELECT 1, 2), (i, k) IN (SELECT i, k FROM s) FROM s",
  "SELECT (i, k) = ANY (SELECT i, k FROM s), (i, k) <> ALL (SELECT i, k FROM s) FROM s",
  "SELECT (i, k) IS DISTINCT FROM (1, 2), (i, k) IS NOT NULL, ROW(i, k) IS NULL FROM s",
  "SELECT v = v, v *= v, v *<> v, v *< v, v *<= v, v *> v, v *>= v FROM p",
];

const refused: readonly (readonly [sql: string, code: string, message: string])[] = [
  [
    "CREATE VIEW v AS SELECT (i, k) = (1, 2, 3) FROM s",
    "42601",
    "unequal number of entries in row expressions",
  ],
  [
    "CREATE VIEW v AS SELECT (i, k) IS DISTINCT FROM (1, 2, 3) FROM s",
    "42601",
    "unequal number of entries in row expressions",
  ],
  [
    "CREATE VIEW v AS SELECT i IN (SELECT i, k FROM s) FROM s",
    "42601",
    "subquery has too many columns",
  ],
  [
    "CREATE VIEW v AS SELECT i = ANY (SELECT i, k FROM s) FROM s",
    "42601",
    "subquery has too many columns",
  ],
  [
    "CREATE VIEW v AS SELECT (i, k) IN (SELECT i FROM s) FROM s",
    "42601",
    "subquery has too few columns",
  ],
  [
    "CREATE VIEW v AS SELECT (i, k) = (SELECT 1, 2, 3) FROM s",
    "42601",
    "subquery has too many columns",
  ],
  ["CREATE VIEW v AS SELECT (SELECT 1, 2) FROM s", "42601", "subquery must return only one column"],
  [
    "CREATE VIEW v AS SELECT i = ANY (k) FROM s",
    "42809",
    "op ANY/ALL (array) requires array on right side",
  ],
  [
    "CREATE VIEW v AS SELECT i + ANY (a) FROM s",
    "42809",
    "op ANY/ALL (array) requires operator to yield boolean",
  ],
];

export const rowComparisonTests = (native: Native, server: NativeServer): void => {
  native("subquery, row and array comparisons run on PostgreSQL and replay", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await acceptedRun(client, setup, accepted), []);
    }),
  );

  native("subquery, row and array comparisons are refused as PostgreSQL refuses them", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await refusedRun(client, setup, refused), []);
    }),
  );
};
