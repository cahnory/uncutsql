---
"@uncutsql/cli": minor
---

Add the `managedSchemas` configuration key (PostgreSQL): the schemas UncutSQL manages. Without it, UncutSQL manages `public` and every schema your files create. With it, `generate`, `diff` and `codegen` check your schema files against the list.
