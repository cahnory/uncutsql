---
"@uncutsql/cli": minor
---

`verify` warns about a statement that is not modelled yet, naming its file and statement number, with the reason, and checks the structure only up to that statement (as it does for a file that does not parse). `check` reports the statement outcomes of a schema (`NotModelledYet`, `OpaqueStatement`, `UnmatchedTransaction`) at their statement and fails on them.
