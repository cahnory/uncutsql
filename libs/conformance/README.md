# @uncutsql/conformance

Private, unbuilt conformance suite shared by the dialects
([ADR 0008](../../docs/adr-0008-shared-components-and-conformance-suite.md) Decision 3). It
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

## Adopting it in a dialect

```ts
import { assertIndependent, captureIsolation, grammarConformance } from "@uncutsql/conformance";

// At module load, before other grammar instances exist.
const isolation = captureIsolation({ corpus: formatCorpus, sharedState });

grammarConformance("MyDialect", grammar, corpus, { data: ["lexicon"], trivia });

test("instances are independent", () => {
  assertIndependent({ default: grammar, other: myGrammar() }, ["schema", "expression"]);
  isolation.assertUnchanged();
});
```

`libs/sqlite/tests/conformance.test.ts` uses `{ data: ["lexicon"], nested: ["lexical"] }`;
`libs/postgresql/tests/conformance.test.ts` uses `{ data: ["lexicon"], trivia }`.
