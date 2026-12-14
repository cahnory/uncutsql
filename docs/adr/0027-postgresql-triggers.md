# ADR 0027 — PostgreSQL triggers in syntax, model, references, migrations, introspection, language service and slices

**Accepted (PGA-07-1, 2026-12-02).** This ADR decides how PGA-07 adds PostgreSQL triggers: the syntax subset and its rejections, the core and dialect model, references to tables, columns and functions, migration phases around table, view and function changes, introspection and drift, the language service, code generation, the demo and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Others are hypotheses that the slice implementing them confirms natively.

## Context

- **Core.**
  - `DatabaseTrigger` is `{ definition: SchemaValue, identity: TableIdentity, name, target: TableIdentity }`, and `DatabaseSchema.triggers` is optional (`libs/core/src/model.ts:65-72`, `:153`). Core never interprets `definition`.
  - `validateDatabase` keys triggers by `tableKey(identity)` for `DuplicateTrigger` (`libs/core/src/diff.ts:228-240`), so trigger names are unique per namespace. It checks only the namespaces of the trigger and of its target (`diff.ts:410-413`). Nothing checks that the target exists or is external.
  - The diff pairs triggers by `tableKey(identity)` and reports `TriggerAdded`, `TriggerRemoved` and `TriggerChanged` (when the target or the definition differs) (`diff.ts:98-104`, `:792-811`). Table renames are not applied to trigger targets. Procedures are `CreateTrigger`, `DropTrigger` and `ReplaceTrigger` (`libs/core/src/migration.ts:50-54`, `:109-116`, `:183-203`).
- **SQLite**, the only dialect with triggers. A trigger's identity is `{ catalog, name }`, and its definition is the semantic value of its AST (`libs/sqlite/src/triggers.ts:12-13`, `:17-53`). Lowering treats triggers as declarations, dropped before and recreated after their owner or schema is rebuilt (`libs/sqlite/src/migration.ts:789-835`). MySQL and DuckDB refuse models with triggers (`libs/mysql/src/database.ts:506-507`, `libs/duckdb/src/database.ts:411-413`).
- **PostgreSQL dialect.**
  - `CREATE TRIGGER` is not a statement member, so the dispatch fails with the generic list of supported statements (`libs/postgresql/src/codecs/schema.ts:196-198`, `:268-279`). Only `CREATE EVENT TRIGGER` is rejected by name (`libs/postgresql/src/codecs/create-function.ts:692-696`). `DROP TRIGGER` gets the dispatch's "CREATE or ALTER" error. `fromDatabaseSchema` and `canonicalDatabaseSchema` refuse models with triggers (`libs/postgresql/src/database.ts:1296-1299`, `libs/postgresql/src/migration/canonical.ts:686-689`), and lowering gives `UnsupportedTrigger` for every trigger procedure (`libs/postgresql/src/migration/lower.ts:622-632`, `migration/plan.ts:145`).
  - `RETURNS trigger` functions are accepted in `plpgsql` only (`create-function.ts:642-646`; [ADR 0023](0023-postgresql-functions.md) Decision 3). A call to one from an expression is `TriggerFunctionCall` (`libs/postgresql/src/model/function-calls.ts:107-110`, `:163-168`). `functionDependents` maps each function to its views, indexes, `CHECK` constraints, defaults, generated columns and argument defaults. Its comment says "Triggers join this map with PGA-07" (`function-calls.ts:396-470`).
  - ADR 0023 Decision 6 orders function changes in phases 7c (drop recreated functions), 8c (create and replace) and 9b (drop removed functions), and its last slice note says "PGA-07 adds triggers to functionDependents and to the phases". [ADR 0024](0024-postgresql-managed-scope-and-external-objects.md) says that PGA-07 resolves trigger functions against declared and external functions (its P6: a trigger records a `deptype 'n'` dependency on an unmanaged function).
- **Language service.** Core already has the symbol kind `trigger` and the unresolved-name context `trigger` (`libs/core/src/language-service.ts:7-15`, `:53-61`), used by SQLite. The PostgreSQL service declares nothing for triggers.
- **Driver.**
  - Introspection reads the non-internal `pg_trigger` rows on managed, non-extension relations (`libs/postgresql-driver/src/inspect.ts:314-320`) and refuses the first one by name (`inspect.ts:1060-1069`). A database with history therefore has no trigger in its managed scope.
  - The fingerprint has no trigger entry (`libs/postgresql-driver/src/catalog.ts:21-145`). Rows recorded before an entry existed decode an `extensions` entry as empty, and lack `functions` or `sequences` as drift (`laterEntries`, `libs/postgresql-driver/src/history.ts:67-68`, `:160-170`).
  - `isNonempty` counts tables, views and extensions (`libs/postgresql-driver/src/index.ts:71-76`).
  - The script protocol allows no trigger statement (`libs/postgresql-driver/src/script.ts:174-212`).
