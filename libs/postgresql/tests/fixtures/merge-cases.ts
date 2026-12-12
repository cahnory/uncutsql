// `MERGE` names (ADR 0054 Decision 5.3), shared by `data-flow-merge.test.ts` and `native/merge.ts`:
// each statement is refused with PostgreSQL's message and detail.
export const mergeStructure = `CREATE TABLE t (id integer PRIMARY KEY, qty integer DEFAULT 7, note text, own integer);
CREATE TABLE s (id integer, n integer, note text, extra integer);`;

const on = "MERGE INTO t USING s ON t.id = s.id";
const hidden = (code: "UndeclaredColumn" | "UndeclaredTable", clause: string) => ({
  code,
  sql: `${on} ${clause}`,
  sqlstate: code === "UndeclaredColumn" ? "42703" : "42P01",
});

export const refusedMergeNames: readonly {
  readonly code: string;
  readonly sql: string;
  readonly sqlstate: string;
}[] = [
  hidden("UndeclaredTable", "WHEN NOT MATCHED THEN INSERT (id) VALUES (t.id)"),
  hidden("UndeclaredColumn", "WHEN NOT MATCHED THEN INSERT (id) VALUES (own)"),
  hidden("UndeclaredTable", "WHEN NOT MATCHED AND t.id = 1 THEN DO NOTHING"),
  hidden("UndeclaredColumn", "WHEN NOT MATCHED BY TARGET AND own = 1 THEN DO NOTHING"),
  hidden("UndeclaredTable", "WHEN NOT MATCHED BY SOURCE AND s.id = 1 THEN DELETE"),
  hidden("UndeclaredColumn", "WHEN NOT MATCHED BY SOURCE THEN UPDATE SET own = extra"),
  {
    code: "DuplicateRelation",
    sql: "MERGE INTO t USING s AS t ON true WHEN MATCHED THEN DELETE",
    sqlstate: "42712",
  },
  {
    code: "IncompatibleChange",
    sql: `${on} WHEN MATCHED THEN UPDATE SET note = note`,
    sqlstate: "42702",
  },
  {
    code: "IncompatibleChange",
    sql: `${on} WHEN MATCHED THEN DELETE RETURNING note`,
    sqlstate: "42702",
  },
];

/** What PostgreSQL runs: each side's own names where only it is visible. */
export const acceptedMergeNames: readonly string[] = [
  `${on} WHEN NOT MATCHED BY SOURCE THEN UPDATE SET note = note`,
  `${on} WHEN NOT MATCHED AND n > 0 THEN INSERT (id, note) VALUES (id, note)`,
  `${on} WHEN MATCHED THEN DELETE RETURNING *, old.own, new.own, s.extra, merge_action()`,
  "MERGE INTO t USING t AS other ON false WHEN MATCHED THEN DELETE",
];
