# @uncutsql/generator-effect — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Generate an Effect SQL model class for each mapped table. Select this package as a generator plugin with an `@uncutsql/typescript` mapper profile. The default artifact is `models.ts`. Set `options.fileName` to choose a different path relative to the output directory. See the [configuration and repository example](../../docs/codegen.md#effect-sql-quick-start).

Each class is a select schema. Its `.insert` and `.update` schemas preserve the mapper's required fields, defaults, nullability and computed-column write restrictions. The exported `tables` object looks up each class by mapped table name. Key types share their brand with Kysely outputs using the same mapper profile. Opaque external TypeScript types produce a diagnostic because they do not supply a runtime schema.

The module is built from `typescript` factory nodes and printed by the compiler printer, which owns quoting, escaping and layout. Ordering, named types and duplicate checks come from `walkMappedModule` in `@uncutsql/typescript`.

Numbers and limits follow [ADR 0052](../../docs/adr/0052-type-limits.md) Decisions 4 and 7, and accept the same values as the Zod generator. A `number` is `Schema.Finite`, `Schema.Number` when all three non-finite values are listed, and `Schema.Number` with a filter for a subset; the generator prints `Infinity` itself, so a non-finite literal atom is still refused. A `limited` value is its value plus one `.check(...)`; `maxLength` is `isMaxCodePoints`, since `isMaxLength` counts UTF-16 units. `fitsDecimal` is declared only when a number has a decimal limit. `Infinity`, `Math`, `Number` and `String` are always reserved from aliases, so adding a limit never renames an export.

Tests run the table of `@uncutsql/typescript/limit-values`, shared with the Zod generator, through the generated module. The assignability of a checked key to the Kysely ID is tested in `apps/demo/tests/codegen-zod.test.ts`.

A table comment is the JSDoc of its model class and `tables` entry, and a column comment that of its field's property assignment. Editors surface the field comment through `Model.Class`'s inferred types: with TypeScript 5.9.3 and Effect 4.1.4, language-service quick info shows it on instance properties, constructor input, `fields`, `insert.fields` and the `Type`, `insert.Type`, `update.Type` and `json.Type` properties. This was checked once with a probe, not by a test.

The generator targets Effect 4.1.4. Use the classes with `SqlModel.makeRepository`, passing the table name and its identifying column. Supply the ID when calling the repository's `update` method. The JSON variants use the same representations as their corresponding application operations, including dates and bigints when configured. See the [Effect SQL model API](https://effect.website/docs/v4/api/effect/sql/SqlModel).
