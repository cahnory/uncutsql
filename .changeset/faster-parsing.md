---
"@uncutsql/codec": minor
"@uncutsql/sqlite": patch
"@uncutsql/postgresql": patch
"@uncutsql/mysql": patch
"@uncutsql/duckdb": patch
---

Parsing is faster: a 200-table SQLite schema parses in half the time, and PostgreSQL schemas in about 20–35% less. Errors and their messages are unchanged.

`@uncutsql/codec` adds what made it faster, for grammars built on it:

- `Codec.refuse`, the error a codec's decode certainly fails with at a position, found without decoding. `alternatives`, `optional`, `repeat` and `attempt` skip a member that refuses and still report its error. `guarded(refuse, codec)` builds a token from one check.
- `lexemeOf`, `keywordToken` and `exactToken`, the token leaves of a dialect, and `TriviaStep` with `fromTriviaStep` to write trivia once.
- `firstContinuation` and `continuationScans`, for an expression engine that reuses its last operator scan at the same position.
