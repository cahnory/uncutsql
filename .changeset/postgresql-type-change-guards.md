---
"@uncutsql/postgresql": major
---

Replace type conversion warnings with reviewed loss and failure decisions. Generated migrations can guard against rounding and other conversion losses, and use validated fallback literals for failed conversions where PostgreSQL allows them.
