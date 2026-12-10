---
"@uncutsql/codec": minor
"@uncutsql/sqlite": patch
"@uncutsql/postgresql": patch
---

Expressions parse faster: about 20% on SQLite schemas and up to 18% on PostgreSQL ones. Errors and their messages are unchanged.

`@uncutsql/codec` lets expression forms refuse like other codecs: an `ExpressionMember` may carry `refuse`, and `firstPrimary` tries primary forms in order, skipping those that refuse while still reporting their errors. `refusalOf(codec)` passes a codec's refusal to a form that starts with it, and `scanned(scan, encode)` builds a token from one synchronous scan.
