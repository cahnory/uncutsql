# @uncutsql/generator-effect — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Generate an Effect SQL model class for each mapped table. Select this package as a generator plugin with an `@uncutsql/typescript` mapper profile. The default artifact is `models.ts`. Set `options.fileName` to choose a different path relative to the output directory. See the [configuration and repository example](../../docs/codegen.md#effect-sql-quick-start).

Each class is a select schema. Its `.insert` and `.update` schemas preserve the mapper's required fields, defaults, nullability and computed-column write restrictions. The exported `tables` object looks up each class by mapped table name. Key types share their brand with Kysely outputs using the same mapper profile. Opaque external TypeScript types produce a diagnostic because they do not supply a runtime schema.

The module is built from `typescript` factory nodes and printed by the compiler printer, which owns quoting, escaping and layout.

The generator targets Effect 4.1.4. Use the classes with `SqlModel.makeRepository`, passing the table name and its identifying column. Supply the ID when calling the repository's `update` method. The JSON variants use the same representations as their corresponding application operations, including dates and bigints when configured. See the [Effect SQL model API](https://effect.website/docs/v4/api/effect/sql/SqlModel).
