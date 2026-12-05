# ADR 0042 — Type change guards

**Proposed (2026-12-05).** Column type changes that may lose or fail on data become explicit decisions guarded at apply time. The [type change guards roadmap](../roadmaps/type-change-guards.md) tracks implementation.

## Inventory

SQLite pairs writable columns and preserves rowids in `libs/sqlite/src/rebuild.ts`. Ordinary rebuilds and D1 closure copies share the same copy steps. The drop guard and rebuild preflight in `libs/sqlite/src/migration.ts` provide the scratch-table and zero-violation CHECK patterns. The profile chooses `INSERT OR ROLLBACK` or `INSERT`. The shipped SQLite script runner authorizes the transaction body in `libs/sqlite-driver/src/script.ts`, and static replay tracks each statement's structural effect ([ADR 0036](./0036-script-semantics.md)).

Remaining inventory to be completed by TCG-01.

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

## Decisions

### Exact round trip when the reverse conversion is not faithful

The loss check on a generated conversion is type and round trip (roadmap, Decided). Round trip means the original value is recovered exactly. A reverse conversion that saturates, clamps or rounds back onto the original value does not prove that the value survived.

Fact: bundled SQLite 3.54.1 was probed with 9223372036854775807 in a STRICT INTEGER column. `CAST(v AS REAL)` gives a REAL (2^63) that compares unequal to the source, because SQLite compares INTEGER and REAL values exactly. `CAST(CAST(v AS REAL) AS INTEGER)` saturates back to 9223372036854775807. So a predicate made only of a type check and a round trip passed a lossy value, and a user who answered "guard" would have lost precision silently.

Choice: for SQLite INTEGER → REAL, the loss predicate also requires an exact comparison of the converted value with the original. A non-NULL value converts without loss only when `typeof(CAST(v AS REAL)) = 'real' AND CAST(CAST(v AS REAL) AS INTEGER) = v AND CAST(v AS REAL) = v`. NULL is never a loss. The same rule applies to every other type pair of either dialect whose reverse conversion is not faithful (it saturates, clamps or rounds). Such pairs are found by probing both bounds of the source type. For each of them, the loss predicate adds an exact comparison of the converted value with the original, in a domain where the engine compares them exactly. This rule does not change the classification of a pair: STRICT INTEGER → REAL stays "may lose"; the non-STRICT pair follows the decision "Non-STRICT source columns hold any storage class".

Reason: invariant 1 (no silent coercion) and the Decided definition of round trip (converting back gives the original) require the guard to flag every lossy value. The exact comparison only adds guards. It adds no question, no answer, no refusal at generate and no new failure at apply.

Rejected: refusing INTEGER → REAL at generate. That would be a new refusal, which only the user may decide.

If a pair has neither a faithful round trip nor an exact comparison, TCG-01 stops and reports the probe facts instead of choosing a predicate.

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

## SQLite specification

### Classification and copy

Use the destination affinity for the conversion CAST: INTEGER, REAL, NUMERIC, TEXT or BLOB. A declaration with no type uses BLOB affinity. Non-STRICT ANY uses NUMERIC affinity. The explicit CAST for STRICT ANY is `CAST(v AS ANY)`, which uses NUMERIC parsing (P3). STRICT ANY stores that result without NUMERIC affinity normalization.

The source rows below are exhaustive. The single-class rows allow NULL as well as the indicated class. Use those rows for enforced STRICT typed sources. Ordinary typed STRICT columns passed the enforcement probe (P7). The all-classes row covers every ordinary non-STRICT declaration, STRICT ANY, STRICT VIRTUAL and STRICT STORED generated sources, and any further STRICT column kind that a shared engine fails to enforce. For a STRICT generated source, these rows apply when its old value is copied to a writable destination.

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
- TEXT has no failure check for INTEGER, REAL or TEXT source values. For BLOB require the same bytes after casting and readback through every shared path (user decision, 2026-12-05). P6 rules out using the SQL byte round trip alone. P8 rules out UTF-8 validity alone. Until an exact byte-level predicate covers the database encoding and the shared drivers' readback, there is no reliable shared predicate for the BLOB branch of any TEXT target. TCG-01-1-g settles the available behavior for those pairs in both dialects.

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
