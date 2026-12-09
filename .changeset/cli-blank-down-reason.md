---
"@uncutsql/cli": patch
---

When a dialect gives a blank reason for a migration without down SQL, the down file records "No reason given." instead of the command crashing.
