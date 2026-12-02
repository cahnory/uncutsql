# Editor autocomplete roadmap

## Goal and scope

Complete table and column names while typing in UncutSQL schema files in the VS Code extension, then release it together with the PostgreSQL adoption milestones already delivered (PGA-01, PGA-02, PGA-03, PGA-06, PGA-08).

Completion is offered where the language services already resolve names once they are written. These are the sites that go-to-definition and rename use:

- `REFERENCES ▮` offers tables, and `REFERENCES t (▮` offers the columns of `t`;
- the local column lists of `PRIMARY KEY (▮`, `UNIQUE (▮` and `FOREIGN KEY (▮`, inline or, in PostgreSQL, in `ALTER TABLE … ADD`, offer the columns of the table being created or altered;
- `CREATE INDEX … ON ▮ (▮` offers tables, then the columns of the target;
- in PostgreSQL, the `ALTER TABLE ▮` target and its `ALTER COLUMN ▮` column.

Candidates come from the whole project: every declared table and column, including PostgreSQL tables declared with `DECLARE EXTERNAL TABLE` (PGA-02). It works for every dialect that exports a `languageService`: SQLite, D1 through SQLite, and PostgreSQL.

This roadmap starts from the `roadmap/postgresql-adoption` branch, because the PostgreSQL language service it extends (external tables, `ALTER TABLE` sites, function declarations) exists only there until that branch is merged.

