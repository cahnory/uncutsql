---
"@uncutsql/postgresql": patch
---

A type-change fallback literal containing NUL is refused with a reason ("A fallback literal cannot contain NUL"), since PostgreSQL strings cannot hold it. It used to crash migration generation.
