# Editor quick wins roadmap

## Goal and scope

Make the VS Code extension useful beyond parser errors, Outline and F12, using only what the dialect language services already return. Each document's `SchemaAnalysis` already lists declarations (tables and columns) and foreign key references, matched by normalized keys. Today only go-to-definition uses them, and it re-parses every schema file on each call.

This is a short, minimal-footprint project. ED-01 to ED-04 change only `apps/vscode`, plus at most small pure helpers in `libs/core/src/language-service.ts`. They need no grammar, dialect or parser change. They work for every dialect that exports a `languageService` (SQLite, D1, PostgreSQL today). ED-05 is optional and is the only milestone that touches the language services.

Not in scope yet: MySQL, MariaDB and DuckDB language services, completion, references inside view and trigger bodies, an LSP server, and parser performance (see the [workspace roadmap](workspace.md#vs-code-support)).

## Architectural invariants

1. The language service contract stays editor-independent and synchronous. The extension owns the project index; core gains only pure helpers over `SchemaAnalysis`.
2. Keys are opaque. The extension compares them exactly and never parses or folds names itself; folding and default namespaces stay in each dialect.
3. Open buffers win over disk: an open document is analyzed from its current text, a closed file from disk.
4. No feature claims more than it knows. Find references is labelled as foreign key references. Rename refuses rather than leave a use it cannot see.
5. Project diagnostics never replace parser errors, and a file that fails to parse contributes nothing to project-wide checks: it produces no false "unresolved" or "duplicate" findings elsewhere.
6. Every feature is covered in the extension-host test (`pnpm --filter uncutsql-vscode check:editor`) on the SQLite demo and the PostgreSQL fixture.

## Milestones

| ID    | Owner                         | Depends on          | Deliverable                 | Relative effort | Status  |
| ----- | ----------------------------- | ------------------- | --------------------------- | --------------- | ------- |
| ED-01 | VS Code                       | —                   | Project index               | Low–medium      | ✅ Done |
| ED-02 | VS Code                       | ED-01               | Hover                       | Low             | ✅ Done |
| ED-03 | VS Code                       | ED-01               | Project diagnostics         | Low–medium      | ✅ Done |
| ED-04 | VS Code                       | ED-01               | Find foreign key references | Low             | ✅ Done |
| ED-05 | VS Code / SQLite / PostgreSQL | ED-04               | Safe rename                 | Medium          | ✅ Done |
| ED-06 | VS Code                       | ED-02, ED-03, ED-04 | Release                     | Low             | ✅ Done |

```mermaid
flowchart TD
    E1[ED-01 Project index] --> E2[ED-02 Hover]
    E1 --> E3[ED-03 Project diagnostics]
    E1 --> E4[ED-04 FK references]
    E4 --> E5[ED-05 Safe rename]
    E2 --> E6[ED-06 Release]
    E3 --> E6
    E4 --> E6
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class E1,E2,E3,E4,E5,E6 done
```

Green nodes are done, yellow nodes are in progress. The Status column and the `class` lines of the diagram are updated when a milestone starts or closes: the task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

ED-05 is optional and not a prerequisite of ED-06. The release can ship without rename.

### ED-01 — Project index

- [x] Keep one index per project (configured schema path and language service): each schema file's analysis, cached by document version for open buffers and by modification time for files on disk.
- [x] Invalidate it with a file system watcher on the project's `*.uncut.sql` files (create, change, delete) and on configuration changes, which already reload services.
- [x] Make go-to-definition use the index instead of reading and parsing every file on each call. Keep its current results, including unsaved buffers and closed targets.

**Acceptance:** the existing extension-host checks pass unchanged. A check proves that a file created, edited or deleted on disk while closed is reflected by F12 without a restart.

### ED-02 — Hover

Done: `declarationAt` in `@uncutsql/core`; hover provider in `apps/vscode`, checked on both fixtures.

- [x] Hovering a foreign key reference (table or column) shows each target declaration: its path relative to the workspace folder, its line, and the declaration's source line (for example `id integer PRIMARY KEY`).
- [x] Hovering a table or column declaration shows how many foreign key references in the project point to it.
- [x] An unresolved reference shows no hover, so it does not compete with the ED-03 diagnostic.

**Acceptance:** extension-host checks for a cross-file reference, a same-file reference and a declaration, on both fixtures.

### ED-03 — Project diagnostics

Done: project diagnostics in `apps/vscode` ([DEVELOPMENT.md](../../apps/vscode/DEVELOPMENT.md#project-diagnostics)), checked on both fixtures.

- [x] Report a warning on each foreign key reference whose key matches no declaration in the project, naming the missing table or column. It is a warning, not an error: SQLite accepts dangling foreign keys, and migrations remain the authority.
- [x] Report an error on each declaration of a table or column whose key is declared more than once in the project, with related information pointing to the other declarations.
- [x] Apply invariant 5: while any project file has a parser error, report no unresolved reference that a declaration in that file could have satisfied. The simplest acceptable rule is to suspend project diagnostics for the whole project and say so once in each affected file's diagnostics, if no finer rule is cheap.
- [x] Refresh project diagnostics for all open project files when any project file changes.

**Acceptance:** extension-host checks for an unresolved table, an unresolved column, a duplicate across two files, and recovery after each is fixed, on both fixtures.

### ED-04 — Find foreign key references

Done: `referencesTo` in `@uncutsql/core`, reference provider in `apps/vscode`.

- [x] Shift+F12 on a table or column declaration, or on a reference to it, lists every foreign key reference to it in the project, plus the declaration when the request includes it.
- [x] Document in the README that only foreign key clauses are indexed. Uses in indexes, constraints, views and triggers are not listed yet.

**Acceptance:** extension-host checks on a table and a column referenced from two files.

### ED-05 — Safe rename (optional)

Design: [ADR 0018](../adr/0018-language-service-rename.md). New sites go in a separate optional `occurrences` array, so ED-02 to ED-04 stay foreign-key-only; the services validate and quote new names and report unresolved identifier tokens for refusal.

- [x] Extend the SQLite and PostgreSQL language services to report references in table-level `PRIMARY KEY` and `UNIQUE` column lists, local `FOREIGN KEY (…)` columns and `CREATE INDEX … ON table (…)` columns. Other dialects keep the contract unchanged. Both services also report `unresolvedNames` and `name` (ED-05-2c, ED-05-2e; see `libs/*/DEVELOPMENT.md`).
- [x] Add rename for tables and columns: `prepareRename` validates the position, and the edit covers every declaration and reference in the project, quoting the new name when the dialect requires it. Done (ED-05-3): see [`apps/vscode/DEVELOPMENT.md`](../../apps/vscode/DEVELOPMENT.md#rename).
- [x] Refuse the rename, with a message naming the file, when a view or trigger body, CHECK constraint, default or generated expression in the project contains the old name as an identifier token. These are not resolved yet, and invariant 4 forbids a partial rename. Done (ED-05-3): the refusal names the file, line and construct, and also covers parse failures.

**Acceptance:** extension-host checks for a successful table and column rename across files on both fixtures, and a refused rename caused by a view.

### ED-06 — Release

- [x] Update `apps/vscode/README.md` (features and limits) and `apps/vscode/DEVELOPMENT.md` (index design, roadmap section), and the [workspace roadmap](workspace.md#vs-code-support).
- [x] Add a changeset for `uncutsql-vscode` describing the new features, so the next release publishes the extension.

**Acceptance:** `pnpm check` and `pnpm --filter uncutsql-vscode check:editor` pass, and the branch is ready for a pull request.