- **Corpus** (`rg` over `apps/postgresql-corpus/corpus`; [report](../postgresql-corpus-report.md)). `CREATE TRIGGER` blocks 6 schemas with 78 occurrences: ddl 4 and 47, pg_dump 2 and 31. `DROP TRIGGER` blocks 2 schemas with 6. Clauses used:
  - **Entries:**
    - `hatchet`: 26 top-level triggers, plus one built in a `format()` string;
    - `harbor`: 17, all `BEFORE UPDATE … FOR EACH ROW EXECUTE PROCEDURE update_update_time_at_column()`, the `updated_at` pattern;
    - `pagila`: 16, of which 15 are `last_updated BEFORE UPDATE … FOR EACH ROW EXECUTE FUNCTION public.last_updated()`. The same name is used on 15 tables;
    - `graphile-starter`: 15;
    - `atuin-server`: 2;
    - `hoppscotch`: 2.

    `supabase-postgres` only names `CREATE TRIGGER` in a string.

  - **Timing:** `BEFORE` and `AFTER` only. No `INSTEAD OF`, no `CONSTRAINT TRIGGER` and no trigger on a view.
  - **Events:** `INSERT`, `UPDATE`, `DELETE`, joined with `OR` (`INSERT OR UPDATE`, `insert or delete`). `UPDATE OF col` in 3 triggers (`graphile-starter` `is_verified`, `hoppscotch` `request` on quoted tables). No `TRUNCATE`.
  - **Level:** `FOR EACH ROW` in 53 triggers and `FOR EACH STATEMENT` in 25. Every trigger writes `FOR EACH`.
  - **`REFERENCING`:** 25 statement triggers (`hatchet` 24, `graphile-starter` 1), 6 with both `OLD TABLE` and `NEW TABLE`. `AS` is always written.
  - **`WHEN`:** 4 conditions. `new.is_verified IS TRUE` and `IS FALSE`, and `app_public.current_user_id() IS NOT NULL`, which calls a user function (`graphile-starter`). `NEW."scheduledId" IS NOT NULL` (`hatchet`).
  - **Function:** `EXECUTE FUNCTION` in 54 triggers and `EXECUTE PROCEDURE` in 24 (`harbor`, `atuin-server`, 5 in `hatchet`). Functions are unqualified, or qualified by `public`, `app_public` or `app_private`. 7 triggers pass string arguments: `graphile-starter` 6, for example `tg__add_audit_job('added_email', 'user_id', 'id', 'email')`, and `pagila`'s built-in `tsvector_update_trigger('fulltext', 'pg_catalog.english', 'title', 'description')`.
  - **`OR REPLACE`:** `atuin-server` replaces `tg_user_history_count` in a later migration with other events. Lowercase keywords appear there too.
  - **`DROP TRIGGER … ON table`:** `harbor` 5 (3 with `IF EXISTS`, including a trigger named `TRIGGER`) and `atuin-server` 1, each before dropping or renaming the table. `hatchet`'s two are in `format()` strings.
  - **`CREATE EVENT TRIGGER`:** `supabase-postgres` 6 (report rank 35). No `ALTER TABLE … ENABLE | DISABLE TRIGGER`, `ALTER TRIGGER` or `COMMENT ON TRIGGER`.

## Decision 1 — Syntax

**Accepted subset.**

```
CREATE [OR REPLACE] TRIGGER name {BEFORE | AFTER | INSTEAD OF} event [OR event …]
  ON [schema.]relation
  [REFERENCING {OLD | NEW} TABLE [AS] transition_name [{OLD | NEW} TABLE [AS] transition_name]]
  [FOR [EACH] {ROW | STATEMENT}]
  [WHEN (condition)]
  EXECUTE {FUNCTION | PROCEDURE} [schema.]function ( [argument [, …]] )

CREATE CONSTRAINT TRIGGER name AFTER event [OR event …]
  ON [schema.]table
  [NOT DEFERRABLE | DEFERRABLE | INITIALLY {IMMEDIATE | DEFERRED} | DEFERRABLE INITIALLY {IMMEDIATE | DEFERRED} | NOT DEFERRABLE INITIALLY IMMEDIATE]
  FOR [EACH] ROW
  [WHEN (condition)]
  EXECUTE {FUNCTION | PROCEDURE} [schema.]function ( [argument [, …]] )

event:    INSERT | UPDATE [OF column [, …]] | DELETE | TRUNCATE
argument: string constant | unsigned integer | unsigned decimal | identifier or keyword
```

- **Names.** The trigger name is an unqualified identifier: a trigger lives in its relation's schema. It folds as elsewhere (P10: `"T"` and `t` are two triggers on one table), and `NameTooLong` applies (P2: PostgreSQL truncates to 63 bytes with a notice). The relation and the function fold and qualify as elsewhere.
- **Arguments.** PostgreSQL stores each one as text: `42` as `'42'`, `ident` as `'ident'`, `NULL` and `TRUE` as `'null'` and `'true'` (P1, P2). A negative number is a syntax error (P2). The model keeps the stored text (Decision 2).
- **`WHEN`.** The condition is a schema expression of the PGA-08 grammar. `OLD.column` and `NEW.column`, qualifiers in any case, are column references of the target (Decision 3). The whole-row forms `OLD`, `NEW`, `OLD.*` and `NEW.*` are accepted by PostgreSQL (P2 `e28`, deparsed `new.* IS DISTINCT FROM old.*`). They are rejected by name ("whole-row OLD and NEW references in WHEN are not supported yet") until the expression grammar has a whole-row reference. This is a hypothesis about the current grammar that the syntax slice confirms.
- **The AST keeps the written form:** `OR REPLACE`, `EXECUTE PROCEDURE` versus `FUNCTION`, `FOR` with or without `EACH`, a missing level clause, the written event order, `AS` in `REFERENCING` and the order of its two items, the deferral spelling, the argument spellings (quoted, numeric or bare) and the `WHEN` expression. Formatting writes it back, with keywords in the canonical case. Formatting is therefore a fixed point.
- **Rejected forms that PostgreSQL also rejects.** The parser or the model rejects them with PostgreSQL's reason, as invalid SQL rather than as scope limits:
  - a repeated event, including `UPDATE OF a OR UPDATE OF b`, and a column listed twice (P1);
  - `REFERENCING OLD ROW` or `NEW ROW`, and a transition table named twice (P2);
  - `CONSTRAINT TRIGGER` with `BEFORE`, `FOR EACH STATEMENT` or `REFERENCING`, `OR REPLACE CONSTRAINT TRIGGER`, and deferral options on a plain trigger (P6);
  - the combinations that the model checks (Decision 2).
- **Rejected by name, as scope limits ("… is not supported yet"):**
  - `DROP TRIGGER` in schema files. It is a migration operation, like `DROP FUNCTION` (ADR 0023 Decision 3). The message is "DROP TRIGGER is not supported yet: a schema file declares the end state; remove the CREATE TRIGGER instead". The syntax slice adds the name to the dispatch's `DROP` error;
  - `ALTER TABLE … ENABLE | DISABLE [REPLICA | ALWAYS] TRIGGER`, as `ALTER TABLE` actions named like `ALTER TABLE … OWNER TO`. A trigger's firing state is not in the model, and introspection refuses a trigger that is not in the default state (Decision 5);
  - `ALTER TRIGGER … RENAME TO` and `ALTER TRIGGER … [NO] DEPENDS ON EXTENSION`;
  - `CREATE CONSTRAINT TRIGGER … FROM referenced_table`. PostgreSQL accepts it (P6), but this is the form of its internal foreign key triggers;
  - whole-row `OLD` and `NEW` references in `WHEN` (above);
  - `COMMENT ON TRIGGER`, with the other comments of PGA-09.
