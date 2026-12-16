---
"@uncutsql/postgresql-driver": major
---

`inspect` reads collations, domains, composite, range and shell types and typed tables from a live database as replay models them, and migration scripts accept `CREATE` and `ALTER` of types, domains and collations before `COMMIT`; `PREPARE` stays refused.

- Breaking: `ExtractDefinitions` gains `domainChecks`, `domainDefaults` and `collations`, and the canonical model gains `collations` and `domains`.
- Breaking: `inspectDatabase` no longer refuses these types, domains and collations; base types stay refused.
