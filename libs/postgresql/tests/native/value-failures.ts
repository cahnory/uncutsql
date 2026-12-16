// Assignment and explicit cast failures of the types PGE-02 added (ADR 0057 Decision 3.5), against
// the engine; the table is in `DEVELOPMENT.md`, Value domains and cast failures. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { lastFlow } from "../fit-verdict.ts";
import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

/** `kept`: the value read back equals the one written. `changed`: it is another one. Else SQLSTATE. */
type Outcome = string;

interface Row {
  /** The outcome of `UPDATE t SET w = v`; `42804` where no assignment cast exists. */
  readonly assign: Outcome;
  /** Reads the stored `w` back in the source type; text by default. */
  readonly back?: string;
  /** The outcome of `UPDATE t SET w = v::<target>`. */
  readonly explicit: Outcome;
  /** The value, as SQL, of the source column `v`. */
  readonly seed: string;
  readonly source: string;
  readonly target: string;
}

const long = `'${"x".repeat(64)}'`;

// oxfmt-ignore
const rows: readonly Row[] = [
  { assign: "22026", back: "::text::varbit", explicit: "changed", seed: "B'101'", source: "bit(3)", target: "bit(2)" },
  { assign: "22026", back: "::text::varbit", explicit: "changed", seed: "B'10'", source: "bit(2)", target: "bit(3)" },
  { assign: "22001", back: "::text::varbit", explicit: "changed", seed: "B'101'", source: "bit varying(3)", target: "bit varying(2)" },
  { assign: "kept", back: "::text::varbit", explicit: "kept", seed: "B'10'", source: "bit varying(2)", target: "bit varying(3)" },
  { assign: "42804", explicit: "changed", seed: "'10'", source: "text", target: "bit(3)" },
  { assign: "changed", explicit: "changed", seed: "'1 year 2 months'", source: "interval", target: "interval year" },
  { assign: "kept", explicit: "kept", seed: "'1 year'", source: "interval", target: "interval year" },
  { assign: "42804", explicit: "changed", seed: "'1 year 2 months'", source: "text", target: "interval year" },
  { assign: "changed", explicit: "changed", seed: long, source: "text", target: "name" },
  { assign: "kept", explicit: "kept", seed: "'abc'", source: "text", target: "name" },
  { assign: "changed", explicit: "changed", seed: "'ab'", source: "text", target: '"char"' },
  { assign: "kept", explicit: "kept", seed: "'a'", source: "text", target: '"char"' },
  { assign: "changed", back: "::numeric", explicit: "changed", seed: "1.005", source: "numeric", target: "money" },
  { assign: "kept", back: "::numeric", explicit: "kept", seed: "5", source: "integer", target: "money" },
  { assign: "changed", back: "::bigint", explicit: "changed", seed: "-1", source: "integer", target: "oid" },
  { assign: "kept", back: "::bigint", explicit: "kept", seed: "7", source: "integer", target: "oid" },
  { assign: "changed", back: "::oid::bigint", explicit: "changed", seed: "-1", source: "integer", target: "regtype" },
  { assign: "22003", explicit: "22003", seed: "5000000000", source: "bigint", target: "oid" },
  { assign: "42804", explicit: "22P02", seed: "'abc'", source: "text", target: "oid" },
  { assign: "42804", explicit: "kept", seed: "'192.168.1.1/24'", source: "text", target: "inet" },
  { assign: "42804", explicit: "22P02", seed: "'nope'", source: "text", target: "inet" },
  { assign: "changed", explicit: "changed", seed: "'192.168.1.1/24'::inet", source: "inet", target: "cidr" },
  { assign: "42804", explicit: "kept", seed: "'08:00:2b:01:02:03'", source: "text", target: "macaddr" },
  { assign: "42804", explicit: "kept", seed: "'(1,2)'", source: "text", target: "point" },
  { assign: "42804", explicit: "22P02", seed: "'nope'", source: "text", target: "point" },
  { assign: "42804", explicit: "kept", seed: "'''a'' & ''b'''", source: "text", target: "tsquery" },
  { assign: "42804", explicit: "kept", seed: "'$.\"a\"'", source: "text", target: "jsonpath" },
  { assign: "42804", explicit: "42601", seed: "'$.'", source: "text", target: "jsonpath" },
  { assign: "42804", explicit: "kept", seed: "'<a/>'", source: "text", target: "xml" },
  { assign: "42804", explicit: "2200N", seed: "'<a'", source: "text", target: "xml" },
  { assign: "42804", explicit: "kept", seed: "'0/16B3748'", source: "text", target: "pg_lsn" },
  { assign: "42804", explicit: "22P02", seed: "'nope'", source: "text", target: "pg_lsn" },
  { assign: "kept", explicit: "kept", seed: "'pg_class'", source: "text", target: "regclass" },
  { assign: "42P01", explicit: "42P01", seed: "'no_such_table'", source: "text", target: "regclass" },
  { assign: "42804", explicit: "kept", seed: "'5'", source: "text", target: "xid8" },
  { assign: "kept", explicit: "kept", seed: "'a'", source: "text", target: "text" },
];

