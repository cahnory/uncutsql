# ADR 0018 — Safe rename in the language service contract

**Accepted (ED-05-1, 2026-12-01).** This ADR extends [ADR 0006](0006-language-service-dialect-selection.md) with the contract changes that [ED-05](../roadmaps/editor.md#ed-05--safe-rename-optional) needs. The editor roadmap tracks implementation status. Decisions are based on the source at `596ec00`. Paths are relative to the repository root.

## Context

- **Contract** (`libs/core/src/language-service.ts`). `SchemaDeclaration` is `{ key, selection }` (`:24-27`), `SchemaReference` is a span with a `key` (`:29-31`), and `LanguageService` has only `analyze` (`:40-43`). The helpers are `referenceAt`, `declarationAt`, `referencesTo` and `definitions` (`:45-80`).
- **What each feature reads today.** All of them read only `references` and `declarations`.

  | Feature                 | Reads                                                                                                                             |
  | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
  | Go to definition        | `referenceAt` over the whole reference span, then `definitions` (`apps/vscode/src/extension.ts:304-328`)                          |
  | Hover                   | the same for references; on a declaration, the count of `references` with its key, labelled "foreign key references" (`:363-379`) |
  | Find references (ED-04) | `referencesTo` over `references` and `declarations` (`:382-408`)                                                                  |
  | Unresolved (ED-03)      | every `reference` whose key has no declaration (`:175-185`)                                                                       |
  | Duplicates (ED-03)      | `declarations` (`:186-205`)                                                                                                       |

- **SQLite** (`libs/sqlite/src/language-service.ts`). References are `ForeignKeyClause` targets (one `Identifier`, unqualified: SQLite forbids a schema there) and their `ReferencedColumns` (`:93-106`). Keys fold with `uppercaseAscii` (`:29`). A temporary table declares in `temp` (`:85`).
  - Source nodes: a table constraint is one `TableConstraint` node (`codecs/table-constraint/table-constraint-rule.ts:69`). Its `FOREIGN KEY (…)` local columns, its `PRIMARY KEY`/`UNIQUE` columns and their `COLLATE` names are sibling `Identifier` nodes (`foreign-key-table-constraint.ts:25-27`, `key-table-constraint.ts:29-31`, `codecs/indexed-column.ts:20-27`).
  - `CREATE INDEX` reads its target with `nameIdentifier` (one `Identifier`) and each term as an expression (`codecs/create-index/create-index-rule.ts:29-64`). A bare column term is a `ColumnReference` node (`codecs/expression/column-reference.ts:17`), wrapped in a `CollateExpression` when it carries `COLLATE`.
  - Expressions locate names as `Identifier` nodes, double-quoted ones included (`codecs/identifier.ts:44-56`). Single-quoted strings are `StringLiteral` nodes.
  - An unqualified index target resolves to `temp` before `main` across the whole schema (`libs/sqlite/src/database.ts:108-115`). One document cannot know which.
- **PostgreSQL** (`libs/postgresql/src/language-service.ts`). A table reference spans the whole `QualifiedName` node, so `public.users` is one span (`:115-119`). Column references are single `Identifier` nodes (`:120-124`). Keys hold semantic names, folded when bare (`:32`).
  - Source nodes: `PRIMARY KEY`, `UNIQUE` and `FOREIGN KEY` local columns are read by `columnList` (`codecs/create-table/clauses.ts:162`) without a node of their own. They are flat `Identifier` siblings of the constraint name and of the `ReferencesClause` inside one `TableConstraint` node.
  - `CREATE INDEX` reads its target through `decodeQualifiedName` (`codecs/create-index.ts:265`) and its terms without a term node (`:266-270`).
  - Bare identifiers fold to lower case and quoted ones stay verbatim (`lexer/identifier.ts:41-65`). Names longer than 63 bytes are truncated by the server, so a longer new name changes identity.
- **D1** re-exports the SQLite service (`libs/d1/src/index.ts`), so it inherits what SQLite gains. No other dialect exports a service.

## Decision 1 — Core contract additions

All additions are optional fields or helpers. A service that sets none of them keeps today's behavior, and every existing feature reads exactly what it reads today.

```ts
export interface SchemaDeclaration {
  readonly key: string;
  readonly selection: SourceSpan;
  /** Opaque, dialect-normalized key of the declared name alone. Its presence makes the declaration renamable. */
  readonly nameKey?: string;
  /** Opaque key of the scope in which the name is unique: a namespace for a table, the table key for a column. */
  readonly scope?: string;
}

export interface SchemaReference extends SourceSpan {
  readonly key: string;
  /** The name token alone, when the span also covers a qualifier (`public.users`). */
  readonly selection?: SourceSpan;
}

/** Where an unresolved identifier token was found. */
export type SchemaNameContext =
  | "check"
  | "default"
  | "generated"
  | "index"
  | "query"
  | "table"
  | "trigger"
  | "view";

/** An identifier token the service does not resolve. `nameKey` is built like `SchemaDeclaration.nameKey`. */
export interface SchemaNameUse extends SourceSpan {
  readonly context: SchemaNameContext;
  readonly nameKey: string;
}

export interface SchemaAnalysis {
  readonly declarations: readonly SchemaDeclaration[];
  readonly diagnostics: readonly SchemaDiagnostic[];
  /** Uses that rename edits but no other feature reads (Decision 2). */
  readonly occurrences?: readonly SchemaReference[];
  readonly references: readonly SchemaReference[];
  readonly symbols: readonly SchemaSymbol[];
  /** Identifier tokens in constructs the service does not resolve (Decision 5). */
  readonly unresolvedNames?: readonly SchemaNameUse[];
}

/** A validated new name: its key and the SQL text written at every edited site. */
export interface SchemaName {
  readonly nameKey: string;
  readonly text: string;
}

export interface LanguageService {
  readonly analyze: (source: string) => SchemaAnalysis;
  /**
   * Reads a new table or column name. Pure, synchronous and total; `undefined` when no identifier denotes it.
   * `previousNameKey` is the opaque key of the name being replaced — the target declaration's `nameKey`,
   * forwarded unchanged by the extension (Decision 6). A dialect whose normalization of the new name needs
   * that target context reads it and may fail closed when it is missing or unknown; a dialect that does not
   * need it ignores it, so a one-argument implementation remains valid. The key is opaque and never parsed,
   * as everywhere else.
   */
  readonly name?: (input: string, previousNameKey?: string) => SchemaName | undefined;
}

/** The span that rename replaces: `selection` when present, else the reference span. */
export const nameSpan: (reference: SchemaReference) => SourceSpan;
/** The declaration, reference or occurrence whose name span contains `offset`. */
export const renameSiteAt: (
  analysis: SchemaAnalysis,
  offset: number,
) => { readonly key: string; readonly span: SourceSpan } | undefined;
/** The name spans of every declaration, reference and occurrence with `key`, in document order. */
export const renameSpans: (key: string, analysis: SchemaAnalysis) => SourceSpan[];
```

- **Opt-in is per service.** The extension offers rename only when the service has `name` and the target declaration has `nameKey`. A service that provides `name` promises that, for every declaration with a `nameKey`, the union of `declarations`, `references`, `occurrences` and `unresolvedNames` covers every identifier token of the documents it parses that can denote that name. A statement kind added to a dialect's grammar later must be resolved or contribute its identifiers to `unresolvedNames` in the same change.
- **Keys stay opaque.** The extension compares `key`, `nameKey` and `scope` with `===` only. It never splits a key into its parts, so a table rename finds column keys through the service's re-analysis, not by rewriting keys (Decision 6).
- The new helpers are pure functions over `SchemaAnalysis`, like the existing four. `referenceAt`, `referencesTo` and `definitions` keep their behavior and ignore `occurrences`.

## Decision 2 — New reference sites as `occurrences`

The new sites go into the separate optional `occurrences` array, not into `references`.

- **Why separate.** Go to definition, hover, Find references and ED-03 read `references` and stay unchanged without any filtering code: hover counts and Find references still list foreign key references only, as labelled, and ED-03 reports no "unresolved" warning for an index column or a local key column. A role on `SchemaReference` would make every current consumer filter, and an old service without the field would have to mean "foreign key". Using occurrences in those features later is a separate decision.
- **Sites, both dialects.** Each yields one occurrence whose `key` is the table key or column key built exactly as declarations build theirs:
  - each column of a table-level `PRIMARY KEY (…)` or `UNIQUE (…)` list: the column key in the declaring table;
  - each local column of a table-level `FOREIGN KEY (…)` list: the column key in the declaring table;
  - the `CREATE INDEX … ON` target: the table key;
  - each index term that is exactly one bare column (in SQLite, optionally under `COLLATE`): the column key in the target table.
- **Not sites.** Index expression terms, a parenthesized column term and the `WHERE` predicate are unresolved (Decision 5, context `index`). Column-level `PRIMARY KEY` and `UNIQUE` name no column. A `REFERENCES t` without a column list names no column.
- **Namespaces.** A local key or foreign key column uses its table's namespace. A PostgreSQL index target uses its written schema or `public`. A SQLite index target uses its index's written schema or `main` (Decision 6 covers `temp`).

**Source-node additions** (node additions only; AST values, encoding and fixtures do not change):

| Dialect    | Node                | Where                                                                                               |
| ---------- | ------------------- | --------------------------------------------------------------------------------------------------- |
| SQLite     | `ConstraintColumns` | around the parenthesized list of a `PRIMARY KEY`, `UNIQUE` or `FOREIGN KEY` table constraint        |
| SQLite     | `IndexedColumn`     | around each item of a `PRIMARY KEY`/`UNIQUE` list; its first `Identifier` child is the column       |
| SQLite     | `IndexTerm`         | around each `CREATE INDEX` term                                                                     |
| PostgreSQL | `ConstraintColumns` | around the list read by `columnList` in `PRIMARY KEY`, `UNIQUE` and `FOREIGN KEY` table constraints |
| PostgreSQL | `IndexColumn`       | around the `Identifier` of a `CREATE INDEX` term that is an unparenthesized bare column             |

The SQLite index target needs no node: it is the only direct `Identifier` child of the `CreateIndex` node. As in ADR 0006, roles are never recovered from the order of sibling identifiers.

## Decision 3 — Edit spans

- Rename replaces `nameSpan(reference)` for references and occurrences, and `selection` for declarations, which already covers the name alone in both services.
- PostgreSQL sets `selection` to the last `Identifier` of the `QualifiedName` node on every table reference and table occurrence, qualified or not. The qualifier is never edited: rename does not move a table between namespaces. SQLite references and occurrences are single tokens and set no `selection`.
- The reference `start`/`end` keep covering the qualified name, so go to definition, hover ranges and Find references locations do not change.

## Decision 4 — Validating and quoting the new name

`LanguageService.name(input, previousNameKey?)` reads what the user types in the rename box. `previousNameKey` is the opaque `nameKey` of the target declaration being renamed, forwarded unchanged by the extension (Decision 6); the rules below read only `input`. A dialect whose normalization of the new name needs that target context also reads `previousNameKey` and may fail closed — return `undefined` — when it is missing or unknown, while a dialect that does not need it, such as PostgreSQL and SQLite, ignores it, so their one-argument implementations remain valid and unchanged. The key is opaque and never parsed:

1. Surrounding whitespace is ignored.
2. If the input is exactly one complete identifier token that the dialect accepts at every site rename writes (the strictest of those name codecs: PostgreSQL `ColId`; SQLite the column-definition, table-name and key-column name codecs), `text` is the input as written and `nameKey` is built from its semantic name. In PostgreSQL `Users` gives `nameKey` of `users` and keeps the text `Users`; `"Users"` keeps its case.
3. Otherwise the input is taken verbatim as the name: `text` is the input in double quotes with inner `"` doubled, and `nameKey` is built from the input. `order` becomes `"order"`, and `first name` becomes `"first name"`.
4. `undefined` when the result is empty, contains U+0000, or (PostgreSQL) exceeds 63 bytes in UTF-8, because the server would truncate it. The extension then refuses with "<input> is not a valid name".

The extension never quotes or folds: it writes `text` at every span and compares `nameKey`. Reserved name prefixes (SQLite `sqlite_` tables) and collisions with views or indexes are left to the CLI's model checks, as for any other edit.

## Decision 5 — Refusal through `unresolvedNames`

Each service reports, as `SchemaNameUse`, every `Identifier` source node inside the regions below. `nameKey` uses the declaration rule (SQLite `uppercaseAscii`, PostgreSQL the semantic name), so the extension compares it exactly with the declaration's `nameKey` and never reads the token text.

| Region                                                                      | Context     | SQLite | PostgreSQL        |
| --------------------------------------------------------------------------- | ----------- | ------ | ----------------- |
| `CREATE VIEW`: every identifier after the view name (column list and query) | `view`      | yes    | yes               |
| `CREATE TRIGGER`: every identifier after the trigger name (target and body) | `trigger`   | yes    | not in the subset |
| `CREATE TABLE … AS` query                                                   | `query`     | yes    | not in the subset |
| `CHECK` expressions, column and table constraints                           | `check`     | yes    | yes               |
| `DEFAULT` expressions                                                       | `default`   | yes    | yes               |
| generated column expressions                                                | `generated` | yes    | yes               |
| index expression terms, parenthesized terms and the `WHERE` predicate       | `index`     | yes    | yes               |
| the name of a `TEMP` table declaration (Decision 6)                         | `table`     | yes    | n/a               |

- **Tokens, not resolution.** A token matches by name alone, whatever table it might belong to. Over-refusal on a coincidental match (a constraint name, a keyword-like column in an expression) is accepted; a missed token is not. SQLite double-quoted tokens in expressions are `Identifier` nodes and are reported even where SQLite might read them as strings. Function names, type names and string literals are not identifier nodes and are not reported.
- **Coverage.** The context of a constraint comes from its AST `_tag`, matched to its node in order. Each slice tests every region kind with a table name and a column name in it. Where a codec reads a name without an `Identifier` node, the slice adds `located("Identifier", …)`.
- **Extension rule.** Rename is refused when any project file has a `SchemaNameUse` whose `nameKey` equals the target declaration's `nameKey`. The message names the first such file, its line and the context, for example: `Cannot rename users: schema/views.uncut.sql:12 uses this name in a view, which rename cannot update`. A rename whose new `nameKey` equals the old one (a case-only change in SQLite) skips this check, because every token still denotes the same object.

## Decision 6 — What rename accepts and edits

**`prepareRename`** accepts a position inside a declaration `selection` or inside the name span of a reference or occurrence (`renameSiteAt`). It refuses, with a message, when:

- the service has no `name` function ("This dialect does not support rename");
- the position is on a qualifier, a view, an index, a trigger, a namespace or anything else that is not a site;
- any project file has a parse diagnostic (invariant 5: it could hide uses), naming that file;
- the key has no declaration with a `nameKey` in the project, or more than one declaration (an unresolved reference or an ED-03 duplicate);
- Decision 5 finds an unresolved use of the old name.

It returns the name span and its current text as the placeholder.

**`provideRenameEdits`** re-reads the index (open buffers win, invariant 3) and repeats the checks. It then calls `name(newName, declaration.nameKey)`, forwarding the target declaration's opaque `nameKey` as the previous-name context (Decision 4), and refuses an invalid name, or a `nameKey` that another declaration with the same `scope` already has. The edit replaces, in every project file, the spans of `renameSpans(key, analysis)` with `text`. Closed files are edited through the `WorkspaceEdit`. Nothing is persisted.

**Table rename.** The edit covers the table declaration and every table reference and occurrence with the table key, name token only (Decision 3). Column declarations and column references are not edited: their keys contain the table name, and the service derives the new column keys from the renamed table when the files are re-analyzed. An index `ON` target, a foreign key target and its referenced columns therefore follow the table without separate edits.

**Column rename.** The edit covers the column declaration and every reference and occurrence with the column key: referenced columns in foreign keys of any file, local key and foreign key columns of the declaring table, and bare index columns.

**SQLite `TEMP` tables.** The project-wide temp-before-main resolution of unqualified index targets cannot be decided from one document. A `TEMP` table declaration and its columns therefore get no `nameKey` (they are not renamable), and the table's name token is reported as a `SchemaNameUse` with context `table`. Renaming a `main` table of the same name is then refused, naming the file of the temp table, instead of possibly editing an index of the temp table.

**`CREATE TABLE … AS`** (SQLite) declares a table with a `nameKey` but no columns, so its table can be renamed and its columns cannot.

## Decision 7 — Implementation slices

Each slice updates the ED-05 status in `docs/roadmaps/editor.md` and passes its package checks.

1. **Contract.** `libs/core/src/language-service.ts` (Decision 1 types and the three helpers), `libs/core/tests/language-service.test.ts`, `libs/core/README.md`. No consumer change.
2. **SQLite.** Source nodes (Decision 2), `occurrences`, `nameKey` and `scope`, `unresolvedNames` and `name` in `libs/sqlite/src/language-service.ts`; node assertions and service tests for every site, region kind, `TEMP` and the `name` rules; `libs/sqlite/DEVELOPMENT.md`. D1 tests pass unchanged.
3. **PostgreSQL.** The same in `libs/postgresql`, plus `selection` on table references and occurrences; conformance and native suites unchanged.
4. **Extension.** Rename provider (Decision 6) in `apps/vscode/src`, host checks for a table and a column rename across files and a refusal caused by a view on both fixtures, `apps/vscode/README.md` (feature and refusals) and `apps/vscode/DEVELOPMENT.md` (rules). Depends on 1 to 3.

## Rejected alternatives

- **New sites in `references` with a role.** Every current feature would need a filter, and a missing role on another dialect's output would silently mean "foreign key". Hover counts and ED-03 would claim index and key columns unless every consumer remembered to filter.
- **Narrowing the existing reference span to the name.** Go to definition, hover and Find references ranges would change, and the qualifier would stop being a hover target.
- **Quoting or folding in the extension, or one canonical encoding per dialect.** The extension would need each dialect's reserved words and folding rules (ADR 0006). The SQLite encoder always quotes, so canonical text would rewrite every edited name as `"name"`.
- **Passing raw text of unresolved regions to the extension.** Detecting the old name would require lexing and folding there.
- **Lexing whole documents for identifier tokens.** Type names and keywords (`TEXT`, `KEY`) would match columns of the same name everywhere. Source nodes in the listed regions keep the parser's classification.
- **Resolving view, trigger and expression bodies now.** It needs scope resolution per dialect. Refusal is safe, and occurrences can grow when resolution exists.
- **A service-side `rename(key, newName)` returning edits.** The service sees one document; project-wide checks and edits belong to the extension, which owns the project index (editor roadmap invariant 1).

## Consequences

- Core gains five types, optional fields on three existing types, an optional `LanguageService.name` and three pure helpers. Services that ignore them, and all ED-02 to ED-04 features, behave as before.
- SQLite and PostgreSQL gain node kinds only; their ASTs and outputs do not change. D1 inherits SQLite's rename support.
- Rename is refused for any name used in a view, trigger, `CREATE TABLE … AS` query, `CHECK`, default, generated or index expression, and for SQLite `TEMP` tables. These refusals shrink only when a later decision resolves those regions.
