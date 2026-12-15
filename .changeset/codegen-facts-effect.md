---
"@uncutsql/generator-effect": minor
---

The generated module exports `repositories`: for each table whose primary key is one column, the `idColumn` and `tableName` that `SqlModel.makeRepository` takes besides the model class, so a repository no longer repeats them by hand (`SqlModel.makeRepository(Accounts, { ...repositories.accounts, spanPrefix: "accounts" })`). Accepts the TypeScript application contract version 4.