- **Event triggers stay out.** `CREATE EVENT TRIGGER` keeps its rejection by name. Event triggers are database-level objects without a schema, outside the managed scope (ADR 0024). They have no milestone and are a PGA-15 candidate.
- **Canonical output.** `fromDatabaseSchema` writes pg_dump's shape, which is `pg_get_triggerdef` under `search_path = pg_catalog` (P1, P6):

  ```
  CREATE [CONSTRAINT] TRIGGER name timing event OR … ON schema.relation
    [NOT DEFERRABLE INITIALLY IMMEDIATE | DEFERRABLE INITIALLY {IMMEDIATE | DEFERRED}]
    [REFERENCING OLD TABLE AS o NEW TABLE AS n] FOR EACH {ROW | STATEMENT} [WHEN (condition)]
    EXECUTE FUNCTION schema.function('argument', …)
  ```

  Events come in the order `INSERT`, `DELETE`, `UPDATE`, `TRUNCATE` (P1, P10). Arguments are string literals. A built-in function is written unqualified, unless a declared function shares its name; it is then written `pg_catalog.f`. Triggers come after every other statement, ordered by their target in model order, then by name. Everything a trigger names is then declared before it, as PostgreSQL and the dialect require (Decision 2).

## Decision 2 — Model

**Core.**

```ts
export interface DatabaseTrigger {
  readonly definition: SchemaValue;
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Where the name is unique. Absent: in its namespace (SQLite). `"target"`: on its target
   * (PostgreSQL), so `identity` and `target` together are the key.
   */
  readonly scope?: "target";
  readonly target: TableIdentity;
}

export const triggerKey = (trigger: DatabaseTrigger): string =>
  trigger.scope === "target"
    ? JSON.stringify([tableKey(trigger.target), trigger.identity.name])
    : tableKey(trigger.identity);
```

- **Identity.** A PostgreSQL trigger's name is unique per relation (P2: `e22` on two tables, and twice on one table "already exists"). `pagila` uses `last_updated` on 15 tables. The PostgreSQL dialect writes `identity: { schema: target.schema, name }` and `scope: "target"`. SQLite writes no `scope`, and its key and its diagnostics do not change. A per-trigger field keeps SQLite's models, snapshots and locks valid. The rejected alternative was to key every trigger by `(target, name)` in core: that changes SQLite's `DuplicateTrigger`, and turns a SQLite target change into a removal and an addition.
- **Core validation** (`validateDatabase`):
  - `DuplicateTrigger` by `triggerKey`;
  - `UnknownTriggerTarget`: the target is neither a table nor a view of the model. Hypothesis: no SQLite model hits it, because `triggerModel` already resolves the target. The core slice runs the SQLite suites to confirm it;
  - `ExternalTriggerTarget`: the target is an external table. "Trigger audit on auth.users cannot be created: auth.users is external, and a trigger on it would alter an object outside the managed scope". This applies invariant 3: PostgreSQL accepts the trigger and records it as an automatic dependent of the unmanaged table (P7);
  - `UndeclaredNamespace` for the trigger and its target, as today.
- **Diff.** Triggers are paired by `triggerKey`. Before the comparison, a before trigger's target is mapped through the table renames of the migration (`collectRenames`, `diff.ts:550`), as sequence owners are. `TriggerChanged` is reported when `definition` differs. A target change with `scope: "target"` is a different key. Triggers never enter the decision file: they hold no data. There are no trigger renames, so a renamed trigger is a removal and an addition.
- **Snapshots and locks.** `decodeDatabaseSchema` accepts `scope` with the value `"target"` only. Existing models, snapshots and locks decode unchanged, and the lock keeps `formatVersion: 2`. A CLI older than this change rejects a lock that holds PostgreSQL triggers.

**PostgreSQL `definition` keys.** Values equal to PostgreSQL's defaults are omitted:

- `timing`: `before`, `after` or `instead of`;
- `events`: a non-empty subset of `insert`, `delete`, `update` and `truncate`, in that order. PostgreSQL stores a bit mask, so the written order is not kept (P1: `DELETE OR INSERT` reads back as `INSERT OR DELETE`);
- `columns`: the `UPDATE OF` column keys, in written order (P1: `UPDATE OF b, a` is stored as `2 1` and deparsed `b, a`). Only with `update`;
- `level`: `row`, omitted for `statement`, the default (P1 `r6`);
- `when`: the condition as a model expression. `OLD.c` and `NEW.c` become column references qualified by `old` or `new`, and calls are qualified as in ADR 0023 Decision 5;
- `oldTable` and `newTable`: the transition table names;
- `function`: `{ schema, name }` of the resolved function. Trigger functions have no declared arguments (P2: "trigger functions cannot have declared arguments"), so the signature is always empty;
- `arguments`: the stored argument texts, omitted when empty;
- `constraint`: present for a constraint trigger, as `{ deferrable?: true, initiallyDeferred?: true }`. `INITIALLY DEFERRED` alone implies `DEFERRABLE` (P6 `c5`).

**Dialect validation.** Each diagnostic is located at the offending name or clause:

- **Target:**
  - `UndeclaredTable` for an unknown relation, with "… is declared later" when the relation is declared after the trigger;
  - `ExternalTriggerTarget` for an external table;
  - `InvalidTrigger` for a materialized view (P2 `e14`: "cannot have triggers").
- **Columns.** `UndeclaredColumn` for an unknown `UPDATE OF` column or `OLD.`/`NEW.` column (P2 `e15`).
- **Function.** Resolution follows Decision 3. The results are:
  - `UndeclaredFunction`, including "… is declared later";
  - `InvalidTriggerFunction` for a resolved function that does not return `trigger`: "function f must return type trigger" (P2 `e12`);
  - `AmbiguousFunctionCall` with ADR 0023's rule.
- **`InvalidTrigger`**, with PostgreSQL's reason, for the creation rules of P2 and P6:
  - `TRUNCATE` with `FOR EACH ROW`;
  - `INSTEAD OF` on a table, or without `FOR EACH ROW`, or with a column list or `WHEN`;
  - row-level `BEFORE` or `AFTER` on a view, and `TRUNCATE` on a view;
  - transition tables on a trigger that is not `AFTER`, with a column list, with more than one event, or on a view. The view case is a hypothesis;
  - `OLD TABLE` without `UPDATE` or `DELETE`, and `NEW TABLE` without `INSERT` or `UPDATE`. The second is a hypothesis, by symmetry;
  - `WHEN` on a statement trigger that references columns, `OLD` in an `INSERT` trigger, `NEW` in a `DELETE` trigger (hypothesis, by symmetry), and a `NEW` system column in a `BEFORE` trigger;
  - a subquery, an aggregate or a parameter in `WHEN`.
