# ADR 0002 — Multi-dialect grammar composition

**Accepted. The DIA-02 decision gate passed on 2026-11-29** (all of G1–G7 hold; measurements and pass/fail table in the [DIA-02 notes](dialects-poc.md#dia-02-decision-gate)). The [multi-dialect roadmap](../ROADMAP.dialects.md) owns implementation status. This decision is based on the source at `d9e2ab3`, the [dialect source audit](dialects-audit.md) and the [performance baseline](dialects-baseline.md). Effect stays the runtime foundation. This ADR does not reopen that decision.

## Context

A derived dialect must be able to replace, add or remove a grammar rule, and every dependent rule and inferred AST type must pick up the change (roadmap invariants 2, 3 and 6). Today that is not possible without copying modules. The audit finds:

- **Parents import finished constants.** Every step of `Expression → ColumnConstraint → ColumnDefinition → CreateTableStatement` is a module-level constant. `checkColumnConstraint`, `defaultColumnConstraint` and `generatedColumnConstraint` import the `expression` constant. `columnConstraint` (`libs/sqlite/src/codecs/column-constraint.ts:15`) imports eight constraint constants. `columnDefinition` (`codecs/column-definition.ts:55`), `tableDefinition` (`codecs/table-definition.ts:29`) and `createTableStatementBodyGrammar` (`codecs/create-table-statement.ts:54`) do the same one level up ([audit §1.7–1.8](dialects-audit.md#17-codecs-ddl)). Factories exist, but only where a child expression or query is needed: the expression sub-rules (`caseExpression(expression)`, `functionCall(expression)`, …) and the query family (`query(expression, context)`, `selectCore`, `fromClause`, `withClause(query)`) ([audit §1.5–1.6](dialects-audit.md#15-codecs-expressions)).
- **Overrides cost whole subgraphs.** The reverse import closure of a replaced rule is 52 + 13 modules for identifier quoting, 50 + 13 for reserved keywords, 16 + 13 for type names, 14 + 12 for the whole expression, 15 + 12 for one primary form such as `functionCall`, and 3 + 8 for the column constraint set ([audit §3](dialects-audit.md#3-likely-override-points-for-a-second-dialect)). The `operators/` layer itself depends on identifiers (`operators/named-constraint.ts`, `operators/window-keyword.ts`), and `lexeme` imports the SQLite `trivia` constant, so trivia reaches essentially every codec.
- **Types do not follow a derived dialect.** `Codec<A, E, R>` (`libs/codec/src/model.ts:40`) is invariant in `A` because `encode` takes `A`. Inferred aliases such as `ColumnConstraint = Value<typeof columnConstraint>` are bound to the SQLite constant. The parent interfaces `ColumnDefinition`, `TableDefinition`, `CreateTable` and `Statement`, and the closed unions `Expression` (`codecs/expression/types.ts:181-200`) and `Query` (`codecs/query/types.ts`), are written by hand. `encodeExpression` (`codecs/expression.ts:110`), `precedenceOf` (`:81`) and `isConstant` (`codecs/column-constraint/default-column-constraint.ts:19`) have `default` branches that silently accept unknown tags ([audit §4](dialects-audit.md#4-where-ast-types-come-from-and-whether-extensions-propagate)).
- **Cycles are resolved ad hoc.** `libs/codec/src/combinators.ts` has no `lazy` combinator. Cycles are broken by passing `ExpressionAt` or `Codec<Query>` parameters, or by building codecs inside `make` callbacks: `nestedQuery` and `nestedSources` (`codecs/query/table-source.ts:24-32`), `nested` (`codecs/query/query.ts:37-43`), and `readPrimary`/`encodeExpression`, which rebuild `caseExpression(at(0))` and the other sub-rules on every call. Grammar instances are not memoized ([audit §2](dialects-audit.md#2-recursive-rules-and-how-their-cycles-are-resolved)).
- **There is no shared runtime state to fight.** Every codec has `R = never`. No rule reads a service or a registry. Module-level state is limited to keyword `Set`s built once at load (`lexer/keywords.ts:2,17,29` and private copies), which nothing mutates afterward ([audit Integration §6](dialects-audit.md#6-module-level-mutable-state)).

## Decision 1 — Composition mechanism: typed factories and a per-dialect assembly

Grammar rules are **factories with explicit, typed parameters**, generalizing the existing `caseExpression(expression)` and `functionCall(expression)` pattern to every rule a dialect may need to replace. A rule factory receives each child rule it depends on as a parameter and imports only dialect-neutral combinators from `@uncutsql/codec` and lexical helpers that are not override points. Each dialect has one **assembly function**, its composition root, which calls the factories in dependency order and returns a frozen record of codecs. Published SQLite codecs such as `expression` and `createTableStatement` become fields of one default assembly (DIA-03 roadmap item "with the published codecs as one instance").

A derived dialect calls the base assembly with **override hooks**. Each hook receives the base value for one override point and returns the replacement. Sets of alternatives (column constraints, table constraints, primary expression forms, statement kinds) are exposed as plain member records, so adding, removing or replacing a member is an object spread or omission over the base record and later base additions are inherited. The base assembly then builds every parent from the replaced value. Nothing is mutated, nothing is registered and each call produces an independent grammar.

Design target, to be confirmed by DIA-02 (names are illustrative):

```ts
// @uncutsql/sqlite: a rule factory, generic in its children.
// The body is today's columnEntries/columnWithLabel/columnDefinition.
export declare const columnDefinition: <C>(rules: {
  readonly constraint: Codec<C>;
  readonly name: Codec<string>;
  readonly typeName: Codec<string>;
}) => Codec<ColumnDefinition<C>>;

// @uncutsql/sqlite: the composition root. It returns a frozen record with
// expression, query, columnConstraint, columnDefinition, tableDefinition,
// createTableStatement and schema, each built from the hooks' results.
export declare const sqliteGrammar: <
  Self = Expression,
  Constraints extends ConstraintMembers = SqliteColumnConstraintMembers,
>(
  overrides?: SqliteGrammarOverrides<Self, Constraints>,
) => SqliteGrammar<Self, Constraints>;

// The published codecs are the fields of the default instance.
export const grammar = sqliteGrammar();

// Test-only mini-dialect: one explicit type argument at the recursion knot.
const mini = sqliteGrammar<MiniExpression>({
  primaryExpressions: (base, self) => ({ ...base, ArrayExpression: arrayExpression(self) }),
  columnConstraints: ({ Collate: _removed, ...base }) => ({
    ...base,
    Comment: commentColumnConstraint,
  }),
});
```

Alternatives considered:

| Alternative                                                                                            | Assessment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep module constants; derived dialects copy affected modules                                          | Rejected. Violates invariant 2. The audit's closures (52 + 13 modules for quoting, 14 + 12 for the expression) are the size of each fork.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Rules as Effect services in the `R` channel (one `Context` tag per rule, resolved at decode time)      | Rejected. Every parent codec would carry the union of its descendants' tags in `R`, because `Codec` unions requirements across both directions ([architecture](architecture.md#the-codec-boundary)). A tag fixes its service type, so a derived service could not change `A` and type propagation (Decision 2) would still need generics. The plugin boundary casts to `Dialect<unknown, unknown>` with `R = never` (`libs/cli/src/plugins.ts:67-71`), so services would have to be provided anyway before export, which is what an assembly does at no runtime lookup cost. No benefit was identified that factories lack. Invariant 4 requires one to be shown. |
| Global or module-level rule registry (string keys, mutated by derivatives)                             | Rejected. Violates invariants 3 and 5. Two dialects loaded in one process share the Node module cache ([audit §6](dialects-audit.md#6-module-level-mutable-state)), so a mutation leaks between them. Rules looked up by string lose their types.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Class inheritance (`class PgGrammar extends SqliteGrammar`, rules as overridable methods using `this`) | Rejected. Late binding through `this` propagates overrides at runtime, but the override's signature must stay assignable to the base method. Since `Codec` is invariant in `A`, an override cannot widen the AST type, and `createTable()` keeps returning the base `Codec<CreateTable>`. The dependency graph also becomes implicit.                                                                                                                                                                                                                                                                                                                             |
| Open fixpoint record (`(self: Rules) => Rules` overlays)                                               | Not adopted as the public mechanism. Propagation and recursion are natural, but TypeScript cannot infer the type of `self`, so every overlay needs the full final record type declared up front. The assembly keeps the useful part: a self reference at genuine recursion knots only (Decision 3).                                                                                                                                                                                                                                                                                                                                                               |
| Grammar generated from a specification                                                                 | Out of scope. It would replace the codec combinators and their bidirectional guarantees rather than compose them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Override points are introduced where a real or test dialect needs them, starting with the chain in [the proof of concept](#proof-of-concept-dia-02). Leaf rules with no plausible variation (`literal`-based punctuation, `repeat`) stay direct imports. The keyword `Set`s become inputs of the identifier factories in DIA-03, built per assembly or frozen, so no assembly can observe another's keyword changes.

## Decision 2 — Type propagation

Parent AST types become **generic in the child types they contain**, with the SQLite type as the default argument, and parent factories are generic in their children's value types:

- `ColumnDefinition<Constraint = ColumnConstraint>`, `TableDefinition<Column = ColumnDefinition, Constraint = TableConstraint>`, `CreateTable<Definition = TableDefinition>`, `CreateTableStatement<…>` and `Statement<…>` replace today's hand-written closed interfaces (`codecs/column-definition.ts:24`, `codecs/table-definition.ts:14`, `codecs/create-table-statement.ts:29,33`, `libs/sqlite/src/schema.ts:20`).
- `columnConstraint(members)` keeps computing its type from the member record through `taggedUnion` and `Value` (`libs/codec/src/combinators.ts:149`, `model.ts:48`), as `columnConstraint` already does today. Parents never name a concrete constraint type: `columnDefinition<C>(rules)` returns `Codec<ColumnDefinition<C>>`, `tableDefinition` returns `Codec<TableDefinition<…>>`, and so on up to the statement. The derived AST type is therefore read back with `Value<typeof mini.createTableStatement>` and contains the derived constraint member, without casts.
- Recursive families take their own type as a parameter. Expression node interfaces become generic in the child expression type (`BinaryExpression<Self>`, `CaseExpression<Self>`, …), giving `SqliteExpressionNode<Self>`. SQLite's `Expression` stays the closed fixpoint `type Expression = SqliteExpressionNode<Expression>`, and the query types (`codecs/query/types.ts`) become generic in the same `Self`. A derived dialect declares its fixpoint once, `type MiniExpression = SqliteExpressionNode<MiniExpression> | ArrayExpression<MiniExpression>`, and passes it as the assembly's single explicit type argument. TypeScript cannot infer a recursive type, and today's code already annotates `expression: Codec<Expression>`. An explicit type argument or annotation at a recursion knot is not a cast. Everything above the knot stays inferred.
- Tag-dispatching code becomes total over the actual member set. Encoders dispatch through the member record that also built the decoder (the `taggedUnion` encoder already selects by `_tag`), not through a `switch` with a fallback. Classifications that depend on the tag, namely `precedenceOf` and `isConstant`, become data supplied with each member, so a new member that forgets them fails to compile instead of falling through to `literalValue.encode` or `return true`.
- Code outside the grammar (`migration.ts`, `rebuild.ts`, `database.ts`, `schema-identity.ts`, `procedures.ts`, `language-service.ts`) keeps importing the SQLite defaults. Default type arguments mean these imports and the published types do not change. A derived dialect's lowering is written against its own AST types.

`E` and `R` follow the same rule: factories that accept child codecs preserve the children's `Errors` and `Requirements` through the existing combinators. Every SQLite rule has `R = never` today, and the exported `Dialect` must keep `R = never` at the plugin boundary.

## Decision 3 — Recursion

Each recursion knot is tied **once per assembly** by a new dialect-neutral combinator in `@uncutsql/codec`: `lazy<A, E, R>(thunk: () => Codec<A, E, R>): Codec<A, E, R>`. It defers the thunk to the first `decode` or `encode`, built on `make`'s suspension (`libs/codec/src/model.ts:53`), and memoizes the result in the returned instance. The memo lives in a closure created by the assembly call. It is neither module-level nor shared, so invariant 5 holds.

- **Expression ↔ query.** Inside the assembly, `const expression: Codec<Self> = lazy(() => expressionRule({ primaries, operators, query }))` and the query codecs are `lazy(() => queryRule(expression, context))`, with one instance per `ResultColumnContext` actually used (`"result"`, `"schema"`, `"cte"`, `"from-subquery"`). The subquery forms (`subqueryExpression`, `existsExpression`, `parenthesizedExpression`, `readIn`/`encodeIn`) receive the query codec as a parameter instead of importing `query` (`codecs/expression/subquery-expression.ts:9,18`, `in-expression.ts:35,83`). An overridden expression therefore reaches every subquery, every DDL use (CHECK, DEFAULT, GENERATED, index terms, trigger WHEN) and every query clause, because they all receive the assembled instance.
- **Precedence climbing.** `ExpressionAt` stays a parameter (`codecs/expression.ts:163`, `unary-expression.ts:10`). The primary list, the operator tables and the infix helpers become inputs of the expression factory, and the per-precedence codecs are memoized within the assembly. `readPrimary` and `encodeExpression` stop calling sub-rule factories on every decode or encode.
- **Query internals.** `nestedQuery`, `nestedSources` and the CTE `nested` codec (`codecs/query/table-source.ts:24-32`, `codecs/query/query.ts:37-43`) are replaced by `lazy` references to the assembly's own instances. Today these rebuild `query(…)` or `fromClause(…)` for every nested read. `withClause(query)` and `commonTableExpression(query)` already take the query as a parameter and keep that shape.
- **Module imports.** Rule modules stop importing each other's codecs at the cycle edges. That also removes the load-time import cycle `query.ts → select-query.ts → from-clause.ts → table-source.ts → query.ts` ([audit §1.6](dialects-audit.md#16-codecs-queries)), which is safe today only because each module refers to the others inside factory bodies.

Rule: grammar construction happens in the assembly, not inside `decode`/`encode` callbacks. `lazy` is used only on genuine cycle edges. Constructing a grammar runs no decoder and terminates even if a hook is recursive.

## Decision 4 — Package boundaries

- **Dependencies point toward foundations.** `@uncutsql/codec` stays dialect-neutral and gains only generic combinators (`lazy`). A dialect package depends on `@uncutsql/codec`, `@uncutsql/core` and Effect only. This is the current SQLite manifest, enforced by `scripts/check-codegen-boundaries.ts`, which limits `sqlite` to `["codec", "core"]` ([audit Integration §3](dialects-audit.md#3-the-libssqlite-driver-boundary)). DIA-04 adds the same rule for `postgresql` in that script.
- **Base dialects never know their derivatives.** A base package exports its factories, member records and assembly function. It never imports, tests for or branches on a derived dialect. The DIA-02 mini-dialect is a test fixture of the composition API. It imports only the public grammar entry point, exactly as an external derivative would. Production SQLite source must not reference it.
- **No speculative family packages.** Shared family components (for example a SQL-standard expression core) are extracted only when two real implementations use them identically (DIA-08). Until then PostgreSQL implements its rules independently with the same factory pattern (DIA-04: "depending only on core and codec").
- **Dialects do not import drivers.** Today no dialect code depends on `@uncutsql/sqlite-driver`, and the dependency points one way: driver → dialect ([audit Integration §3](dialects-audit.md#3-the-libssqlite-driver-boundary)). Execution envelopes, transactions and provider restrictions stay in driver or provider packages.
- **Core stays dialect-neutral.** Grammar composition lives entirely in codec and dialect packages. The `Dialect` contract (`libs/core/src/dialect.ts:9`) needs no change for DIA-02 or DIA-03: a derived dialect exports a `Dialect` record built from its own assembly. Core continues to treat `Ast` and `PhysicalPlan` as opaque and never interprets SQL text, type names or dialect identifiers ([audit Integration §1](dialects-audit.md#1-the-dialect-contract)).
- **Out of scope.** A universal grammar registry or plugin system, and cross-dialect conversion. Composition belongs to the consumer, as with the CLI's plugin wiring ([ADR 0001](adr-0001-schema-code-generation.md#package-and-effect-boundaries)).

## Decision 5 — Conformance testing

Every assembly, base or derived, passes the same checks. DIA-02 introduces them for the converted chain, and DIA-08 turns them into the reusable per-dialect suite.

1. **Round-trip symmetry for every rule.** A table-driven harness takes an assembly and a fixture corpus keyed by rule name. For each fixture it checks `decode → encode → decode` equality and formatting stability (`format(parse(format(x))) === format(x)`, as the baseline script does). The harness enumerates the assembly's record and fails if a rule, including an added or replaced one, has no fixture. Each rule also needs at least one rejected input.
2. **JSON restoration.** Decoded ASTs survive `JSON.parse(JSON.stringify(ast))` and encode to the same text. Dialects with a model also pass the existing chain: `toDatabaseSchema → JSON → decodeDatabaseSchema → fromDatabaseSchema` with an empty diff and plan ([ADR 0001 verification](adr-0001-schema-code-generation.md#verification), `libs/sqlite/tests/database.test.ts`).
3. **Coexistence.** One test process assembles SQLite and the mini-dialect, plus two independently overridden mini-dialect instances, then interleaves parses and formats. SQLite output for the full SQLite corpus is byte-identical before and after the derived assemblies are built. SQLite rejects mini-only syntax, and each mini instance accepts only its own additions. Assembled records are frozen, and no exported module-level `Set` or object is written.
4. **Compile-only checks** in each package's `tests/types.typecheck.ts` (the existing convention in `libs/codec/tests` and `libs/sqlite/tests`): the derived member appears in `Value<typeof mini.createTableStatement>` at the column-constraint position, the removed member does not, a derived codec is not assignable where the SQLite codec is expected (`@ts-expect-error`), and a member without its precedence or constant classification fails to compile.
5. **Behavior preservation.** Existing SQLite tests stay unchanged apart from additions. The native SQLite oracle tests, the demo and the language-service tests keep passing.

## Decision 6 — Performance

Baseline ([dialects-baseline.md](dialects-baseline.md), commit `7ff3186` with the `ParseError` fix from `b87a5a1` applied, Node v24.22.3, Apple M1 Pro):

| Input                          | Parse median | Format median | `analyzeSchema` median |
| ------------------------------ | ------------ | ------------- | ---------------------- |
| Demo schemas (8 files)         | 0.9–5.6 ms   | 0.16–0.50 ms  | 0.8–5.8 ms             |
| Synthetic, 25 tables (31 KB)   | 367 ms       | 21 ms         | 367 ms                 |
| Synthetic, 200 tables (257 KB) | 2,937 ms     | 176 ms        | 2,962 ms               |

Reproduce with `pnpm bench:dialects` (the full run takes about 40 seconds). The reduced gate configuration is `node scripts/bench/dialect-baseline.ts --tables 25 --synthetic-runs 3 --synthetic-warmup 0`. Parsing dominates and scales linearly, and `analyzeSchema` latency is essentially parse latency. This ADR forbids making it worse.

The first baseline, at `97481a0`, measured a superlinear parse (93,901 ms for 200 tables). Its cause was the cost of discarded `ParseError` values, not the grammar, and `b87a5a1` removed it. See the history section of the baseline.

Type-checking baseline, recorded for this ADR at `d9e2ab3` with TypeScript 5.9.3 (`npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` from `libs/sqlite`): 32,858 types, 62,691 instantiations, check time 0.73 s, total 1.65 s. Instantiation counts are deterministic, so they are the primary type-cost metric. Times are indicative.

Building rules once per assembly and memoizing knots (Decision 3) removes today's per-call reconstruction. It is expected to be neutral or positive at runtime, but the gate measures this rather than assuming it.

## DIA-02 go/no-go criteria

DIA-03 proceeds only if every criterion holds. Otherwise this ADR is revised, recording which criterion failed and why. Each measurement is taken before and after the DIA-02 change on the same machine, and the before figures are recorded in the [DIA-02 notes](dialects-poc.md) next to the numbers above.

| #   | Criterion       | Measure and threshold                                                                                                                                                                                                                                                                                                              |
| --- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | Type inference  | The compile-only checks of Decision 5 pass. The converted chain and the mini-dialect fixture contain no `as` assertion, `any`, `@ts-ignore` or non-null assertion introduced by DIA-02. The only explicit type arguments are the recursion self types (Decision 2).                                                                |
| G2  | Type-check cost | `libs/sqlite` instantiations at most +50% and check time at most +50% over the pre-change measurement. No "excessively deep" or "possibly infinite" errors, and editor hover on `Value<typeof mini.createTableStatement>` resolves to the named types.                                                                             |
| G3  | Recursion       | Expression ↔ query is tied with `lazy` inside the assembly. A mini-only expression form parses and formats inside a subquery inside a CHECK constraint (`CHECK (x IN (SELECT ARRAY[1, 2]))`). No rule factory on the converted chain runs inside a `decode`/`encode` callback, which a test checks with an instrumented factory.   |
| G4  | Symmetry        | The round-trip harness covers every rule of both assemblies and passes. The existing SQLite suite passes unmodified.                                                                                                                                                                                                               |
| G5  | Coexistence     | The coexistence test of Decision 5 passes.                                                                                                                                                                                                                                                                                         |
| G6  | Runtime         | Demo rows: the sum of parse medians and the sum of format medians are each at most +10%, and no single demo median exceeds +25%. Synthetic 25 tables (3 runs): parse and format medians at most +15%. Building one assembly costs at most 10 ms median over 30 runs. Larger deviations require an explanation and an ADR revision. |
| G7  | Boundaries      | `pnpm check` passes, including `scripts/check-codegen-boundaries.ts`. No SQLite production module references the mini-dialect, and no package gains a dependency.                                                                                                                                                                  |

**Gate outcome (2026-11-29): go.** Every criterion holds; see the [gate record](dialects-poc.md#dia-02-decision-gate). Points recorded there for DIA-03:

- G2: instantiations +41.0 % and check time +46.5 % (median of five runs, noisy). The margin is small, so DIA-03 re-measures as it converts more rules. `createTableStatement` is a document, to which `Value<>` does not apply; the hover check reads its decoded type and `Value<typeof mini.createTableStatementGrammar>`, which resolve to named types.
- G1: three redundant explicit `<Members>` arguments forward an enclosing type parameter and can be removed. The mini fixture states its recursion self type as `PrimaryExpressionsOverride<MiniExpression>` instead of `sqliteGrammar<MiniExpression>(…)` (Decision 2's form keeps SQLite's constraint type).
- G4: nine existing tests replaced the internal `defaultColumnConstraint` import with `grammar.columnConstraints.Default`; their inputs and assertions are unchanged.
- G6: runtime improved (demo parse −41.7 %, synthetic parse −47.7 %), and building one assembly takes about 0.3 ms.

## Proof of concept (DIA-02)

**Chain to convert.** `Expression → ColumnConstraint → ColumnDefinition → TableDefinition → CreateTableStatement → Statement`, the audit's main chain ([audit §1.8](dialects-audit.md#18-main-chains)). Concretely:

1. `libs/codec`: add `lazy` and its tests.
2. Expression: turn the private `at`, `readPrimary`, `encodeExpression` and `precedenceOf` (`codecs/expression.ts:53,81,110,163`) into an exported factory over a primary-member record, the infix helpers and an injected query codec. Make the `Expression` node types generic in `Self`, and the query types generic in the expression.
3. Column constraints: turn `checkColumnConstraint`, `defaultColumnConstraint` and `generatedColumnConstraint` into factories of `expression`. Make `isConstant` member data, and expose `sqliteColumnConstraintMembers(expression)`. Turn `columnConstraint` into a factory over the record.
4. `columnDefinition`/`columnWithLabel`, `tableDefinition`, the `createTableStatement*` constants and `schemaGrammar` become generic factories over their children (`checkTableConstraint` follows `checkColumnConstraint`).
5. Add a `sqliteGrammar` assembly that builds this chain. The existing exported constants are re-exported from the default instance, so published names and behavior do not change. Rules outside the chain (identifiers, type names, CREATE INDEX/VIEW/TRIGGER) keep importing the default instance's `expression` until DIA-03.

**Test-only mini-dialect** (`libs/sqlite/tests/fixtures/`, public grammar entry point only):

- **adds** a column constraint `COMMENT '<text>'` (tag `Comment`), which proves addition and inference up to `CreateTableStatement`;
- **removes** the `Collate` column constraint, which proves removal and that the removed tag leaves the type;
- **adds** a primary expression `ARRAY[<expr>, …]` (tag `ArrayExpression`) whose elements are the derived expression, which proves recursion and that the override reaches DEFAULT, CHECK, GENERATED and subqueries.

Identifier quoting is deliberately not the PoC override. Its 52 + 13-module closure crosses the `operators/` and lexer layers, so it belongs to DIA-03.

## Roadmap validation

Where the audit gives evidence, the provisional ordering and relative effort figures in the [roadmap](../ROADMAP.dialects.md#milestones) are confirmed or qualified as follows:

- **DIA-02, medium–high: confirmed.** Every step of the PoC chain is a constant with a hand-written parent type (audit §1.8, §4). The expression internals are private, and three tag switches need to become member data. Making the expression and query types generic in `Self` is the largest single item.
- **DIA-03, high: confirmed.** Identifier, keyword, trivia and operator override points each reach 49–52 grammar modules plus 13 others (audit §3). The `operators/` layer depends on identifiers, and the keyword `Set`s are module-level inputs.
- **DIA-03 before DIA-04: confirmed, with a qualification.** PostgreSQL depends only on core and codec and implements its rules independently, so it does not need SQLite's refactored codecs. It does need the factory pattern that DIA-02 validates, and the precedence and recursion machinery that DIA-03 makes reusable. Parts of DIA-04 that share nothing with SQLite (namespaces, `toDatabaseSchema` with real schemas) could start after the DIA-02 gate if scheduling requires.
- **DIA-06, medium: supported.** The semantic vocabulary contains no SQLite term, and the mapper and generators contain no dialect reference (audit Integration §4). PostgreSQL work is confined to a new resolver.
- **DIA-07: supported, with added input.** `supportsDropGuards` is the only capability flag (audit Integration §1). The CLI also assumes `--` line comments in migration headers (`libs/cli/src/workflow.ts:85,103-126`), and the SQLite driver depends on SQLite's `BEGIN`/`COMMIT` envelope (`libs/sqlite-driver/src/script.ts:21-27`). DIA-07 should cover both.
- **DIA-09, medium: plausible but at risk.** The extension statically imports the SQLite language service, checks the exact `"@uncutsql/sqlite"` specifier, and maps SQLite statement tags. The `Dialect` contract exposes no source-map or symbol operation (audit Integration §5), so DIA-09 needs a new optional capability across core, CLI loading and the extension. The baseline also shows tens of kilobytes already take seconds, which is a latency limit independent of dialects.
- **DIA-01, medium: confirmed** by this task.
- **Not validated:** MySQL, MariaDB, DuckDB, D1 and libSQL effort and ordering. The audit has no evidence on them. D1 constraints remain hypotheses until DIA-12.

## Consequences

- SQLite rules gain generic signatures and the assembly becomes the single place where the grammar is wired. Reading one rule means reading its parameters rather than its imports.
- Published SQLite names and types stay stable through default instances and default type arguments. Breaking changes, if DIA-03 needs any, are documented there.
- Derived targets (D1, libSQL, MariaDB) are expressed as override hooks over their base assembly, never as copies.
- If G1, G2 or G6 fail, the fallback to evaluate is a narrower generic surface: generics only on member-record override points, with fixed `Self` types for recursion. This ADR is then revised before DIA-03.