Not in scope yet: names inside view, trigger, `CHECK`, `DEFAULT`, generated and index expressions (they wait for name resolution), keywords, types and function names, MySQL, MariaDB and DuckDB (no language service), an LSP server, error recovery inside the parser, and parser performance (see the [workspace roadmap](workspace.md#vs-code-support)).

## Architectural invariants

1. Every invariant of the [editor roadmap](editor.md#architectural-invariants) still applies. In particular, the language service contract stays editor-independent, synchronous and total, and keys stay opaque to the extension.
2. Contract additions are optional. A service without completion support keeps its behavior, and the extension offers no completion for it.
3. The dialect decides the context and the text. The extension never parses, folds, quotes or qualifies a name: the service says what is expected at the cursor, which table's columns apply, and the text to insert for each candidate (quoted or qualified when the dialect requires it).
4. No feature claims more than it knows. Completion is offered only at a site the service would report as a reference or occurrence once the name is written. Where the context is unknown, the list is empty, never every name in the project.
5. The cost of a completion request does not grow with the document. The service parses at most the statement around the cursor, not the whole document. The budget is set by the ADR and measured with `pnpm bench:dialects` on the synthetic schema.
6. Open buffers win over disk, as in the editor roadmap. While the document being edited fails to parse, which is the normal state while typing, its declarations come from its last analysis without parser errors. This stale data serves completion only: diagnostics, navigation and rename keep their current rules.
7. Every completion site is covered by unit tests in each service, and by the extension-host test (`pnpm --filter uncutsql-vscode check:editor`) on the SQLite demo and the PostgreSQL fixture, including an external table.

## Milestones

| ID    | Owner               | Depends on   | Deliverable                     | Relative effort | Status  |
| ----- | ------------------- | ------------ | ------------------------------- | --------------- | ------- |
| EA-01 | Workspace / core    | —            | Completion contract ADR         | Medium          | Pending |
| EA-02 | Core                | EA-01        | Contract types and pure helpers | Low             | Pending |
| EA-03 | SQLite              | EA-02        | SQLite completion context       | Medium          | Pending |
| EA-04 | PostgreSQL          | EA-02        | PostgreSQL completion context   | Medium          | Pending |
| EA-05 | VS Code             | EA-03, EA-04 | Completion provider             | Medium          | Pending |
| EA-06 | VS Code / workspace | EA-05        | Release                         | Low             | Pending |

```mermaid
flowchart TD
    A1[EA-01 Contract ADR] --> A2[EA-02 Core types and helpers]
    A2 --> A3[EA-03 SQLite context]
    A2 --> A4[EA-04 PostgreSQL context]
    A3 --> A5[EA-05 Completion provider]
    A4 --> A5
    A5 --> A6[EA-06 Release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
```

Green nodes are done, yellow nodes are in progress. The Status column and the `class` lines of the diagram are updated when a milestone starts or closes: the task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### EA-01 — Completion contract ADR

- [ ] Record an ADR (next free number in `docs/adr/` on this branch and on `main`) that extends [ADR 0006](../adr/0006-language-service-dialect-selection.md) and [ADR 0018](../adr/0018-language-service-rename.md) with the completion contract. It decides:
  - the service entry point, for example an optional `complete(source, offset)`, and its result: the span the completion replaces (the prefix already typed), whether a table or a column is expected, and for a column the opaque key of the table whose columns apply;
  - how the extension filters declarations by kind, for example an optional `kind` on `SchemaDeclaration`, since PostgreSQL function declarations now share the list;
  - who produces the inserted text: quoting a name that needs it, and qualifying a table whose namespace is not the default one for the site (PostgreSQL schemas, external tables);
  - how the service reads a statement that does not parse yet: probing (a placeholder identifier at the cursor, then closing the statement and its parentheses, then the existing analysis) or another method, with the reasons;
  - how each dialect finds the statement around the cursor without parsing the whole document, and the latency budget of invariant 5;
  - the sites per dialect, checked against the current SQLite and PostgreSQL services;
  - the extension's trigger characters and what a candidate shows (kind, declaring file).

Probe findings (2026-12-02, on the services as of `c361c83`): replacing the typed prefix with a placeholder identifier and appending one of `)`, `));`, `);` or `;` makes the statement parse, and the placeholder comes back with the expected key, for these sites: `REFERENCES ▮` and `REFERENCES t (▮` (both dialects, PostgreSQL `app.▮` included), table `PRIMARY KEY`/`UNIQUE` lists, `CREATE INDEX … ON t (▮`, and PostgreSQL `ALTER TABLE … REFERENCES ▮`. Closers are not enough where the grammar requires more after the cursor: `FOREIGN KEY (▮` (needs `) REFERENCES …`), `CREATE INDEX … ON ▮` (needs a column list), `ALTER TABLE [ONLY] ▮` (needs an action), `ALTER TABLE t ADD FOREIGN KEY (▮` and `ALTER COLUMN ▮` (need the rest of the action). The ADR must cover these, for example with per-dialect completion tails, or exclude them. The placeholder's key is the table key plus the placeholder name, folded by the dialect, so the service, not the extension, derives the table whose columns apply.

**Acceptance:** the ADR is accepted, the slices of EA-02 to EA-05 match its decisions, and the roadmap links it.

### EA-02 — Contract types and pure helpers

- [ ] Add the ADR's optional types to `libs/core/src/language-service.ts` and pure helpers that take a completion context and the project analyses and return candidates (declaration key, kind, inserted text, declaring analysis). Keys are compared exactly.

**Acceptance:** unit tests in core cover table candidates, column candidates scoped by table key, and duplicate declarations across analyses. Services that set nothing behave as before.

### EA-03 — SQLite completion context

- [ ] Implement the contract in `libs/sqlite/src/language-service.ts`. D1 inherits it. Cover every site of the ADR, quoted and mixed-case names, `temp` tables, and statements that do not parse yet (an unclosed parenthesis, an empty prefix, a partial name).
- [ ] Record the latency of a completion request on the demo and synthetic schemas in `docs/dialects-baseline.md`, within the ADR's budget.

**Acceptance:** unit tests for each site and each incomplete-input case. The existing language-service tests pass unchanged.

### EA-04 — PostgreSQL completion context

- [ ] Implement the contract in `libs/postgresql/src/language-service.ts`, including qualified names, tables in other schemas, external tables, and the `ALTER TABLE` sites.
- [ ] Record the latency as in EA-03.

**Acceptance:** unit tests as in EA-03, plus qualification and external tables. The existing language-service tests pass unchanged.

### EA-05 — Completion provider

- [ ] Register a completion provider in `apps/vscode/src/extension.ts` that reads the service's context and the project index, keeps the last parse-error-free analysis of each open document for invariant 6, and shows tables and columns with their declaring file.
- [ ] Add extension-host checks on both fixtures: a table after `REFERENCES`, the columns of a referenced table, local constraint columns, an index target and its columns, a PostgreSQL external table, a qualified name, a file that does not parse while typing, and an empty list where the context is unknown.
- [ ] Document the feature and its limits in `apps/vscode/README.md`, and the design in `apps/vscode/DEVELOPMENT.md`.

**Acceptance:** `pnpm --filter uncutsql-vscode check:editor` passes with the new checks.

### EA-06 — Release

- [ ] Add changesets for `uncutsql-vscode`, `@uncutsql/core`, `@uncutsql/sqlite` and `@uncutsql/postgresql` describing what users see.
- [ ] Update the [workspace roadmap](workspace.md#vs-code-support) and the scope of the [editor roadmap](editor.md#goal-and-scope), which list completion as not in scope.

**Acceptance:** `pnpm check` and `pnpm --filter uncutsql-vscode check:editor` pass, and the branch is ready for a pull request. Running Prepare release stays with the maintainer ([releasing](../releasing.md)).
