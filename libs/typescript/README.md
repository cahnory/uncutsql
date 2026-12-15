# @uncutsql/typescript

The TypeScript mapper for UncutSQL code generation. It decides which TypeScript type each SQL
column gets when reading, inserting and updating, and which keys get a brand. The Kysely and
Effect SQL generators both use it, so one profile gives consistent types everywhere.

It also exports the `Brand` type that generated files import, so install it as a regular
dependency of the code that uses the generated types.

## Setup

```sh
npm install @uncutsql/typescript
```

Declare one or more profiles under `mappers` and reference them from your generators:

```json
{
  "mappers": {
    "app": { "plugin": "@uncutsql/typescript" },
    "plain": { "plugin": "@uncutsql/typescript", "options": { "branding": false } }
  },
  "generators": {
    "db": { "plugin": "@uncutsql/generator-kysely", "mapper": "app", "output": "./src/generated" }
  }
}
```

## Defaults

Without options, a profile maps:

| SQL                                                                 | TypeScript    |
| ------------------------------------------------------------------- | ------------- |
| integers                                                            | `number`      |
| floating-point                                                      | `number`      |
| text                                                                | `string`      |
| binary                                                              | `Uint8Array`  |
| nullable columns                                                    | `T \| null`   |
| single-column primary keys and the foreign keys that reference them | branded types |

Booleans, dates, times, timestamps, decimals, JSON and other types have no safe default
because each database driver returns them differently: configure them (see below) or
generation reports an error naming the column.

**Insert and update types follow the database.** A column with a default, an identity or an
auto-increment key is optional on insert. A generated column cannot be written. Every column
is optional on update. Reading, inserting and updating can each have their own type.

## Options

```json
{
  "runtime": "bigint",
  "mode": "conservative",
  "types": {
    "binary": {
      "kind": "external",
      "reference": { "moduleSpecifier": "node:buffer", "exportName": "Buffer" }
    },
    "byKind": {
      "boolean": { "value": "boolean" },
      "timestamp": { "select": "Date", "value": "string" }
    }
  },
  "branding": { "namespace": "billing" },
  "columns": [
    {
      "selector": { "table": { "name": "accounts" }, "key": "id" },
      "types": { "value": "number" },
      "branding": { "key": "account" }
    }
  ]
}
```

