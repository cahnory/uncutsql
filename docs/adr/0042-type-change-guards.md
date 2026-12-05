# ADR 0042 — Type change guards

**Proposed (2026-12-05).** Column type changes that may lose or fail on data become explicit decisions guarded at apply time. The [type change guards roadmap](../roadmaps/type-change-guards.md) tracks implementation.

## Inventory

SQLite pairs writable columns and preserves rowids in `libs/sqlite/src/rebuild.ts`. Ordinary rebuilds and D1 closure copies share the same copy steps. The drop guard and rebuild preflight in `libs/sqlite/src/migration.ts` provide the scratch-table and zero-violation CHECK patterns. The profile chooses `INSERT OR ROLLBACK` or `INSERT`. The shipped SQLite script runner authorizes the transaction body in `libs/sqlite-driver/src/script.ts`, and static replay tracks each statement's structural effect ([ADR 0036](./0036-script-semantics.md)).

PostgreSQL inventories assignment casts and type modifiers in `libs/postgresql/src/migration/casts.ts`. The `AlterColumnType` lowering in `libs/postgresql/src/migration/lower.ts` selects enum `USING` casts ([ADR 0028](./0028-postgresql-enums.md)) and emits `TypeConversion` warnings or `UnsupportedTypeChange` refusals. Core's decision system is in `libs/core/src/decisions.ts`. PostgreSQL encodes drop guards in `libs/postgresql/src/migration/encode.ts`; the driver authorizes their statement forms in `libs/postgresql-driver/src/script.ts` ([ADR 0004](./0004-postgresql-migrations-and-driver.md), decision 4).

## Native probes

### P1. Rowid alias storage and conversion to REAL

Bundled SQLite 3.54.1, 2026-12-05. Run the statements individually on one connection.

```sql
CREATE TABLE old(v INTEGER PRIMARY KEY);
INSERT INTO old VALUES ('abc');  -- datatype mismatch (20)
INSERT INTO old VALUES (x'12');  -- datatype mismatch (20)
INSERT INTO old VALUES (1.5);    -- datatype mismatch (20)
INSERT INTO old VALUES (NULL);
INSERT INTO old VALUES (-9223372036854775808);
INSERT INTO old VALUES (9223372036854775807);
SELECT typeof(v), quote(v), quote(CAST(v AS REAL)),
       CAST(CAST(v AS REAL) AS INTEGER) = v, CAST(v AS REAL) = v
FROM old ORDER BY v;
```

| Storage | Source               | Converted               | Round trip | Exact |
| ------- | -------------------- | ----------------------- | ---------- | ----- |
| integer | -9223372036854775808 | -9.2233720368547758e+18 | 1          | 1     |
| integer | 1                    | 1.0                     | 1          | 1     |
| integer | 9223372036854775807  | 9.2233720368547758e+18  | 1          | 0     |

### P2. NUMERIC affinity changes the result of an explicit CAST during the copy

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05.

```sql
CREATE TABLE old(v TEXT);
INSERT INTO old VALUES ('4503599627370496.0');
CREATE TABLE dest(v NUMERIC);
INSERT OR ROLLBACK INTO dest SELECT CAST(v AS NUMERIC) FROM old;
SELECT sqlite_version(), typeof(CAST(o.v AS NUMERIC)), quote(CAST(o.v AS NUMERIC)),
       typeof(d.v), quote(d.v),
       CAST(CAST(o.v AS NUMERIC) AS TEXT) = o.v AS predicted,
       CAST(d.v AS TEXT) = o.v AS actual
FROM old AS o CROSS JOIN dest AS d;
```

| Version | CAST class | CAST value            | Stored class | Stored value     | Predicted | Actual |
| ------- | ---------- | --------------------- | ------------ | ---------------- | --------- | ------ |
| 3.54.1  | real       | 4503599627370496.0    | integer      | 4503599627370496 | 1         | 0      |
| 3.45.1  | real       | 4.503599627370496e+15 | integer      | 4503599627370496 | 0         | 0      |

On bundled SQLite the intermediate REAL converts back to the exact source text. Both engines store an INTEGER in the NUMERIC destination. On bundled SQLite a guard testing the explicit CAST alone would admit a row that loses its trailing `.0` after the user chose “guard”.

For this input, testing the stored INTEGER gives `CAST(4503599627370496 AS TEXT) = '4503599627370496.0'` → 0. The guard counts one loss.

### P3. Storage classes admitted by the source

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05. Substitute the declarations for `S` and `T` and append `STRICT` to each CREATE where indicated. Insert each input separately in the listed order. For each source and destination declaration, copy the successful inserts.

```sql
CREATE TABLE old(v S);
INSERT INTO old(v) VALUES (V);
SELECT typeof(v), quote(v) FROM old WHERE rowid = last_insert_rowid();
CREATE TABLE dest(v T);
INSERT INTO dest(rowid,v) SELECT rowid,CAST(v AS T) FROM old;
SELECT typeof(o.v), quote(o.v), typeof(CAST(o.v AS T)), quote(CAST(o.v AS T)),
       typeof(d.v), quote(d.v)
FROM old AS o JOIN dest AS d ON o.rowid = d.rowid ORDER BY o.rowid;
```

Inputs for `V` were `12`, `'12'`, `'12abc'`, `'abc'`, `' 12'`, `'0012'`, `1.5`, `1e20`, `x'3132'`, `NULL`, `-9223372036854775808`, `9223372036854775807`, `'1e2'`, `'0.5e2'`. The letters are the first letters of the observed storage classes. A dash indicates a rejected source insert.

| Declaration | Ordinary         | STRICT           |
| ----------- | ---------------- | ---------------- |
| INTEGER     | `iittiirrbniiii` | `ii--ii---niiii` |
| REAL        | `rrttrrrrbnrrrr` | `rr--rrrr-nrrrr` |
| NUMERIC     | `iittiirrbniiii` | —                |
| TEXT        | `ttttttttbntttt` | `tttttttt-ntttt` |
| BLOB        | `itttttrrbniitt` | `--------bn----` |
| ANY         | —                | `itttttrrbniitt` |

On each engine all 100 copy statements succeeded, and the stored class differed from the cast class for 12 copied values. An ordinary INTEGER source retained `'abc'` and `'12abc'` as TEXT. `CAST(v AS ANY)` into STRICT ANY stored them as integers 0 and 12.

On a fresh connection, the following check separates failed numeric parses from lost integer precision for these four INTEGER → REAL inputs.

```sql
CREATE TABLE old(v INTEGER);
INSERT INTO old VALUES ('abc'), ('12abc'), (9223372036854775807), (-9223372036854775808);
SELECT NOT (CAST(v AS NUMERIC) = +v) AS fails, CAST(v AS REAL) = v AS exact
FROM old ORDER BY rowid;
-- (1,0), (1,0), (0,0), (0,1)
```

### P4. INTEGER casts consume only the integer prefix of exponent notation

Bundled SQLite 3.54.1, 2026-12-05.

```sql
CREATE TABLE old(v TEXT) STRICT;
INSERT INTO old VALUES ('1e2'), ('0.5e2'), ('12abc'), ('0012');
CREATE TABLE dest(v INTEGER) STRICT;
INSERT INTO dest SELECT CAST(v AS INTEGER) FROM old;
SELECT quote(o.v), quote(CAST(o.v AS NUMERIC)), typeof(d.v), quote(d.v)
FROM old AS o JOIN dest AS d ON o.rowid = d.rowid;
```

| Source    | NUMERIC cast | Destination class | Stored INTEGER |
| --------- | ------------ | ----------------- | -------------- |
| `'1e2'`   | 100          | integer           | 1              |
| `'0.5e2'` | 50           | integer           | 0              |
| `'12abc'` | 12           | integer           | 12             |
| `'0012'`  | 12           | integer           | 12             |

