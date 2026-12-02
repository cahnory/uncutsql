# ADR 0025 — Name completion in the language service contract

**Accepted (EA-01-1, 2026-12-02).** This ADR extends [ADR 0006](0006-language-service-dialect-selection.md) and [ADR 0018](0018-language-service-rename.md) with the contract that the [editor autocomplete roadmap](../roadmaps/editor-autocomplete.md) needs. It does not modify them. The roadmap tracks implementation status. Decisions are based on the source at `ecf7e15`. Paths are relative to the repository root.

## Context

- **Contract** (`libs/core/src/language-service.ts`).
  - `SchemaDeclaration` is `{ key, nameKey?, scope?, selection }` (`:31-38`). `scope` is a namespace key for a table and the table key for a column.
  - `SchemaReference` is a span with a `key` and an optional name-only `selection` (`:40-44`). `SchemaAnalysis` adds the optional `occurrences` and `unresolvedNames` of ADR 0018 (`:63-72`).
  - `LanguageService` has `analyze` and an optional `name` (`:80-85`). The helpers are pure functions over one analysis (`:87-160`). No declaration says what it declares.
- **SQLite** (`libs/sqlite/src/language-service.ts`), re-exported by D1 (`libs/d1/src/index.ts:6`).
  - Keys are JSON arrays of names folded with `uppercaseAscii` (`:32`), so the written spelling cannot be read back from a key.
  - A parse failure returns empty lists and one diagnostic (`:74-78`).
  - References are `ForeignKeyClause` targets and their `ReferencedColumns`, resolved in the declaring table's namespace (`:245-258`). Occurrences are the `ConstraintColumns` items (`:229-244`) and the `CREATE INDEX` target and bare terms, resolved in the index's written schema or `main` (`:131-167`).
  - A `TEMP` table declares in `temp`. It and its columns get neither `nameKey` nor `scope` (`:171-181`, `:214-228`).
- **PostgreSQL** (`libs/postgresql/src/language-service.ts`).
  - Keys are JSON arrays of semantic names, folded when bare and verbatim when quoted (`:54`). Function keys are `["pg_proc", schema, name]` (`:70`), and function declarations share `declarations` with tables and columns (`:295-301`).
  - Table references and occurrences span the `QualifiedName` and set `selection` to the name (`:161-173`, `:221`, `:320`). An unqualified name resolves in `public` (`model/identity.ts:13`).
  - `DECLARE EXTERNAL TABLE` declares a table and its columns like `CREATE TABLE`, and its key lists are occurrences (`:329-369`).
  - `ALTER TABLE` gives occurrences for the target, an `ALTER COLUMN … SET DEFAULT` column and added key columns, and references for an added foreign key (`:213-248`).
  - `ALTER SEQUENCE … OWNED BY` gives references (`:249-266`), and `CREATE VIEW` `FROM` items give table references (`:178-195`).
- **Extension** (`apps/vscode/src/extension.ts`).
  - `analysis` caches one analysis per open document and version (`:219-231`). Every edit fires `index.contentChanged`, which re-runs `refresh` for every open document (`:371`, `:396-400`), so the current buffer is fully analyzed after each change.
  - The index analyzes open buffers from their current text and closed files from disk, cached by modification time (`apps/vscode/src/index.ts:87-97`, `:133-143`). A file that fails to parse contributes no declarations, and project findings are suspended while one fails (`extension.ts:154-173`).
  - Rename compares `scope` only between declarations that have a `nameKey` (`:309-319`).
