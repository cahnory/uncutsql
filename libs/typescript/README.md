# @uncutsql/typescript

This package owns the mapped TypeScript schema that generators consume. Its
application contract ID is `@uncutsql/typescript` and its initial version is
`1`. Use the exported `typeScriptApplicationContract` for schema and plugin
metadata. The contract version is independent of the npm package version.
Implementation status lives in the [codegen roadmap](../../ROADMAP.codegen.md).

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

Value nodes describe primitives, `Uint8Array`, `Date`, literals, flat unions,
null, named references, external references and brands. Numeric literals must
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

## Brand identity

Install `@uncutsql/typescript` where generated types are consumed. Consumers
share the same nominal declaration through a type-only import.

```ts
import type { Brand } from "@uncutsql/typescript";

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
