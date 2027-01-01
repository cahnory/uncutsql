# @uncutsql/core — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Dialect-independent database models, structural comparison and logical migration
procedures. The only runtime dependency is Effect. No SQL parser, codec, dialect,
filesystem or database driver is imported here.

`DatabaseSchema` contains tables, standalone indexes, columns, constraints and option properties.
Table identities distinguish catalog and schema. Each dialect adapter supplies
normalized table identities and column keys; core does not infer namespaces or
fold case. Types and constraint properties use serializable structured values.
Namespaced option keys retain dialect features without hardcoding their meaning.
Object property order is ignored, while array order remains significant.

`DatabaseIndex.options` (ADR 0020 Decision 2) has the contract of `DatabaseTable.options`
but is optional: an absent map and `{}` are the same value, writers omit it when empty, and
`IndexChanged` compares `options ?? {}`. Models, snapshots and CLI locks without it decode,
validate and diff as before; an older CLI rejects a lock that has it as an unknown field.
Each dialect writer refuses, naming the index and key, every option it cannot write.

`DatabaseView.options` (ADR 0020 Decision 6) has the same contract, compared by `ViewChanged`.
PostgreSQL writes `postgresql:materialized`; every other dialect refuses any view option by name.

```ts
import { resolveMigrationDecisions, planDatabaseMigration } from "@uncutsql/core";

const { diff } =
  yield * resolveMigrationDecisions(beforeDatabase, afterDatabase, decisions, dialect.typeChange);
const migration = planDatabaseMigration(diff);
// migration.procedures: CreateTable | DropTable | AlterTable | RenameTable
```

The logical procedures express requested changes. Each dialect chooses physical
operations, dependency order, rebuild strategy and SQL rendering. Cross-dialect
semantic equivalence is not inferred: adapters must agree on normalized values
before comparison. Views carry a query, and triggers carry a target identity and a
dialect-normalized definition. A changed definition produces a ReplaceTrigger procedure.

### Triggers

- `DatabaseTrigger.scope` says where the name is unique. Absent: in its namespace (SQLite).
  `"target"`: on its target (PostgreSQL). Decoding accepts no other value. Models, snapshots and
  locks without it decode unchanged (`formatVersion: 2`); a CLI older than this field rejects a lock
  that holds it.
- `triggerKey(trigger)` is `[tableKey(target), identity.name]` as JSON with `scope: "target"`, and
  `tableKey(identity)` otherwise.
- `validateDatabase`: `DuplicateTrigger` (same `triggerKey`), `UnknownTriggerTarget` (the target is
  neither a table nor a view of the model), `ExternalTriggerTarget` (the target is an external
  table) and `UndeclaredNamespace` (the trigger and its target).
- Diff: triggers are paired by `triggerKey` and follow the table renames of the migration, so
  `resolveMigrationDecisions` recomputes them with `diffTriggers`. `TriggerChanged` means the
  definition differs or, without `scope`, the target does. With `scope: "target"`, another target is
  a removal and an addition. Triggers have no renames and no decisions.

### Sequences

`DatabaseSchema.sequences` is optional; absent and `[]` are the same value, so existing models,
snapshots and locks decode unchanged (the CLI lock keeps `formatVersion: 2`). A `DatabaseSequence`
has a `TableIdentity` (sequences share the relation namespace), a dialect-normalized `definition`
compared with `schemaValueEqual` (core never reads its keys, as for `DatabaseTrigger.definition`)
and an optional typed `owner { table, column }`.

- `validateDatabase`: `DuplicateSequence`, `UndeclaredNamespace` (the sequence and its owner table)
  and `UndeclaredSequenceOwner` (owner table or column not in the model). Same-schema ownership is
  a dialect rule.
- Diff: `SequenceAdded`, `SequenceRemoved`, `SequenceChanged` (definition differs, or owner differs
  after renames) and `SequenceRenamed`. Core emits a rename without a decision when exactly one
  removed and one added sequence share a namespace and an owner after renames; the definition may
  change too. Unowned sequences and ambiguous groups stay a drop and a create.