- **Duplicates.** `DuplicateTrigger` for two declarations with the same key. As for functions (ADR 0023 Decision 3), an `OR REPLACE` declaration whose model equals the first one is accepted, and a different one is a replacement history (`atuin-server`) that belongs to migrations.
- **Constraint names.** A constraint trigger also creates a `pg_constraint` row of type `t` with the trigger's name, so its name must differ from every constraint name of the table (P6: `k` collides with the `CHECK` constraint `k`). The existing `DuplicateConstraintName` reports it.

**Triggers on views.** `INSTEAD OF … FOR EACH ROW` and statement-level `BEFORE`/`AFTER` triggers on views are accepted (P2 `e17`, `e20`; P9: an `INSTEAD OF INSERT` trigger makes a view insertable).

**Firing order.** PostgreSQL fires the triggers of one event and timing in name order, byte-wise (P8: `_100_A`, `_100_z`, `_500_b`). Names are the model's identity, so the order needs no other model value. `graphile-starter`'s `_100_`/`_500_` prefixes rely on it.

## Decision 3 — References

- **Executed function.** `EXECUTE FUNCTION f(…)` resolves with ADR 0023 Decision 5's rules for a call without input arguments, and "declared earlier" applies. The trigger's own arguments are passed in `TG_ARGV`, not as call arguments. The candidates are:
  - declared functions (managed scope);
  - external functions declared with `RETURNS trigger` (ADR 0024). `EXECUTE FUNCTION auth.f()` is valid, and creating the trigger does not alter `auth.f`;
  - a closed list of built-in trigger functions in `pg_catalog`: `suppress_redundant_updates_trigger`, `tsvector_update_trigger` and `tsvector_update_trigger_column`. P7 lists every `pg_catalog` function that returns `trigger`. `unique_key_recheck` and the `RI_FKey_*` functions serve internal triggers, and are rejected by name ("… is internal to PostgreSQL"). A native test asserts the list, as `builtin-functions.ts` is asserted. `tsvector_update_trigger` needs a `tsvector` column, which is outside ADR 0003's subset, so `pagila`'s trigger stays blocked by that type;
  - extension functions: none. No ADR 0026 catalog extension provides a trigger function (hypothesis; the model slice checks the catalog).
- **`WHEN` calls** resolve as schema expressions, in a new position `trigger condition`:
  - any volatility is accepted (P2 `e21`: `random()`);
  - a call to a trigger function is `TriggerFunctionCall`;
  - a set-returning function is `SetReturningFunctionCall` (hypothesis: PostgreSQL rejects it).
- **`functionDependents`** gains `{ kind: "trigger", identity: target, trigger: name }` for the executed function and for every function its `WHEN` calls. PostgreSQL records a `deptype 'n'` dependency on both (P3).
- **Columns.** `UPDATE OF` columns and `OLD.`/`NEW.` columns are references to columns of the target. PostgreSQL records a `deptype 'n'` dependency on each (P3: `refobjsubid` 1 for `UPDATE OF a`, 2 for `WHEN (pos(NEW.b))`). That dependency blocks retyping and dropping the column (P3, P10), which Decision 4 uses. Transition table names are local to the function body. They are neither declarations nor references.
- **Bodies stay opaque (invariant 5).** A trigger function's body is never read for references. The tables it writes, such as a log table, are not dependencies, as for every function (ADR 0023 Decision 4).

## Decision 4 — Migrations

**Statements.**

- `CREATE [CONSTRAINT] TRIGGER …` in the canonical form of Decision 1, with the relation and the function qualified.
- `DROP TRIGGER name ON schema.relation`, never `IF EXISTS` and never `CASCADE`.
- **`CREATE OR REPLACE TRIGGER` is never written.** `ReplaceTrigger` lowers to a drop in phase 2c and a create in phase 12a. Reasons:
  - the old definition can block phase 9. While a trigger names a column, retyping it fails (P10) and dropping it fails (P3). The new definition may also name a column that phase 9 adds;
  - `OR REPLACE` cannot replace a constraint trigger (P6);
  - the order stays uniform.

  `OR REPLACE` would keep the trigger's OID and comment (P5). Comments belong to PGA-09, which decides whether a recreated trigger keeps its comment. No warning is added: a trigger holds no data and no privileges.

**Phases.** ADR 0004 Decision 2, as amended by ADRs 0022, 0023 and 0026, gains two phases:

1. **Phase 2c (new): drop triggers**, after phase 2b (create extensions) and before phase 3 (drop affected views). The phase drops:
   1. removed triggers;
   2. changed triggers, unless equal modulo the renames of the migration. PostgreSQL carries a trigger through table and column renames: `UPDATE OF`, `WHEN` and `ON` follow them (P3), as indexes do;
   3. unchanged triggers that name, in `UPDATE OF` or `WHEN`, a column that phase 9 retypes or drops (P3, P10: "cannot alter type of a column used in a trigger definition"). Phase 6a's column drops count too;
   4. unchanged triggers whose executed function or `WHEN` function phase 7c drops (recreated) or phase 9b drops (removed). PostgreSQL refuses `DROP FUNCTION` while a trigger depends on it (P3);
   5. unchanged triggers on a view that phase 3 drops. `DROP VIEW` drops them silently (P3, P9), and an in-place `CREATE OR REPLACE VIEW` keeps them (P3);
   6. triggers on tables that phase 7 drops. `DROP TABLE` would drop them (P3), but they are dropped explicitly so that the script lists every trigger the migration removes.

   Unchanged triggers on surviving relations stay in place.

2. **Phase 12a (new): create triggers**, after phase 12 (indexes and views) and before phase 12b (drop extensions). The phase creates the added and changed triggers, and recreates those dropped by rules 3 to 5, from the `after` model. They are ordered by target in model order, then by name. By then:
   - phase 8c has created or replaced the functions;
   - phase 9 has changed the columns;
   - phase 10 has created the tables;
   - phase 12 has created the views.

   Phase 12b drops extensions only after the triggers that call their functions.

Down migrations use the same rules on the reversed models.

**Functions and table rewrites.**

