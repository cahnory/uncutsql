---
"@uncutsql/typescript": minor
"@uncutsql/generator-kysely": minor
"@uncutsql/generator-zod": minor
"@uncutsql/generator-effect": minor
---

Generated modules declare and export their own `Brand`: a phantom string key, `"~uncutsql/brand"`, that every generator of a project declares alike, so their branded keys still agree and the application no longer needs `@uncutsql/typescript` for them. The mapper's `branding.propertyName` names the key otherwise, and `branding.property: "symbol"` keeps the `unique symbol` of `@uncutsql/typescript`, imported and re-exported by each module. A type written with `Brand` of `@uncutsql/typescript` takes the `Brand` of the generated module instead, or the symbol. The application contract (version 4) carries the choice as `brand`; generator authors render it with `brandStatements`.
