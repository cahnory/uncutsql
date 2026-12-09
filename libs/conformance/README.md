# @uncutsql/conformance

Private, unbuilt conformance suite shared by the dialects
([ADR 0008](../../docs/adr/0008-shared-components-and-conformance-suite.md) Decision 3). It
registers `node:test` tests and never imports a dialect or a driver.

A dialect adds it as a `devDependency` and imports it only from `tests/`; the boundary script
rejects `src/` imports and runtime dependencies.

```sh
pnpm --filter @uncutsql/conformance check
```

## API

- `RuleFixture` (`accepted`, `rejected` inputs) and `RuleCorpus` (fixtures by rule name).
- `Enumeration`: how an assembly's fields are read.
  - `trivia?`: a `Codec<void>` read around each rule wrapped in a document.
  - `data`: frozen data fields that are not rules (e.g. `["lexicon"]`).
  - `nested?`: frozen records enumerated recursively; their functions are factories and are
    skipped.
- `rulesOf(assembly, enumeration)`: the rules by name. Every codec field, every codec of a
  frozen record field (`columnConstraints.Check`), `statements.<kind>.codec`, and every codec of
  a `nested` record (`lexical.names.identifier`). A document field is used as is. Top-level
  functions are classifiers and skipped. `data` fields and every record must be frozen; any
  other field fails.
- `coverage(assembly, corpus, enumeration)`: `{ missing, unknown }` rule names, sorted.
- `grammarConformance(name, assembly, corpus, enumeration)`: one coverage test (no missing or
  unknown rule, each fixture has accepted and rejected inputs), then two tests per rule:
  decode → encode → decode equality, formatting stability and rejection; and
  `JSON.parse(JSON.stringify(ast))` encoding to the same text.
- `captureIsolation({ corpus, sharedState })`: snapshots the corpus output and the module-level
  state grammars read. Returns `corpus` (the output at capture) and `assertUnchanged()`, which
  checks byte-identical output and deeply equal state.
- `assertIndependent(instances, fields)`: each instance and its record fields are frozen,
  assigning a field throws, and each listed field differs between every pair of instances.
- `SchemaFixture` (`file`, `text`) and `DialectUnderTest<Ast, Plan>`: a `dialect` record
  (`Dialect<Ast, Plan, Error>`), its `fromDatabaseSchema` and its `schemas`.
- `modelConformance(name, subject)`: one test that `schemas` is non-empty with unique files,
  then per schema: `parse → format → parse` gives an equal AST and stable formatting; and
  `toDatabaseSchema → JSON → decodeDatabaseSchema → fromDatabaseSchema → toDatabaseSchema`
  returns an equal model, an empty `diffDatabases` and no planned procedure.
- `NativeTargets` (`skip: string | false`, `withTarget(body)`: runs `body` on a fresh, empty
  target) and `MigrationUnderTest<Ast, Plan, E>`: a `DialectUnderTest` with the driver's
  `executor` and its `targets`.
- `migrationConformance(name, subject)`: one test that `executor.dialect === dialect.name`, then
  per schema one test on a fresh target. Migration 1 (baseline `emptyDatabaseSchema ?? { tables: [] }`
  → schema, through `diffDatabases`, `planDatabaseMigration`, `lowerMigration`,
  `encodeMigration`) applies and checkpoints at `{ id: 1, sha256 }`. Migration 2 (schema →
  baseline, every decision answered `drop`) applies after that checkpoint. Each migration uses
  the other's encoded up SQL as its down SQL and hashes both texts. An altered down script
  is refused on apply and rollback without moving the checkpoint. Re-applying both executes nothing.
  With `executor.rollback`, rolling back migration 2 restores the schema's model. Without it, a test
  per schema is skipped with "executor has no rollback". A `skip` reason skips every native test; an empty
  `skip` string throws at registration.
- `migrationSource({ id, up, down, externals?, downExternals?, baselineCheckpoint? })`
  (`MigrationSourceInput`): a checksummed migration pair for a driver's own tests. `down` is the
  down SQL, or `{ reason }` for a down file that says it is unavailable.
- `ScriptPair` (`name`, script texts `a` and `b`) and `scriptPairs(directoryUrl)`: the
  `<name>.a.sql`/`<name>.b.sql` pairs of a directory, sorted by name; an unpaired or otherwise
  named `.sql` file throws.
- `checkReplay(subject, fixture)`: static replay of `migrationConformance`'s files 1 and 2
  through `parse` and `toDatabaseSchema` only
  ([ADR 0036](../../docs/adr/0036-script-semantics.md) Decision 8). File 1 gives the schema's
  model; files 1 and 2, parsed apart and joined by `combineSchemas` (required), give the baseline.
  Equality is core's `diffStructures`.
- `checkEquivalence(subject, pair)`: both scripts give equal structures.
  `checkDifference(subject, pair)`: both replay and the structures differ.
- `replayConformance(name, subject, notReplayableYet)`: `subject` is a `ReplayUnderTest`, a
  `DialectUnderTest` with optional `equivalences` and `differences` pairs. One test per schema
  (`<file>`) and pair (`equivalence/<name>`, `difference/<name>`). `notReplayableYet` maps such
  a fixture name to the slice expected to make it pass: a listed fixture must fail to parse, convert or compare (one
  that passes fails with "remove it from notReplayableYet"; any other error still fails), an
  unlisted one must pass, and a key naming no fixture fails.
  `registerReplayConformance(name, subject, notReplayableYet, register)` does the same through
  a `Register` function (`(name, { skip }, body) => void`) instead of `node:test`'s `test`.
- `snapshotOutputs(subject)`: the outputs of a subject's corpus, taken now, keyed
  `<file> format` (`format(parse(text))`), `<file> model` (model JSON) and `<file> restored`
  (`format(fromDatabaseSchema(model))`). `CoexistingDialect` is the part of `DialectUnderTest`
  it calls, declared with methods so that dialects with different AST types share one record.
- `coexistence(subjects, baselines?)`: one test that there are at least two subjects with
  schemas, one snapshot test per subject (equal to its `baselines` entry when given, e.g. taken
  before another dialect was imported), then two tests that interleave parse, format,
  `toDatabaseSchema` and `fromDatabaseSchema` across subjects, in declaration order and in
  reverse, and require every output to equal its snapshot byte for byte.

## Adopting it in a dialect

```ts
import {
  assertIndependent,
  captureIsolation,
  grammarConformance,
  modelConformance,
} from "@uncutsql/conformance";

// At module load, before other grammar instances exist.
const isolation = captureIsolation({ corpus: formatCorpus, sharedState });

grammarConformance("MyDialect", grammar, corpus, { data: ["lexicon"], trivia });
// `schemas` comes from the dialect's development-only `./conformance` export.
modelConformance("MyDialect", { dialect, fromDatabaseSchema, schemas });

test("instances are independent", () => {
  assertIndependent({ default: grammar, other: myGrammar() }, ["schema", "expression"]);
  isolation.assertUnchanged();
});
```

`libs/sqlite/tests/conformance.test.ts` uses `{ data: ["lexicon"], nested: ["lexical"] }`;
`libs/postgresql/tests/conformance.test.ts` uses `{ data: ["lexicon"], trivia }`.