- **A function replaced in place** (phase 8c, `CREATE OR REPLACE FUNCTION`) keeps its triggers. The next firing runs the new body, even in the same session (P4). The same holds for a function called in `WHEN` (P10). Triggers are not "rebuilt" dependents: they store nothing computed, so `FunctionDependentsRebuilt` does not name them. A trigger function has no input arguments and always returns `trigger`, so a change to it is always in place. The only exception is a different key: a renamed function or a moved schema is a removal and an addition (rule 4).
- **A table-rewriting column change keeps triggers that do not name the column.** P4: `ALTER COLUMN reference TYPE numeric(20, 0)` and `ALTER COLUMN id TYPE bigint` rewrite the table (the file node changes), and the `updated_at` trigger stays and fires afterward. A trigger that names the retyped column is dropped in 2c and recreated in 12a. P10 did this in one transaction.
- **No trigger fires during apply** (hypothesis). Lowering writes no DML on managed tables: no `UPDATE` appears in `migration/lower.ts`, and the drop guards write to a `pg_temp` table. DDL does not fire row or statement triggers. A later backfill feature would have to decide whether triggers fire during it.

**Transactions (invariant 4).** `CREATE TRIGGER`, `DROP TRIGGER` and `CREATE OR REPLACE TRIGGER` roll back (P5, P10). `DROP TRIGGER` of a constraint trigger also removes its `pg_constraint` row, and rolls back (P6). P10 dropped two triggers, retyped their columns, dropped and recreated a `WHEN` function and recreated the triggers, all in one committed transaction. No opt-in is needed.

**Diagnostics.**

- Lowering keeps `UnsupportedTrigger` only for JSON-restored models that use a form outside Decision 2: an unknown key, a value of the wrong shape or a missing `scope`.
- `fromDatabaseSchema` and `canonicalDatabaseSchema` stop refusing triggers.

**Script format.** The driver accepts the leading keywords `CREATE TRIGGER`, `CREATE CONSTRAINT TRIGGER` and `DROP TRIGGER`. It does not accept `CREATE OR REPLACE TRIGGER` or `ALTER TRIGGER`. `ALTER TABLE` is already allowed as a whole, so `ENABLE`/`DISABLE TRIGGER` is not filtered by keyword: a hand-written script that uses it produces drift (Decision 5). This is a contract change, recorded under the migration script format and the breaking changes of `libs/postgresql/DEVELOPMENT.md`.

## Decision 5 — Driver: introspection, comparison and drift

