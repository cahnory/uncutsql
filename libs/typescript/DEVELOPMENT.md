# @uncutsql/typescript — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

This package owns the mapped TypeScript schema that generators consume. Its
application contract ID is `@uncutsql/typescript` and its current version is
`5` (see [Breaking changes](#breaking-changes)). Use the exported `typeScriptApplicationContract` for schema and plugin
metadata. The contract version is independent of the npm package version.
Implementation status lives in the [codegen roadmap](../../docs/roadmaps/codegen.md).

## Mapped schemas

A `TypeScriptApplicationSchema` carries mapped tables, identified unsupported
or unresolved relations, named type definitions and qualified diagnostics. Use
the supplied `propertyName` as the table or column property key. These keys
preserve original SQL spelling in v1. Catalog, schema, relation and column
identity fields retain the normalized keys for lookup and diagnostics. A
consumer that cannot represent the property keys faithfully reports a
diagnostic. Unsupported relations retain their original name, identity and any
known column names so consumers can report their omission.

Each column has a select value and separate insert and update policies. A write
with `allowed: false` has no value. A permitted insert has an omission policy of
`"required"` or `"allowed"`. Permitted updates are omittable because callers
can update a subset of columns. Use a `null` value node for a null-only domain,
or include it as a member of a union for a nullable domain. A required insert
can accept null, and an omittable insert can require a non-null value when
present. Omission belongs to the write policy.

The mapper records the sources of non-null representations in optional column
`notes`. The decoder requires a non-empty array of non-empty strings when the
field is present. Generators ignore it.

Value nodes describe primitives, `Uint8Array`, `Date`, literals, flat unions,
null, named references, external references, brands, arrays and objects. An
array's `element` and each object property's `value` are full value types, so
they carry their own `null` atom. Object properties are all required, keep
their order and have unique names. Numeric literals must
be finite. Named definitions and brand bases describe non-null domains.
Definitions are acyclic and each schema-local ID identifies one definition.
References use IDs, while the definition's name suggests a display alias.
Consumers can allocate distinct aliases for colliding display names. Dangling,
duplicate or cyclic definitions are invalid.

An external reference identifies an opaque type by module specifier and export
name, with `"default"` identifying the default export. The specifier must
resolve from the consumer's output. External references represent non-null
values and must also exclude `undefined`. If a consumer needs to establish
these guarantees and cannot do so for an opaque type, it reports a diagnostic.
Module specifiers and export names are import metadata.

Mapped tables and columns carry an optional, non-empty `comment`, copied from
the semantic contract ([ADR 0029](../../docs/adr/0029-postgresql-comments.md)
Decision 5). Both decoders refuse an empty string. The profile option
`comments` (default `true`, resolved as `ResolvedTypeScriptProfile.comments`)
drops them in the mapper, so generators have no option of their own.

**Limits and non-finite numbers** (contract version 3,
[ADR 0052](../../docs/adr/0052-type-limits.md) Decision 1). A `number` is finite
unless its `nonFinite` lists more values. A `limited` atom wraps a primitive, a
brand or a named brand with `TypeScriptLimits`. The mapper copies a numeric
domain's `nonFinite` onto the `number` mapped from it, kind policies included,
never for column overrides (Decision 4). On top-level `insert` and `update`
values it also wraps each primitive member in the limits of its domain
(Decisions 2 and 3, `domainLimits`), unless the profile option `limits` is
`false`. Members differing only by `nonFinite` and limits merge: the union of
`nonFinite`, and limits only when all are equal. A decimal with a negative scale
gets none, since the contract has no such scale.
The decoder checks that the limit fields fit the base primitive: for a primitive
or inline brand on the atom itself, and for a named reference in a filter over the
whole decoded document, which resolves the id in `namedTypes`. Unknown ids are
left to the missing-type errors of the renderers. `withoutLimits(value)` returns
a value with every `limited` atom replaced by its `value`, at any depth, for
consumers that only need the TypeScript type. `renderValueTypes` renders a
`limited` atom as its value and any `number` as `number`.

Generators attach a comment with `addJsDocComment(node, comment)`, which
changes the node in place through `ts.addSyntheticLeadingComment`; use a new
node for each position. It normalizes line endings to `\n`, strips trailing
spaces and surrounding blank lines, writes `*/` as `*\/` and escapes nothing
else. A missing or blank comment attaches nothing. This helper makes
`typescript` a runtime dependency of the package.

## Mapper profiles

`decodeTypeScriptMapperOptions` validates configuration. Pass its result and a
`SemanticDatabaseSchema` to `resolveTypeScriptProfile` to resolve selectors and
representation policies. The resolved profile supplies a non-null value policy
by column, operation and semantic kind. Pass the same semantic schema and
resolved profile to `mapTypeScriptValues` to run the value stage before brand
propagation.

Built-in defaults use conventional mode, JavaScript `number` for integers,
`Uint8Array` for binary data, and enabled branding. The `javascript` runtime uses
those defaults. The `bigint` runtime assumes integer values are exposed as
`bigint`. Both profiles assume the driver uses JavaScript `number` for real
values and `string` for text. Choose representations that agree with the
application's driver on reads and writes. JavaScript numbers represent integers
exactly throughout the safe integer range. Use a bigint-capable driver and the
corresponding profile or override when exact larger integers are required.

Conventional mode assumes values follow declared expectations, including for
columns where actual storage can differ. With a known absence of a declared
expectation it uses the possible value domains. Conservative mode uses the
exhaustive possible non-null domains for every column and combines their
configured runtime representations. Both modes assume the driver can read and
write the mapped representations under each operation's semantic policy. Use
operation-specific overrides when the driver expects inputs in a different
representation. Boolean, date, time, timestamp, decimal, JSON and opaque domains
require an explicit representation. An external type must exclude `null` and
`undefined` so the mapper can apply database NULL and omission policies.

Read nullability, explicit NULL on each permitted write and insert omission are
resolved independently. A required insert can accept `null`, and an omittable
insert can require a non-null value when supplied. When explicit SQL NULL
generates a value, the mapped write takes a non-null value. Omit an omittable
identity column to request allocation. Unknown or conditional facts that affect
the mapping produce qualified errors, including insert omission that depends on
an unresolved default expression. Use a qualified type override for an
operation whose runtime value representation is known to the application.

Explicit profile settings take precedence over the selected runtime. The
`types.integer` and `types.binary` settings provide runtime representations.
An entry in `types.byKind` can refine those representations or configure
another semantic kind. A column entry has the highest precedence. Within
each entry, `select`, `insert` and `update` take precedence over `value`, which
sets the common representation for that entry.

```json
{
  "runtime": "bigint",
  "mode": "conservative",
  "types": {
    "binary": {
      "kind": "external",
      "reference": { "exportName": "Buffer", "moduleSpecifier": "node:buffer" }
    },
    "byKind": { "timestamp": { "select": "Date", "value": "string" } }
  },
  "branding": { "namespace": "billing" },
  "columns": [
    {
      "selector": {
        "table": { "catalog": "main", "schema": null, "name": "accounts" },
        "key": "id"
      },
      "types": { "value": "number" },
      "branding": { "key": "account" }
    }
  ]
}
```

A `text` domain with `values` ([ADR 0028](../../docs/adr/0028-postgresql-enums.md)
Decision 6) maps to string `literal` atoms in order, deduplicated with the other
domains, before the `text` kind policy; a column override still comes first.
`types.allowedValues: "kind"` (default `"literals"`, resolved as
`ResolvedTypeScriptProfile.allowedValues`) ignores `values`. The mapper reads only
`values`, never a dialect. A value with no member that cannot be NULL is
`typescript-empty-domain`, with its path when nested. The input decoder refuses
repeated values with `invalid-input`.

Selectors use the relation name and column key from normalized semantic
identities. Omit a catalog or schema qualifier to match any value for that
qualifier. Use `null` to match its absence. Each selector must identify one
resolved column, and each column can have one configuration entry.

Value overrides accept `bigint`, `boolean`, `number`, `string`, `Date`,
`Uint8Array`, external references, objects of the form
`{ "kind": "literal", "value": "example" }` and flat unions of at least two
members. A binary runtime representation accepts `Uint8Array` or an external
reference. Explicit column operation overrides require a permitted write when
the permission is known.

Use `branding: false` for a global opt-out. With global branding enabled, a
column override can request a brand with `true`, opt out with `false`, or supply
a stable identity key with `{ "key": "account" }`. A namespace and column
brand requests require global branding.

The named `mapper` plugin runs value mapping and brand resolution together.
Single-column primary keys receive a brand. A foreign key inherits the
referenced identity through chains and shared primary/foreign keys. Composite
membership alone leaves the component types plain. A foreign key whose resolved
target is not in the semantic `relations` (an external table) passes on no
brand. Cycles need an unambiguous
root. Conflicting roots and incompatible mapped bases carry column diagnostics.

Limits wrap a brand. The policy compares and names bases with limits stripped,
then puts each write's own limits around the brand, so keys whose limits differ
share one named type. A write whose base is a union of several non-null members
loses its limits.

Bases differing only by `nonFinite` are compatible. The named type takes the base
of the column defining the brand; a use whose `nonFinite` differs gets an inline
brand of the same identity. `foldNonFiniteBrands(namedTypes)` turns such inline
brands back into the named reference for type output (`renderValueTypes`, hovers,
Kysely).

## Brand identity

The application contract carries `brand`, the phantom property a `Brand` keeps
its identity in: `{ kind: "string", name }` (the default, name
`"~uncutsql/brand"`) or `{ kind: "symbol" }` (`branding.property` and
`branding.propertyName` of the profile). Generators never write `Brand`
themselves: `brandStatements(contract.brand, alias)` gives the exported
declaration of a string key, or the type-only import of this package's `Brand`
and its re-export for the symbol. `renderValueTypes` returns them as `brand`
beside its imports. A string key is structural, so modules that declare it
alike, from any generator, give the same types without depending on this
package; the symbol makes every consumer depend on it.

```ts
export type Brand<Base, Identity extends string> = Base & { readonly "~uncutsql/brand": Identity };
export type AccountId = Brand<number, '["explicit","billing","account"]'>;
export type ParentAccountId = AccountId | null;
```

Use `createTypeScriptBrandIdentity` to encode a brand key. Automatic IDs use
the JSON tuple `["column", namespace, catalog, schema, relationKey, columnKey]`.
Explicit IDs use `["explicit", namespace, key]`. An absent namespace, catalog or
schema is encoded as `null`. Empty strings and punctuation retain their exact
meaning, and the two tuple tags keep automatic and explicit identities distinct.
Use a namespace for independent applications whose SQL identities can overlap.
Reuse an explicit key in the same namespace when identity should survive renames.

Display aliases do not affect assignability. Consumers must use the exact
identity string and compatible bases for equivalent brands. Apply a brand to the
non-null domain and union it with null at the value use site. Establish branded
values at a trust boundary where the application can justify the underlying
representation. A brand is compile-time typing and carries no runtime proof of
database existence.

```sh
pnpm --filter @uncutsql/typescript check
pnpm --filter @uncutsql/typescript build
```

## Type rendering

`renderValueTypes` prints mapped values as TypeScript compiler API nodes: type-only
imports, exported named type aliases and type nodes in input order, with reserved
names set aside. It returns a `Result` that fails with a `CodegenError`. Generators and mapper `describe` functions share it, so a hover
and a generated module write the same type. Its helpers (`allocateAlias`,
`quote`, `typeImport`, `union`) are exported for generators that print the same
modules; they order names with `compareCodePoints` from `@uncutsql/core/utils`. The renderer uses the `typescript` runtime dependency.

`printNode` prints one compiler node with the compiler's quoting rules. `printModule` prints a generated module: the generated-file header, then statement groups separated by a blank line, empty groups skipped, one trailing newline. `diagnosticError` builds the `CodegenError` a generator fails with for one error diagnostic.

`walkMappedModule` is the walk that generators of runtime modules share (Effect today, Zod next). Options: `prefix` (diagnostic code prefix), `schema`, `reserved` (names that seed the alias set), `renderValue(value, subjects, render)` (the generator's value switch, returning a `Result`; `render` recurses with the same subjects and the walk resolves `named` values itself, so the switch never sees one), `declareNamed(alias, rendered)` (statements for a named type) and `renderTable({ alias, columns, table }, render)` (a `Result` of the statements for a mapped table; `columns` are sorted). It returns a `Result` of `declarations` (ordered statement groups) and `tables` (sorted mapped tables with their aliases).

- Named types sort by id with `compareCodePoints` and get `allocateAlias` names, then mapped tables sort by `propertyName`; each table's columns sort by `propertyName` and the table gets its alias after the named types.
- A named type is rendered once, with the subjects of its first use, and its group comes before the group of the table that first uses it. Unused named types follow all tables in id order, with no subjects.
- Errors are `diagnosticError`s coded `${prefix}-duplicate-type`, `-missing-type`, `-cyclic-type` (subjects: the use site, none for duplicates), `-duplicate-table` (the relation) and `-duplicate-column` (the column).

The expression builders are `literalExpression` (negative numbers, `-0` and negative bigints as a prefix minus; no finiteness check, which `renderValueTypes` and the generators do themselves), `computedEntry` (a computed string-literal key that defines an own property even for `__proto__`), `objectLiteral` (multiline when non-empty), `constStatement` and `namedImport`. `renderValueTypes` reuses `literalExpression` for the sign logic.

## Limit checks

Runtime generators print `decimal` limits with these builders and keep no copy of
their own ([ADR 0052](../../docs/adr/0052-type-limits.md) Decisions 3 and 7):

- `decimalPattern(digits, scale)`: the `RegExp` for decimal strings, in plain notation only.
- `fitsDecimalDeclaration()`: the module-local `const fitsDecimal` statement, for decimals
  as `number`. It passes non-finite numbers. A module declaring it must reserve
  `fitsDecimal` and must not shadow `Math`, `Number` or `String`.
- `fitsDecimalCall(digits, scale)`: the `fitsDecimal(digits, scale)` expression.
- `basePrimitive(value, namedValues)`: the primitive under a limited value, through brands and
  named types, which selects each limit's check.

`tests/limit-values.ts` is the table both runtime generators are tested against:
`limitSchema` (a version-3 schema with one table of omittable inserts) and `limitRows`
(`{ column, value, accepted }`). Workspace tests import it as
`@uncutsql/typescript/limit-values`; the published package does not export it.

## Descriptions

`mapper.describe` returns a `Result`. It looks up semantic identities in the mapped schema and renders
column select, insert and update types or a table's select row type. It includes
the type-only imports and named declarations those types use. An omittable
insert adds `undefined` and a prohibited write renders as `never`. Unmapped
relations report their diagnostic messages or their status and kind.

`ResolvedTypeScriptProfile.resolveValueType` supplies the source alongside the
representation. Notes list the distinct sources in precedence order and share
one line when all permitted operations use the same sources. See
[ADR 0043, Decision 1](../../docs/adr/0043-mapper-types-in-the-editor.md#decision-1--mappers-describe-their-own-output).

## Breaking changes

**Contract version 5 ([ADR 0077](../../docs/adr/0077-sqlite-attached-and-virtual-tables.md) Decision 12).**
A mapped table's `kind` is `"table"` or `"virtualTable"`, an unsupported relation may be a
`"virtualTable"`, and a mapped table gains the optional `hiddenColumns`
(`TypeScriptHiddenColumn`: the columns `SELECT *` does not return, with a `select` value and no
insert or update; a key may name one). Every hidden column is kept. `select` is absent, with no
diagnostic, only when the column's domain is `opaque` and the profile gives `opaque` no
representation (`types.byKind.opaque` or a column override); any other hidden column that cannot be
mapped is an error, as a visible one. The decoder and `makeTypeScriptFileGenerator` accept version 5
only.

**Contract version 3 (LIM-03, [ADR 0052](../../docs/adr/0052-type-limits.md) Decision 1).**
`TypeScriptNonNullValueAtom` gains `{ kind: "limited", limits, value }` and the
`number` primitive gains `nonFinite`, with the exported `TypeScriptLimits` and
`TypeScriptNonFinite`. A consumer that switches over every value kind must handle
`limited`. The decoder and `makeTypeScriptFileGenerator` accept version 3 only.

**Write limits (LIM-04, ADR 0052 Decisions 2, 3 and 6).**
`ResolvedTypeScriptProfile` gains the required `limits`. Mapped `insert` and
`update` values may be `limited` atoms. The mapper input decoder now keeps a text
domain's `maxLength` and `class`, and refuses a `maxLength` that is not a positive
integer.

**Mapper descriptions (ETS-05, [ADR 0043](../../docs/adr/0043-mapper-types-in-the-editor.md) Decision 1).**
`ResolvedTypeScriptProfile` gains the required `resolveValueType(identity, operation, kind?)`, which returns the representation and its source. `TypeScriptColumn` gains the optional `notes`. The application contract stays at version 2.
`renderValueTypes` and `RenderedValueTypes` are now exported by @uncutsql/typescript and no longer by @uncutsql/generator-kysely.

**Comments (PGA-09-8, [ADR 0029](../../docs/adr/0029-postgresql-comments.md) Decision 5).**
`ResolvedTypeScriptProfile` gains the required `comments`.

**Allowed values (PGA-04-9, [ADR 0028](../../docs/adr/0028-postgresql-enums.md) Decision 6).**
MySQL `enum` and DuckDB `ENUM` columns generate string literal unions instead of
`string`. `types.allowedValues: "kind"` keeps the previous output.
`ResolvedTypeScriptProfile` gains the required `allowedValues`. A foreign key
whose enum members differ from those of the branded key it references now reports
`typescript-incompatible-brand`. The application contract stays at version 2.

**Contract version 2 (DIA-14-26, [ADR 0015](../../docs/adr/0015-duckdb-semantic-resolution.md) Decision 5).**
`TypeScriptNonNullValueAtom` gains `{ kind: "array", element }` and
`{ kind: "object", properties }`, with the exported `TypeScriptObjectProperty`
(`name`, `value`). A consumer that switches over every value kind must handle
both. `typeScriptApplicationContract.version` is `2`. The decoder accepts
versions 1 and 2, normalizes the decoded `contract` to version 2, and refuses a
repeated property name with `invalid-input`. `makeTypeScriptFileGenerator`
declares `versions: [1, 2]`. Generated files contain no version, so a schema
without arrays or objects renders unchanged.

## Roadmap

- [x] TypeScript mapping profiles, operation types and canonical key brands. See the [code generation milestones](../../docs/roadmaps/codegen.md).