The first three rows fail convertibility under the recorded prefix rule. The fourth row converts with a spelling loss.

### P5. STRICT virtual generated columns on libSQL

Bundled SQLite 3.54.1 and the pinned libSQL driver (libsql 0.5.29, SQLite 3.45.1), 2026-12-05. Run on a fresh database for each engine.

```sql
SELECT sqlite_version();
CREATE TABLE old(a ANY, v INTEGER GENERATED ALWAYS AS (a) VIRTUAL) STRICT;
INSERT INTO old(a) VALUES ('abc'), ('12abc');
CREATE TABLE dest(a ANY, v REAL) STRICT;
INSERT INTO dest(rowid,a,v) SELECT rowid,a,CAST(v AS REAL) FROM old;
SELECT typeof(o.v), quote(o.v), typeof(d.v), quote(d.v),
       NOT (CAST(o.v AS NUMERIC) = CAST(o.v AS TEXT)) AS fails
FROM old o JOIN dest d ON o.rowid = d.rowid ORDER BY o.rowid;
```

Bundled SQLite rejects the source insert with `cannot store TEXT value in INTEGER column old.v`. libSQL accepts it and returns:

| Source class | Source    | Destination class | Destination | Fails |
| ------------ | --------- | ----------------- | ----------- | ----- |
| text         | `'abc'`   | real              | `0.0`       | 1     |
| text         | `'12abc'` | real              | `12.0`      | 1     |

### P6. BLOB-to-TEXT can pass the SQL round trip and fail native readback

Bundled SQLite 3.54.1 through the SQLite driver's connector and pinned libSQL 0.5.29 (SQLite 3.45.1) through the native harness, 2026-12-05. Run on a fresh UTF-8 database.

```sql
SELECT sqlite_version();
CREATE TABLE old(v BLOB) STRICT;
INSERT INTO old VALUES (x'FF');
CREATE TABLE dest(v TEXT) STRICT;
INSERT INTO dest SELECT CAST(v AS TEXT) FROM old;
SELECT typeof(o.v) AS source_type, quote(o.v) AS source,
       typeof(d.v) AS stored_type, hex(quote(d.v)) AS quoted_bytes,
       CAST(d.v AS BLOB) = o.v AS round_trip
FROM old AS o CROSS JOIN dest AS d;
SELECT v FROM dest;
```

Both engines report `blob`, `X'FF'`, `text`, `27FF27`, and `1`. The hex wrapper exposes the exact bytes that `quote()` returns. The bundled connector reads the stored value as U+FFFD. In the pinned libSQL harness, fetching the value panics with `Utf8Error { valid_up_to: 0, error_len: Some(1) }` and the process exits with status 134.

Both checks pass in SQL. The user decision of 2026-12-05 classifies unreadable BLOB-to-TEXT results as failures in the shared SQLite paths.

### P7. STRICT enforcement by column kind

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05. Use each of the three CREATE statements in turn. Run the five inserts separately.

```sql
CREATE TABLE t(v INTEGER) STRICT;
CREATE TABLE t(a ANY, v INTEGER GENERATED ALWAYS AS (a) VIRTUAL) STRICT;
CREATE TABLE t(a ANY, v INTEGER GENERATED ALWAYS AS (a) STORED) STRICT;
INSERT INTO t VALUES (NULL);
INSERT INTO t VALUES (12);
INSERT INTO t VALUES (1.5);
INSERT INTO t VALUES ('abc');
INSERT INTO t VALUES (x'3132');
SELECT typeof(v) AS storage, quote(v) AS quoted FROM t ORDER BY rowid;
DROP TABLE t;
```

| Kind     | Bundled SQLite | Pinned libSQL                   |
| -------- | -------------- | ------------------------------- |
| Ordinary | NULL, INTEGER  | NULL, INTEGER                   |
| VIRTUAL  | NULL, INTEGER  | NULL, INTEGER, REAL, TEXT, BLOB |
| STORED   | NULL, INTEGER  | NULL, INTEGER, REAL, TEXT, BLOB |

The accepted rows quote as `NULL`, `12`, `1.5`, `'abc'` and `X'3132'` in that order. Rejected inserts report `cannot store REAL value in INTEGER column t.v`, with TEXT or BLOB for those inputs.

### P8. Valid UTF-8 can truncate at a NUL

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05, UTF-8 databases.

```sql
SELECT typeof(v) AS storage, hex(quote(v)) AS quoted,
       hex(CAST(v AS BLOB)) AS bytes, v
FROM (SELECT CAST(x'610062' AS TEXT) AS v);
```

Both SQL engines report `text`, `276127` and `610062`. The bundled driver returns three characters, `a`, U+0000 and `b`. The pinned driver returns `a`.

### P9. Integer bounds on both engines

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05.

```sql
SELECT typeof(v) AS storage, quote(v) AS original,
       typeof(CAST(v AS REAL)) AS converted,
       CAST(CAST(v AS REAL) AS INTEGER) = v AS round_trip,
       CAST(v AS REAL) = v AS exact
FROM (SELECT -9223372036854775808 AS v UNION ALL SELECT 9223372036854775807)
ORDER BY v;
```

Both engines report INTEGER and REAL for both rows. At the lower bound the two comparisons return `1, 1`. At the upper bound they return `1, 0`.

### P10. Detecting incomplete numeric input

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05.

```sql
WITH inputs(v) AS (VALUES ('0012'), (' 12'), ('1e2'), ('12abc'), ('abc'),
                         ('12' || char(0) || '34'), (x'3132'), (x'FF'), (NULL), (1.5))
SELECT typeof(v) AS storage, quote(v) AS original,
       CASE typeof(v)
         WHEN 'text' THEN instr(v, char(0)) = 0 AND CAST(v AS NUMERIC) = CAST(v AS TEXT)
         WHEN 'blob' THEN instr(CAST(v AS TEXT), char(0)) = 0 AND CAST(v AS NUMERIC) = CAST(v AS TEXT)
         ELSE 1
       END AS convertible
FROM inputs;
```

Both engines report convertibility `1, 1, 1, 0, 0, 0, 1, 0, 1, 1`, in input order. Without the NUL exclusion, bundled SQLite accepts `'12' || char(0) || '34'` and pinned libSQL rejects it.

### P11. Scratch guard rollback and fallback

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05.

```sql
CREATE TABLE t(c INTEGER);
INSERT INTO t VALUES ('abc'), ('12abc'), (9223372036854775807), (-9223372036854775808);
BEGIN;
CREATE TABLE guard (violations INTEGER
  CONSTRAINT "type_change_failure: t.c has values that cannot convert to REAL"
  CHECK (violations = 0));
INSERT OR ROLLBACK INTO guard
SELECT count(*) FROM t WHERE typeof(c) = 'text' AND
  (instr(c, char(0)) <> 0 OR CAST(c AS NUMERIC) <> CAST(c AS TEXT));
```

Both engines report `CHECK constraint failed: type_change_failure: t.c has values that cannot convert to REAL`. The two TEXT rows fail. The guard transaction ends and the guard table is absent.

```sql
BEGIN;
CREATE TABLE guard (violations INTEGER
  CONSTRAINT "type_change_loss: t.c would lose information converting to REAL"
  CHECK (violations = 0));
INSERT OR ROLLBACK INTO guard
SELECT count(*) FROM t WHERE typeof(c) = 'integer' AND CAST(c AS REAL) <> +c;
```

Both engines report `CHECK constraint failed: type_change_loss: t.c would lose information converting to REAL`. Only the upper INTEGER bound fails. On the same connection:

```sql
CREATE TABLE replacement(c REAL) STRICT;
INSERT OR ROLLBACK INTO replacement
SELECT CASE WHEN typeof(c) = 'text' AND
  (instr(c, char(0)) <> 0 OR CAST(c AS NUMERIC) <> CAST(c AS TEXT))
  THEN 7.0 ELSE CAST(c AS REAL) END
FROM t;
SELECT typeof(c) AS storage, quote(c) AS quoted FROM replacement ORDER BY rowid;
```

Both engines store REALs. The first two quote as `7.0`, and the third and fourth contain the positive and negative REAL values of magnitude 2^63.

### P12. REAL bounds and reverse rounding

Bundled SQLite 3.54.1 through its driver connector and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05.

```sql
WITH old(v) AS (VALUES(-1.7976931348623157e308),(1.7976931348623157e308),
                      (-1e999),(1e999),(4.9406564584124654e-324),(1.5),(0.1))
SELECT typeof(v) AS s, quote(v) AS v, typeof(CAST(v AS INTEGER)) AS i,
       quote(CAST(v AS INTEGER)) AS iq, quote(CAST(v AS TEXT)) AS tq,
       CAST(CAST(v AS TEXT) AS REAL) = v AS back, CAST(v AS INTEGER) = v AS exact
FROM old;
```

Both engines return REAL source values and INTEGER casts. The four largest magnitudes saturate at the signed bounds. The last three INTEGER casts are `0`, `1` and `0`. All seven exact INTEGER comparisons return zero.

| Input                       | Bundled SQLite TEXT        | libSQL TEXT              | Bundled reverse | libSQL reverse |
| --------------------------- | -------------------------- | ------------------------ | --------------- | -------------- |
| Finite negative bound       | `-1.7976931348623157e+308` | `-1.79769313486232e+308` | 1               | 0              |
| Finite positive bound       | `1.7976931348623157e+308`  | `1.79769313486232e+308`  | 1               | 0              |
| Negative infinity           | `-Inf`                     | `-Inf`                   | 0               | 0              |
| Positive infinity           | `Inf`                      | `Inf`                    | 0               | 0              |
| Smallest positive subnormal | `4.9406564584124654e-324`  | `4.94065645841247e-324`  | 1               | 1              |
| `1.5`                       | `1.5`                      | `1.5`                    | 1               | 1              |
| `0.1`                       | `0.1`                      | `0.1`                    | 1               | 1              |

The reverse conversion can round to the original REAL even when the TEXT represents a different exact decimal value. TEXT and BLOB have no numeric endpoints. P3 tests both signed integer bound spellings where the source retains them, and P6 and P8 test byte values outside the valid readback domain.

### P13. Same-affinity conversion

Bundled SQLite 3.54.1 through its driver connector and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05.

```sql
CREATE TABLE old(v INTEGER);
INSERT INTO old VALUES ('abc'),('12abc'),(1.5),(12);
CREATE TABLE dest(v BIGINT);
INSERT INTO dest SELECT CAST(v AS INTEGER) FROM old;
SELECT typeof(o.v), quote(o.v), typeof(d.v), quote(d.v)
FROM old o JOIN dest d ON o.rowid = d.rowid ORDER BY o.rowid;
```

Both engines return TEXT `'abc'`, TEXT `'12abc'`, REAL `1.5` and INTEGER `12` as the source, with INTEGER `0`, `12`, `1` and `12` as the copy. The first two fail under the prefix rule, and the third converts with loss.

### P14. Whole-spelling INTEGER predicate

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05.

```sql
WITH inputs(v) AS (VALUES ('0012'), (' 12'), ('1e2'), ('1.5'), ('12abc'), ('abc'),
                         ('12' || char(0) || '34'), (x'3132'), (x'316532'),
                         ('-9223372036854775808'), ('9223372036854775807')),
spellings AS (SELECT v, CAST(v AS TEXT) AS s FROM inputs),
trimmed AS (SELECT *, trim(s, char(9,10,11,12,13,32)) AS t FROM spellings),
digits AS (SELECT *, CASE WHEN substr(t,1,1) IN ('+','-') THEN substr(t,2) ELSE t END AS d
           FROM trimmed)
SELECT typeof(v) AS storage, quote(v) AS original, quote(CAST(v AS INTEGER)) AS converted,
       instr(s, char(0)) = 0 AND
       (typeof(v) <> 'blob' OR CAST(s AS BLOB) = +v) AND
       d <> '' AND d NOT GLOB '*[^0-9]*' AS convertible
FROM digits;
```

Both engines agree on each result. The NUL-bearing input quotes as `'12'`.

| Input                         | Class | Quoted INTEGER cast    | Convertible |
| ----------------------------- | ----- | ---------------------- | ----------- |
| `'0012'`                      | TEXT  | `12`                   | 1           |
| `' 12'`                       | TEXT  | `12`                   | 1           |
| `'1e2'`                       | TEXT  | `1`                    | 0           |
| `'1.5'`                       | TEXT  | `1`                    | 0           |
| `'12abc'`                     | TEXT  | `12`                   | 0           |
| `'abc'`                       | TEXT  | `0`                    | 0           |
| `'12' \|\| char(0) \|\| '34'` | TEXT  | `12`                   | 0           |
| `X'3132'`                     | BLOB  | `12`                   | 1           |
| `X'316532'`                   | BLOB  | `1`                    | 0           |
| `'-9223372036854775808'`      | TEXT  | `-9223372036854775808` | 1           |
| `'9223372036854775807'`       | TEXT  | `9223372036854775807`  | 1           |

### P15. SQLite driver accepts the scratch guard

Bundled SQLite 3.54.1 through `nodeSqliteProfile`, 2026-12-05. Initialize the table through the connector.

```sql
CREATE TABLE t(c INTEGER);
INSERT INTO t VALUES ('abc'), ('12abc'), (12);
```

In a driver-owned transaction, pass this SQL to `runScriptBody`.

```sql
BEGIN;
CREATE TABLE guard (violations INTEGER
  CONSTRAINT "type_change_failure: t.c has values that cannot convert to REAL"
  CHECK (violations = 0));
INSERT OR ROLLBACK INTO guard
SELECT count(*) FROM t WHERE typeof(c) = 'text' AND
  (instr(c, char(0)) <> 0 OR CAST(c AS NUMERIC) <> CAST(c AS TEXT));
DROP TABLE guard;
COMMIT;
```

The runner reports `CHECK constraint failed: type_change_failure: t.c has values that cannot convert to REAL` and the transaction ends. Run `DELETE FROM t WHERE typeof(c) = 'text'` through the connector, then run the guard again in a fresh driver-owned transaction and commit. The runner succeeds. After either run, `SELECT name FROM sqlite_schema WHERE name = 'guard'` returns no rows. After success, `SELECT sqlite_version() AS version, typeof(c) AS storage, quote(c) AS value FROM t` returns `3.54.1`, `integer`, and `12`.

### P16. PostgreSQL integer bounds and numeric rounding

PostgreSQL 18.7 (180007), 2026-12-05, run by the operator outside the agent sandbox.

```sql
SELECT v::text AS source, (v::double precision)::text AS converted,
       (v::double precision = v)::text AS mixed_equality
FROM (VALUES ('-9223372036854775808'::bigint), ('9223372036854775807'::bigint)) AS t(v)
ORDER BY v;

SELECT v::text AS source, round(v)::text AS rounded,
       CASE WHEN round(v) BETWEEN -2147483648 AND 2147483647
            THEN v::integer::text END AS converted
FROM unnest(ARRAY[-2147483648.5, -2147483648.4, 1.5, 2147483647.4, 2147483647.5]) AS t(v)
ORDER BY v;
```

