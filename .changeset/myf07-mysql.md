---
"@uncutsql/mysql": minor
---

Changing the type of a column asks the loss and failure questions and writes `CHECK` guards that the converting `ALTER TABLE` drops. Number types are supported in every direction, as are `CHAR`, `VARCHAR` and the `TEXT` types with their lengths and charsets. A column without a declared charset that becomes `utf8mb4` may now ask the failure question for `TINYTEXT`, `TEXT` and `MEDIUMTEXT`. Refused: a conversion that can fail or lose on an `AUTO_INCREMENT` column or on a foreign-key column with a `SET NULL`, `SET DEFAULT` or `ON UPDATE CASCADE` action, `TIMESTAMP` and `TIME` conversions that read the session, and, for now, other changes that are not lossless. A fallback that is a value of both types is written by an `UPDATE` before the guarded conversion. `lowerMigration` no longer writes a `TypeConversion` warning.