- **Rows read.** `pg_trigger` rows that are not internal, on relations in managed namespaces, excluding extension relations and the history table (today's filter, `inspect.ts:314-320`). For each row the driver reads:
  - the trigger: `tgname`, `tgtype` (timing, level and events, P1), the `tgattr` column names in order, `tgargs` split on its NUL separators (P1: `s1\000 42\000 …`), `tgoldtable`, `tgnewtable`, `tgqual IS NOT NULL`;
  - constraint triggers: `tgconstraint <> 0`, `tgdeferrable`, `tginitdeferred`;
  - the target: its relation kind;
  - the function: its schema and name;
  - the firing state and origin: `tgenabled`, `tgparentid` and `tgconstrrelid`.
- **Refused by name** (invariant 2):
  - `disabled trigger`, `replica trigger` and `always-enabled trigger`, for `tgenabled` `D`, `R` and `A` (P7);
  - `constraint trigger with FROM`, for `tgconstrrelid <> 0` (P6 `c6`);
  - `trigger on partition`, for `tgparentid <> 0` (amended: no longer refused; a clone is read with `inherited: true`, [ADR 0056](0056-postgresql-tables.md) Decision 5.11);
  - a trigger whose function is owned by an extension: "trigger public.t.x calls function public.moddatetime owned by extension moddatetime".

  Internal triggers, such as the `RI_ConstraintTrigger_*` rows of foreign keys (P7), stay excluded.

- **Constraint rows.** The `pg_constraint` rows of type `t` (P6) belong to their trigger. Constraint introspection skips them. The `constraints` fingerprint entry already lists them as `TRIGGER [DEFERRABLE …]`.
- **Canonical form.** `canonicalDatabaseSchema` includes triggers sorted by key. It reduces `when` to its presence, as column defaults and `CHECK` expressions are reduced ([ADR 0004](0004-postgresql-migrations-and-driver.md), "Live introspection", item 1). The deparsed condition adds parentheses and casts (P1: `WHEN (((old.a IS DISTINCT FROM new.a) AND (new.c <> 'x'::text)))`), so it never equals the declared expression. The fingerprint covers the condition instead. Every other key is compared exactly. `applyRenames` renames trigger targets, `UPDATE OF` columns and `OLD.`/`NEW.` column references, for the "equal modulo renames" rule of Decision 4.
- **Fingerprint.** A new `triggers` entry has one row per trigger: schema, table, name, `pg_get_triggerdef(oid)` and `tgenabled`. It holds no OIDs and is read under `search_path = pg_catalog`, so relations and functions are qualified (P1). It covers the `WHEN` text, the argument texts and the deferral options.
- **History rows.** `laterEntries` gains `triggers`, and a row without the entry decodes it as empty, as for `extensions`. Before PGA-07, introspection refused every trigger in the managed scope, so no database with history has one. Older rows therefore report no drift from this change. A driver older than this change still refuses the triggers at introspection. The change of fingerprint format is recorded under breaking changes in `libs/postgresql-driver/DEVELOPMENT.md`.
- **`isNonempty`** is unchanged. A trigger needs a table or a view, which already makes a database without history nonempty.
- **Drift** detects an added, removed or changed trigger, including a changed `WHEN` or arguments, and a trigger disabled outside UncutSQL (through `tgenabled`, and the refusal above). A trigger function body changed by hand is already drift in the `functions` entry (ADR 0023 Decision 7). This is how "apply detects a changed trigger body".
- **Invariant 7.** Extract (PGA-11) writes triggers through `fromDatabaseSchema` with the `WHEN` condition parsed from `pg_get_triggerdef`. The canonical comparison then matches by construction. Extract is not planned here.

## Decision 6 — Language service

- **Declarations.** `CREATE TRIGGER` declares the key `["pg_trigger", schema, relation, name]` with kind `trigger`, `nameKey` the folded name and `scope` the relation's key, so it is renamable within its relation. No completion context expects a trigger name, so triggers are never completion candidates. A trigger has no other references in schema files, because `DROP TRIGGER` and `ALTER TRIGGER` are rejected. Renaming it changes only its declaration, and the migration then drops and creates it (Decision 2).
- **Outline.** A top-level `trigger` symbol with the detail `on schema.relation`, after the relation symbols, as in the canonical order.
- **References (invariant 8):**
  - the `ON` relation is a table or view reference;
  - `UPDATE OF` columns and `OLD.c`/`NEW.c` are column references of the target. The `OLD`/`NEW` qualifier is not a reference;
  - the executed function and the `WHEN` calls are function references, with definition at the `CREATE FUNCTION` or `DECLARE EXTERNAL FUNCTION`.

  An unresolved name is a `SchemaNameUse` with the context `trigger`. Rename then refuses it, as for other unresolved names. Table and column renames update the trigger's text.

- Completion inside trigger statements (relations after `ON`, columns after `UPDATE OF` and `NEW.`) belongs to the editor autocomplete roadmap. It is not planned here.

## Decision 7 — Code generation

No change. Triggers are not in the semantic contract (invariant 6). A column that a trigger fills is still typed by its declaration: `updated_at timestamptz NOT NULL DEFAULT now()` can be omitted on insert because of its default, not because of the trigger. A `NOT NULL` column without a default that a `BEFORE INSERT` trigger fills stays required on insert, because the body is opaque (invariant 5). This is a documented limit, and the remedy is a default. Kysely and Effect SQL output do not change.

## Decision 8 — Demo

- **Schema.** `apps/demo/examples/codegen-postgresql/schema/tickets.uncut.sql` gains:
  - `updated_at timestamptz NOT NULL DEFAULT now()` on `tickets`;
  - `CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.updated_at := now(); RETURN NEW; END$$`;
  - `CREATE TRIGGER tickets_set_updated_at BEFORE UPDATE ON tickets FOR EACH ROW EXECUTE FUNCTION set_updated_at()`.

  The checked-in codegen outputs gain the column.

- **Native acceptance test** in `apps/demo/tests/postgresql.test.ts`, through the CLI:
  1. Generate and apply the demo schema, insert a ticket, and update it in a later transaction: `updated_at` advances.
  2. Generate the next migration from a copy that changes `reference bigint` to `numeric(20, 0)` (a table rewrite, P4) and the function body (for example `clock_timestamp()`). Its script contains no `DROP TRIGGER`, and has a `CREATE OR REPLACE FUNCTION`.
  3. Apply it in one transaction. The table's file node changes, and an update runs the new body.
  4. Replace the body by hand, then run `apply`. It reports drift in `functions`.
  5. Disable the trigger by hand, then run `apply`. It refuses the trigger by name.

## Decision 9 — Implementation slices

Each slice is one session with green validation.

| Slice    | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Tests                                                                                                                                                                                                                                                                                                                                                                                  | Documentation                                                                                                                                | Depends on         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| PGA-07-2 | Core (Decision 2): `DatabaseTrigger.scope`, `triggerKey`, strict decoding, `DuplicateTrigger` by key, `UnknownTriggerTarget`, `ExternalTriggerTarget`, diff pairing with table renames. PostgreSQL keeps refusing triggers. `libs/core/src/model.ts`, `decode.ts`, `diff.ts`, `index.ts`                                                                                                                                                                                                                                                                                           | Core unit tests: decoding with and without `scope`, the same name on two targets versus twice on one, a renamed target paired as unchanged, unknown and external targets. The SQLite, MySQL and DuckDB suites pass unchanged                                                                                                                                                           | `libs/core/DEVELOPMENT.md` (model and diagnostics)                                                                                           | —                  |
| PGA-07-3 | Syntax (Decision 1, without the model): `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER` member, AST, fixed-point formatting, `WHEN` through the expression grammar with `OLD`/`NEW` qualifiers. Parse-level rejections: repeated events and columns, `ROW` transitions, constraint-trigger restrictions, negative arguments. Named rejections: `DROP TRIGGER`, `ALTER TRIGGER`, `ALTER TABLE … ENABLE/DISABLE TRIGGER`, `FROM`, whole-row references. `toDatabaseSchema` refuses triggers by name until PGA-07-4                                                                        | Codec tests for every clause and spelling of Decision 1, including the corpus forms (`EXECUTE PROCEDURE`, `FOR EACH STATEMENT` with two transition tables, quoted tables, lowercase keywords, string arguments), formatting fixed point, and each rejection with its message and location. Out-of-scope fixtures                                                                       | `libs/postgresql/DEVELOPMENT.md` (syntax, rejections)                                                                                        | —                  |
| PGA-07-4 | Model and references (Decisions 2 and 3): `toDatabaseSchema` with `scope: "target"` and the definition keys; `fromDatabaseSchema` in canonical form and order; dialect diagnostics (`UndeclaredTable`, `UndeclaredColumn`, `UndeclaredFunction`, `InvalidTriggerFunction`, `InvalidTrigger`, `ExternalTriggerTarget`, `DuplicateTrigger` with the `OR REPLACE` exception, `DuplicateConstraintName`); function resolution with the built-in list, externals and the `trigger condition` position; `functionDependents` trigger entries; `applyRenames` for triggers. Corpus record | Model unit tests per diagnostic and per P2/P6 rule. A native test asserting the built-in trigger function list against `pg_proc`. A native test that each accepted form of the conformance fixtures, applied by PostgreSQL, gives the `pg_get_triggerdef` text of the canonical output. `functionDependents` tests                                                                     | `libs/postgresql/README.md` (triggers accepted, limits), `DEVELOPMENT.md`; [adoption record](../postgresql-adoption.md) with the corpus rate | PGA-07-2, PGA-07-3 |
| PGA-07-5 | Language service (Decision 6): trigger declarations, outline, references for the relation, `UPDATE OF` and `OLD.`/`NEW.` columns, the function and `WHEN` calls, the `trigger` unresolved-name context, rename of tables and columns through triggers                                                                                                                                                                                                                                                                                                                              | `libs/postgresql/tests/language-service*.test.ts`: definition, references, outline and rename cases, unresolved names                                                                                                                                                                                                                                                                  | `libs/postgresql/DEVELOPMENT.md` (language service)                                                                                          | PGA-07-4           |
| PGA-07-6 | Migrations (Decision 4): phases 2c and 12a with rules 1 to 6, equality modulo renames, constraint triggers, down migrations, `UnsupportedTrigger` for JSON forms, `canonicalDatabaseSchema` triggers. In the driver, the script keywords. `libs/postgresql/src/migration/plan.ts`, `lower.ts`, `encode.ts`, `canonical.ts`, `libs/postgresql-driver/src/script.ts`                                                                                                                                                                                                                 | Plan and lowering tests for each rule. Native migration pair cases: retyping a column named by `UPDATE OF` and by `WHEN`; recreating a trigger function and a `WHEN` function; rebuilding a view with an `INSTEAD OF` trigger; dropping a table with triggers; a changed constraint trigger; a rewrite that keeps an unrelated trigger (P4). Rollback on failure. Script keyword tests | `libs/postgresql/DEVELOPMENT.md` (phases, script format, breaking changes), `README.md` (trigger migrations)                                 | PGA-07-4           |
| PGA-07-7 | Driver (Decision 5): `pg_trigger` introspection, refusals by name, `pg_constraint` type `t` skipped, `triggers` fingerprint entry, `laterEntries`. `libs/postgresql-driver/src/inspect.ts`, `catalog.ts`, `history.ts`                                                                                                                                                                                                                                                                                                                                                             | Native round trips of every accepted form; drift on an added, changed, disabled and dropped trigger; refusals (disabled, replica, always, `FROM`); an old history row without the entry and no drift; a trigger calling an external function                                                                                                                                           | `libs/postgresql-driver/README.md` (triggers introspected, refusals), `DEVELOPMENT.md` (fingerprint, breaking changes)                       | PGA-07-6           |
| PGA-07-8 | Demo and closure (Decision 8): the demo schema, regenerated codegen outputs, the native acceptance test; corpus acceptance per [ADR 0019](0019-postgresql-adoption-priorities.md) Decision 4                                                                                                                                                                                                                                                                                                                                                                                       | `apps/demo/tests/postgresql.test.ts` acceptance test; `apps/demo/tests/codegen-postgresql.test.ts` outputs                                                                                                                                                                                                                                                                             | `apps/demo/README.md` (the trigger pattern); `docs/postgresql-adoption.md` milestone record; roadmap ticks                                   | PGA-07-5, PGA-07-7 |

PGA-07-2 and PGA-07-3 can run in parallel. So can PGA-07-5 and PGA-07-6 after PGA-07-4. Extract (PGA-11) writes triggers through `fromDatabaseSchema`, and comments on triggers belong to PGA-09. Neither is planned here.

## Native probes

PostgreSQL 18.7 (`aarch64-apple-darwin`) was probed through the native harness that the driver tests use (`libs/postgresql/tests/native/server.ts`, embedded `embedded-postgres` 18.7). Each probe ran in a fresh database created from `template0`, as superuser. The probe script is not part of the repository. Its catalog queries read `pg_trigger`, `pg_get_triggerdef`, `pg_depend`, `pg_constraint`, `pg_proc` and `pg_relation_filenode`.

| #   | Probe                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Forms and deparsing                      | Accepted, with `pg_get_triggerdef` under `search_path = pg_catalog`: `BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE … FOR EACH STATEMENT` reads back as `INSERT OR DELETE OR UPDATE OR TRUNCATE`; `AFTER DELETE OR INSERT … EXECUTE PROCEDURE tf()` as `INSERT OR DELETE … EXECUTE FUNCTION public.tf()`; `UPDATE OF b, a` keeps its order (`tgattr` `2 1`); `WHEN (OLD.a IS DISTINCT FROM NEW.a AND new.c <> 'x')` as `WHEN (((old.a IS DISTINCT FROM new.a) AND (new.c <> 'x'::text)))`; `REFERENCING NEW TABLE AS nt OLD TABLE AS ot` as `OLD TABLE AS ot NEW TABLE AS nt`; arguments `('s1', 42, 1.5, ident, 'it''s', '$1')` stored as text and deparsed all quoted; no level clause stores `FOR EACH STATEMENT`. The table is always `public.t`; the function is unqualified under `public`. `tgtype` 5, 13, 16, 17, 19, 62 for the forms above. Errors: `UPDATE OF a, a` "column "a" specified more than once", `INSERT OR INSERT` and `UPDATE OF a OR UPDATE OF b` "duplicate trigger events specified", transition tables with `INSERT OR UPDATE` "cannot be specified for triggers with more than one event".                       |
| P2  | Rejected combinations                    | Errors: `TRUNCATE … FOR EACH ROW`; `INSTEAD OF` on a table; `INSTEAD OF` without `FOR EACH ROW`; row-level `BEFORE` on a view; `TRUNCATE` on a view; `INSTEAD OF UPDATE OF a`; `INSTEAD OF … WHEN`; `REFERENCING` on `BEFORE`; transition tables with a column list or two events; `OLD TABLE` on `INSERT`; `NEW TABLE` twice; `NEW ROW`; `WHEN` with `OLD` on `INSERT`, with columns on a statement trigger, with a subquery, an aggregate, `$1`, or `NEW.ctid` on `BEFORE`; a function returning `integer` ("must return type trigger"); a trigger function with an argument ("trigger functions cannot have declared arguments"); a materialized view ("cannot have triggers"); an unknown column or function; a negative argument (syntax error); a second `e22` on one table ("already exists"). Accepted: statement-level `AFTER` on a view, `INSTEAD OF INSERT … FOR EACH ROW` on a view, `WHEN (random() > 0.5)`, `WHEN (NEW IS DISTINCT FROM OLD)` (deparsed `new.* IS DISTINCT FROM old.*`), `e22` on a second table, `tf(NULL)` and `tf(TRUE)` (stored `'null'`, `'true'`). A 74-character name is truncated to 63 with a notice. |
| P3  | Dependencies and renames                 | `pg_depend` rows of a trigger: `deptype 'a'` on its relation, `'n'` on its function, `'n'` on each `UPDATE OF` column and each `WHEN` column (`refobjsubid`), and `'n'` on a function its `WHEN` calls. `ALTER COLUMN b TYPE bigint` with `b` in `WHEN`: "cannot alter type of a column used in a trigger definition". `DROP COLUMN` of an `UPDATE OF` or `WHEN` column, `DROP FUNCTION` of the trigger function or of the `WHEN` function: "other objects depend on it". A column not named by a trigger is retyped. After `RENAME COLUMN a TO a2` and `RENAME TO t_renamed`, the definition reads `UPDATE OF a2 ON public.t_renamed`. `CREATE OR REPLACE VIEW` keeps the view's trigger. `DROP VIEW` and `DROP TABLE` drop their triggers without `CASCADE`.                                                                                                                                                                                                                                                                                                                                                                               |
| P4  | Table rewrite and function replacement   | Table with a `BEFORE UPDATE … FOR EACH ROW EXECUTE FUNCTION set_updated_at()` trigger. In one transaction, `ALTER COLUMN reference TYPE numeric(20, 0)` and `ALTER COLUMN subject TYPE varchar(200)` change `pg_relation_filenode` (16451 to 16471); the trigger stays and the next `UPDATE` sets `updated_at` from the body. `CREATE OR REPLACE FUNCTION` with a new body: the next `UPDATE` in the same session returns the new value. `ALTER COLUMN id TYPE bigint` (primary key) also keeps the trigger firing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| P5  | Transactions and `OR REPLACE`            | `CREATE TRIGGER` and `DROP TRIGGER` roll back. `CREATE OR REPLACE TRIGGER` with another timing, events, level and function keeps the OID and a `COMMENT ON TRIGGER`. `CREATE OR REPLACE TRIGGER x … ON u` creates a second trigger `x` on `u`. `DROP TRIGGER x` without `ON` is a syntax error. `DROP TRIGGER IF EXISTS` on a missing trigger gives a notice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| P6  | Constraint triggers                      | Accepted: `AFTER INSERT OR UPDATE … DEFERRABLE INITIALLY DEFERRED FOR EACH ROW`, with `WHEN`, `NOT DEFERRABLE INITIALLY IMMEDIATE`, `DEFERRABLE` alone, `INITIALLY DEFERRED` alone (stored deferrable and deferred), and `FROM r` (deparsed `FROM r`). Each adds a `pg_constraint` row of type `t` named like the trigger (`TRIGGER DEFERRABLE INITIALLY DEFERRED`). `pg_get_triggerdef` always writes the deferral (`NOT DEFERRABLE INITIALLY IMMEDIATE`). Errors: `BEFORE`, `FOR EACH STATEMENT`, `REFERENCING` and `DEFERRABLE` on a plain trigger (syntax errors); `CREATE OR REPLACE CONSTRAINT TRIGGER` "is not supported"; `CREATE OR REPLACE TRIGGER` on a constraint trigger "is a constraint trigger"; a name equal to the `CHECK` constraint `k` violates `pg_constraint`'s unique index. `DROP TRIGGER` removes the constraint row and rolls back. `ALTER TABLE … DROP CONSTRAINT` of it fails, hinting to drop the trigger.                                                                                                                                                                                                     |
| P7  | Catalog fields and built-in functions    | `tgenabled` is `O` by default, `D` after `DISABLE TRIGGER`, `R` after `ENABLE REPLICA`, `A` after `ENABLE ALWAYS`. A foreign key adds `RI_ConstraintTrigger_*` rows with `tgisinternal` true, deparsed as `CREATE CONSTRAINT TRIGGER … FROM t … EXECUTE FUNCTION "RI_FKey_noaction_del"()`. `pg_catalog` functions returning `trigger`: `unique_key_recheck`, `suppress_redundant_updates_trigger`, `tsvector_update_trigger`, `tsvector_update_trigger_column` and the twelve `RI_FKey_*` (plus `trigger_in`, an input function). `suppress_redundant_updates_trigger()` is accepted unqualified. A trigger on `auth.users` calling `public.tf()` is accepted, with `deptype 'a'` on `auth.users`.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| P8  | Firing order                             | Three `BEFORE INSERT … FOR EACH ROW` triggers created as `_500_b`, `_100_z`, `"_100_A"` fire in the order `_100_A`, `_100_z`, `_500_b`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| P9  | View triggers                            | An `INSTEAD OF INSERT … FOR EACH ROW` trigger makes a view insertable, and a statement-level `AFTER INSERT` trigger on the view fires. Retyping a column that the view reads fails ("used by a view or rule"). After `DROP VIEW` and `CREATE VIEW`, the view has no trigger.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| P10 | Retyping named columns, recreating calls | `ALTER COLUMN a TYPE bigint` with `UPDATE OF a`, and `ALTER COLUMN "Quoted" TYPE bigint` with `WHEN (NEW."Quoted" > 0)`: "cannot alter type of a column used in a trigger definition". In one committed transaction: drop both triggers, retype both columns, recreate both triggers. `CREATE OR REPLACE` of a `WHEN` function keeps the trigger. In one committed transaction: drop the trigger, drop and recreate the `WHEN` function, recreate the trigger. `CREATE OR REPLACE TRIGGER` rolled back leaves the old definition. Events written `TRUNCATE OR UPDATE OR DELETE OR INSERT` read back as `INSERT OR DELETE OR UPDATE OR TRUNCATE`. `pg_get_triggerdef(oid, true)` drops the schema and the outer parentheses. `"T"` and `t` coexist on one table.                                                                                                                                                                                                                                                                                                                                                                              |

## Consequences

- PostgreSQL schema files gain `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER`, with every clause the corpus uses. `DROP TRIGGER`, `ALTER TRIGGER`, `ALTER TABLE … ENABLE | DISABLE TRIGGER`, `FROM`, whole-row `OLD`/`NEW` and event triggers stay rejected by name.
- Core gains `DatabaseTrigger.scope` and `triggerKey`, and validates trigger targets. SQLite models are unchanged. Locks with PostgreSQL triggers cannot be read by older CLIs.
- Triggers on external tables are refused (invariant 3). Trigger functions may be declared, external or one of three built-ins.
- Triggers join `functionDependents`. Migrations drop triggers in phase 2c and create them in phase 12a, around function recreation, column retyping and drops, and view rebuilds, in one transaction. In-place function changes and table rewrites keep triggers. `CREATE OR REPLACE TRIGGER` is never generated, so a changed trigger loses a comment set outside UncutSQL until PGA-09 decides comments.
- The script format gains three leading keywords, and the fingerprint gains a `triggers` entry. Both are recorded breaking changes, but older history rows report no drift.
- New diagnostics:
  - core: `UnknownTriggerTarget` and `ExternalTriggerTarget`;
  - PostgreSQL dialect: `InvalidTrigger` and `InvalidTriggerFunction`, plus the existing `Undeclared…`, `DuplicateTrigger` and `DuplicateConstraintName` codes at trigger locations;
  - driver: refusals of disabled, replica, always-enabled, `FROM` and partition triggers, and of triggers that call extension-owned functions.
- Limits:
  - trigger bodies are opaque, so the tables they write and the columns they fill are not modeled;
  - triggers have no renames;
  - the `WHEN` condition is compared by the fingerprint, not by the canonical model.