The first query returned:

| source               | converted              | mixed_equality |
| -------------------- | ---------------------- | -------------- |
| -9223372036854775808 | -9.223372036854776e+18 | true           |
| 9223372036854775807  | 9.223372036854776e+18  | true           |

Mixed `bigint`/double equality cannot establish exact preservation at the upper bound.

The second query returned:

| source        | rounded     | converted   |
| ------------- | ----------- | ----------- |
| -2147483648.5 | -2147483649 | NULL        |
| -2147483648.4 | -2147483648 | -2147483648 |
| 1.5           | 2           | 2           |
| 2147483647.4  | 2147483647  | 2147483647  |
| 2147483647.5  | 2147483648  | NULL        |

### P17. PostgreSQL string narrowing, integer input and fallback

PostgreSQL 18.7 (180007), 2026-12-05, run by the operator outside the agent sandbox.

```sql
CREATE TABLE probe(v varchar(5));
INSERT INTO probe VALUES ('abc'), ('0012');
ALTER TABLE probe ALTER COLUMN v TYPE varchar(2);
SELECT v::varchar(2)::text AS converted FROM probe ORDER BY v COLLATE "C";
SELECT v::text AS source, pg_input_is_valid(v, 'integer')::text AS convertible
FROM probe ORDER BY v COLLATE "C";
ALTER TABLE probe ALTER COLUMN v TYPE integer
USING CASE WHEN pg_input_is_valid(v, 'integer') THEN v::integer ELSE 7 END;
SELECT v::text AS converted FROM probe ORDER BY v;
```

The first ALTER failed with SQLSTATE `22001`. The SELECTs returned `00`, `ab`; then `(0012, true)`, `(abc, false)`; then `7`, `12`. The explicit bounded string cast truncates. Text-to-integer is a probe of validation and fallback SQL. The current assignment cast list does not include that pair.

### P18. PostgreSQL timestamp conversions depend on TimeZone

PostgreSQL 18.7 (180007), 2026-12-05, run by the operator outside the agent sandbox.

```sql
SELECT set_config('TimeZone', $1, false), set_config('DateStyle', 'ISO, YMD', false);
SELECT '2024-03-10 07:30:00+00'::timestamptz::timestamp::text AS wall,
       ('2024-03-10 02:30:00'::timestamp::timestamptz AT TIME ZONE 'UTC')::text AS instant;
```

With `$1 = 'UTC'`, the second query returned `(2024-03-10 07:30:00, 2024-03-10 02:30:00)`. With `$1 = 'America/New_York'`, it returned `(2024-03-10 03:30:00, 2024-03-10 07:30:00)`. The nonexistent local time `02:30` maps to the instant that reads back as `03:30` in New York.

### P19. PostgreSQL enum failure and counted scratch check

PostgreSQL 18.7 (180007), 2026-12-05, run by the operator outside the agent sandbox.

```sql
CREATE TYPE label AS ENUM ('ready');
CREATE TABLE probe(v text);
INSERT INTO probe VALUES ('invalid');
ALTER TABLE probe ALTER COLUMN v TYPE label USING v::text::label;
INSERT INTO probe VALUES ('ready'), ('0012');
SELECT count(*) FILTER (WHERE NOT pg_input_is_valid(v, 'integer'))::text AS failures,
       count(*) FILTER (WHERE CASE WHEN pg_input_is_valid(v, 'integer')
                                   THEN v::integer::text COLLATE "C" <> v END)::text AS losses
FROM probe;
BEGIN;
LOCK TABLE public.probe IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (
  reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)
) ON COMMIT DROP;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation)
SELECT 'type_change_failure: public.probe.v', count(*) FROM public.probe
WHERE NOT pg_input_is_valid(v, 'integer');
ROLLBACK;
```

The ALTER failed with SQLSTATE `22P02` and message `invalid input value for enum label: "invalid"`. The count query returned `(2, 1)`. The guard INSERT failed with SQLSTATE `23514` and DETAIL `Failing row contains (type_change_failure: public.probe.v, 2).`.

### P20. PostgreSQL temporal casts that add an offset or discard a date

PostgreSQL 18.7 (180007), 2026-12-05, run by the operator outside the agent sandbox with the native cast matrix probe.

```sql
SET DateStyle TO 'ISO, YMD'; SET IntervalStyle TO postgres; SET TimeZone TO 'America/New_York';
SELECT v::text AS source, CAST(v AS time with time zone)::text AS converted FROM (SELECT CAST($1 AS time without time zone) AS v) AS s;
SELECT v::text AS source, CAST(v AS time without time zone)::text AS converted FROM (SELECT CAST($1 AS timestamp without time zone) AS v) AS s;
SELECT CAST(CAST(v AS time without time zone) AS timestamp without time zone)::text AS reversed FROM (SELECT CAST($1 AS timestamp without time zone) AS v) AS s;
SELECT v::text AS source, CAST(v AS time with time zone)::text AS converted FROM (SELECT CAST($1 AS timestamp with time zone) AS v) AS s;
SELECT CAST(CAST(v AS time with time zone) AS timestamp with time zone)::text AS reversed FROM (SELECT CAST($1 AS timestamp with time zone) AS v) AS s;
SELECT v::text AS source, CAST(v AS time without time zone)::text AS converted FROM (SELECT CAST($1 AS timestamp with time zone) AS v) AS s;
SELECT CAST(CAST(v AS time without time zone) AS timestamp with time zone)::text AS reversed FROM (SELECT CAST($1 AS timestamp with time zone) AS v) AS s;
```

In the first SELECT, `00:00:00` and `24:00:00` became `00:00:00-05` and `24:00:00-05`. The source has no offset.

In the second SELECT, `4713-01-01 00:00:00 BC` and `294276-12-31 23:59:59.999999` became `00:00:00` and `23:59:59.999999`. In the fourth SELECT, `4713-01-01 00:00:00+00 BC` and `294276-12-31 23:59:59.999999+00` became `19:03:58-04:56:02` and `18:59:59.999999-05`. In the sixth SELECT, the same inputs became `19:03:58` and `18:59:59.999999`. All three forward casts turned both infinities into SQL NULL. All three reverse casts failed with SQLSTATE `42846`.

These pairs are in the current assignment cast list. The first leaves the offset to PostgreSQL, which conflicts with the no-invented-values invariant. For the other pairs the result contains no date to compare with the original, and rebuilding a timestamp would require supplying a date. The cast specification is pending a decision on refusing these pairs or explicitly revising the conversion rules for them.

### P21. PostgreSQL guard with the count in the reason

PostgreSQL 18.7 (180007), 2026-12-05, run by the operator outside the agent sandbox with the native cast matrix probe.

```sql
CREATE TABLE probe(v text);
INSERT INTO probe VALUES ('abc'), ('12xyz'), ('0012');
BEGIN;
LOCK TABLE public.probe IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (
  reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)
) ON COMMIT DROP;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation)
SELECT 'type_change_failure: public.probe.v count=' || count(*), 1
FROM public.probe
WHERE v IS NOT NULL AND NOT pg_input_is_valid(v, 'integer')
HAVING count(*) > 0;
DROP TABLE pg_temp."__uncutsql_drop_guard";
ROLLBACK;
```

The INSERT failed with SQLSTATE `23514`, message `new row for relation "__uncutsql_drop_guard" violates check constraint "__uncutsql_drop_guard_violation_check"` and DETAIL `Failing row contains (type_change_failure: public.probe.v count=2, 1).`.

### P22. PostgreSQL float-to-numeric casts round at both bigint bounds

