---
"@uncutsql/core": major
"@uncutsql/cli": major
---

Review conversion loss and conversion failure separately when generating a migration that changes a column type. Allow conversion loss or guard against it, and choose whether failed conversions abort the migration or use a validated fallback literal.
