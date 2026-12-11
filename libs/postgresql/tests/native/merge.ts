// `MERGE` syntax (ADR 0054 Decision 5.3): PostgreSQL reads what the grammar prints, and refuses what
// it refuses. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { dialect } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const setup = `CREATE TABLE t (a integer, b text, i integer GENERATED ALWAYS AS IDENTITY);
CREATE TABLE u (a integer, b text);`;
const on = "MERGE INTO t USING u ON t.a = u.a";
const accepted = [
  `merge into only t as x using u * s on x.a = s.a when matched and s.a > 0 then update set b = s.b, (a) = row(default) when matched then delete when not matched by source then do nothing when not matched by target then insert (a, b) values (s.a, default)`,
  `${on} when not matched then insert default values`,
  `${on} when not matched then insert overriding system value values (1, 'k', 2)`,
  `merge into t using u join u as v on u.a = v.a on t.a = u.a when matched then delete`,
  `merge into t using (select a from u) s (k) on t.a = s.k when matched then delete`,
  `${on} when matched then delete returning merge_action(), lower(merge_action()), (select merge_action()), t.*`,
];
const refused = [
  `${on} WHEN MATCHED THEN INSERT VALUES (1)`,
  `${on} WHEN NOT MATCHED BY SOURCE THEN INSERT VALUES (1)`,
  `${on} WHEN NOT MATCHED THEN UPDATE SET a = 1`,
  `${on} WHEN NOT MATCHED BY TARGET THEN DELETE`,
  `${on} WHEN NOT MATCHED THEN INSERT OVERRIDING SYSTEM VALUE DEFAULT VALUES`,
  `${on} WHEN NOT MATCHED THEN INSERT (a) DEFAULT VALUES`,
  `${on} WHEN NOT MATCHED THEN INSERT VALUES (1), (2)`,
  "MERGE INTO t USING u, u AS v ON TRUE WHEN MATCHED THEN DELETE",
  "SELECT merge_action()",
  `${on} WHEN MATCHED AND merge_action() = 'x' THEN DELETE`,
];

export const mergeTests = (native: Native, server: NativeServer): void => {
  native("PostgreSQL reads the MERGE prints and refuses what the grammar refuses", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      for (const statement of accepted) {
        const ast = Effect.runSync(dialect.parse(statement));
        await client.query(`EXPLAIN ${Effect.runSync(dialect.format(ast))}`);
      }
      for (const statement of refused) {
        // The grammar's column is PostgreSQL's 1-based position in a one-line statement.
        const failure = String(Effect.runSync(Effect.flip(dialect.parse(statement))));
        const found = await client.query(statement).then(
          () => assert.fail(`PostgreSQL accepts ${statement}`),
          (error: { readonly code: string; readonly position: string }) => error,
        );
        assert.equal(found.code, "42601", statement);
        assert.match(failure, new RegExp(`at 1:${found.position}\\b`), statement);
      }
    }),
  );
};