PostgreSQL 18.7 (180007), 2026-12-05, run by the operator outside the agent sandbox with the native cast matrix probe.

```sql
SELECT v::numeric::text AS source,
       (v::double precision)::numeric::text AS through_double,
       (v::real)::numeric::text AS through_real,
       (v::numeric = (v::double precision)::numeric)::text AS double_numeric_equal,
       (v::numeric = (v::real)::numeric)::text AS real_numeric_equal
FROM (SELECT $1::bigint AS v) AS s;
```

For `-9223372036854775808` and `9223372036854775807`, the double path returned `-9223372036854780000` and `9223372036854780000`. The real path returned `-9223370000000000000` and `9223370000000000000`. Both equality results were `false` at each bound, including the exactly representable lower bound.

The probe also ran this query, with `double precision` replaced by `real` in the inner cast for the real path:

```sql
WITH converted AS (
  SELECT $1::numeric AS source, ($1::numeric::double precision)::double precision AS v
), bits AS (
  SELECT source, v, ('x' || encode(float8send(abs(v)), 'hex'))::bit(64)::bigint AS b
  FROM converted
), parts AS (
  SELECT source, v,
         (b & 4503599627370495) + CASE WHEN b >> 52 = 0 THEN 0 ELSE 4503599627370496 END AS significand,
         greatest(b >> 52, 1) - 1075 AS exponent
  FROM bits
), exact AS (
  SELECT source, v, CASE WHEN v < 0 THEN -1 ELSE 1 END * significand *
         CASE WHEN exponent >= 0 THEN power(2::numeric, exponent)
              ELSE power(5::numeric, -exponent) * ('1e' || exponent)::numeric END AS decoded
  FROM parts
)
SELECT source::text, v::text AS converted, decoded::text,
       (source = decoded)::text AS exact_equal
FROM exact;
```

In both paths the decoded numeric values at the signed bounds were `-9223372036854775808.0000000000000` and `9223372036854775808.0000000000000`, with equality results `true` and `false`. Both paths also reported `false` for `0.1` and `true` for `0.5`.

## Decisions

### Exact round trip when the reverse conversion is not faithful

The loss check on a generated conversion is type and round trip (roadmap, Decided). Round trip means the original value is recovered exactly. A reverse conversion that saturates, clamps or rounds back onto the original value does not prove that the value survived.

Fact: bundled SQLite 3.54.1 was probed with 9223372036854775807 in a STRICT INTEGER column. `CAST(v AS REAL)` gives a REAL (2^63) that compares unequal to the source, because SQLite compares INTEGER and REAL values exactly. `CAST(CAST(v AS REAL) AS INTEGER)` saturates back to 9223372036854775807. So a predicate made only of a type check and a round trip passed a lossy value, and a user who answered "guard" would have lost precision silently.

Choice: for SQLite INTEGER → REAL, the loss predicate also requires an exact comparison of the converted value with the original. A non-NULL value converts without loss only when `typeof(CAST(v AS REAL)) = 'real' AND CAST(CAST(v AS REAL) AS INTEGER) = v AND CAST(v AS REAL) = v`. NULL is never a loss. The same rule applies to every other type pair of either dialect whose reverse conversion is not faithful (it saturates, clamps or rounds). Such pairs are found by probing both bounds of the source type. For each of them, the loss predicate adds an exact comparison of the converted value with the original, in a domain where the engine compares them exactly. This rule does not change the classification of a pair: STRICT INTEGER → REAL stays "may lose"; the non-STRICT pair follows the decision "Non-STRICT source columns hold any storage class".

Reason: invariant 1 (no silent coercion) and the Decided definition of round trip (converting back gives the original) require the guard to flag every lossy value. The exact comparison only adds guards. It adds no question, no answer, no refusal at generate and no new failure at apply.

Rejected: refusing INTEGER → REAL at generate. That would be a new refusal, which only the user may decide.

A pair with neither a faithful round trip nor an exact comparison follows the decision "Conversions that read the session or cannot be reversed".

### Non-STRICT source columns hold any storage class

Choice: in SQLite, the classification of a type change (lossless, may lose, may fail, both), its convertibility predicate and its loss predicate cover every storage class the source column can hold, not only the one its declared type suggests. Any column of a non-STRICT table, whatever its declared type, can hold NULL, INTEGER, REAL, TEXT and BLOB values, because affinity converts only the values it can and stores the others unchanged. An `ANY` column of a STRICT table can also hold all five. A typed column of a STRICT table holds only NULL and the storage class its declared type admits. The source table's mode decides which storage classes the source can hold. The target column's declared type decides the `CAST`. A pair is "may fail" or "both" whenever some storage class the source can hold does not convert to the target, that is, whenever the `CAST` would invent a value. So non-STRICT INTEGER → REAL is "both" and asks the loss question and the failure question, while STRICT INTEGER → REAL stays "may lose". The ADR lists STRICT and non-STRICT sources as separate rows wherever their classification or predicates differ.

Fact: on bundled SQLite 3.54.1 (2026-12-05), `CREATE TABLE old(v INTEGER); INSERT INTO old VALUES (12), (9223372036854775807), ('abc'), ('12abc'); SELECT typeof(v), quote(v), quote(CAST(v AS REAL)) FROM old;` keeps 'abc' and '12abc' as TEXT in the INTEGER column, and `CAST(v AS REAL)` turns them into `0.0` and `12.0`. The integer bound converts to `9.2233720368547758e+18`, and the exact loss predicate flags it.

Reason: invariants 2 and 3 say that accepting loss never covers values that can't be converted, and that no answer lets the engine invent a value. If the non-STRICT pair offered only "accept loss", the copy would turn 'abc' into 0.0. Classifying it "both" uses the two existing question kinds and the Decided rule that a conversion with both possibilities asks both questions. Its failure guard is the one the roadmap describes. It adds no question kind, no answer, no refusal at generate and no new kind of failure at apply.

Rejected: keeping "may lose" for both table modes. That would need either a refusal at generate or a failure guard on a pair that asks no failure question, and the roadmap describes neither.

### STRICT typing counts only where every engine of the shared SQLite paths enforces it

Choice: the SQLite classification of a type change, its convertibility predicate and its loss predicate are computed once, in the shared SQLite paths, for every engine those paths serve: bundled SQLite, and D1 and libSQL through the same code. So the storage classes a source column can hold are the union of what each of those engines lets it hold. A column of a STRICT table counts as holding only NULL and its declared storage class only when a native probe shows that every such engine enforces that class for that kind of column (ordinary column, VIRTUAL generated column, STORED generated column). Otherwise it counts as holding all five storage classes, and the decision "Non-STRICT source columns hold any storage class" applies to it as to a non-STRICT column. A VIRTUAL generated column of a STRICT table therefore counts as holding all five classes: retyping it from INTEGER into a regular REAL column is "both". The same rule governs every later probe that finds an engine of the shared paths not enforcing a STRICT type: such a probe changes the row's classification and needs no new decision.

The same principle applies to convertibility. A value converts only when the target's `CAST` interprets its whole spelling. A `CAST` that reads only a prefix and drops the rest invents a value (`'12abc'` → 12, and `'1e2'` → 1 for INTEGER), so that value counts as failing, never as lossy. Spelling that the `CAST` normalizes without changing the number (padding, leading zeros) stays a loss, caught by the round trip.

Fact (2026-12-05, probe P5): in a STRICT table whose INTEGER VIRTUAL generated column yields `'abc'` and `'12abc'`, bundled SQLite 3.54.1 rejects the values, and pinned libSQL accepts them. When that column becomes a regular REAL column, the rebuild copies a generated source into the now writable target (`rebuildCopy`, libs/sqlite/src/rebuild.ts), and libSQL writes `0.0` and `12.0`. Probe P4 shows that INTEGER `CAST` reads only a numeric prefix (`'1e2'` → 1, `'0.5e2'` → 0).