- **Probes** (re-run at `ecf7e15`; first recorded in the roadmap at `c361c83`). The probe replaces the typed prefix with a placeholder identifier and appends a tail. Every site in [Decision 5](#decision-5--sites) parsed with its listed tail, and the placeholder came back as a reference or occurrence whose key is the expected table key or column key.
  - Closers alone fail at `FOREIGN KEY (▮`, `CREATE INDEX … ON ▮`, `ALTER TABLE [ONLY] ▮`, `ALTER TABLE t ADD FOREIGN KEY (▮` and `ALTER [COLUMN] ▮`.
  - `ALTER TABLE IF EXISTS`, a type position and `OWNED BY ▮` parse with no tail. A PostgreSQL column-level `REFERENCES t (a, ▮` does not parse either, because PostgreSQL allows one column there.
  - One parse of a 923-byte table statement shaped like the synthetic schema's takes about 5 ms median for SQLite and 4.6 ms for PostgreSQL. Trying six to nine tails in a fixed order costs 22–24 ms median for both.

## Decision 1 — Entry point and result

```ts
export type SchemaCompletionKind = "column" | "table";

/** What a completion request expects at the cursor. Keys are opaque, as everywhere else. */
export interface SchemaCompletion {
  /** The typed prefix the inserted text replaces; empty (`start === end`) when nothing is typed. */
  readonly span: SourceSpan;
  readonly expected: SchemaCompletionKind;
  /** The table key for a column; for a table, the namespace key an unqualified name resolves in. */
  readonly scope: string;
  /** Table sites only: tables of other namespaces are candidates too, inserted with `qualifiedText`. */
  readonly qualify?: boolean;
  /** Declarations of the probed statement, with offsets in `source`, which no analysis holds yet. */
  readonly declarations?: readonly SchemaDeclaration[];
}

export interface LanguageService {
  // analyze and name unchanged
  /** The completion context at `offset`. Pure, synchronous and total; `undefined` where no site is known. */
  readonly complete?: (source: string, offset: number) => SchemaCompletion | undefined;
}
```

- **One call, no project.** The service sees one document, as for `analyze` (ADR 0006). It returns the context, and the extension joins it with the project's declarations (Decision 2). Returning candidates would need the project inside the service, and returning a function would make the result neither serializable nor comparable in tests.
- **The service derives `scope`.** It reads the placeholder's key from the probe (Decision 4) and drops the last name: the column key `["MAIN","A","ZZ_PH"]` gives the table key `["MAIN","A"]`, and the table key `["public","zz_ph"]` gives the namespace key `["public"]`. Both services already build declaration `scope` this way, so the extension compares the two with `===` and never reads a key.
- **`undefined` is the empty list** (invariant 4). The service returns `undefined` at an unknown site, when no probe parses, when the cursor is past the window of Decision 4, and on any thrown error.
- **`declarations`** covers the statement being typed: `PRIMARY KEY (▮` in a new `CREATE TABLE` offers its own columns, and `REFERENCES ▮` can name the table being created. Only declarations that end before `span.start` are kept, so nothing from the placeholder or the tail leaks.

## Decision 2 — Declaration kind and candidate selection

`SchemaDeclaration` gains three optional fields:

```ts
export interface SchemaDeclaration {
  // key, nameKey, scope, selection unchanged
  /** What is declared. A declaration without `kind` is never a completion candidate. */
  readonly kind?: SchemaSymbolKind;
  /** SQL text that denotes the name alone, quoted when the dialect requires it (Decision 3). */
  readonly text?: string;
  /** Tables only: SQL text that denotes the table from any namespace, such as `app.orders`. */
  readonly qualifiedText?: string;
}
```

A new pure helper in core selects the candidates:

```ts
export interface SchemaCandidate {
  readonly key: string;
  readonly kind: SchemaCompletionKind;
  readonly text: string;
  /** Index in `analyses` of the first analysis that declares `key`. */
  readonly source: number;
}

export const completionCandidates: (
  completion: SchemaCompletion,
  analyses: readonly Pick<SchemaAnalysis, "declarations">[],
) => SchemaCandidate[];
```

- A declaration is a candidate when its `kind` equals `expected` and it has `text`, and when either:
  - its `scope` equals the completion's `scope`, in which case it inserts `text`; or
  - the completion has `qualify`, the declaration is a table with `qualifiedText` and another `scope`, in which case it inserts `qualifiedText`.
- **Why `kind`.** PostgreSQL function declarations share the list, and a later declaration kind would otherwise become a candidate silently. Reusing `SchemaSymbolKind` keeps one vocabulary with the Outline. Scope alone happens to separate tables from columns today, but only through the shape of keys, which the extension must not read.
- **Duplicates.** One candidate per key, from the first analysis in `analyses` order. A key declared twice is already an ED-03 error.
- **Opt-in.** A declaration needs `kind` and `text` to be offered. A service without `complete` offers nothing (invariant 2).
- SQLite sets `scope` on every table and column declaration, `TEMP` ones included, so `temp` tables are offered at `temp` sites. Rename reads `scope` only together with `nameKey`, which `TEMP` declarations still lack, so rename is unchanged.

## Decision 3 — Inserted text, quoting and qualification

The dialect writes every inserted string. The extension writes `text` or `qualifiedText` verbatim and never quotes, folds or joins names.

- **`text`** is the semantic name written bare when it is one identifier token that every completion site's name codec accepts and that reads back as the same semantic name. Otherwise it is double-quoted with inner `"` doubled. This is the [ADR 0018 Decision 4](0018-language-service-rename.md#decision-4--validating-and-quoting-the-new-name) rule with a round-trip check:
  - PostgreSQL `users` stays bare, `"Users"` stays quoted, because bare `Users` folds to `users`;
  - a reserved word such as `order` becomes `"order"`, and `first name` becomes `"first name"`;
  - SQLite keeps the declared case bare (`Users`), because its keys fold.
- **`qualifiedText`** (PostgreSQL tables only) is the schema's `text`, a `.`, and the table's `text`, as in `app.orders` or `auth."Users"`. It is set on every table declaration, external ones included, and `public` ones too: a site whose default is not `public` can then use it without a contract change.
- **Qualification is per site.** A PostgreSQL table site with no written qualifier has `scope` `["public"]` and `qualify`. Tables in `public` insert `text`, and tables in other schemas, such as `app` or external `auth` tables, insert `qualifiedText`. After a written qualifier (`app.▮`), `scope` is that schema, `qualify` is absent and the span covers only the name after the dot.
- **SQLite never qualifies.** Its `REFERENCES` target cannot carry a schema, and an index target resolves in the index's schema (Context). A `temp` table is offered where the site resolves in `temp`, that is in a `TEMP` table's `REFERENCES` and after `CREATE INDEX temp.i ON`, and nowhere else. Offering `temp.t` elsewhere would insert text that SQLite rejects.

## Decision 4 — Reading an incomplete statement

The service probes the statement before the cursor with the parser it already has. Error recovery inside the parser is out of scope, and this method needs none.

1. **Prefix.** `span` is the run of identifier characters (dialect lexical rule) that ends at `offset`, extended by one directly preceding opening quote (`"`, or in SQLite also `[` or `` ` ``). A quoted name containing a space is completed only after the space if at all: the probe then sees an unterminated quote and returns `undefined`.
2. **Statement location** (invariant 5). The service scans backward from `span.start` for boundaries: the end of a `;`, or the document start. It considers at most 4 boundaries within 64 KiB, nearest first, and reads nothing before them. Text after `offset` is never read.
3. **Probe.** The slice from the boundary to `span.start` is followed by the placeholder identifier `uncutsql_completion` and a tail, and is analyzed with the existing `analyze` code path.
   - **Tails.** The closers are `)`, `));`, `);` and `;`. The completion tails are, for SQLite, `) REFERENCES uncutsql_target);` and ` (uncutsql_target);`. For PostgreSQL they are those two plus `) REFERENCES uncutsql_target;`, ` ADD CHECK (true);` and ` SET DEFAULT 0;`. Each tail is the shortest grammar continuation of one site where closers fail (Decision 5).
   - **Order.** After `(` or `,` (skipping whitespace), the closers come first, then the `FOREIGN KEY` tails. After a word or `.`, the closers come first, then the index and `ALTER` tails.
4. **Acceptance.** A probe is accepted when the parse succeeds and a reference or occurrence has the placeholder's exact name span (`nameSpan`). Its key gives `scope` (Decision 1). `expected` is `column` when the key names a column and `table` when it names a table, because the service knows its own key shape. `qualify` is set for a PostgreSQL table site whose span has no qualifier before its `selection`.
5. **Fallback.** A parse that fails before the placeholder ends the tails for that boundary, and the next boundary is tried. This covers a `;` inside a string or comment. When no probe is accepted, the result is `undefined`.

Why probing:

- It reuses the parser and the `analyze` site logic, so completion offers exactly the sites that `analyze` would report once the name is written (invariant 4). The service needs no new grammar and no new parser.
- Lexical guessing of the context would duplicate each grammar, and parser error recovery is out of scope.

**Accepted limit.** A `;` inside a comment or a PostgreSQL dollar-quoted body, followed by text that reads as a site, can offer completion inside that comment or body. Nothing is edited unless the user accepts an item.

## Decision 5 — Sites

Each row is a site that `analyze` reports as a reference or occurrence once the name is written. `▮` marks the cursor, and every list site also applies after a `,`.

| Dialect    | Site                                                                      | Expected | `scope`                                          | Tail                             |
| ---------- | ------------------------------------------------------------------------- | -------- | ------------------------------------------------ | -------------------------------- |
| SQLite, D1 | `REFERENCES ▮` (column or table constraint)                               | table    | the declaring table's namespace (`main`, `temp`) | closers                          |
| SQLite, D1 | `REFERENCES t (▮`                                                         | column   | `t` in that namespace                            | closers                          |
| SQLite, D1 | table `PRIMARY KEY (▮`, `UNIQUE (▮`                                       | column   | the table being created                          | closers                          |
| SQLite, D1 | table `FOREIGN KEY (▮`                                                    | column   | the table being created                          | `) REFERENCES uncutsql_target);` |
| SQLite, D1 | `CREATE INDEX … ON ▮`                                                     | table    | the index's written schema or `main`             | ` (uncutsql_target);`            |
| SQLite, D1 | `CREATE INDEX … ON t (▮` (bare term)                                      | column   | the target                                       | closers                          |
| PostgreSQL | `REFERENCES ▮`, `REFERENCES s.▮`, in `CREATE TABLE` and `ALTER TABLE ADD` | table    | `public` with `qualify`, or `s`                  | closers                          |
| PostgreSQL | `REFERENCES t (▮` (several columns only in a table constraint)            | column   | `t`                                              | closers                          |
| PostgreSQL | `PRIMARY KEY (▮`, `UNIQUE (▮` in `CREATE TABLE`, `DECLARE EXTERNAL TABLE` | column   | the table being declared                         | closers                          |
| PostgreSQL | `ALTER TABLE t ADD [CONSTRAINT c] PRIMARY KEY (▮`, `UNIQUE (▮`            | column   | `t`                                              | closers                          |
| PostgreSQL | table `FOREIGN KEY (▮` in `CREATE TABLE`                                  | column   | the table being created                          | `) REFERENCES uncutsql_target);` |
| PostgreSQL | `ALTER TABLE t ADD [CONSTRAINT c] FOREIGN KEY (▮`                         | column   | `t`                                              | `) REFERENCES uncutsql_target;`  |
| PostgreSQL | `CREATE INDEX … ON ▮`, `ON s.▮`                                           | table    | `public` with `qualify`, or `s`                  | ` (uncutsql_target);`            |
| PostgreSQL | `CREATE INDEX … ON t [USING m] (▮` (bare term)                            | column   | `t`                                              | closers                          |
| PostgreSQL | `ALTER TABLE [ONLY] ▮`, `ALTER TABLE [ONLY] s.▮`                          | table    | `public` with `qualify`, or `s`                  | ` ADD CHECK (true);`             |
| PostgreSQL | `ALTER TABLE t ALTER [COLUMN] ▮`                                          | column   | `t`                                              | ` SET DEFAULT 0;`                |

The following are not sites, and each returns `undefined`:

- `COLLATE` names, index expressions and `WHERE`, `CHECK`, `DEFAULT` and generated expressions, and view and trigger bodies. These are names inside expressions, which the roadmap leaves out of scope. This includes PostgreSQL view `FROM` items, which `analyze` reports as references.
- PostgreSQL `ALTER SEQUENCE … OWNED BY ▮`. It is not a roadmap site, and `a.▮` can be a schema-qualified table or a table's column, which the probe cannot tell apart.
- `ALTER TABLE IF EXISTS ▮`, which the grammar does not accept, so `analyze` reports nothing there.
- Column definitions, types, keywords and function names.

Materialized views are not declarations, so `CREATE INDEX … ON ▮` does not offer them.

## Decision 6 — Latency budget

`complete` is measured with `pnpm bench:dialects` (`scripts/bench/dialect-baseline.ts`). It runs at each site of Decision 5 in two documents: the partial statement alone, and the synthetic schema (200 SQLite tables, 25 PostgreSQL tables by default) followed by the same partial statement. The partial statement is the last synthetic table statement cut at the site, or a one-line statement for the index and `ALTER` sites. The bench uses the demo iteration counts (5 warm-ups and 30 samples).

- **Budget** for every site on the machine that records `docs/dialects-baseline.md`: median at most 30 ms and p95 at most 60 ms.
- **No growth:** the synthetic-document median is at most 1.5 × the median of the statement alone.
- **Why these numbers.** The probes take about 5 ms per parse of a full table statement, and an accepted probe needs one to four parses. 30 ms keeps the popup within typing latency with margin. The ratio check proves invariant 5 independently of the machine.

## Decision 7 — Stale analyses (invariant 6)

- The extension keeps, per open document and in memory only, its last analysis with no diagnostics. It records it in the existing version cache (`apps/vscode/src/extension.ts:219-231`) and drops it when the document closes. Nothing is persisted.
- For completion only, every open document contributes the declarations of that analysis, which is its current one whenever the current text parses. A failing current analysis has no declarations and is not used.
  - The completion request therefore never analyzes an open buffer in full. The diagnostics refresh still does so after each edit, as today. Completion adds only `complete` (Decision 6).
  - Closed files come from the index's disk entries. A closed file that fails to parse has no last good analysis and contributes nothing.
- The stale offsets are never shown or used. Candidates name their file, not a position (Decision 8).
- Diagnostics, navigation, hover, Find references and rename keep their current rules, including the suspension while any file fails to parse.

## Decision 8 — Extension behavior

- **Provider.** The extension registers a completion provider for the existing selector only when the project's service has `complete`.
  - It calls `complete(doc.getText(), offset)` and returns nothing on `undefined`.
  - Otherwise it calls `completionCandidates` with `[{ declarations: completion.declarations ?? [] }, …project analyses]`, so source 0 is the current document.
- **Trigger characters**: space, `(`, `,` and `.`. Every site starts right after one of them: `REFERENCES ▮`, `ON ▮`, `TABLE ▮` and `COLUMN ▮` after a space, list items after `(` or `,`, and qualified names after `.`. Typing letters already triggers suggestions. A trigger at an unknown site costs one bounded `complete` and shows nothing.
- **Item.**
  - The label is the inserted text. `insertText` and `filterText` are that text too, and the range is `span`.
  - The kind is `CompletionItemKind.Struct` for a table and `CompletionItemKind.Field` for a column, matching the Outline's symbol kinds (`extension.ts:114-122`).
  - The label description is the declaring file's workspace-relative path. Declarations from `completion.declarations` show the current file.
- **Duplicates** across analyses are merged by key, keeping the first file in `analyses` order (Decision 2). The ED-03 duplicate diagnostic already reports them.
- No new configuration setting and no persisted state.

## Consequences

- Core gains `SchemaCompletionKind`, `SchemaCompletion`, `SchemaCandidate`, three optional `SchemaDeclaration` fields, an optional `LanguageService.complete` and one pure helper. Services that set none of them, and every current feature, behave as before.
- SQLite and PostgreSQL set `kind` and `text` on every declaration they emit. PostgreSQL also sets `qualifiedText` on tables, and SQLite sets `scope` on `TEMP` declarations. `analyze` output otherwise does not change, and D1 inherits SQLite's support.
- Completion offers only the sites in Decision 5. Names in expressions, views and triggers wait for name resolution, as rename's refusals do.
- `pnpm bench:dialects` gains completion rows, and later changes to the parsers are held to Decision 6.

## Slices

Each slice updates its status in `docs/roadmaps/editor-autocomplete.md` and passes its package checks.

| Slice                           | Decisions                       | Deliverable                                                                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| EA-02 Core                      | 1, 2                            | Types and `completionCandidates` in `libs/core/src/language-service.ts`, unit tests, `libs/core/DEVELOPMENT.md`. No consumer change.                                                                                                                                                   |
| EA-03 SQLite                    | 2 (fields), 3, 4, 5 (SQLite), 6 | `kind`, `text`, `TEMP` `scope` and `complete` in `libs/sqlite/src/language-service.ts`. Unit tests per site, tail, prefix form and fallback. Bench rows in `scripts/bench/dialect-baseline.ts` and `docs/dialects-baseline.md`. `libs/sqlite/DEVELOPMENT.md`. D1 tests pass unchanged. |
| EA-04 PostgreSQL                | 2 (fields), 3, 4, 5 (PG), 6     | The same in `libs/postgresql`, plus `qualifiedText` and `qualify`, external tables and the `ALTER TABLE` sites.                                                                                                                                                                        |
| EA-05 Extension (on 2, 3 and 4) | 7, 8                            | Provider and last good analyses in `apps/vscode/src`, host checks on both fixtures, `apps/vscode/README.md` and `apps/vscode/DEVELOPMENT.md`.                                                                                                                                          |

## Rejected alternatives

- **Candidates computed by the service.** The service would need the project index, which belongs to the extension (editor roadmap invariant 1).
- **Quoting or qualifying in the extension.** The extension would need each dialect's keywords, folding and namespace rules (ADR 0006, ADR 0018).
- **`text` derived from the declaration's source span.** A SQLite name written as `[x]` or with a fallback keyword is not valid at every site. Stale spans would also point into old text (Decision 7).
- **Parser error recovery or lexical context guessing.** Recovery is out of scope. Guessing would claim sites that `analyze` does not report, against invariant 4.
- **A forward lexical scan from the document start to find statements.** It is exact with comments and strings, but its cost grows with the document, against invariant 5.
- **`OWNED BY` and view `FROM` sites.** See Decision 5.
