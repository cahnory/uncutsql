---
"@uncutsql/core": major
"@uncutsql/cli": minor
---

Migration decisions ask about renamed enum types and values. `MigrationDecision` is now a union of table and enum decisions, and older CLIs refuse a decision file that holds an enum decision.