| Option                | Meaning                                                                                                                                                                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`             | `"javascript"` (default): integers are `number`. `"bigint"`: integers are `bigint`.                                                                                                                                                                               |
| `mode`                | `"conventional"` (default): trust declared types. `"conservative"`: allow every type the column can store.                                                                                                                                                        |
| `types.integer`       | `"number"` or `"bigint"`, overriding `runtime`.                                                                                                                                                                                                                   |
| `types.binary`        | Representation of binary data: `"Uint8Array"` or an external type such as `Buffer`.                                                                                                                                                                               |
| `types.allowedValues` | `"literals"` (default): a text column with a closed set of values, such as a MySQL or DuckDB enum, is a union of string literals. `"kind"`: ignore the set and use the `text` representation.                                                                     |
| `types.byKind`        | Representation per kind of value: `integer`, `real`, `text`, `binary`, `boolean`, `date`, `time`, `timestamp`, `decimal`, `json`, `opaque`, and the nested kinds `list`, `struct`, `map` (see below). An entry for a nested kind replaces the whole nested value. |
| `branding`            | `false` for plain keys, or `{ "namespace": "…" }` to keep brands of separate applications apart. `property` and `propertyName` choose how `Brand` is declared (see [Branded keys](#branded-keys)).                                                                |
| `columns`             | Overrides for individual columns, selected by table and column name.                                                                                                                                                                                              |
| `limits`              | `true` (default): insert and update values of the mapped schema carry the [limits](../../docs/codegen.md#write-limits) of their column types. `false`: shape only.                                                                                                |
| `comments`            | `true` (default): table and column comments of the semantic schema become [documentation comments](../../docs/codegen.md#documentation-comments). `false`: drop them.                                                                                             |

**Representations** are `"number"`, `"bigint"`, `"string"`, `"boolean"`, `"Date"`,
`"Uint8Array"`, a literal (`{ "kind": "literal", "value": "draft" }`), an external type
(`{ "kind": "external", "reference": { "moduleSpecifier": "…", "exportName": "…" } }`), or a
union of at least two of those (`{ "kind": "union", "members": ["string", "number"] }`).

**Per operation.** Wherever a representation is expected, give `"value"` for all operations, or
`"select"`, `"insert"` and `"update"` separately. In the example above, timestamps are read as
`Date` but written as strings.

**Precedence**, from lowest to highest: built-in defaults, `runtime`, profile-wide `types`,
then `columns` entries.

**Allowed values.** A column override comes first, then the literal union, then
`types.byKind.text` and the default `string`. The union keeps the declared order, also inside
nested values. A set with no values maps to `null` where NULL is allowed, and is otherwise a
`typescript-empty-domain` error.

**Nested values.** Without a `byKind` entry or column override, nested kinds map structurally:

| Kind     | Default                                                  |
| -------- | -------------------------------------------------------- |
| `list`   | `readonly E[]`, also for fixed-length lists              |
| `struct` | `{ readonly "field": T; … }`, in field order             |
| `map`    | `readonly { readonly "key": K; readonly "value": V; }[]` |

An element, field or map value that may be NULL adds `| null`; a map key never does. Kinds
inside a nested value use the same settings as at the top level, per operation. When an inner
kind has no representation, the error names its path, for example `date at .address.since`
(`[]` is a list element, `.name` a field, `{key}` and `{value}` the map parts).

**Column selectors** match the table name and the column key. Add `catalog` or `schema` to the
`table` selector to disambiguate; use `null` to match an unqualified table. Each selector must
match exactly one column.

## Choose types that match your driver

The mapper cannot see how your database driver converts values, so the profile must agree
with it, both when reading and when writing:

- **SQLite.** Integers beyond 2^53 lose precision as `number`: use `"runtime": "bigint"` with a
  driver that returns bigints. Ordinary (non-`STRICT`) tables can store any type in any column;
  `"mode": "conservative"` types columns with every possibility.
- **PostgreSQL** with `pg`, and **MySQL** with `mysql2`: see the settings in the
  [code generation guide](../../docs/codegen.md#postgresql).

## Limits

With `limits` on (the default), `insert` and `update` values carry the
[write limits](../../docs/codegen.md#write-limits) of their column types, and the Zod and Effect
generators print them as checks. Select values carry none. What users can hit:

- Decimal numbers are checked on `String(v)`, the text the `pg` driver sends. A driver that sends
  numbers differently needs the value converted to a decimal string first.
- Decimal strings must use plain notation (`"12.50"`, not `"1.25e1"`) with no more fraction digits
  than the scale.
- Labelled text such as `uuid`, column overrides and nested values get no limits.
- `"limits": false` removes every write limit and keeps the non-finite numbers.

## Branded keys

Each single-column primary key gets a brand, and every foreign key that references it,
directly or through a chain, shares that brand. Composite keys stay unbranded, and a foreign
key to a table outside the generated schema (a PostgreSQL external table) adds no brand. Columns that
share a brand must map to the same type: if you override the type of a primary key, override
its foreign keys too, or generation reports `typescript-incompatible-brand`.

```ts
// generated
export type Brand<Base, Identity extends string> = Base & { readonly "~uncutsql/brand": Identity };
export type AccountsId = Brand<number, '["column",null,"main",null,"accounts","id"]'>;
```

Each generated module declares and exports its `Brand`. The identity lives in a phantom property
that no value has at runtime. By default it is a string key, `"~uncutsql/brand"`, so the modules
of different generators declare the same type and need no dependency. Two options of `branding`
change it:

- `"propertyName": "…"` names the string key otherwise.
- `"property": "symbol"` uses the `unique symbol` of this package instead: the modules import
  `Brand` from `@uncutsql/typescript` (and re-export it), so the application installs it. A
  symbol cannot be written by hand in an object type, but a cast forges a brand either way.

The `Brand` of this package takes the property as a third parameter, the symbol by default: the
one the modules use when they import it. With the default string key, the modules' own `Brand`
is `Brand<Base, Identity, "~uncutsql/brand">`, for code that writes one without them.

All the generators of a project read the choice from the mapper, so their brands always agree.

A brand exists only at compile time: it proves nothing about the row existing. IDs returned by
the database can be used directly. For IDs coming from outside (a URL, a form), validate the
value and cast it at that boundary.

The brand is derived from the table and column names, so renaming either changes it. To keep a
brand stable across renames, give the column an explicit key:
`"branding": { "key": "account" }` in its `columns` entry.

## Programmatic use

`mapper` (the plugin), `decodeTypeScriptMapperOptions`, `createTypeScriptBrandIdentity`,
`brandStatements`, `addJsDocComment`, `makeTypeScriptFileGenerator`, `renderValueTypes` and the application schema
types are exported for generator authors. See [DEVELOPMENT.md](DEVELOPMENT.md).