const sqlState = (cause: unknown): string => {
  const { code } = cause as { readonly code?: string };
  assert.ok(code, String(cause));
  return code;
};

/** What the engine does when a table `t (v source, w target)` assigns `expression` to `w`. */
const engineOutcome = async (client: Client, row: Row, expression: string): Promise<Outcome> => {
  await client.query("BEGIN");
  try {
    await client.query(`CREATE TABLE t (id integer PRIMARY KEY, v ${row.source}, w ${row.target})`);
    await client.query(`INSERT INTO t (id, v) VALUES (1, ${row.seed})`);
    try {
      await client.query(`UPDATE t SET w = ${expression}`);
    } catch (cause) {
      return sqlState(cause);
    }
    const back = row.back ?? `::text::${row.source}`;
    const [found] = await values(client, `SELECT (w${back}) IS NOT DISTINCT FROM v FROM t`);
    return found![0] ? "kept" : "changed";
  } finally {
    await client.query("ROLLBACK");
  }
};

/** The failure the model states for the assigned value: `opaque` when it is not a conversion. */
const modelOutcome = (row: Row, expression: string): string => {
  const flow = lastFlow(
    `CREATE TABLE t (id integer PRIMARY KEY, v ${row.source}, w ${row.target});\nUPDATE t SET w = ${expression};`,
  );
  const { value } = flow.assignments.find((item) => item.column === "w")!;
  return value._tag === "Convert" ? value.failure : "opaque";
};

export const valueFailureTests = (native: Native, server: NativeServer): void => {
  native("assignment and explicit cast failures of the built-in types match the engine", () =>
    server.withDatabase(async (client) => {
      // Per type pair: whether any value changes silently, and what the model states. The model
      // does not look at the value, so `garbage` must hold for a pair as soon as one value changes,
      // and `error` for a pair where none does.
      const pairs = new Map<string, { assign: boolean; explicit: boolean; row: Row }>();
      for (const row of rows) {
        const label = `${row.source} ${row.seed} into ${row.target}`;
        assert.equal(await engineOutcome(client, row, `v::${row.target}`), row.explicit, label);
        assert.equal(await engineOutcome(client, row, "v"), row.assign, label);
        const key = `${row.source}→${row.target}`;
        const seen = pairs.get(key) ?? { assign: false, explicit: false, row };
        pairs.set(key, {
          ...seen,
          assign: seen.assign || row.assign === "changed",
          explicit: seen.explicit || row.explicit === "changed",
        });
      }
      for (const [key, { assign, explicit, row }] of pairs) {
        if (row.target === "regclass") {
          // The parser reads a `regclass` cast of a string literal only; its model is PGE-03's.
          continue;
        }
        assert.equal(modelOutcome(row, `v::${row.target}`), explicit ? "garbage" : "error", key);
        // An assignment cast the model does not know is `opaque`.
        const assigned = modelOutcome(row, "v");
        if (
          rows.some(
            (item) =>
              item.source === row.source && item.target === row.target && item.assign === "42804",
          )
        ) {
          assert.equal(assigned, "opaque", `${key}: assignment`);
        } else if (assigned !== "opaque") {
          assert.equal(assigned, assign ? "garbage" : "error", `${key}: assignment`);
        }
      }
    }),
  );
};