Reason: invariant 3 (no invented values) and the decision "Non-STRICT source columns hold any storage class" require the classification to cover every storage class the source can actually hold. If the pair stayed "may lose" only, "accept loss" would let libSQL turn `'abc'` into `0.0`. Classifying the pair "both" uses the two existing question kinds and the Decided rule that a conversion with both possibilities asks both questions. It adds no question kind, no answer, no refusal at generate and no new kind of failure at apply. On bundled SQLite, the failure guard for such a column counts zero failing values. The cost is one extra question when a STRICT generated column becomes a regular column of another type.

Rejected: keeping "may lose", because accepting loss would invent values on libSQL. Refusing the change at generate, because that is a new refusal, which only the user may decide. A libSQL-only classification through the libSQL dialect profile, because libSQL is an experimental dialect that this roadmap changes only through the shared SQLite paths.

### Conversions that read the session or cannot be reversed

Choice:

1. A converted value must depend on the source value alone. When the engine's cast also uses anything else, such as a session setting (PostgreSQL `TimeZone`) or the current date or time, the part it takes from there is invented. Every non-NULL source value whose converted value depends on it counts as failing. The convertibility predicate excludes it, so "accept failure" aborts before the conversion and "fallback" replaces it with the literal. A source value whose converted value does not depend on it is convertible: NULL, and an infinity that converts to the same infinity whatever the session. A non-NULL source value that the cast turns into NULL is also invented and counts as failing.
2. Round trip needs a reverse conversion that depends on the converted value alone. Sometimes the target type has no cast back to the source type, or the reverse cast itself reads the session, and no exact comparison of the converted value with the original exists. Then nothing proves that a value survived, so every convertible non-NULL value counts as lossy, and its loss predicate is true. Where an exact comparison exists, the decision "Exact round trip when the reverse conversion is not faithful" applies instead.
3. These rules apply to every type pair of both dialects. A later probe that finds a cast reading the session, a cast that turns a non-NULL value into NULL, or a missing or session-dependent reverse applies them without a new decision.

Effect on the pairs probed so far:

- PostgreSQL `time → timetz` supplies the offset from the session, so every non-NULL value fails. The pair is "may fail".
- PostgreSQL `timestamp → time` turns ±infinity into NULL, so those values fail. It discards the date and `time` has no cast back to `timestamp`, so every finite value is lossy. The pair is "both".
- The same rule governs every PostgreSQL cast that reads `TimeZone`. Among the pairs that `generate` accepts, these are `timestamp ↔ timestamptz`, `date → timestamptz`, `timestamptz → date`, `timestamptz → time` and `timestamptz → timetz`. Every finite non-NULL value fails, and the PostgreSQL specification classifies each pair by applying rules 1 and 2.

Facts: the PostgreSQL probes recorded in this ADR (P20), on PostgreSQL 18.7 (2026-12-05), show the following. Casting `time` to `timetz` supplies the session's offset. Casting `timestamp` to `time` discards the date and turns infinities into NULL, and no cast leads back.

Reason: Invariant 1 (no silent coercion) rules out relying on the session to supply part of a value. Invariant 3 (no invented values) and the decision "Non-STRICT source columns hold any storage class" count a value that the cast would invent as failing, never as lossy, and invariant 2 says accepting loss never covers such a value. The Decided loss check is type and round trip, with converting back giving the original. Without a reverse that depends on its input alone, the original cannot be shown to come back, so the conservative reading counts the value as lost. Both rules only add guards. They use the two existing question kinds and the four existing answers. They add no refusal at generate and no new kind of failure at apply. The cost: a column that holds finite values can no longer be retyped through a cast that reads `TimeZone` without either aborting ("accept failure") or replacing those values ("fallback").

Rejected:

- Authorizing the session offset, because it contradicts invariant 3. Only the user may change an invariant.
- Refusing these pairs at generate, because that is a new refusal, which only the user may decide.
- Pinning a time zone in the generated SQL, because UncutSQL would then choose a value.
- Treating session dependence as loss, because "accept loss" would then let the engine invent the offset.

### PostgreSQL uses the existing scratch guard mechanism

P19 verifies that an INSERT into the drop guard's scratch table reports its failing row in PostgreSQL's DETAIL. Reuse its lock, scratch table and CHECK, and keep the count in the reason text so the integer violation field never has to store a bigint count. Run the type-change checks in the migration transaction under the existing ACCESS EXCLUSIVE lock, immediately before the corresponding ALTER COLUMN TYPE and while the source column still has its original type. Drop the scratch table before the ALTER. The lock remains held until transaction end.

### A PostgreSQL enum USING conversion may fail

P19 shows that a missing target label aborts the cast through text. Ask the failure question for a text-like or enum source when its full set of possible spellings has not been proven to belong to the target enum. Test label membership using the same text representation as the conversion and exact string equality. For arrays, test every non-NULL element and apply a fallback to the column value. An enum whose labels are all present in the target needs no failure question. Any loss check is a separate decision.

### Refuse pairs without a reliable convertibility predicate

Refuse the change at generate when failure is possible and a reliable convertibility predicate is unavailable. The accept-failure guard and fallback both need that predicate. P6 shows that a SQLite BLOB can pass the SQL byte round trip and fail native TEXT readback, and P8 shows that valid UTF-8 can truncate at NUL. Refuse any SQLite TEXT target whose source domain includes BLOB until the shared paths have a reliable readback predicate. Apply the same rule to PostgreSQL pairs.

### Generated destination columns are recomputed, not converted

Choice:

1. A type change converts only the values that the migration copies or casts from the old column into the new one. When the destination column is generated (STORED or VIRTUAL) and the engine computes its value from the generation expression over the new row during the migration, no old value of that column reaches the new one. The value the engine stores or returns is the expression's result under the new declared type, as on every later insert or update. Changing the declared type of such a column changes its generation, like changing its expression. It is not a conversion: it has no classification, asks neither question, adds no guard and offers no fallback.
2. The data such a column derives from lives in the base columns it reads. The migration copies or retypes those columns under their own classification, predicates and guards, so the row's information is protected where it is stored.
3. A generated source copied into a writable destination is a conversion. Its old value is copied with the explicit `CAST` and classified as the SQLite specification states (a STRICT generated source counts as holding every storage class).
4. The rule applies to both dialects and to every later probe of this family without a new decision. When a probe shows that the engine recomputes a generated destination, this rule applies. When a probe shows that the engine converts the old stored value of a generated column instead, that column is a conversion and the normal classification, guards and fallback apply.
5. Existing behavior around generated columns does not change. The SQLite rebuild still refuses to copy an ordinary column into a generated one (`rebuildColumns`, libs/sqlite/src/rebuild.ts). PostgreSQL still refuses the generated enum retype, a column becoming generated, a STORED/VIRTUAL switch and the type change of a column that a generated column reads (`UnsupportedTypeChange`, `UnsupportedGeneratedChange`, `GeneratedDependency` in libs/postgresql/src/migration/lower.ts). An engine that rejects a recomputed value (a STRICT SQLite table) aborts the migration, as it does today for any change of a generated column.

Fact (2026-12-05, bundled SQLite 3.54.1): `v REAL GENERATED ALWAYS AS (raw) STORED` was retyped to NUMERIC. Two rows had the same old value `9007199254740992` (REAL) because `raw` held `9007199254740992` and `9007199254740993`. The rebuilt values were `9007199254740992` and `9007199254740993`. The explicit `CAST` of the old value and the exact round-trip check passed for both rows, so the old value cannot predict the recomputed one. The rebuild copies only writable destination columns (`rebuildColumns`), never a generated one.

