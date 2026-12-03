---
"@uncutsql/postgresql-driver": major
---

Triggers are introspected, and drift is detected through the new `triggers` fingerprint entry. History rows written before this release decode as no triggers. A live database is refused, with the trigger named, when a trigger is disabled, is set to `ENABLE REPLICA` or `ENABLE ALWAYS`, is a constraint trigger with `FROM`, or calls a function owned by an extension.

Upgrade `@uncutsql/postgresql-driver` before migrations that create or drop triggers, since older drivers refuse them.