- Table rename candidates: a removed table's `candidates` are the added tables of its catalog, a bare name in its own schema and `schema.name` in another (`candidateName` in `decisions.ts`; a candidate is resolved by comparing strings with the added tables' candidate names, never split at a dot, and a string two added tables produce is left out). `TableRenamed` may then have different schemas in `before` and `after`; dialects must lower that (ADR 0056 amendment). Owned sequences of a table that moves schema pair as `SequenceRenamed` (`diffSequences` groups a removed sequence by its owner's new namespace).
- `TableOptionsChanged` (`before` and `after` option maps, `diff.ts`) is lowered by the dialect, not by
  core: PostgreSQL lowers each property key to `ALTER TABLE` actions (`propertyChanges` in
  `migration/table-properties.ts`) and refuses a key a PostgreSQL table does not have with
  `UnsupportedTableOption` ("Table t has option k, which a PostgreSQL table does not have; remove the
  option or use a table property (…)", `optionDiagnostics` in `migration/lower.ts`), for created and
  changed tables alike. MySQL and DuckDB keep refusing every table option by name.
- A table that holds data and becomes one that holds none (`TypeChangeSupport.holdsNoData`, a PostgreSQL foreign table) is split by `splitDataLoss` into `TableRemoved` and `TableAdded` in every diff the decisions review (prepare, merge, resolve, and down's inverted diff): it asks the removed-table question, and a removed and an added table are rename candidates only when `holdsNoData` gives the same answer for both. `planDownMigration` guards the table drop of an up that made a local table from a data-less one.
- Table and column renames exist only after `resolveMigrationDecisions`. `diffDatabases` therefore
  compares owners without renames, and `resolveMigrationDecisions` recomputes the sequence changes
  with `diffSequences(before, after, sequenceRenames(changes))`.
- Procedures: `CreateSequence`, `DropSequence`, `AlterSequence` and `RenameSequence`, one per change.
  `planDownMigration` swaps them.
- Dialects without sequences refuse them by name in `fromDatabaseSchema` and in lowering
  (`UnsupportedSequence`). PostgreSQL does the same until its model and migrations write them.

### Functions

`DatabaseSchema.functions` is optional like `sequences` (absent ≡ `[]`, writers omit it when empty,
the CLI lock keeps `formatVersion: 2`). A `DatabaseFunction` has a `TableIdentity`, a
dialect-normalized `signature` (the argument types that identify the overload, in order) and a
dialect-normalized `definition` that core compares with `schemaValueEqual` and never reads. A
dialect may hold a `kind` key in it for the routine kinds that share the function name space
(PostgreSQL: `"procedure"`, later `"aggregate"`; absent for a function); core does not interpret it.
`functionKey` is `JSON.stringify([catalog, schema, name, signature])`; `functionLabel` prints
`schema.name(type, …)` for diagnostics.

- `validateDatabase`: `DuplicateFunction` (same key) and `UndeclaredNamespace`. Functions share no
  namespace with relations, so `RelationNameCollision` does not apply.
- Diff: `FunctionAdded`, `FunctionRemoved` and `FunctionChanged` (definition differs). No renames:
  a changed name or signature is a removal plus an addition. Functions never enter the decision
  file, and `resolveMigrationDecisions` carries the changes through unchanged.
- Procedures: `CreateFunction`, `DropFunction` and `ReplaceFunction`, one per change.
  `planDownMigration` swaps them. Whether `ReplaceFunction` is `CREATE OR REPLACE` or a drop and a
  create is the dialect's choice.
- SQLite (also D1 and libSQL), MySQL, MariaDB and DuckDB refuse functions by name and signature
  in `fromDatabaseSchema` and in lowering (`UnsupportedFunction`). PostgreSQL writes and migrates
  them since PGA-06-4 and PGA-06-6.

### Externals and managed scope

`DatabaseSchema.externals` ([ADR 0024](../../docs/adr/0024-postgresql-managed-scope-and-external-objects.md))
holds `tables` and `functions` outside the managed scope that the model references, as ordinary
`DatabaseTable` and `DatabaseFunction` values. Absent, `{}` and empty lists are the same value;
writers omit them, `decodeDatabaseSchema` rejects unknown fields and the CLI lock keeps
`formatVersion: 2`.

- `validateDatabase`: `DuplicateExternal` (same `tableKey` or `functionKey`),
  `ExternalInManagedNamespace` (the external's namespace is in `namespaces`) and
  `DuplicateColumn` for external tables. Externals are exempt from `UndeclaredNamespace`.
- `diffDatabases` ignores externals, so no procedure targets one.
- `externalObjects(...models)` lists each external once, with a label for diagnostics.
- `checkManagedScope(model, { names, rules })` compares catalog names, case-sensitively, with the
  model's namespaces: `UnmanagedSchema` (a namespace missing from the list) and
  `ManagedSchemaNotCreated` (a listed name, not in `rules.predefined`, that the model does not
  have). `rules.noun` names the scope in both. The caller validates the shape of the list.
- `Dialect.managedSchemaRules`: when absent, the caller refuses a list of managed schemas.
- SQLite (also D1 and libSQL), MySQL, MariaDB and DuckDB refuse non-empty externals in
  `fromDatabaseSchema` and in lowering of either model (`UnsupportedExternal`).
- Publications, wrappers and servers ([ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md)
  Decision 17.2): `externals.publications` (`DatabasePublication`) and `externals.foreignData`
  (`DatabaseForeignData` of kind `foreignDataWrapper` or `server`), declared by name with an empty
  `definition` and no options or comment; `decodeDatabaseSchema` refuses anything else, and a user
  mapping. `validateDatabase` reports `DuplicateExternal` for two of one kind and name, and
  `DuplicatePublication`, `DuplicateForeignDataWrapper` or `DuplicateServer` (`<Kind> <name> is both
  managed and external`) when the model also holds a managed one. `externalObjects` labels them
  `External publication p`, `External foreign data wrapper w` and `External server s`;
  `changedExternals` reports them with the kinds `publication`, `foreignDataWrapper` and `server`,
  keyed by name and listed after the other kinds, and the CLI's `describeExternalChange` names them
  `publication p`, `foreign data wrapper w` and `server s`.
- Members of external publications (Decision 17.3): `DatabaseSchema.publicationMembers` holds
  `DatabasePublicationMember { publication, table, definition }`, one per publication and managed
  table; `definition` is the dialect's column list and row filter, never read by core. A second
  entry with one `publicationMemberKey` is `DuplicatePublication` (`Duplicate member <schema.table>
  of publication <p>`). `diffDatabases` pairs by that key: `PublicationMemberAdded`,
  `PublicationMemberRemoved` (removals first) and `PublicationMemberChanged`, with the procedures
  `CreatePublicationMember`, `DropPublicationMember` and `AlterPublicationMember { before, after }`;
  `planDownMigration` swaps them and names the table as it was before the up migration's renames.
  Members follow table renames in `changes` and in the rename reviewer (`diffPublicationMembers`),
  as security labels do, so a renamed table keeps its member. SQLite, MySQL, MariaDB and DuckDB
  refuse members, in the models and in member procedures (`procedureMembers`), with
  `UnsupportedPublication`: `Member <schema.table> of publication <p> cannot be written: the
  <dialect> subset has no publications yet; remove it`. PostgreSQL writes them (`DECLARE EXTERNAL …`,
  `ALTER PUBLICATION … ADD TABLE`).

### Extensions

`DatabaseSchema.extensions` and `DatabaseExternals.extensions`
([ADR 0026](../../docs/adr/0026-postgresql-extensions.md) Decision 2) hold
`DatabaseExtension { name, schema?, version? }`. Absent and `[]` are the same value; writers omit
the field when it would be empty, `decodeDatabaseSchema` rejects unknown fields and the CLI lock
keeps `formatVersion: 2`.

- `validateDatabase`: `DuplicateExtension` (two managed extensions of one name, or a name both
  managed and external), `DuplicateExternal` (two external extensions of one name),
  `UndeclaredNamespace` (a managed extension's `schema` is not in the declared `namespaces`) and
  `ExternalInManagedNamespace`.
- `diffDatabases` compares by name: `ExtensionAdded`, `ExtensionRemoved`,
  `ExtensionSchemaChanged` and `ExtensionVersionChanged` (only when the new model pins a version
  that differs; unpinning is no change). External extensions are ignored.
- Procedures: `CreateExtension`, `DropExtension`, `UpdateExtension` and `MoveExtension`.
  `planDownMigration` swaps create with drop and reverses a move; it refuses `UpdateExtension`
  ("extension citext cannot be downgraded from 1.8 to 1.6").
- `extensionObjects(...models)` lists managed and external extensions once by name.
- SQLite (also D1 and libSQL), MySQL, MariaDB, DuckDB and, until PGA-05-4, PostgreSQL refuse both
  fields in `fromDatabaseSchema` and in lowering of either model (`UnsupportedExtension`).
- Breaking for exhaustive consumers: `DatabaseDiff["changes"]` and `MigrationProcedure` gain the
  variants above.
- Language service: `SchemaSymbolKind` has `extension` (ADR 0026 Decision 8), a language service
  contract change, not semantic contract data. Breaking for exhaustive consumers of the union.

### Event triggers

[ADR 0061](../../docs/adr/0061-postgresql-schema-objects.md) Decision 2.1.
`DatabaseSchema.eventTriggers` holds `DatabaseEventTrigger { name, definition }`, the definition
dialect-normalized. Absent and `[]` are the same value; names are unique per database. `comment` is
optional (see Comments).

- `validateDatabase`: `DuplicateEventTrigger` (a repeated name). `UndeclaredEventTrigger` is
  registered with the ADR 0036 codes and reported by dialect replay.
- `diffDatabases` pairs by name and compares definitions with `schemaValueEqual`:
  `EventTriggerAdded`, `EventTriggerRemoved` and `EventTriggerChanged`.
- Procedures: `CreateEventTrigger`, `DropEventTrigger` and `AlterEventTrigger`; `planDownMigration`
  swaps them. `eventTriggerObjects(...models)` lists event triggers once by name.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedEventTrigger`). PostgreSQL replays, writes and lowers it (PGO-08-3 and PGO-08-4,
  `libs/postgresql/DEVELOPMENT.md` "Event triggers").
- Breaking: `DatabaseDiff["changes"]` and `MigrationProcedure` gain the variants above, and the
  decoder accepts the `eventTriggers` key. Breaking for exhaustive consumers.

### Virtual tables

[ADR 0077](../../docs/adr/0077-sqlite-attached-and-virtual-tables.md) Decision 6.1.
`DatabaseSchema.virtualTables` holds `DatabaseVirtualTable { columns?, definition, identity, module,
name }`. Absent and `[]` are the same value. Core knows no module: `definition` is
dialect-normalized, and `columns` (`key`, `name`, `hidden?`) is derived from it by the dialect,
absent for a module it does not know, and never compared. A virtual table has no constraints,
indexes, triggers or comment, and is created and dropped whole. Core has no canonical order for
model lists; dialect canonical models refuse virtual tables.

- `validateDatabase`: `RelationNameCollision` (an identity shared with a table, view or virtual
  table), `UndeclaredNamespace`. A trigger on one is `UnknownTriggerTarget`.
- `diffDatabases` pairs by identity and compares `module` and `definition`: `VirtualTableAdded`,
  `VirtualTableRemoved` and `VirtualTableChanged`. `VirtualTableRenamed` comes only from an
  accepted rename.
- Hook: `TypeChangeSupport.virtualTables` (ADR 0077, Decisions recorded at SQV-07).
  `answers(before, after?)` lists what the question of a removed or recreated table offers;
  `recreated(before, after)` lists kept tables with an equal definition that are dropped and
  created again, added to the reviewed diff as `VirtualTableChanged`; `renames(table)` allows
  rename candidates (added tables with an equal `module` and `definition`). Without the hook:
  `drop`, `drop_if_empty`, `migrate`, no rename.
- Answers: the question is a `TableMigrationDecision` with `answers`; only listed actions and a
  listed rename are accepted. `copy` and `rebuild` set `rows` on the change and the procedure;
  `drop_if_empty` and `migrate` go to `dropGuards` and `migrations`. An empty list asks nothing,
  unless there is a rename to choose, then `answers` is `["drop"]`.
- Checks (`data-checks.ts`, `classifyFlows`): a virtual table with known columns is read as a table of
  its visible, untyped columns. Its drop is `UncarriedTable` unless answered, guarded or carried
  (`copy` and `rebuild` need the statement; unknown columns need a surviving write that reads it).
  Only the `copy` statements and the `rebuild` command are plumbing.
- Procedures: `CreateVirtualTable`, `DropVirtualTable`, `ReplaceVirtualTable { rows? }` and
  `RenameVirtualTable`. `virtualTableObjects(...models)` lists tables once by identity.
- Down: an added table is dropped, guarded when `drop_if_empty` is offered. A removed or
  recreated table with a non-empty list makes down unavailable unless answered `migrate`, or, for a
  recreation, `copy` or `rebuild` offered again the other way. A table that only down recreates
  gets `rebuild`, else `copy`, else makes down unavailable if its list is not empty. The
  pre-filled entry is the reversed `rows`, else `drop_if_empty`, else `drop`.
- SQLite (and so D1 and libSQL) writes the list. PostgreSQL, MySQL, MariaDB and DuckDB refuse it by
  name with an `EncodeError` in `fromDatabaseSchema`, lowering and canonical models.
- Breaking: `DatabaseDiff["changes"]` and `MigrationProcedure` gain the variants above, and the
  decoder accepts the `virtualTables` key. Breaking for exhaustive consumers.

### Languages

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.languages` holds `DatabaseLanguage { name, definition, comment? }`; `definition`
holds the handler, inline and validator functions and trust, dialect-normalized and never read by
core. Absent and `[]` are the same value; `languageKey` is the name.

- `validateDatabase`: `DuplicateLanguage` (`language "x" already exists`).
- `diffDatabases` pairs by name and compares definitions: `LanguageAdded`, `LanguageRemoved` and
  `LanguageChanged`. Comments: `CommentTarget` `{ kind: "language", name }`, labelled `language x`.
- Procedures: `CreateLanguage`, `DropLanguage` and `AlterLanguage`; `planDownMigration` swaps them.
  `languageObjects(...models)` lists languages once by name.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedLanguage`).

### Transforms

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.transforms` holds `DatabaseTransform { language, type, definition, comment? }`:
`type` is the dialect-normalized type and `language` the language name. Absent and `[]` are the same
value; `transformKey` is `[type, language]`, as `functionKey` stringifies its signature.

- `validateDatabase`: `DuplicateTransform` (`transform for type <type> language "x" already exists`).
- `diffDatabases` pairs by key and compares definitions: `TransformAdded`, `TransformRemoved` and
  `TransformChanged`. Comments: `CommentTarget` `{ kind: "transform", language, type }`, labelled
  `transform for <JSON of type> language x`.
- Procedures: `CreateTransform`, `DropTransform` and `AlterTransform`; `planDownMigration` swaps
  them. `transformObjects(...models)` lists transforms once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedTransform`).

### Access methods

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.accessMethods` holds `DatabaseAccessMethod { name, kind, definition, comment? }`,
`kind` `"index"` or `"table"`. Absent and `[]` are the same value; names are unique per database.

- `validateDatabase`: `DuplicateAccessMethod` (`access method "x" already exists`).
- `diffDatabases` pairs by name and compares definitions: `AccessMethodAdded`, `AccessMethodRemoved`
  and `AccessMethodChanged`. A different `kind` under the same name is a removal and an addition, and
  its comment is not compared. Comments: `CommentTarget` `{ kind: "accessMethod", name }`, labelled
  `access method x`.
- Procedures: `CreateAccessMethod`, `DropAccessMethod` and `AlterAccessMethod`; `planDownMigration`
  swaps them. `accessMethodObjects(...models)` lists them once by name.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedAccessMethod`).

### Conversions

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.conversions` holds `DatabaseConversion { identity, name, definition, comment? }`;
`identity` is the schema and the name. Absent and `[]` are the same value; `conversionKey` is the
identity.

- `validateDatabase`: `DuplicateConversion` (`conversion "s.n" already exists`).
- `diffDatabases` pairs by identity and compares definitions: `ConversionAdded`, `ConversionRemoved`
  and `ConversionChanged`. Comments: `CommentTarget` `{ kind: "conversion", identity }`, labelled
  `conversion s.n`.
- Procedures: `CreateConversion`, `DropConversion` and `AlterConversion`; `planDownMigration` swaps
  them. `conversionObjects(...models)` lists conversions once by identity.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedConversion`).

### Operators

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.operators` holds `DatabaseOperator { identity, left?, right, definition, comment? }`;
`identity` is the schema and the name, and `left` is absent for a prefix operator. Absent and `[]`
are the same value; `operatorKey` is the identity with the left and right types (`null` for no left
type). `operatorLabel` is `s.name(left, right)`, with `NONE` for no left type.

- `validateDatabase`: `DuplicateOperator` (`operator <label> already exists`).
- `diffDatabases` pairs by key and compares definitions: `OperatorAdded`, `OperatorRemoved` and
  `OperatorChanged`. Comments: `CommentTarget` `{ kind: "operator", identity, left?, right }`,
  labelled `operator <label>`.
- Procedures: `CreateOperator`, `DropOperator` and `AlterOperator`; `planDownMigration` swaps them.
  `operatorObjects(...models)` lists operators once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedOperator`).

### Casts

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.casts` holds `DatabaseCast { source, target, definition, comment? }`, one per
source and target type. Absent and `[]` are the same value; `castKey` is the two types.

- `validateDatabase`: `DuplicateCast` (`cast from type <source> to type <target> already exists`).
- `diffDatabases` pairs by key and compares definitions: `CastAdded`, `CastRemoved` and
  `CastChanged`. Comments: `CommentTarget` `{ kind: "cast", source, target }`, labelled
  `cast (source AS target)`.
- Procedures: `CreateCast`, `DropCast` and `AlterCast`; `planDownMigration` swaps them.
  `castObjects(...models)` lists casts once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedCast`).

### Operator families and classes

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.operatorFamilies` holds `DatabaseOperatorFamily { identity, method, definition,
classes?, comment? }`; `identity` is the schema and the name, and `method` the access method. Each
family lists its `DatabaseOperatorClass { identity, definition, comment? }` in `classes`. Absent and
`[]` are the same value. `operatorFamilyKey` is the identity and the method; `operatorClassKey` is
the method and the class identity. `operatorFamilyLabel` and `operatorClassLabel` are
`s.name USING method`.

- `validateDatabase`: `DuplicateOperatorFamily` (`operator family "<name>" for access method
  "<method>" already exists in schema "<schema>"`), and `DuplicateOperatorClass` with the same
  wording for `operator class`. A class key is unique across all families of its method.
- `diffDatabases` pairs families by key and compares definitions: `OperatorFamilyAdded`,
  `OperatorFamilyRemoved` (carrying the family with its classes, and no class changes) and
  `OperatorFamilyChanged`. Inside each family both models hold, classes pair by class key:
  `OperatorClassAdded`, `OperatorClassRemoved` (each with `family: { identity, method }`) and
  `OperatorClassChanged`. A class that moves to another family is a removal and an addition.
  Removals are listed first. Comments: `CommentTarget` `{ kind: "operatorFamily" | "operatorClass",
  identity, method }`, labelled `operator family <label>` and `operator class <label>`.
- Procedures: `CreateOperatorFamily`, `DropOperatorFamily`, `AlterOperatorFamily`, and the same for
  classes with `family: { identity, method }` (`CreateOperatorClass`, `DropOperatorClass`,
  `AlterOperatorClass`). `planDownMigration` swaps them. `operatorFamilyObjects(...models)` lists
  each family once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedOperatorFamily`).

### Text search

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.textSearch` holds `DatabaseTextSearchObject { kind, identity, definition, comment? }`,
where `kind` is `parser`, `template`, `dictionary` or `configuration`. Absent and `[]` are the same
value. `textSearchKey` is the kind and the identity; `textSearchLabel` is `text search <kind> s.name`.

- `validateDatabase`: `DuplicateTextSearchParser`, `DuplicateTextSearchTemplate`,
  `DuplicateTextSearchDictionary` and `DuplicateTextSearchConfiguration`, worded `text search <kind>
  "<name>" already exists in schema "<schema>"`.
- `diffDatabases` pairs by key and compares definitions: `TextSearchObjectAdded`,
  `TextSearchObjectRemoved` and `TextSearchObjectChanged`. Comments: `CommentTarget` `{ kind:
  "textSearchParser" | "textSearchTemplate" | "textSearchDictionary" | "textSearchConfiguration",
  identity }` (`textSearchTargetKind` maps a kind to its target), labelled `text search <kind> <label>`.
- Procedures: `CreateTextSearchObject`, `DropTextSearchObject` and `AlterTextSearchObject`;
  `planDownMigration` swaps them. `textSearchObjects(...models)` lists each object once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedTextSearch`).

### Foreign data

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.foreignData` holds `DatabaseForeignData`: `{ kind: "foreignDataWrapper" | "server",
name, definition, options?, comment? }` or `{ kind: "userMapping", role, server, definition,
options? }`. `definition` holds the dialect's handler, validator, wrapper, type, version and owner
under keys core never reads. `options` is an ordered list of `{ name, value }`, absent when empty.
Absent and `[]` are the same value. `foreignDataKey` is the kind and the name, or the kind, role and
server of a user mapping; `foreignDataLabel` is `foreign-data wrapper <name>`, `server <name>` or
`user mapping for <role> server <server>`.

- `validateDatabase`: `DuplicateForeignDataWrapper`, `DuplicateServer` and `DuplicateUserMapping`,
  worded as PostgreSQL does (`foreign-data wrapper "x" already exists`, `server "x" already exists`,
  `user mapping for "r" already exists for server "s"`).
- `diffDatabases` pairs by key: `ForeignDataAdded`, `ForeignDataRemoved` and `ForeignDataChanged`
  (the definition or the options differ). Options are compared by name and value; their written
  order is not compared, but two equal names with other values are a change.
- Comments: `CommentTarget` `{ kind: "foreignDataWrapper" | "server", name }`. A user mapping has no
  comment and no comment target.
- Procedures: `CreateForeignData`, `DropForeignData` and `AlterForeignData`; `planDownMigration`
  swaps them. `foreignDataObjects(...models)` lists each object once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedForeignData`, `<label> cannot be written: the <dialect> subset has no foreign data
  yet; remove it`).

### Publications and subscriptions

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decision 2.1.
`DatabaseSchema.publications` holds `DatabasePublication { name, definition, comment? }` and
`DatabaseSchema.subscriptions` holds `DatabaseSubscription { name, definition, comment? }`. Both are
keyed by name per database; absent and `[]` are the same value.

- `validateDatabase`: `DuplicatePublication` (`publication "<name>" already exists`) and
  `DuplicateSubscription` (`subscription "<name>" already exists`).
- `diffDatabases` pairs by name and compares definitions: `PublicationAdded`, `PublicationRemoved`,
  `PublicationChanged` and the three `Subscription…` entries. Comments: `CommentTarget`
  `{ kind: "publication" | "subscription", name }`, labelled `publication <name>` and
  `subscription <name>`.
- Procedures: `CreatePublication`, `DropPublication` and `AlterPublication`, and the same for
  subscriptions; `planDownMigration` swaps them. `publicationObjects(...models)` and
  `subscriptionObjects(...models)` list them once by name.
- SQLite, MySQL, MariaDB and DuckDB refuse the lists in `fromDatabaseSchema` and in lowering
  (`UnsupportedPublication`, `UnsupportedSubscription`).

### Security labels

[ADR 0073](../../docs/adr/0073-postgresql-catalog-objects.md) Decisions 2.1 and 13.6.
`DatabaseSchema.securityLabels` holds `DatabaseSecurityLabel { target, provider?, label }`, one per
target and provider. `target` is a `CommentTarget`, named as `COMMENT ON` names it; `provider` is
absent for a label written without `FOR`. Absent and `[]` are the same value. A label that is
removed (`IS NULL`) has no entry. Labels are not checked.

- `securityLabelKey` (the comment label of the target, and the provider) pairs labels. No code fits a
  repeated key, so `validateDatabase` does not report one; `diffDatabases` pairs by the key and
  `new Map` keeps the later entry.
- `diffDatabases` compares labels by key: removals, then additions, then `SecurityLabelChanged` for a
  different label text. A change of provider is a removal and an addition. Labels are paired across the renames of
  `changes`, as comments are (table, column, sequence, enum, type, domain); `decisions.ts` recomputes
  them after the reviewer's renames, and a removed label carries the after name.
- Procedure: `SetSecurityLabel { target, provider?, after?, before? }`, one per change; an absent
  `after` is `IS NULL`. `planDownMigration` swaps `before` and `after` as for `SetComment`.
  `securityLabelObjects(models, targets?)` lists labels once by key; its `description` is what
  `SECURITY LABEL ON` names (`table s.n`).
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedSecurityLabel`, `Security label on <description> cannot be written: the <dialect>
  subset has no security labels yet; remove it`). PostgreSQL generates them (`libs/postgresql/DEVELOPMENT.md#security-labels`).
- `decodeDatabaseSchema` checks `securityLabels` and the `CommentTarget` kind of each label: keys per
  kind are exact, and an unknown kind fails at `…securityLabels[i].target.kind`.

### Privileges

[ADR 0074](../../docs/adr/0074-postgresql-roles-and-privileges.md) Decision 5.
`DatabaseSchema.privileges` holds `DatabasePrivileges { target, items }`, one per object whose access
list is not the default, with `DatabasePrivilegeItem { grantee, privilege, grantable, grantor }`.
`target` is a `CommentTarget` of kind `table`, `view`, `column`, `viewColumn`, `sequence`, `enum`,
`type`, `domain`, `function`, `language`, `foreignDataWrapper`, `server` or `namespace`. `items: []`
is a value (everything was revoked); an absent entry is the default. Core interprets no role and no
privilege.

- `privilegesKey(target)` pairs lists. `validateDatabase` reports no repeated key.
- `diffDatabases` compares lists by key and their items as sets: `PrivilegesRemoved`, then
  `PrivilegesAdded`, then `PrivilegesChanged`. Lists are paired across renames as security labels are
  (one helper; a `type` target also follows the rename of the table whose row type it names), and
  `decisions.ts` recomputes them after the reviewer's renames.
- Procedure: `SetPrivileges { target, before?, after? }`, one per change; an absent side is the
  default. `planDownMigration` swaps the sides and names the object as before the renames, types,
  domains and row types included (which also applies to `SetComment` and `SetSecurityLabel`).
  `privilegeObjects(models, targets?)` lists objects once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse a non-empty list in `fromDatabaseSchema` and in lowering,
  and a `SetPrivileges` procedure, with `EncodeError` (`Database model declares privileges
  unsupported by <dialect>`). PostgreSQL generates them
  (`libs/postgresql/DEVELOPMENT.md#generate-pgp-05-7`) and its canonical models keep the list.
- `decodeDatabaseSchema` checks the keys of each list and item exactly; a target of another kind
  fails at `…privileges[i].target.kind`.
- Breaking: the new `PrivilegesChange` variants in `DatabaseDiff`, the `SetPrivileges` variant of
  `MigrationProcedure` and the decoded `privileges` key.

### Default privileges

[ADR 0074](../../docs/adr/0074-postgresql-roles-and-privileges.md) Decision 6.
`DatabaseSchema.defaultPrivileges` holds `DatabaseDefaultPrivileges { role, schema?, objects, items }`,
one per role, schema (absent: every schema) and object kind (`tables`, `sequences`, `functions`,
`types`, `schemas`, `largeObjects`). `items: []` is a value; absent and `[]` lists are the same.
Core interprets no role and no privilege.

- `defaultPrivilegesKey(entry)` pairs entries. `validateDatabase` reports no repeated key.
- `diffDatabases` compares entries by key and their items as sets: `DefaultPrivilegesRemoved`, then
  `DefaultPrivilegesAdded`, then `DefaultPrivilegesChanged`. Nothing is paired across renames.
- Procedure: `SetDefaultPrivileges { role, schema?, objects, before?, after? }`, one per change; an
  absent side is the default. `planDownMigration` swaps the sides.
- SQLite, MySQL, MariaDB and DuckDB refuse a non-empty list in `fromDatabaseSchema` and in lowering,
  and a `SetDefaultPrivileges` procedure, with `EncodeError` (`Database model declares default
  privileges unsupported by <dialect>`). PostgreSQL generates them
  (`libs/postgresql/DEVELOPMENT.md#generate-pgp-06-5`).
  `declaresDefaultPrivileges(models, procedures?)` is the lowering check.
- `decodeDatabaseSchema` checks the keys of each entry and item exactly, and `objects`.
- Breaking: the `DefaultPrivilegesChange` variants in `DatabaseDiff`, the `SetDefaultPrivileges`
  variant of `MigrationProcedure` and the decoded `defaultPrivileges` key.

### Rules

[ADR 0061](../../docs/adr/0061-postgresql-schema-objects.md) Decision 2.1.
`DatabaseSchema.rules` holds `DatabaseRule { name, identity, target, definition }`: `target` is the
table or view, `identity` the schema of the target and the name of the rule, `definition` dialect
data that core never interprets. Absent and `[]` are the same value; `ruleKey` (target and name) is
unique. `comment` is optional (see Comments).

- `validateDatabase`: `DuplicateRule` (a repeated `ruleKey`). `UndeclaredRule` is registered with
  the ADR 0036 codes and reported by dialect replay.
- `diffDatabases` pairs by `ruleKey`, following table and view renames the way triggers do
  (`diffRules`), and compares definitions with `schemaValueEqual`: `RuleAdded`, `RuleRemoved` and
  `RuleChanged`.
- Procedures: `CreateRule`, `DropRule` and `ReplaceRule`; `planDownMigration` swaps them.
  `ruleObjects(...models)` lists rules once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedRule`). PostgreSQL lowers it (`migration/rules.ts`).
- Breaking: `DatabaseDiff["changes"]` and `MigrationProcedure` gain the variants above, and the
  decoder accepts the `rules` key. Breaking for exhaustive consumers.

### Policies

[ADR 0061](../../docs/adr/0061-postgresql-schema-objects.md) Decision 2.1.
`DatabaseSchema.policies` holds `DatabasePolicy { name, identity, target, definition }`: `target` is
the table, `identity` the schema of the target and the name of the policy, `definition` dialect data
that core never interprets. Absent and `[]` are the same value; `policyKey` (target and name) is
unique. `comment` is optional (see Comments).

- `validateDatabase`: `DuplicatePolicy` (a repeated `policyKey`). `UndeclaredPolicy` is registered
  with the ADR 0036 codes and reported by dialect replay.
- `diffDatabases` pairs by `policyKey`, following table renames the way rules do (`diffPolicies`),
  and compares definitions with `schemaValueEqual`: `PolicyAdded`, `PolicyRemoved` and
  `PolicyChanged`.
- Procedures: `CreatePolicy`, `DropPolicy` and `AlterPolicy`; `planDownMigration` swaps them.
  `policyObjects(...models)` lists policies once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedPolicy`); PostgreSQL writes it (PGO-10-4).
- Breaking: `DatabaseDiff["changes"]` and `MigrationProcedure` gain the variants above, and the
  decoder accepts the `policies` key. Breaking for exhaustive consumers.

### Statistics

[ADR 0061](../../docs/adr/0061-postgresql-schema-objects.md) Decisions 2.1 and 14.
`DatabaseSchema.statistics` holds `DatabaseStatistics { comment?, definition, identity, name, target }`:
`target` is the table, `identity` the schema and name of the statistics, `definition` dialect data
that core never interprets. Absent and `[]` are the same value. `statisticsKey` is the identity:
statistics names are unique per schema, whatever their table.

- `validateDatabase`: `DuplicateStatistics` (a repeated identity).
- `diffDatabases` pairs by `statisticsKey` (`diffStatistics`), following table renames, and compares
  definitions with `schemaValueEqual`: `StatisticsAdded`, `StatisticsRemoved`, `StatisticsChanged`.
  Statistics cannot change table: a different table (after renames) is a removal and an addition.
- Procedures: `CreateStatistics`, `DropStatistics` and `AlterStatistics`; `planDownMigration` swaps
  them. `statisticsObjects(...models)` lists them once by key.
- SQLite, MySQL, MariaDB and DuckDB refuse the list in `fromDatabaseSchema` and in lowering
  (`UnsupportedStatistics`). PostgreSQL writes it (PGO-12-4), and since PGO-12 it writes the comment on
  a rule, policy, event trigger or statistics object.
- Breaking: `DatabaseDiff["changes"]` and `MigrationProcedure` gain the variants above, and the
  decoder accepts the `statistics` key. Breaking for exhaustive consumers.

### Types, domains and collations

`DatabaseSchema.types`, `.domains` and `.collations`
([ADR 0057](../../docs/adr/0057-postgresql-types-and-expressions.md) Decision 5.1) hold
`DatabaseType { comment?, definition, identity, kind: "base" | "composite" | "range" | "shell", name }`,
`DatabaseDomain` and `DatabaseCollation` (the same without `kind`). `definition` is dialect-normalized,
compared with `schemaValueEqual` and never interpreted by core, as `DatabaseSequence.definition`.
The key is `tableKey(identity)`. Absent and `[]` are the same value; writers omit empty lists.

- Decoding refuses unknown fields, a `kind` outside the four, and a non-record `definition`.
- Diff: `diffTypeObjects`, `diffDomains` and `diffCollations` (`TypeObjectChange`, `DomainChange`,
  `CollationChange`) pair by key: `*Added`, `*Removed`, `*Changed` (definition, `kind` or comment
  differ) and, only from the matching map of `ObjectRenames` (before key to after identity),
  `*Renamed`, which also covers changes. Procedures: `Create`, `Drop`, `Alter` and `Rename` of
  `Type`, `Domain` and `Collation`. Comments are carried by the change, not by `CommentTarget`.
- Not checked by core: duplicate names and the shared name space; PostgreSQL's replay checks them (`DuplicateType`, `DuplicateCollation`, `UndeclaredCollation`).
- SQLite refuses a model that holds any of them (`EncodeError`) and their procedures
  (`UnsupportedTypeObject`); no other dialect in the repository refuses namespaces.

### Enums

`DatabaseSchema.enums` and `DatabaseExternals.enums`
([ADR 0028](../../docs/adr/0028-postgresql-enums.md) Decision 2) hold
`DatabaseEnum { identity, name, values }`; `values` are the labels in sort order, unique, compared
exactly, possibly empty. The key is `tableKey(identity)`. Absent and `[]` are the same value;
writers omit the field when it would be empty. Core never reads column types.

- Decoding: `values` is an array of distinct strings and unknown fields are refused. Models,
  snapshots and locks without enums decode unchanged (`formatVersion: 2`).
- `validateDatabase`: `DuplicateEnum` (two managed enums of one key, or a key both managed and
  external), `DuplicateExternal` (two external enums), `DuplicateEnumValue`, `UndeclaredNamespace`
  (managed) and `ExternalInManagedNamespace`.
- Diff: `diffEnums(before, after, renames?)` pairs by key: `EnumAdded`, `EnumRemoved`,
  `EnumChanged` (labels differ, in order) and, only from `renames.enums`, `EnumRenamed`, which also
  covers label changes. Both carry the value renames of `renames.values` (keyed by the enum's key
  before) as `{ before, after }` pairs. Removals and order are not judged. External enums are
  ignored. `diffDatabases` calls it without renames; `resolveMigrationDecisions` supplies them.
- Procedures: `CreateEnum`, `DropEnum`, `RenameEnum` and `AlterEnum`. `planDownMigration` swaps
  create with drop, and `before` with `after` in renames, alterations and each value pair.
- `enumObjects(...models)` lists managed and external enums once by key, with a label.
- SQLite (also D1 and libSQL), MySQL, MariaDB, DuckDB and, until PGA-04-4 (`fromDatabaseSchema`)
  and PGA-04-6 (the rest), PostgreSQL refuse both fields in `fromDatabaseSchema`,
  `canonicalDatabaseSchema` (SQLite has none) and lowering of either model (`UnsupportedEnum`).
- Language service: `SchemaSymbolKind` and `SchemaNameContext` have `type`.
- Breaking: a CLI older than this change rejects a lock that holds enums. For exhaustive consumers,
  `DatabaseDiff["changes"]`, `MigrationProcedure`, `SchemaSymbolKind` and `SchemaNameContext` gain
  the variants above.

### Comments

`DatabaseTable`, `DatabaseColumn`, `DatabaseView`, `DatabaseIndex`, `Constraint`,
`DatabaseSequence`, `DatabaseFunction`, `DatabaseEnum`, `DatabaseNamespace`, `DatabaseTrigger` and
`DatabaseExtension`, `DatabaseEventTrigger`, `DatabaseRule`, `DatabasePolicy` and
`DatabaseStatistics` have an optional `comment`
([ADR 0029](../../docs/adr/0029-postgresql-comments.md) Decision 2): non-empty text, compared
exactly. `DatabaseView.columnComments` holds view column comments by output column name; core does
not check the names against the view. Writers omit both fields when empty.

- Decoding refuses an empty comment. Models, snapshots and locks without comments decode unchanged
  (`formatVersion: 2`).
- `validateDatabase`: `ExternalComment` for a comment on an external object.
- Diff: every other comparison ignores comments (`constraintsEqual` compares constraints that way).
  `diffComments(before, after, changes?)` pairs the managed objects of both models, following the
  table, column, sequence and enum renames in `changes`, and emits
  `CommentChanged { target, before?, after? }`. `CommentTarget` names the object in the after model.
  `diffDatabases` calls it without renames and `resolveMigrationDecisions` after the decisions.
  Added and removed objects have no comment change; functions have no renames.
- A constraint is paired, and targeted, by its kind and properties without the comment. A
  constraint whose properties change (a renamed column in a table constraint) is not paired, so a
  dialect that keeps it must compare its comments itself. Equal column constraints of two columns
  have equal targets.
- Comment kinds of ADR 0061 Decision 14 (planner decision): `CommentTarget` has `eventTrigger`
  (`name`), `rule` and `policy` (`name`, `target` table) and `statistics` (`identity`); `commentObject`
  labels them `event trigger e`, `rule r on s.t`, `policy p on s.t` and `statistics s.n`. Their own
  `*Changed` changes ignore `comment`, so a comment-only difference gives exactly one
  `CommentChanged`, as for triggers and sequences; `diffComments` pairs them as their own diff does,
  across table renames. Types, domains and collations keep their comment inside `diffObjects` (their
  `*Changed` changes) and get no comment target from `commentTargets`. `CommentTarget` has `domain`
  and `type` (`identity`), labelled `domain s.n` and `type s.n`, for security labels only (ADR 0073
  Decision 13.6). Procedures and aggregates use the `function` target.
- Procedure: `SetComment`, one per change. `planDownMigration` swaps `before` and `after` and names
  the target as before the table, column, sequence and enum renames.
- Language service: `SchemaNameContext` has `comment`. Breaking for exhaustive consumers.
- `commentObjects(databases, targets?)` lists commented objects, externals included, and `targets`,
  once each by label. SQLite (also D1 and libSQL), MySQL, MariaDB and DuckDB refuse them
  (`UnsupportedComment`).
- Breaking: a CLI older than this change rejects a lock that holds comments. For exhaustive
  consumers, `DatabaseDiff["changes"]` and `MigrationProcedure` gain the variants above.

```sh
pnpm --filter @uncutsql/core check
pnpm --filter @uncutsql/core build
```

`Dialect<Ast, PhysicalPlan, E, R>` is the capability contract for interchangeable
adapters: parse/format SQL, convert ASTs to the shared model, lower logical
procedures and render a physical plan. Users own the composition. Core never
selects or imports a dialect, and dialect packages must not run the core diff or
logical planner on behalf of callers. The CLI demonstrates the wiring and tests
its workflow with a separate fixture adapter that has a different AST and plan.

Static replay ([ADR 0036](../../docs/adr/0036-script-semantics.md) Decisions 3 and 5):

- `diffStructures(dialect, a, b)` is `diffDatabases` after the optional
  `Dialect.normalizeSchema` on both sides (identity when absent); two structures are equal when
  it reports no change. `generate` keeps raw `diffDatabases`. No dialect has a normal form yet.
- `DiffDiagnostic.statement` and `.document` locate a failing statement (0-based; `document`
  indexes the parts given to `combineSchemas`, absent for one document).
  `SchemaDiffError.message` does not include them.
- `toDatabaseSchema(ast, side, { externals })` seeds the structure with externals declared
  elsewhere when `Dialect.supportsExternals` is true; other dialects ignore the options
  ([amendment A2](../../docs/adr/0036-script-semantics.md#amendment-2026-12-03-scr-14-1--externals-in-static-replay)).
- `changedExternals(before, after)` lists the externals of `after` that are `new` or `changed`
  (not `schemaValueEqual`), keyed by `tableKey` (enums, tables), `functionKey` or extension name.
  Removals are not listed.

External uses ([ADR 0038](../../docs/adr/0038-externals-at-up-and-down.md) Decisions 1 and 2):

- `toDatabaseSchema(ast, side, { onExternalUse })` is honored when `Dialect.supportsExternals` is
  true. Each `ExternalUse` holds the statement (and the document of a combined schema) and the used
  part of the externals. The result and the diagnostics do not depend on the callback; core only
  defines the type.
- `MigrationSource.externals` and `down.externals` are what the up and down SQL rely on.

Data statements ([ADR 0046](../../docs/adr/0046-data-statements-in-migrations.md) Decision 1.4):

- `toDatabaseSchema(ast, side, { onDataStatement })`: a dialect that parses data statements calls
  it once per data statement, in order, with a `DataStatementUse`. The result and the diagnostics
  do not depend on it; core only defines the types. No other `Dialect` member is added.
- `document`, `statement` locate it as in `ExternalUse`. `kind` is `insert`, `update`, `delete`,
  `truncate`, `query` or `lock`; `target` is the written table, absent for `query` and `lock`.
- `overwrites`: the target's columns whose existing values the statement may replace
  (`UPDATE` and `ON CONFLICT DO UPDATE` `SET` columns); `"every column"` for a replacing write or
  one that does not resolve; `[]` otherwise.
- `reads` and `writes` are a `DataStatementSet`: `"every table"` when a name does not resolve,
  else `{ tables, columns }`. `writes.tables` includes deleted and truncated tables; a view read
  is listed with the tables its query reads, recursively.
- `parts` (`DataStatementPart`): the writes of a data-modifying `WITH`, one per CTE, each with its
  `kind`, `target` and `overwrites` (ADR 0054 Decision 4.2). The statement's own `kind` and `target`
  stay the top-level ones; `reads` and `writes` include the parts. Absent without such a part.
- `print` is the dialect codec's encoding of the parsed statement; core hashes it and never parses
  it. `condition` is the encoding of its `WHERE`, absent without one, for question wording only.

`decodeDatabaseSchema(unknown)` validates JSON-restored/external model shapes and
serializable semantic values with path-based SchemaModelError failures. Model
validation is separate from duplicate-identity checking in the diff. Lock versions,
dialect IDs, migration history and filesystem persistence remain consumer concerns.

`MigrationExecutor` is a separate optional runtime contract. Consumers provide the
full ordered MigrationSource history and a schema-verification callback, leaving
core comparison in the application. An executor owns connections, physical
transactions and applied-history recording. It is selected independently from the
syntax dialect; core itself has no database driver or filesystem dependency.

`hashMigrationPair(up, down)` synchronously returns lowercase hexadecimal SHA-256 of
the ASCII tag `uncutsql-migration-pair-v1`, one NUL byte, and the raw 32-byte SHA-256
digests of up and down in that order. Strings are UTF-8 encoded and byte arrays are
hashed verbatim. BOMs, line endings and all other bytes contribute to the checksum.

`MigrationSource.sql` is the complete up file text. Its required `down` holds either
`sql` for executable SQL or `reason` and `text` for an unavailable rollback. Both
variants carry the complete down file text. `sha256` is the pair digest.

Executors share the dialect-neutral checks of a migration run:

- `migrationRun(direction, migrations, checkpoint)` returns the
  `MigrationRun` (direction, the ID before the first file, the last ID and any
  root baseline), or `undefined` when IDs are not consecutive from the checkpoint,
  a baseline is misplaced or malformed, or a rollback does not match its checkpoint.
  In both directions it verifies each pair digest and rejects blank text or NUL in either half
  before execution. Core treats both texts as opaque.
- `continuesRun(run, migrations, checkpoint, tip)` tells whether the history tip
  read under the write transaction is a matching prefix of the run.
- `nextMigration(run, migrations, tipId)` returns the file to execute next, or
  `undefined` when the run is complete.

Error messages and everything that touches the database stay in the executor.

### Execution options

Decided by [ADR 0039](../../docs/adr/0039-migration-lock-wait.md) Decision 5.

- `checkpoint`, `apply` and `rollback` take an optional `ExecutionOptions` as their last parameter.
- A driver that waits for the migration lock calls `onLockWait` at most once per call, with a
  message it writes; core and the CLI never read it. Without the callback, the driver writes the
  message to stderr itself (`Console.error`).
- Not breaking: older drivers ignore the options at runtime. No driver reports a wait yet. A driver wrapper that spreads all its arguments into a runner with a fixed number of parameters needs a type-only edit to compile against the new contract.

### Replay

Decided by [ADR 0032](../../docs/adr/0032-postgresql-adopt.md) Decision 1.

- `adopt(target, prefix, verifySchema, desired?, options?)` and `compact(migrations, options?)` take
  an optional `ReplayOptions`.
- `externals` are the external declarations of the generation lock, to create as stand-ins before
  replay. `replayDatabase` is a database to replay in instead of the driver's default; nothing is
  kept in it. It can carry credentials.
- Not breaking: existing callers and implementers compile unchanged. SQLite, libSQL and D1 ignore
  the options.

Statement outcomes ([ADR 0053](../../docs/adr/0053-full-grammar-and-statement-outcomes.md)
Decisions 3, 4.2 and 6) are `DiffDiagnostic` codes of static replay, exported as constants and the
type `StatementOutcomeCode`. Dialects set them and locate them with `statement` and `document`, as
every replay diagnostic (ADR 0036 Decision 3.3).

- `NotModelledYet`: the model does not handle the statement yet. The message ends with "not
  supported yet" (`CREATE PROCEDURE public.p: procedures are not supported yet`).
- `OpaqueStatement`: no check can see the statement's effect. The message says what to write
  instead ("write the statements directly").
- `UnmatchedTransaction`: a precondition failure, a rollback without a matching start.

### Probe replay

Decided by [ADR 0055](../../docs/adr/0055-model-coverage.md) Decision 2.

- `replayProbe(dialect, setup, probe)` (`src/replay-probe.ts`) parses both, combines them with
  `combineSchemas` (setup as schema document 0, probe as migration document 1) and replays them
  with `toDatabaseSchema` then `toDataFlow`, as the CLI chain does. It returns a `ProbeReplay`:
  `SetupUnparsed`, `ProbeUnparsed`, `SetupFailed` (diagnostics of a setup statement) or `Replayed`
  (the other diagnostics, or the probe's flows). Diagnostics are in replay order.
- `replayProbe(dialect, setup, probe, { oneDocument: true })` is for a setup that leaves state the probe reads, which ends with its document: an open transaction ([Decision 2.2](../../docs/adr/0055-model-coverage.md)), a prepared statement or a cursor ([ADR 0075 Decision 6.6](../../docs/adr/0075-postgresql-operational-statements.md)): it replays the setup alone (`SetupFailed` on a diagnostic), then setup and probe as one document, whose diagnostics are all the probe's and whose flows are those with a statement index at or after the setup's statement count (the last statement index of the setup's own flows plus one; every statement has a flow). Flows carry document 1 in normal mode and the single document 0 in this mode (`ProbeReplay.flows`).
- `replayProbesAfter(dialect, setup, options?)` returns `(probe) => ProbeReplay` with the same result as `replayProbe` for each probe, but parses and replays the setup once through the optional `Dialect.replayAfter(setup)(probe)`, which gives the flows and failures of the combined replay ([ADR 0061 Decision 16](../../docs/adr/0061-postgresql-schema-objects.md)). Without `replayAfter`, `combineSchemas` or with `oneDocument`, it is `replayProbe`.
- Used by `apps/syntax-coverage`. It adds no dialect behaviour and does not change the CLI.

### Compact result

- `compact` returns the baseline up SQL only, without a chain header or down record. The caller
  writes the down file ([ADR 0041](../../docs/adr/0041-up-down-migration-files.md)).
- Breaking: a driver no longer puts `-- uncutsql-down unavailable: Compacted baseline.` in the
  result.

### Statement edits

`Dialect.editStatements?(source, edits)` (ADR 0037 Decision 3) skips or retargets statements of one source by their 0-based index and keeps every character outside them. It parses and writes through the dialect's codecs; core never reads SQL text, and the result is not replayed. A refused edit fails with `StatementEditError`: `OutOfRange`, `DuplicateEdit`, `InvalidTarget` or `UnsupportedRetarget`.

### Carried statements

[ADR 0050](../../docs/adr/0050-rebase-of-data-migrations.md) Decision 1:

- `DatabaseMigration.carry` asks the dialect for its expand, fill and contract layout even without a `migrate` subject. The caller sets it; `planDownMigration` copies it.
- `structuralKey(flows, statement)` keys, from one file's flows, a column conversion (`ColumnConverted`) or a rebuild copy (an `insert` into a table created earlier and renamed to a table dropped in between); `sameStructuralKey` matches keys (encoding i).
- `tableStatements(flows, table)` lists the statements of one file with a structure step or a write on `table`, or naming it in `StructureFlow.touches`: a dialect lists there the tables that a statement without a step alters, owners of its sequences included (PostgreSQL does; encoding i (7)).
- `retypedColumns(original, current)` takes a data statement and the schema before it (`StatementAt`) in two places, and returns a `TypeChange` per column it reads or writes in both whose `dataType` differs, as the schema diff compares it (encoding e).
- `Dialect.carryStatements?(up, carried, inPlace?)` first replaces each `InPlaceCarry.replaces` statement of `up` with the carried one (`StatementEditing.intoTargetOf` aligns a temporary target name; a repeated `replaces` is `DuplicateEdit`), then replaces the fill placeholder line of `up` with the original text of the `CarriedSource` statements, first token through terminator. `statementCarrier(editing, fillPoint)` implements it over the same `StatementEditing` as `statementEditor`; a bad index is `StatementEditError` `OutOfRange`.

### Migrated subjects and fill lines

`src/phases.ts` holds what dialects share of the expand, fill and contract layout ([ADR 0065](../../docs/adr/0065-mysql-foundations.md) Decision 2.4):

- `migratedOf(migration, keys)`: the subjects (removals answered `migrate`, then migrated type changes, enum labels included), what a down re-creates, and the migrated tables and columns under the dialect's `MigratedKeys`; `undefined` when the layout does not apply.
- `fillSubjects(subjects, names, labels?)`: the subject names, from the dialect's `FillNames` (relation label, names at the fill point). Enum labels only with `labels`.
- `fillLine(subject, state)`: the comment line; each run of line breaks becomes one space. SQLite replaces each character before calling it.
- `relaxedConstraints(constraints, kind, kept)`: drops `Check`, `NotNull`, `PrimaryKey`, `References` and `Unique`, except the `kept` ones.
- `placeViews(creates, placement)`: the views expand creates and those that wait for contract, because their name is held or they read, directly or through a view, what contract changes. SQLite and MySQL use it.

Each dialect keeps its AST or model, identifier folding, naming, table-level constraints and the plan itself.

`DiffDiagnostic.missing` names the object an `Undeclared<Kind>` failure misses when `table` and `column` do not (for example a foreign key's parent, reported on the referencing table). The dialect sets and reads it, so a `retarget` edit takes the diagnostic as replay reported it. SQLite, D1, libSQL and PostgreSQL implement the member; MySQL, MariaDB and DuckDB do not yet.

### Extract

Decided by [ADR 0031](../../docs/adr/0031-postgresql-extract.md) Decision 2.

- `extract(target, options?)` returns an `ExtractResult`. `options.managedSchemas` is set only when
  configured and the dialect supports managed schemas.
- The executor always returns everything it found: `parts` without the omitted objects, and
  `omitted`. The caller decides whether to write; a driver never reads an option about omissions.
- `parts` are in load order: `orderSchemaDocuments` of the parts taken in path order, so joined in
  that order they read as one document. The order is not path order in general (ADR 0062
  Decision 5.5). `path` holds directory segments and the file stem; absent means `[name]`.
- `notes` are informational lines for after success.
- `formatExtractOmissions` returns one line per omission, `<category> <kind> <name>` with
  ` (<detail>)`, or ` (depends on <detail>)` for `dependent`, ordered by category (`unsupported`,
  `unmanaged`, `dependent`), then name in code-point order.
- Breaking: `extract` used to return the array of `{ name, sql }` parts. Code that implements or
  calls it must use `ExtractResult`.

### Schema load order

Decided by [ADR 0062](../../docs/adr/0062-schema-load-order.md). Readers: `readSchemaDocuments`
and `combineSchemaParts` in the CLI (`libs/cli/src/schema-input.ts`), the editor through the
installation, and `schemaParts` of `extract`. Tests: `libs/core/tests/schema-order.test.ts` and
`libs/postgresql/tests/schema-dependencies.test.ts`.

- `Dialect.schemaDependencies(document)` returns `{ declares, needs }`: pure, synchronous, per
  document. A key is `{ kind, key }`: `kind` is the dialect's name space (PostgreSQL: `relation`,
  `type`, `schema`), `key` the folded identity (`tableKey`, or the schema name). A need also holds
  the 0-based statement index and a label. A dialect never lists a need that an earlier statement
  of the same document declares, and never over-approximates.
- `orderSchemaDocuments(dialect, documents)` in `schema-order.ts` is the only sort. It adds an edge
  from every other document declaring a need's key (deduplicated, self-edges dropped); a key with
  no declarer adds none. Kahn's algorithm with a binary-heap ready queue ordered by original index,
  so path order is kept when it already satisfies every need; `O((D + E) log D)`. Without the hook
  or with fewer than two documents the result is the identity.
- On a cycle the sort returns `SchemaFileCycle`, never path order. The report starts at the first
  document left in path order, follows its first need (statement order) whose key has a declarer
  still left, to the first such declarer, until a document repeats. The loop is rotated to start at
  the member that comes first in path order, so the steps do not depend on unrelated documents.
- `combineSchemas` stays the plain concatenation in the order given (Decision 3.3).

## Semantic schema resolution

A dialect may implement `resolveSemanticSchema(schema)` to derive a
`SemanticDatabaseSchema` from a `DatabaseSchema`, including one restored with
`decodeDatabaseSchema`. The resolver returns an Effect whose success contains
the derived schema and any diagnostics. Typed resolution failures use the
Effect error channel. The final two `Dialect` type parameters can specify
resolver-specific errors and services and default to the dialect's existing
error and service types.

The projection uses normalized structural identities and retains original SQL
relation and column names. Its type facts describe the declared expectation,
enforcement, and possible non-null database values. Read nullability, explicit
insert and update permissions, omission, explicit NULL behavior, declared
defaults, identity generation, and computed values are independent facts.
Consumers can distinguish a known value (including a known absence) from an
unknown or conditional fact.

A relation's `kind` is `table`, `view` or `virtualTable`. A resolved relation may carry
`hiddenColumns` (identity, name, read nullability and type, without write facts), absent when empty:
`SELECT *` does not return them.

Key columns are ordered and use normalized column keys within their relation; a key may name a
hidden column.
Foreign-key targets carry a qualified identity even when unresolved. A resolved
target may be an external table, which is absent from `relations`
([ADR 0024](../../docs/adr/0024-postgresql-managed-scope-and-external-objects.md)
Decision 6): consumers that follow a target must accept that. Unsupported
relations retain their identity and any declared column names. Diagnostics
provide a stable code, severity, actionable message, and affected identities.
Serialization, comparison, and migration planning continue to use the structural
schema.

## Code generation extension contracts

`ApplicationMapper<Input, Output, Options, E, R>` maps an input schema to an
application schema and diagnostics. `Generator<Schema, Options, E, R>` renders
an application schema into text artifacts and diagnostics. An Effect composition
preserves the concrete schema, errors, and services. A generator can also run
directly with a synthetic application schema and typed options.

A dynamically loadable package can expose a `MapperPlugin` as `mapper` or a
`GeneratorPlugin` as `generator`, with a default export as the alternative.
The descriptor names the plugin and declares the emitted or accepted application
contract. The contract ID is matched exactly and the positive integer version
must be explicitly accepted. Each plugin owns its input and option decoders.
A generator's input decoder receives the matched contract so it can handle
different versions. Its render function receives the decoded application schema
and options.

After selecting an export, consumers can call `decodeMapperPlugin` or
`decodeGeneratorPlugin`. The returned adapter invokes the decoders, validates
the result envelope, and reports boundary failures as `CodegenError`. The
dynamic generator adapter takes the producer's contract as its first argument
and checks it before decoding. Dynamic plugins supply their own Effect services.
Plugin failures can use `CodegenError` to attach a stable code and structured
diagnostics. Successful results may carry diagnostics such as qualified warnings.

Artifacts contain string content and slash-separated relative file paths.
Core validates the artifact shape and path syntax in memory. Consumers own module
loading, output-root containment, destination collisions, and file publication.

`MapperPlugin.describe(schema, subject)` is optional (ADR 0043, Decision 1). It receives the
mapped schema exactly as `map` returned it and a `SemanticSubject` (a table or a column
identity), and returns a `Result` of a `MapperSubjectDescription` or `undefined`. Core never
reads the mapped output. `decodeMapperPlugin` exposes `describe` only when the export has it. A
present non-function is refused with `invalid-plugin` at path `describe`. The wrapper is
synchronous, calls the plugin with the plugin as `this` and returns a `Result`. It fails with
`CodegenError` coded `description-failed` (carrying the cause) when `describe` throws or returns a
failure, and `invalid-description` (path `describe`) when the returned value is not a `Result` or
its success does not match the description schema.

### Mapping pipeline

`mapProfiles` takes a semantic schema and loaded mapper profiles. It runs each
profile once in input order and returns its named mapping result or failure.
Callers decide how to handle diagnostics, including errors. `generate` checks
every generator's contract before running the batch in order. A failure identifies
the generator and whether compatibility checking or generation failed.

## Migration decisions

`prepareMigrationDecisions(before, after)` returns a versioned JSON document with
both schema snapshots and structured questions for removed tables and columns.
Column questions list all added keys in that table as candidates; no similarity
heuristic selects a rename. Each `resolution` starts as `{ "action": "pending" }`.

Table questions list added table names in the same namespace. Consumers choose
`drop`, `drop_if_empty`, `migrate`, or `rename` with a listed target. After choosing a table
rename, `mergeMigrationDecisions` adds questions for columns removed from that
table and retains reviewed answers for the same source and target. Then
`resolveMigrationDecisions(before, after, document)` validates the untrusted
answers and snapshots and returns a resolved diff and sanitized decision record.
Missing, stale, duplicate or conflicting answers fail with MigrationDecisionError;
its `pending` field carries the review document. Additions alone need no answers.

`MigrationDecision` includes `TableMigrationDecision` (`table`, `column?`), `TypeChangeDecision`
(see below), and `EnumMigrationDecision`
(`enum`, `value?`; [ADR 0028](../../docs/adr/0028-postgresql-enums.md) Decision 2). `enum` is the
identity before the migration. Enum answers are `drop` or `rename`, plus `migrate` on a label;
`drop_if_empty` is refused.

- A removed enum is asked about only when its namespace has added enums, which are the candidates.
- Each removed label of a kept or renamed enum is asked about; its candidates are the added labels,
  possibly none. Questions on a renamed enum are nested, like column questions on a renamed table.
- Resolution recomputes enum changes with `diffEnums` and the accepted renames (`EnumRenamed`,
  `values`). A `drop` answer, or a removal without a question, stays a removal.
- The format keeps `version: 1`, and documents without enum decisions are unchanged.
- Breaking: a CLI older than this change refuses a decision file with an enum decision. TypeScript
  consumers of `MigrationDecision` must narrow the union (`"enum" in decision`) before reading
  `table` or `column`.

`TypeMigrationDecision` (`type`, `attribute?`; [ADR 0057](../../docs/adr/0057-postgresql-types-and-expressions.md)
Decisions 6.2 and 6.3) covers the `types` list. Ids are `["type", key]` and `["type", key, attribute]`
(`["type", source, target, attribute]` under a renamed type); answers are `drop` or `rename`.

- A removed type is asked about only when the schema has added types of its kind (the candidates).
  The answer feeds `ObjectRenames.types`, so `diffTypeObjects` reports `TypeRenamed` and
  `RenameType` is planned; resolution recomputes the type changes with the accepted renames.
- A removed attribute of a kept or renamed composite type is asked about only when attributes were
  added too. Core gets the names from the optional `TypeChangeSupport.typeAttributes`, and never
  reads `definition`. Accepted renames reach `diffTypeObjects` (`ObjectRenames.attributes`), the
  `AlterType` and `RenameType` procedures (`attributeRenames`) and `TypeChange.attributeRenames`
  and `typeRenames`; down inverts them.
- A kept type's change makes core classify the columns that `TypeChangeSupport.usesType` says hold
  it, including tables without changes, so a dropped attribute raises the loss question of a column
  whose declared type is unchanged. Like enum renames, these questions wait for the type answers.
- Breaking: `MigrationDecision` gains a member; narrow it with `"type" in decision` before reading
  `table` or `column`. A dialect without the hooks asks nothing about types.

Table renames become RenameTable procedures. Column renames become ColumnRenamed alterations, including separate dataType/constraints
change fields. The desired schema remains authoritative: rename decisions do not
rewrite desired CHECK expressions or foreign-key references. Custom transformations, similarity ranking and automatic approval are not provided.

Pass the optional `Dialect.typeChange` hook to prepare, merge and resolve to enable type-change
questions. Its pure synchronous methods classify a paired column, state the kind of the conversion
generated migrations write (`conversionKind`, for flow classification), display its types and validate
fallback JSON literals using both columns, tables and schema snapshots. Core delegates conversion
semantics to the dialect. See [ADR 0042](../../docs/adr/0042-type-change-guards.md).

- Breaking: `TypeChangeSupport.conversionKind` is required. A dialect plugin that implements
  `typeChange`, including one loaded through `loadDialectModule`, must provide it. SQLite returns
  `explicit`.
- Breaking: `TypeChangeAnswer.classification` is optional and may be `lossless`. Up answers are
  always classified and never `lossless`. A down answer takes the inverted change's classification,
  which is absent when none was computed.

If a root enum or label question offers a rename, merge waits until all enum and label questions
are answered, including labels of renamed enums, before adding any type-change questions.
Classification and fallback validation receive the accepted renames in `TypeChange.enumRenames`
(`EnumRenames`, omitted when there are no renames). Merge recomputes the questions after enum
answers change. Resolution requires the current questions and directs reviewers to
`--merge-decisions` when they are missing.

Type-change IDs encode the question kind, source and target table keys, and source and target
column keys as a JSON tuple. A conversion that depends on a table or column rename gets its
questions during merge. Changing the pairing withdraws them. Merge revalidates carried fallback
literals against the fresh target and returns refused answers to pending.

The resolved document retains the decisions. The resolved diff and up migration carry answered
conversions in `typeChanges`, keyed by source table identity and source column name.

`{ "action": "migrate" }` means the author carries the data
([ADR 0047](../../docs/adr/0047-migrate-answer-and-expand-fill-contract.md) Decision 1). It applies
to table, column and enum label removals and to both type-change questions.

- A `migrate` on either type-change question of a column answers both. The other may be absent,
  pending or `migrate`; any other answer is refused naming both ids. The resolved document records
  `migrate` on both.
- Migrated removals are listed in `DatabaseDiff.migrations` and get no drop guard. They are not
  renames. A `MigratedSubject` is a `MigratedTableSubject` (source table identity, plus the column
  name for a column) or a `MigratedEnumValueSubject` (`enum`, the identity before the migration, and
  the removed `value`); narrow with `"enum" in subject`. PostgreSQL still refuses the removal itself
  (`UnsupportedEnumValueRemoval`).
- A migrated type change is a `TypeChangeAnswer` with `migrate: true` and no `loss` or `failure`.
  Dialects lower it to the plain conversion, without a guard.
- `planDatabaseMigration` copies `migrations`.
- Breaking: `{ "action": "migrate" }` is a resolution of the `MigrationDecision` union. Exhaustive
  consumers of the resolution union must handle it.

### Down decisions and the mirrored down

[ADR 0047 Decision 6](../../docs/adr/0047-migrate-answer-and-expand-fill-contract.md#decision-6--down).
Both functions resolve up from its decisions document, then ask about the resolved diff inverted
(renames stay renames, with identities swapped). Enum types are not asked about.

- `prepareDownDecisions(before, after, up, typeChange)` returns the pre-filled `DownDecision`
  entries: `drop_if_empty` for tables and columns up added, `migrate` for the questions of a column up
  retyped with `migrate`. Questions without a default are left out.
- `resolveDownDecisions(before, after, up, document, typeChange)` validates down's
  `{decisions, version: 1, statements?}` and returns its entries. Absent entries pass; a `migrate` on
  one type-change question also returns the column's other one. It fails with
  `MigrationDecisionError`:
  - `Each down decision needs an id. …` and `Unknown down decision: <id>. …`, both listing down's ids
    with their subjects and, when up holds renames, naming them;
  - `Duplicate down decision: <id>` and `Decision identity changed: <id>`;
  - an unaccepted answer: up's message, naming the id.
- `planDownMigration(up, conversions?)` mirrors what up removed or retyped with `migrate`; other
  removals and type changes still return why there is no down. Every plan has `down.recreated` (the
  re-created subjects, parent names). `conversions` (up's schemas and the type-change hook) sets the
  `classification` of down's `migrate` answers, which may be `lossless` or absent.
- The CLI uses all three. No dialect reads `down.recreated` yet: re-created subjects are lowered as
  plain additions, without expand, fill and contract.

Core has no prompts or persistence. `planDatabaseMigration` remains a low-level
primitive for caller-approved intent; user-facing workflows should resolve
choices before calling it. The CLI enforces this sequence for migration/generate.

## Finalize decisions (statement questions)

**Statement keys** ([ADR 0046 Decision 3](../../docs/adr/0046-data-statements-in-migrations.md)).
`dataStatementKeys(uses)` takes one file's data statements in order and returns
`<sha256 hex of print>.<occurrence>`, the occurrence counted from 1 among equal prints. The file
(`up` or `down`) is stored next to the key, not in it. `print` is the dialect's canonical print, so
a key survives whitespace, comments and moves, and changes when the parsed statement does. Each
dialect documents which spellings print alike.

`statementQuestions({ file, uses, harmlessWrites, risks })` derives the finalize questions of one
file ([ADR 0046 Decision 4](../../docs/adr/0046-data-statements-in-migrations.md)). It reads only
these values, never SQL text. Every use gets a key (`dataStatementKeys`, below); risky ones become a
`StatementDecision` `{ file, key, question, resolution? }` (`resolution` absent while pending; the
only answer is `{ action: "accept" }`).

- Always ask: `delete`, `truncate`, and any use whose `writes` is `every table` (one question:
  it may write or delete anything).
- Ask about each column of `overwrites` that is not in the statement's
  [harmless writes](#checks-on-the-net-flow). `overwrites: "every column"` (`INSERT OR REPLACE`)
  asks unless they are `"every column"`. Without `harmlessWrites` every overwrite asks.
- `INSERT` without overwrites never asks.
- Wording names the statement (1-based), `draft.<file>.sql`, the abbreviated `print`, the columns
  and `on every row matching <condition>` or `on every row`.

A risk naming none of `uses` is ignored there; `prepareStatementDecisions(inputs)` fails with
`StatementDecisionError` on it (a caller bug), else builds the document `{ version: 1, decisions }`
(sorted by `file` then `key`; `kind` is added by the CLI file layer). `mergeStatementDecisions(fresh,
previous)` keeps answers whose (file, key) still exist. `resolveStatementDecisions(fresh,
supplied)` fails with `StatementDecisionError` (message lists unknown, duplicate and pending
answers; `pending` is the fresh document) or returns the records per file.
`statementDecisionsRecord(decisions, file)` gives the `statements: [{ key, resolution }]` of a
decisions line, answered entries sorted by key. Generate's `MigrationDecisions` is unchanged.

## Data flow model

`src/data-flow.ts` is [ADR 0048](../../docs/adr/0048-data-flow-model.md)'s vocabulary:
`StatementFlow = DataFlow | StructureFlow`, produced by the optional `Dialect.toDataFlow`. Core
reads only these values.

A column read may have a `version` (its doc comment is the contract). `statementGroups` and
`superficiallyEqual` substitute the named value before anything reads the flow, so no other code
knows versions.

Of the dialects' lowering helpers, `opaque` is shared. `columnRefs`, `tables`, `same`, guard
recognition and structure steps stay in each dialect: they key, normalize and recognize by the
dialect's names and AST, so one copy would change PostgreSQL's or SQLite's flows.

### Several flows per statement

[ADR 0054 Decision 2](../../docs/adr/0054-postgresql-queries-and-data-statements.md#decision-2--several-flows-per-statement-one-snapshot).
A statement gives one or more consecutive flows with the same `document` and `statement`.
`statementGroups` (`src/data-flow.ts`) groups them and applies the same-table rule; composition,
classification, the checks and the cost preview all read flows through it.

- **One snapshot.** Every `Column` read by a flow of the statement is the state before the
  statement. Flows apply after all have read, structure steps included, so `TableCreated` and an
  insert into that table can share a statement. Inserted rows are not reached by the statement's
  other writes; side writes apply after all of its writes.
- **Same-table rule.** Two writing data flows of a statement with the same `target` (an absent
  target counts as every table) each get `Opaque` rows, and each assignment becomes `Opaque` over
  the columns it read.
- **`disjointGroup`.** Flows of one statement with the same `disjointGroup` write rows the engine
  keeps apart (the actions of one MERGE); the same-table rule does not apply between them. The
  dialect sets it; absent means no such guarantee.
- The checks give one `fitGuards` and one `harmlessWrites` entry per statement; a column is harmless
  when it is for every write of the statement. The cost preview says a line once per statement and
  lists only later statements on a lock line.

### Flow functions

- `classifyFlows({ before, after, decisions, flows, typeChange })` takes the flows of one file and
  returns `plumbing` or `authored` per data flow and per `ColumnConverted` step. Names are traced
  back to `before` and forward to `after` through the file's structure steps.
  - A guard is of kind `drop` or `type_change` (one table's or column's data) or `integrity` (a
    check on the database, with an optional table).
  - A write is plumbing when it is a guard, or a total, single-source copy (`insert` into another
    relation, `update` of its own) from the target's own predecessor, with no side writes, where
    every assignment is expected: identity or answered rename, the pair's `Convert` or fallback
    `Case`, or a new column's `content` from the step that created it.
  - The pair's `Convert`, inside the fallback `Case` too, has the kind
    `typeChange.conversionKind` states, so adding or removing a cast makes it authored.
  - The fallback `Case`'s test is only checked to read the converted column alone.
  - A dialect with implicit conversions writes a fallback before converting. An `update` of its
    own table with a `Filtered` shape and no side write is plumbing when one assignment writes the
    answered literal (by value or text) into the converted column, the condition reads only that
    column, every other assignment writes a column to itself, and the next flow is that column's
    `type_change` guard. The expected content then includes `Convert(Case[literal under a test of
    the column], else: column)`, and a column assigned to itself keeps `Case[column], else:
    column`. Such an `update` is also harmless (`harmlessWrites`): finalize and `generate` ask no
    overwrite question about it, its answer being the fallback.
  - `Opaque` is authored, an unmodeled default included.
- `superficiallyEqual` is structural equality ignoring location and assignment order. It is false
  when either flow holds an unmodeled part (an `Opaque` value anywhere in its assignments, an
  `OpaqueCondition`, an `Opaque` or opaque-filtered row shape, or `every table` reads or side
  writes), even against itself. `reads`, `rows.sources` and `sideWrites` compare in order, so a
  dialect must not order them by the statement's column list.
- `overlappingWrites`: same target with intersecting columns, a `delete` or `truncate`, a side
  write on a table the other writes, or a write to `every table` (or to no known target).
- `readsAfterWrite(earlier, later)`: `later` reads a column that `earlier` writes or side-writes
  (same column rules), or reads `every table` while `earlier` writes anything.
- `flowDiagnostic` builds the `DiffDiagnostic` of a finding at a flow's statement.
- Generated columns: `TableCreated` columns and `ColumnAdded` carry `generated: { reads }`,
  `ColumnRecomputed` gives one a new expression and `ColumnMaterialized` makes it hold its own data.
  Neither step is classified. `generatedColumns(flows)` folds the structure steps into
  `table key → column → reads`: renames apply to reads too, `TableCreated` and `ColumnAdded`
  replace an entry, `Opaque` leaves entries as they are.

### Net flow

`composeFlows({ schema, flows })` (`src/net-flow.ts`,
[ADR 0048](../../docs/adr/0048-data-flow-model.md#decision-4--composition) Decision 4) folds the
flows of one file from the schema it starts from. `NetFlow` is one `NetTable` per surviving table:
`{ table, origin?, rows, columns: [{ column, content, writers }], added }`. Contents are over the
starting schema's column keys.

- A statement's reads see the contents from before it. An unknown read is `Opaque` with no reads.
- A change of a column's content applies to the added rows too, from each row's own assignments.
- A column the file generates (`generatedColumns`) holds the dialect's `content`. A later write to a
  column it reads, inserts included, makes it `Opaque` over their current contents.
  `ColumnMaterialized` ends this and keeps the content, so a materialized copy of a renamed column
  is that column's identity.
- A single-source, non-`Opaque` insert into an empty table is a copy: it takes the source's
  `origin`, rows and added rows, and each column takes the writers of the source columns it reads.
  Any other insert goes to `added`.
- Not modeled (other updates, side writes, writes with no target, `Opaque` steps, upserts on a table
  with rows) gives `Opaque` contents or rows.
- `valueReads(value)` is `columnsRead` without `Case` conditions.

Tests: `tests/net-flow.test.ts`.

### Value domains and fit verdicts

`src/value-domain.ts`
([ADR 0048](../../docs/adr/0048-data-flow-model.md#decision-7--the-checks-it-enables), "Value
domains and fit outcomes"): `domainOf(value, lookup)` gives a `ValueDomain`,
`fitsInto(domain, column)` gives `Fits`, `MayNotFit` or `NeverFits`. Tests:
`tests/value-domain.test.ts`.

`ColumnDomain.checks` (ADR 0057 Decision 7.3, PGE-09-2) lists `Condition`s over the written value, which they read as the column `writtenValue`; only PostgreSQL sets it, for domain constraints (table `CHECK` constraints stay out of fit checks, ADR 0048 "Constraint fit (later)"). `fitsInto` evaluates them in SQL's three values over the value domain: a check that is false for every possible value is `NeverFits`, one that is true or NULL for all adds nothing, any other (opaque, other operand, text order, non-finite numbers) is `MayNotFit`. NULL is a scenario of its own, so `VALUE IS NOT NULL` fails it.

A dialect states in `toDataFlow` in `toDataFlow`:

- `Literal.altered`: `{ written, stored }`, printed verbatim in the refusal, when the column would
  store another value than the literal written.
- `class` (text and scalar domains): a nominal label. `fractionalDigits` (scalar domains): the most
  fractional-second digits kept.
- `Literal.domain`: exactly the literal's value (numbers: `minimum` = `maximum`; text:
  `values: [text]`; else the kind). Core derives nothing from the JavaScript value, and a `substr`
  length counts only as an `integer` domain.
- `Convert.domain`: the target type's. `failure: "garbage"` (silent truncation, rounding, affinity)
  makes core add the input's values.
- `DataFlow.domains`: `reads` (what each column read may hold) and `targets` (each target column's
  valid values). Omit it when the written values may be replaced, as by a `BEFORE` row trigger.
- A `Call` only when the engine's function has the table's semantics on those argument types.

Without a domain the value is "anything". An `opaque` value domain is never proof of `NeverFits`.
`superficiallyEqual` and classification ignore `domain`, `altered` and `domains`.

A column's `values` is "anything" or a list; a list holding an unlabelled `opaque` domain counts as
"anything". A value domain fits when one listed domain contains it, and is disjoint when disjoint
from all of them. Containment also requires the column's `class`, if any, to be the value's, and the
column's `fractionalDigits`, if any, to be at least the value's stated ones. A labelled `opaque`
column domain contains `opaque` values of its label; a class difference never proves disjointness.

A numeric value domain's `nonFinite` must be a subset of the column's (absent: none), so a column
keeping only `NaN` does not contain a value that may be `Infinity`. Fit reasons name the list, as
`real(53) including NaN, Infinity and -Infinity`; disjointness ignores it.

Fit guard hook
([ADR 0049](../../docs/adr/0049-fit-guards-and-cost-preview.md#decision-2--deriving-guards), E1–E8):
`Dialect.fitGuard(request)` is pure and synchronous. `checkDataFlows({ fitGuard })` asks it about
each assignment that is `MayNotFit` in an authored data flow (not plumbing, no `guard`), unless the
value is an explicit `Convert` at the top. The request holds `table`, `column`, `write`, `rows`,
`source`, `target`, `reason`, `model` (the flow's `domains.table`, set by dialects that implement
the hook) and `select`: `"all"` for an `update` with `Total` rows, or the first data write (side
writes count) into a table the file created; else `"none"`.

- `Guard`: its statements go in `fitGuards` (`{ document?, statement, statements }`, one entry per
  statement, in assignment order). The CLI currently refuses these entries (`UnwrittenFitGuard`,
  ADR 0049 Decision 4), since no dialect's fit guards are written yet.
- `NoGuardNeeded`: nothing.
- `NoGuardPossible`: refusal `NoFitGuard`, naming the column, the reason and the `coercion`.

Without `fitGuard`, `MayNotFit` is ignored and `fitGuards` is empty. A dialect recognizes the guards
it writes as `guard: { kind: "fit", table, column }`: plumbing, and no answer to a dropped or
converted column.

### Checks on the net flow

`checkDataFlows({ schema, after, answers, before, flows, typeChange, fitGuard })`
(`src/data-checks.ts`,
[ADR 0048](../../docs/adr/0048-data-flow-model.md#decision-7--the-checks-it-enables) Decisions 5
and 7) checks one file and returns `refusals` (`DiffDiagnostic`, in statement order), `risks`
(`{ document?, statement, text }`), `harmlessWrites` (`{ statement, columns }`), `emptyOnly`
(cost preview lines) and `fitGuards` ([above](#value-domains-and-fit-verdicts)). `statementQuestions` takes `risks` and `harmlessWrites`. `invertRenameDecisions` gives the rename answers a down is checked with.

- Correspondence: a column of `after` with a source in `schema` (through the renames) must hold it,
  or its expected conversion. Not checked: a type change answered `migrate`, an enum column with a
  label removal answered `migrate`, and generated columns. A column's type names an enum as
  `{ kind: "enum", name, schema }`.
- A divergence is a risk on each authored data flow among the column's writers; with none, and for an
  authored `ColumnConverted` not answered `migrate`, it is refused.
- Carried: removed data, `migrate` columns and unanswered lossy conversions must be read by an
  assignment before the destructive step and still be on the value side of a surviving column or
  added row. A converted column does not carry itself, except that a `ColumnConverted` of a column
  answered `migrate` on that file's line is its fill (ADR 0050 encoding i (7)).
- Row loss: a risk on an authored insert from a source whose rows are not `Total`.
- Update multiplicity: a risk on an authored update with `MayMultiply` rows.
- Harmless writes are the columns a data flow writes that need no answer, read on the `composeFlows`
  state before the statement (`foldFlows`):
  - `"every column"` when the target is created by the statement, or has no origin, no added rows and
    no unmodeled effect (`Opaque` rows), and for a flow without steps (SQLite's sequence carry);
  - a column the file created that nothing wrote since, in a table no data flow inserted into;
  - on an update of its own table with `Filtered` rows, a column whose condition may be TRUE only
    when it is NULL or holds its default (`truthSets`, ADR 0048 Decision 7 item 7). Only
    `IS [NOT] NULL` and `=` / `!=` with a literal on that column constrain it, combined through
    `And`, `Or` and `Not`; everything else may be true for any value. The default is the flow's
    `defaults` entry, or the creation content of a created column nothing wrote, and it counts only
    while no earlier flow of the file wrote the column or inserted into its table. NULL needs no
    such condition. Literals are the same only if `schemaValueEqual`, so a dialect's two spellings
    of one value (`c = 1.5 AND c = 1.50`) intersect to nothing and are not asked about.
  - A target the fold does not hold (an external or engine table) has none.
- A kept table refilled by an insert that is not a copy (several sources, `Opaque` rows) is refused:
  the net flow gives its columns no data writer.
- Codes: `UncarriedTable`, `UncarriedColumn`, `UncarriedConversion`, `UnexpectedContent`,
  `UnmodeledStructure`, `StructuralLossUnchecked` (a `migrate` answer without flows), `NeverFits`
  (an assignment of a non-guard flow with `domains` that no value can satisfy), `AlteredLiteral`
  (such an assignment of an `altered` literal, directly or as a `CASE` result), `NoFitGuard`. Tests:
  `tests/data-checks.test.ts`.
- A value that is only NULL, into a `NOT NULL` column, by an `update` or an `insert` with row
  sources, is not refused: it is an `emptyOnly` line, one per assignment ("succeeds only if t is
  empty" for `Total` rows, else "succeeds only if no row of t is written").

## Cost preview

`src/cost-preview.ts`,
[ADR 0049](../../docs/adr/0049-fit-guards-and-cost-preview.md#decision-7--cost-preview) Decision 7.
Tests: `tests/cost-preview.test.ts`.

A dialect states in `toDataFlow` the `costs` of each `DataFlow` and `StructureFlow`: `CostItem`s
(`Rewrite`, `Scan`, `IndexBuild`, `Lock`, `TriggersFire`) naming tables as at the statement.
`superficiallyEqual`, classification, composition and the checks ignore them.

`costPreview(flows, notes?)` takes the flows of one file and returns `{ document?, statement, text }[]` in
statement order. `statement` is 0-based as in the flow; numbers inside `text` are 1-based.

- Per statement: the rows lines first, then one line per item in `costs` order, then its `notes`
  (finalize passes the up file's `emptyOnly`).
- Rows line: data flows that write, are no guard and have no `Rewrite`.
- Locks: one per table (followed across renames) or database, at the first statement taking its
  strongest `blocks`. None for a table the file created.
- A lock line lists the later statements that write the table (data writes, side writes, rewrites;
  guards excluded); a database lock lists those writing any table. A write to an unknown table counts
  for every lock. A `Lock` with `held: "statement"` ends with its statement: it gets a line at each statement taking it
  (none for a table the file created), with no later-writes list and no effect on the other locks.

## Language service contract

`LanguageService<Ast>.analyze` returns a `SchemaAnalysis<Ast>`. The optional `ast` equals
the successful parse result of the same module's `dialect.parse` and is absent on parse
failure. Core treats it as opaque. Each module that exports both a dialect and a language
service tests deep equality and absence on failure against its corpus.
See [ADR 0043, Decision 3a](../../docs/adr/0043-mapper-types-in-the-editor.md#decision-3a--the-analysis-carries-the-dialects-parse-result).

`SchemaDeclaration.subject` optionally gives a table or column's end-of-document identity from
`toDatabaseSchema`. Dropped, renamed-away and unconverted declarations omit it. Services that
omit `subject` still support existing editor features and contribute no mapper hovers.
See [ADR 0043, Decision 2](../../docs/adr/0043-mapper-types-in-the-editor.md#decision-2--declarations-carry-their-semantic-identity).

### Completion contract

Decided by [ADR 0025](../../docs/adr/0025-language-service-completion.md).

- `analyze` and `complete` take an optional `SchemaContext`: the documents (and externals) that run
  before the source, as for a down. `analyze` then reports the diagnostics of the source replayed
  after them (`followingDiagnostics`; a failure located elsewhere is at offset 0), and `complete`
  returns every declaration visible at the site, with `document` naming the context document
  (`followingScript`). The rest of the analysis is that of the source alone.
- `LanguageService.complete(source, offset)` returns a `SchemaCompletion` (expected kind, scope key,
  `qualify`, typed `span`, statement declarations) or `undefined`. It is pure, synchronous and total,
  and sees one document.
- `SchemaDeclaration` gains optional `kind`, `text` and `qualifiedText`. A declaration without `kind`
  or `text` is never a candidate; `qualifiedText` is for tables only.
- `completionCandidates(completion, analyses)` selects candidates in analysis then declaration order:
  same `scope` inserts `text`; with `qualify`, another-scope tables with `qualifiedText` insert that.
  One candidate per key, from the first analysis declaring it (`source` is its index).
- Keys and scopes are compared with `===`. Services that do not set `complete` offer nothing.

## Cluster environment and external roles (ADR 0074, PGP-02-1)

- `DatabaseSchema.environment` (`DatabaseEnvironment`: `changes`, `databases`, `parameters`, `roles`,
  `tablespaces`) is the cluster state of replay. Objects are `{ name, definition }` with a
  dialect-normalized definition core never interprets. Diff, procedures and lowering never read or
  write it, canonical models drop it, and absent and `{}` are the same value.
- `DatabaseExternals` gains `roles`, `databases` and `tablespaces` (`{ name }` each).
  `validateDatabase` reports `DuplicateExternal` (`Duplicate role|database|tablespace <name>`).
  `changedExternals` lists them after the other kinds (`role`, `database`, `tablespace`, keyed by
  name); `decodeDatabaseSchema` validates them and `$database.environment`.
- `checkManagedScope(model, managed?)`: the schema checks run only with the list and rules; the
  `UnmanagedClusterObject` check always runs, one diagnostic per distinct (kind, name, action) of
  `environment.changes`, because Decision 2.4 must hold whether or not `managedSchemas` is set.
  `toDesiredSchema` therefore always calls it.
- SQLite refuses a model with a non-empty environment or external roles, databases or tablespaces
  (`Database model declares <...> unsupported by SQLite`).

## Roadmap

- [x] Semantic schema and versioned mapper/generator contracts. See the [code generation milestones](../../docs/roadmaps/codegen.md).

- [x] Represent views in serializable database snapshots, validate restored snapshots, and describe view changes in the diff and logical plan.
- [x] Represent trigger snapshots, validate restored models and lower trigger diffs to logical procedures.
- [x] Represent sequences with an owner, validate them, diff and rename them through their owner, and lower them to logical procedures (ADR 0022).

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