Reason: invariants 1 to 3 and the roadmap's terms concern information stored in the database. A recomputed value is a function of base columns that the migration copies under their own guards. Recomputing it under the new type loses no stored information (in the probe the new value is closer to `raw` than the old one). The engine computes it from the user's new declaration rather than by converting an old value, so the migration invents nothing. Invariant 4 (questions only when they apply) then rules out asking. Guarding the old derived value against the recomputed one would compare two derivations, flag changes that lose nothing, require modeling column affinity, which the Decided explicit-`CAST` copy avoids, and need a failure answer whose fallback literal cannot be written into a generated column.

Rejected: a pre-copy guard comparing the old generated value with the recomputed one, for the reasons above. Refusing such retypes at generate, because that is a new refusal, which only the user may decide.

### A fallback literal fits only a column the conversion can write

Choice:

1. A fallback literal fits the target column only when the generated conversion can put it into that column: the SQLite copy `CASE` into a writable destination column, or the PostgreSQL `USING CASE … END` of `ALTER COLUMN … TYPE`. When the engine forbids, for that column, the SQL that would carry the literal, no literal fits the column. `generate` rejects a fallback answer for it through the existing check that a fallback literal fits the target column (roadmap, Decided), and "accept failure" is the only answer it accepts to that column's failure question.
2. A PostgreSQL STORED generated column is such a column. PostgreSQL converts its old stored value under `ALTER COLUMN … TYPE`, so point 4 of the decision "Generated destination columns are recomputed, not converted" makes it a conversion. Its pair is classified as for an ordinary column. It asks the questions its classification calls for, and its loss and failure guards run on the old stored values before the ALTER, as for any column. Only the fallback cannot be carried: PostgreSQL rejects `USING` on a generated column (SQLSTATE 42611) and rejects writing a value into it.
3. A PostgreSQL VIRTUAL generated column is recomputed, so point 1 of the same decision applies: no classification, no question, no guard.
4. The rule covers every later probe of this family without a new decision. Whenever a probe shows that an engine forbids the fallback's SQL form for some kind of column, a fallback answer for that kind of column does not fit.

Facts (2026-12-05, PostgreSQL 18.7, native probes recorded in this ADR): retyping a STORED generated column converted its old stored value, and retyping a VIRTUAL generated column recomputed it. Narrowing a STORED generated column whose stored value did not fit raised SQLSTATE 22003. The same ALTER with a `USING` clause raised SQLSTATE 42611, because PostgreSQL forbids `USING` on generated columns.

Reason: the roadmap decides that the fallback is a literal that must fit the target column, checked at generate. A literal that the migration cannot write into the column does not fit it. Invariant 3 (no invented values) holds: the accept-failure guard aborts before any failing value is converted. The rule uses the two existing question kinds, the four existing answers and the existing fit check. It adds no refusal of a type change at generate and no new kind of failure at apply. It leaves the existing generated-column lowering of both dialects unchanged (point 5 of "Generated destination columns are recomputed, not converted"). The cost: a STORED generated column whose old values may fail to convert can be retyped only when no value fails, or after the user changes its base columns or its expression.

Rejected: a different PostgreSQL lowering for STORED generated retypes (for example recomputing the column through `SET EXPRESSION` so that no fallback is needed), because it changes the generated-column behavior that point 5 of "Generated destination columns are recomputed, not converted" keeps, and it changes the SQL users see. Refusing these retypes at generate, because that is a new refusal, which only the user may decide.

## SQLite specification

### Classification and copy

Use the destination affinity for the conversion CAST: INTEGER, REAL, NUMERIC, TEXT or BLOB. A declaration with no type uses BLOB affinity. Non-STRICT ANY uses NUMERIC affinity. The explicit CAST for STRICT ANY is `CAST(v AS ANY)`, which uses NUMERIC parsing (P3). STRICT ANY stores that result without NUMERIC affinity normalization.

The source rows below are exhaustive. The single-class rows allow NULL as well as the indicated class. Use those rows for enforced STRICT typed sources. Ordinary typed STRICT columns passed the enforcement probe (P7). The all-classes row covers every ordinary non-STRICT declaration, STRICT ANY, STRICT VIRTUAL and STRICT STORED generated sources, and any further STRICT column kind that a shared engine fails to enforce. For a STRICT generated source, these rows apply when its old value is copied to a writable destination. A generated destination receives no copied value and is not classified (decision "Generated destination columns are recomputed, not converted").

| Source storage   | INTEGER  | REAL     | NUMERIC  | TEXT     | BLOB     | STRICT ANY |
| ---------------- | -------- | -------- | -------- | -------- | -------- | ---------- |
| INTEGER only     | Lossless | May lose | Lossless | Lossless | Lossless | Lossless   |
| REAL only        | May lose | Lossless | Lossless | May lose | May lose | Lossless   |
| TEXT only        | Both     | Both     | Both     | Lossless | Lossless | Both       |
| BLOB only        | Both     | Both     | Both     | May fail | Lossless | Both       |
| All five classes | Both     | Both     | Both     | Both     | May lose | Both       |

Use the same table for changes of declaration with unchanged affinity. A converting copy uses an explicit CAST even when the affinity stays the same. For example, non-STRICT INTEGER to BIGINT can truncate a stored REAL and fails on `'12abc'`; it is **both**. A proven identity on an enforced source, such as STRICT INT to INTEGER with the same key semantics, is lossless. An unchanged declaration has no type-change expression.

Let `c` denote the conversion expression. Its value has the destination storage class: INTEGER, REAL, TEXT, BLOB, or INTEGER or REAL for NUMERIC and the numeric CAST to STRICT ANY. NULL passes through. For a NUMERIC-affinity destination, make the stored representation explicit in both the copy and the guard. Starting from `n = CAST(v AS NUMERIC)`, use `CAST(n AS INTEGER)` when `typeof(n) = 'real' AND +n > -9223372036854775808 AND +n < 9223372036854775807 AND CAST(n AS INTEGER) = +n`, and use `n` otherwise. P2 crosses the CAST-versus-storage boundary even though the value is within the INTEGER range. The endpoint REALs at ±2^63 remain REAL. The implementation slice must confirm the normalization on every shared path.

### Convertibility

For INTEGER, REAL, NUMERIC and STRICT ANY, dispatch by `typeof(v)`. NULL, INTEGER and REAL convert. For TEXT and BLOB let `s = CAST(v AS TEXT)`. Require `instr(s, char(0)) = 0` and, for BLOB, `CAST(s AS BLOB) = +v` so decoding did not consume only part of the bytes.

- INTEGER uses the whole-spelling predicate in P14, following P4. Both `'0012'` and `' 12'` convert. `'1e2'`, `'1.5'`, `'abc'` and `'12abc'` fail. Apply the same rule to the byte spelling from BLOB.
- REAL, NUMERIC and STRICT ANY also require `CAST(v AS NUMERIC) = CAST(v AS TEXT)` as in P10. The comparison uses numeric affinity for the entire spelling. Keep this spelling test separate from the copy CAST. In particular `'1e2'` converts to REAL and its spelling loss is tested separately.
- BLOB has no failure check. Its explicit CAST produces a BLOB for every non-NULL input.
- TEXT has no failure check for INTEGER, REAL or TEXT source values. For BLOB require the same bytes after casting and readback through every shared path (user decision, 2026-12-05). P6 rules out using the SQL byte round trip alone. P8 rules out UTF-8 validity alone. Until an exact byte-level predicate covers the database encoding and the shared drivers' readback, there is no reliable shared predicate for the BLOB branch of any TEXT target. The generate refusal above applies to these pairs.

