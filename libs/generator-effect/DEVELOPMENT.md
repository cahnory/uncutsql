# @uncutsql/generator-effect — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Generate an Effect SQL model class for each mapped table. Select this package as a generator plugin with an `@uncutsql/typescript` mapper profile. The default artifact is `models.ts`. Set `options.fileName` to choose a different path relative to the output directory. See the [configuration and repository example](../../docs/codegen.md#effect-sql-quick-start).

Each class is a select schema. Its `.insert` and `.update` schemas preserve the mapper's required fields, defaults, nullability and computed-column write restrictions. The exported `tables` object looks up each class by mapped table name. Key types share their brand with Kysely outputs using the same mapper profile. Opaque external TypeScript types produce a diagnostic because they do not supply a runtime schema.

The module is built from `typescript` factory nodes and printed by the compiler printer, which owns quoting, escaping and layout. Ordering, named types and duplicate checks come from `walkMappedModule` in `@uncutsql/typescript`. A `limited` value renders as its value and `nonFinite` is ignored for now.

A table comment is the JSDoc of its model class and `tables` entry, and a column comment that of its field's property assignment. Editors surface the field comment through `Model.Class`'s inferred types: with TypeScript 5.9.3 and Effect 4.1.4, language-service quick info shows it on instance properties, constructor input, `fields`, `insert.fields` and the `Type`, `insert.Type`, `update.Type` and `json.Type` properties. This was checked once with a probe, not by a test.

The generator targets Effect 4.1.4. Use the classes with `SqlModel.makeRepository`, passing the table name and its identifying column. Supply the ID when calling the repository's `update` method. The JSON variants use the same representations as their corresponding application operations, including dates and bigints when configured. See the [Effect SQL model API](https://effect.website/docs/v4/api/effect/sql/SqlModel).