### Loss

Apply the following predicates only to convertible non-NULL values. Flag loss if the destination storage class is wrong or if any applicable test for the original class fails. A lossless pair needs no emitted test. Use storage-class-neutral numeric operands (`+v` and `+c`) and compare TEXT spellings as BLOB bytes so declared collations cannot hide a change.

| Original class | Converted numeric                                                              | Converted TEXT                                      | Converted BLOB                                                           |
| -------------- | ------------------------------------------------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------ |
| INTEGER        | `CAST(c AS INTEGER) = +v AND +c = +v`                                          | `CAST(c AS INTEGER) = +v`                           | `CAST(c AS INTEGER) = +v`                                                |
| REAL           | `CAST(c AS REAL) = +v AND +c = +v`                                             | `CAST(c AS REAL) = +v` and exact decimal comparison | `CAST(c AS REAL) = +v` and exact decimal comparison of `CAST(c AS TEXT)` |
| TEXT           | `CAST(CAST(c AS TEXT) AS BLOB) = CAST(v AS BLOB)` and exact decimal comparison | Byte identity                                       | `CAST(CAST(c AS TEXT) AS BLOB) = CAST(v AS BLOB)`                        |
| BLOB           | `CAST(c AS BLOB) = +v` and exact decimal comparison                            | Byte identity required by convertibility            | `+c = +v`                                                                |

The two numeric operands in the INTEGER→REAL predicate compare exactly on both engines (P9). The reverse cast saturates at the upper INTEGER bound and needs that additional comparison. Conversely an INTEGER result must compare exactly to an original REAL before a round trip through REAL can prove preservation.

For numeric-to-spelling and spelling-to-numeric pairs that require exact decimal comparison, compare the numeric value's exact decimal expansion with the spelling. INTEGER can use its canonical signed decimal digits and scale zero. For finite REAL, decompose the binary64 value into an integer significand and a power of two by exact power-of-two scaling. For a negative binary exponent `-k`, multiply the significand digits by 5 `k` times and use decimal scale `k`. For a positive exponent, multiply the digits by 2 and use scale zero. Normalize the resulting decimal and the spelling to sign, significant digits and scale, absorbing the spelling's exponent and removing redundant leading and trailing zeros. Compare those components exactly, treating all zero spellings as numeric zero. A non-finite numeric value cannot equal a finite decimal spelling. The round-trip byte test separately catches padding and changed spelling. The implementing slice must validate the SQL against P12 on both engines.

### Guard and fallback

Emit a guard before any rebuild copy, including within a D1 rebuild closure, and evaluate it against the old table and the mapped source column. Use the existing scratch naming and lifetime from `libs/sqlite/src/migration.ts`. Emit a named CHECK for each selected guard and drop its scratch table on success.

```sql
CREATE TABLE "scratch" (
  violations INTEGER
  CONSTRAINT "type_change_failure: t.c has values that cannot convert to INTEGER"
  CHECK (violations = 0)
);
INSERT OR ROLLBACK INTO "scratch"
SELECT count(*) FROM "t" WHERE NOT (convertible);
DROP TABLE "scratch";
```

For loss, name the constraint `type_change_loss: t.c would lose information converting to INTEGER` and count rows where `convertible AND lossy`. When both guards apply, run the failure guard first. The exact SQLite messages for these examples are `CHECK constraint failed: type_change_failure: t.c has values that cannot convert to INTEGER` and `CHECK constraint failed: type_change_loss: t.c would lose information converting to INTEGER`. The table, column, target type and guard kind are static (user decision, 2026-12-05). The count remains in the CHECK input.

With a fallback answer, validate the literal against the destination column during generation and use it in the failing branch of the copy expression in `rebuildCopy`:

```sql
INSERT OR ROLLBACK INTO "replacement" ("c")
SELECT CASE WHEN convertible THEN CAST("c" AS INTEGER) ELSE 7 END
FROM "t";
```

Here `convertible` stands for the per-row predicate and `7` for the validated literal. For a NUMERIC destination, the successful branch uses the explicit normalization above. A fallback applies only to failure. A value that converts with loss still requires the separate loss answer.

The SQLite driver authorizer in `libs/sqlite-driver/src/script.ts` accepts this guard without an allowlist change (P15). The create and drop cancel during static replay (ADR 0036). The implementing slice must verify the generated statements through replay and each runner. The SQLite and libSQL profiles use `INSERT OR ROLLBACK`. D1 uses its existing plain `INSERT` form and transactional batch. The D1 application path is a hypothesis for that slice to verify.

Predicates and the copy use named columns, so the SQL also applies to WITHOUT ROWID tables. The ordinary rowid copy mapping still runs where applicable. Existing rebuild rules determine writable columns and preserve keys and generated target expressions. Both D1 and libSQL use the same classification and predicate rules.

## PostgreSQL specification

Replace the non-enum `TypeConversion` warning with the loss question for a possibly lossy pair and the failure question for a possibly failing pair. Ask both when both apply. Keep the existing `UnsupportedTypeChange` refusal for unsupported pairs. The successful conversion uses an explicit `USING` expression.

### Cast evidence

- For bounded `varchar` narrowing, P17 distinguishes assignment failure from explicit truncation. With the explicit cast, compare the non-NULL source and result as text under `COLLATE "C"` to detect loss.
- For `numeric` to `integer`, P16 tests `round(v) BETWEEN -2147483648 AND 2147483647` as a candidate convertibility predicate. Compare `(v::integer)::numeric` with `v` on convertible values to detect loss. The matrix probe covers the actual out-of-range casts, the other widths and the special values.
- For `bigint` to `double precision`, P16 rules out mixed-type equality and P22 rules out converting to `numeric` with the built-in float cast. The matrix probe also tests decoding the floating-point significand and exponent into `numeric`.
- For timestamp conversions, P18 requires the predicate and conversion to account for the same time zone. The matrix probe checks the finite bounds and both infinities.

### Guard and fallback

Example failure check for `public.probe.v`, inside the up transaction:

```sql
LOCK TABLE public.probe IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (
  reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)
) ON COMMIT DROP;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation)
SELECT 'type_change_failure: public.probe.v count=' || count(*), 1
FROM public.probe
WHERE v IS NOT NULL AND NOT pg_input_is_valid(v, 'integer')
HAVING count(*) > 0;
DROP TABLE pg_temp."__uncutsql_drop_guard";
```

For a loss guard use `type_change_loss` and count only convertible non-NULL values for which the loss predicate is true. Put the loss predicate inside a CASE branch gated by convertibility before evaluating any cast that can fail. The failure guard above emits SQLSTATE `23514` with the message and DETAIL in P21.

No driver allowlist change is required. In `libs/postgresql-driver/src/script.ts`, `guardIndex` covers the scratch-table CREATE, INSERT and DROP prefixes. The INSERT exception covers `SELECT` with the aggregate and `HAVING` shown here. The existing statement rules cover `LOCK TABLE` and `ALTER TABLE`. Replay creates and drops the scratch table as for drop guards (ADR 0036).

P17 verifies the fallback form. The production expression must also preserve source NULLs:

```sql
ALTER TABLE public.probe ALTER COLUMN v TYPE integer
USING CASE
  WHEN v IS NULL THEN NULL
  WHEN pg_input_is_valid(v, 'integer') THEN v::integer
  ELSE 7::integer
END;
```

The ELSE branch contains the target-typed literal validated at generate. An accepted loss and a fallback for failed conversion apply to different sets of values.
