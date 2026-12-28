# ADR 0042 — Type change guards

**Accepted (2026-12-05).** Column type changes that may lose or fail on data become explicit decisions guarded at apply time. The [type change guards roadmap](../roadmaps/type-change-guards.md) tracks implementation.

## Inventory

Paths and line numbers refer to the branch before implementation.

- **SQLite rebuild planning and copy.** `rebuildCopy` resolves renames and retains accessible rowids (`libs/sqlite/src/rebuild.ts:96`, `:137`). The writable-column selection referred to as `rebuildColumns` below is the loop inside `rebuildCopy` at `libs/sqlite/src/rebuild.ts:123`. `rebuildSteps` emits the row copy at `libs/sqlite/src/rebuild.ts:211`. The ordinary rebuild and the D1 closure use those same copy steps (`libs/sqlite/src/migration.ts:895`, `:903`, `:943`).
- **SQLite drop guards.** Lowering allocates the profile's scratch table (`libs/sqlite/src/migration.ts:856`). `CheckDrop` creates its named zero-violation CHECK, inserts using the profile's verb, and drops the scratch table (`libs/sqlite/src/migration.ts:913`).
- **PostgreSQL type changes.** The `pg_cast` data, assignment and modifier support, and `lossless()` are in `libs/postgresql/src/migration/casts.ts:15`, `:91`, and `:158`. Lowering emits `AlterColumnType` at `libs/postgresql/src/migration/lower.ts:1586`, reports `UnsupportedTypeChange` at `:1523`, and warns with `TypeConversion` at `:1609` and `:1616`.
- **PostgreSQL enum conversion.** `enumRetype` chooses the conversion path (`libs/postgresql/src/migration/casts.ts:119`). The text or text-array `USING` cast is built in `libs/postgresql/src/migration/lower.ts:1560` and rendered in `libs/postgresql/src/migration/encode.ts:145`. See [ADR 0028, Decision 4](./0028-postgresql-enums.md#decision-4--migrations).
- **PostgreSQL drop guards.** Lowering plans checks and locks (`libs/postgresql/src/migration/lower.ts:2412`). Encoding emits the lock and violation row (`libs/postgresql/src/migration/encode.ts:273`), and brackets consecutive checks with scratch-table creation and removal (`libs/postgresql/src/migration/encode.ts:295`, `:319`).
- **Decisions.** Core defines the question and its `drop`, `drop_if_empty`, and `rename` answers, prepares questions, and reviews answers (`libs/core/src/decisions.ts:25`, `:167`, `:175`, `:433`). The CLI prompts from those questions (`libs/cli/src/prompts/generate.ts:13`, `:91`), reads and writes the decision file (`libs/cli/src/decision-file.ts:75`, `:95`), and writes the resolved `-- uncutsql-decisions:` line (`libs/cli/src/workflow.ts:87`). The `Dialect` interface supplies the lowering and encoding boundary (`libs/core/src/dialect.ts:45`, `:68`, `:75`).
- **Driver allowlists.** SQLite's transaction-body authorizer is at `libs/sqlite-driver/src/script.ts:20`. PostgreSQL recognizes the scratch-table exception at `libs/postgresql-driver/src/script.ts:161` and applies the statement allowlist at `:437`.
- **Static replay.** `replayDocuments` folds parsed migrations through the dialect model (`libs/cli/src/apply.ts:184`). SQLite handles create, drop and copy separately (`libs/sqlite/src/database.ts:1206`, `:1236`, `:1241`). PostgreSQL applies inserts and table alterations, drops and creates as individual statements (`libs/postgresql/src/database.ts:2065`, `:2109`, `:2112`, `:2136`). Scratch creation and removal cancel structurally. See [ADR 0036, Decision 4](./0036-script-semantics.md#decision-4--multi-statement-patterns).

Implementation files for the next slices:

- **TCG-02:** `libs/core/src/{decisions,dialect,diff,migration,index}.ts`, CLI decision entry points in `libs/cli/src/{decision-file,generate,rebase,workflow}.ts`, `libs/cli/src/{commands/comparison,prompts/generate}.ts`, and `libs/cli/schemas/decisions.schema.json`.
- **TCG-03:** `libs/sqlite/src/{dialect,migration,rebuild}.ts` and the shared hook wiring in `libs/libsql/src/dialect.ts`. D1 inherits SQLite's dialect capabilities.
- **TCG-04:** `libs/postgresql/src/dialect.ts` and `libs/postgresql/src/migration/{casts,lower,encode}.ts`. Driver allowlist coverage belongs in the driver tests for both dialects.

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

Bundled SQLite 3.50.4 (Node.js 22.19 and 24.11, the lowest Node.js the drivers accept), 2026-12-06: the same rows as pinned libSQL. The shared classification already counts STRICT generated sources as holding every storage class, so it holds on that engine too.

Bundled SQLite 3.53.3 (Node.js 24.19.0), 3.53.4 (Node.js 24.22.2) and 3.54.0 (Node.js 26.13.0), probed 2026-12-19: ordinary, VIRTUAL and STORED columns each reject REAL, TEXT and BLOB with the same error messages and return only NULL and INTEGER. These intermediate results show that 3.54.1 is not a transition version. The native tests now compare each complete insert/row profile with the two documented profiles instead of inferring behavior from the SQLite version.

### P8. Valid UTF-8 can truncate at a NUL

Bundled SQLite 3.54.1 and libSQL 0.5.29 (SQLite 3.45.1), 2026-12-05, UTF-8 databases.

```sql
SELECT typeof(v) AS storage, hex(quote(v)) AS quoted,
       hex(CAST(v AS BLOB)) AS bytes, v
FROM (SELECT CAST(x'610062' AS TEXT) AS v);
```

Both SQL engines report `text`, `276127` and `610062`. The bundled driver returns three characters, `a`, U+0000 and `b`. The pinned driver returns `a`. The bundled driver of Node.js 22.19 and 24.11 (SQLite 3.50.4), probed 2026-12-06, also returns `a`; the refusal of BLOB sources to TEXT targets covers it.

Node.js 24.19.0 (SQLite 3.53.3), 24.22.2 (3.53.4) and 26.13.0 (3.54.0), probed 2026-12-19, also return all three characters with unchanged SQL `storage`, `quoted` and `bytes`. The tests therefore accept only the two complete documented readback rows, `a` and `a\0b`, and do not infer readback from the SQLite version.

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

These pairs are in the current assignment cast list. The first takes its offset from the session. The other pairs discard the date and return NULL for infinite timestamps. The PostgreSQL specification applies the session and irreversible conversion rule to these results.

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

### P23. Built-in cast matrix

PostgreSQL 18.7 (180007), 2026-12-05. The harness ran the following statements, then ran the SELECT separately for each source literal `L` and target `T` in each row. `S` is the source type, except that `character` sources use `character(5)`. The abbreviated temporal names in the tables stand for the full type names in `casts.ts`.

```sql
SET TimeZone TO 'UTC';
SET DateStyle TO 'ISO, MDY';
SET IntervalStyle TO 'postgres';
SET extra_float_digits TO 3;
SHOW server_version_num;
SELECT CAST(CAST(L AS S) AS T)::text AS v;
```

Results follow the source order. Quoted results are the text returned by the query. `<N zeros>` abbreviates exactly N consecutive zero characters. Actual NULL and SQLSTATE are unquoted. A slash separates two target types or their result lists.

| `S`               | Source SQL literals `L`                                                                                                                                                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| bigint            | `'-9223372036854775808'`, `'9223372036854775807'`                                                                                                                                                                                                                                       |
| integer           | `'-2147483648'`, `'2147483647'`                                                                                                                                                                                                                                                         |
| smallint          | `'-32768'`, `'32767'`                                                                                                                                                                                                                                                                   |
| numeric           | `'-9223372036854775808.5'`, `'9223372036854775807.5'`, `'-32768.5'`, `'32767.5'`, `'-2147483648.5'`, `'2147483647.5'`, `'1.25'`, `'0.1'`, `'9.95'`, `'1e1000'`, `'-1e1000'`, `'1e-1000'`, `'NaN'`, `'Infinity'`, `'-Infinity'`                                                          |
| real              | `'-3.4028234663852886e38'`, `'3.4028234663852886e38'`, `'1.401298464324817e-45'`, `'1.25'`, `'0.1'`, `'NaN'`, `'Infinity'`, `'-Infinity'`                                                                                                                                               |
| double precision  | `'-1.7976931348623157e308'`, `'1.7976931348623157e308'`, `'4.9406564584124654e-324'`, `'1.25'`, `'0.1'`, `'32767.5'`, `'-32768.5'`, `'2147483647.5'`, `'-2147483648.5'`, `'9223372036854775808'`, `'-9223372036854775808'`, `'1e-46'`, `'-1e-46'`, `'NaN'`, `'Infinity'`, `'-Infinity'` |
| boolean           | `'true'`, `'false'`                                                                                                                                                                                                                                                                     |
| text              | `'abc'`, `'ab '`, `'é漢字'`                                                                                                                                                                                                                                                             |
| character         | `'abc'`, `'ab '`, `'é漢字'`                                                                                                                                                                                                                                                             |
| character varying | `'abc'`, `'ab '`, `'é漢字'`                                                                                                                                                                                                                                                             |
| date              | `'4714-11-24 BC'`, `'2000-01-02'`, `'5874897-12-31'`, `'infinity'`, `'-infinity'`                                                                                                                                                                                                       |
| timestamp         | `'4714-11-24 00:00:00 BC'`, `'2000-01-02 12:34:56.789123'`, `'294276-12-31 23:59:59.999999'`, `'infinity'`, `'-infinity'`                                                                                                                                                               |
| timestamptz       | `'4714-11-24 00:00:00+00 BC'`, `'2000-01-02 12:34:56.789123+00'`, `'294276-12-31 23:59:59.999999+00'`, `'infinity'`, `'-infinity'`                                                                                                                                                      |
| time              | `'12:34:56.789123'`, `'24:00:00'`                                                                                                                                                                                                                                                       |
| timetz            | `'12:34:56.789123+05:30'`, `'24:00:00+05:30'`                                                                                                                                                                                                                                           |
| interval          | `'1 mon 2 days 03:04:05.789123'`, `'24 hours'`, `'-00:00:00.789123'`, `'infinity'`, `'-infinity'`                                                                                                                                                                                       |
| json              | `'{ "b": 1, "b": 2, "a": 3 }'`, `E'"\\u0000"'`, `'1e1000000'`                                                                                                                                                                                                                           |
| jsonb             | `'{ "b": 1, "a": 3 }'`                                                                                                                                                                                                                                                                  |

| `S`               | `T`                            | Results                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| bigint            | double precision               | `"-9.223372036854776e+18"`, `"9.223372036854776e+18"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| bigint            | integer                        | `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| bigint            | numeric / numeric(2,1)         | `"-9223372036854775808"`, `"9223372036854775807"` / `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| bigint            | real                           | `"-9.223372e+18"`, `"9.223372e+18"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| bigint            | smallint                       | `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| boolean           | character / character(2)       | `"t"`, `"f"` / `"tr"`, `"fa"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| boolean           | character varying / varchar(2) | `"true"`, `"false"` / `"tr"`, `"fa"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| boolean           | text                           | `"true"`, `"false"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| character         | character / character(2)       | `"a"`, `"a"`, `"é"` / `"ab"`, `"ab"`, `"é漢"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| character         | character varying / varchar(2) | `"abc"`, `"ab"`, `"é漢字"` / `"ab"`, `"ab"`, `"é漢"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| character         | text                           | `"abc"`, `"ab"`, `"é漢字"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| character varying | character / character(2)       | `"a"`, `"a"`, `"é"` / `"ab"`, `"ab"`, `"é漢"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| character varying | character varying / varchar(2) | `"abc"`, `"ab "`, `"é漢字"` / `"ab"`, `"ab"`, `"é漢"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| character varying | text                           | `"abc"`, `"ab "`, `"é漢字"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| date              | timestamptz / timestamptz(0)   | `"4714-11-24 00:00:00+00 BC"`, `"2000-01-02 00:00:00+00"`, `SQLSTATE 22008`, `"infinity"`, `"-infinity"` / `"4714-11-24 00:00:00+00 BC"`, `"2000-01-02 00:00:00+00"`, `SQLSTATE 22008`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                                                             |
| date              | timestamp / timestamp(0)       | `"4714-11-24 00:00:00 BC"`, `"2000-01-02 00:00:00"`, `SQLSTATE 22008`, `"infinity"`, `"-infinity"` / `"4714-11-24 00:00:00 BC"`, `"2000-01-02 00:00:00"`, `SQLSTATE 22008`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                                                                         |
| double precision  | bigint                         | `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `"1"`, `"0"`, `"32768"`, `"-32768"`, `"2147483648"`, `"-2147483648"`, `SQLSTATE 22003`, `"-9223372036854775808"`, `"0"`, `"0"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                 |
| double precision  | integer                        | `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `"1"`, `"0"`, `"32768"`, `"-32768"`, `SQLSTATE 22003`, `"-2147483648"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `"0"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                       |
| double precision  | numeric / numeric(2,1)         | `"-179769313486232<294 zeros>"`, `"179769313486232<294 zeros>"`, `"0.<323 zeros>494065645841247"`, `"1.25"`, `"0.1"`, `"32767.5"`, `"-32768.5"`, `"2147483647.5"`, `"-2147483648.5"`, `"9223372036854780000"`, `"-9223372036854780000"`, `"0.<45 zeros>1"`, `"-0.<45 zeros>1"`, `"NaN"`, `"Infinity"`, `"-Infinity"` / `SQLSTATE 22003`, `SQLSTATE 22003`, `"0.0"`, `"1.3"`, `"0.1"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"0.0"`, `"0.0"`, `"NaN"`, `SQLSTATE 22003`, `SQLSTATE 22003` |
| double precision  | real                           | `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"1.25"`, `"0.1"`, `"32767.5"`, `"-32768.5"`, `"2.1474836e+09"`, `"-2.1474836e+09"`, `"9.223372e+18"`, `"-9.223372e+18"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"NaN"`, `"Infinity"`, `"-Infinity"`                                                                                                                                                                                                                                                                                                        |
| double precision  | smallint                       | `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `"1"`, `"0"`, `SQLSTATE 22003`, `"-32768"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `"0"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                               |
| integer           | bigint                         | `"-2147483648"`, `"2147483647"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| integer           | double precision               | `"-2147483648"`, `"2147483647"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| integer           | numeric / numeric(2,1)         | `"-2147483648"`, `"2147483647"` / `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| integer           | real                           | `"-2.1474836e+09"`, `"2.1474836e+09"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| integer           | smallint                       | `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| interval          | interval / interval(0)         | `"1 mon 2 days 03:04:05.789123"`, `"24:00:00"`, `"-00:00:00.789123"`, `"infinity"`, `"-infinity"` / `"1 mon 2 days 03:04:06"`, `"24:00:00"`, `"-00:00:01"`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                                                                                         |
| interval          | time / time(0)                 | `"03:04:05.789123"`, `"00:00:00"`, `"23:59:59.210877"`, `SQLSTATE 22008`, `SQLSTATE 22008` / `"03:04:06"`, `"00:00:00"`, `"23:59:59"`, `SQLSTATE 22008`, `SQLSTATE 22008`                                                                                                                                                                                                                                                                                                                                                                                       |
| json              | jsonb                          | `"{\"a\": 3, \"b\": 2}"`, `SQLSTATE 22P05`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| jsonb             | json                           | `"{\"a\": 3, \"b\": 1}"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| numeric           | bigint                         | `SQLSTATE 22003`, `SQLSTATE 22003`, `"-32769"`, `"32768"`, `"-2147483649"`, `"2147483648"`, `"1"`, `"0"`, `"10"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `SQLSTATE 0A000`, `SQLSTATE 0A000`, `SQLSTATE 0A000`                                                                                                                                                                                                                                                                                                                                               |
| numeric           | double precision               | `"-9.223372036854776e+18"`, `"9.223372036854776e+18"`, `"-32768.5"`, `"32767.5"`, `"-2147483648.5"`, `"2147483647.5"`, `"1.25"`, `"0.1"`, `"9.95"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"NaN"`, `"Infinity"`, `"-Infinity"`                                                                                                                                                                                                                                                                                                                  |
| numeric           | integer                        | `SQLSTATE 22003`, `SQLSTATE 22003`, `"-32769"`, `"32768"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"1"`, `"0"`, `"10"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `SQLSTATE 0A000`, `SQLSTATE 0A000`, `SQLSTATE 0A000`                                                                                                                                                                                                                                                                                                                                            |
| numeric           | numeric / numeric(2,1)         | `"-9223372036854775808.5"`, `"9223372036854775807.5"`, `"-32768.5"`, `"32767.5"`, `"-2147483648.5"`, `"2147483647.5"`, `"1.25"`, `"0.1"`, `"9.95"`, `"1<1000 zeros>"`, `"-1<1000 zeros>"`, `"0.<999 zeros>1"`, `"NaN"`, `"Infinity"`, `"-Infinity"` / `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"1.3"`, `"0.1"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"0.0"`, `"NaN"`, `SQLSTATE 22003`, `SQLSTATE 22003`                                                                  |
| numeric           | real                           | `"-9.223372e+18"`, `"9.223372e+18"`, `"-32768.5"`, `"32767.5"`, `"-2.1474836e+09"`, `"2.1474836e+09"`, `"1.25"`, `"0.1"`, `"9.95"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"NaN"`, `"Infinity"`, `"-Infinity"`                                                                                                                                                                                                                                                                                                                                  |
| numeric           | smallint                       | `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"1"`, `"0"`, `"10"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `SQLSTATE 0A000`, `SQLSTATE 0A000`, `SQLSTATE 0A000`                                                                                                                                                                                                                                                                                                                               |
| real              | bigint                         | `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `"1"`, `"0"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| real              | double precision               | `"-3.4028234663852886e+38"`, `"3.4028234663852886e+38"`, `"1.401298464324817e-45"`, `"1.25"`, `"0.10000000149011612"`, `"NaN"`, `"Infinity"`, `"-Infinity"`                                                                                                                                                                                                                                                                                                                                                                                                     |
| real              | integer                        | `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `"1"`, `"0"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| real              | numeric / numeric(2,1)         | `"-340282<33 zeros>"`, `"340282<33 zeros>"`, `"0.<44 zeros>14013"`, `"1.25"`, `"0.1"`, `"NaN"`, `"Infinity"`, `"-Infinity"` / `SQLSTATE 22003`, `SQLSTATE 22003`, `"0.0"`, `"1.3"`, `"0.1"`, `"NaN"`, `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                        |
| real              | smallint                       | `SQLSTATE 22003`, `SQLSTATE 22003`, `"0"`, `"1"`, `"0"`, `SQLSTATE 22003`, `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| smallint          | bigint                         | `"-32768"`, `"32767"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| smallint          | double precision               | `"-32768"`, `"32767"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| smallint          | integer                        | `"-32768"`, `"32767"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| smallint          | numeric / numeric(2,1)         | `"-32768"`, `"32767"` / `SQLSTATE 22003`, `SQLSTATE 22003`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| smallint          | real                           | `"-32768"`, `"32767"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| text              | character / character(2)       | `"a"`, `"a"`, `"é"` / `"ab"`, `"ab"`, `"é漢"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| text              | character varying / varchar(2) | `"abc"`, `"ab "`, `"é漢字"` / `"ab"`, `"ab"`, `"é漢"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| timetz            | timetz / timetz(0)             | `"12:34:56.789123+05:30"`, `"24:00:00+05:30"` / `"12:34:57+05:30"`, `"24:00:00+05:30"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| timetz            | time / time(0)                 | `"12:34:56.789123"`, `"24:00:00"` / `"12:34:57"`, `"24:00:00"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| time              | interval / interval(0)         | `"12:34:56.789123"`, `"24:00:00"` / `"12:34:57"`, `"24:00:00"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| time              | timetz / timetz(0)             | `"12:34:56.789123+00"`, `"24:00:00+00"` / `"12:34:57+00"`, `"24:00:00+00"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| time              | time / time(0)                 | `"12:34:56.789123"`, `"24:00:00"` / `"12:34:57"`, `"24:00:00"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| timestamptz       | date                           | `"4714-11-24 BC"`, `"2000-01-02"`, `"294276-12-31"`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| timestamptz       | timetz / timetz(0)             | `"00:00:00+00"`, `"12:34:56.789123+00"`, `"23:59:59.999999+00"`, `NULL`, `NULL` / `"00:00:00+00"`, `"12:34:57+00"`, `"24:00:00+00"`, `NULL`, `NULL`                                                                                                                                                                                                                                                                                                                                                                                                             |
| timestamptz       | time / time(0)                 | `"00:00:00"`, `"12:34:56.789123"`, `"23:59:59.999999"`, `NULL`, `NULL` / `"00:00:00"`, `"12:34:57"`, `"24:00:00"`, `NULL`, `NULL`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| timestamptz       | timestamptz / timestamptz(0)   | `"4714-11-24 00:00:00+00 BC"`, `"2000-01-02 12:34:56.789123+00"`, `"294276-12-31 23:59:59.999999+00"`, `"infinity"`, `"-infinity"` / `"4714-11-24 00:00:00+00 BC"`, `"2000-01-02 12:34:57+00"`, `"294277-01-01 00:00:00+00"`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                       |
| timestamptz       | timestamp / timestamp(0)       | `"4714-11-24 00:00:00 BC"`, `"2000-01-02 12:34:56.789123"`, `"294276-12-31 23:59:59.999999"`, `"infinity"`, `"-infinity"` / `"4714-11-24 00:00:00 BC"`, `"2000-01-02 12:34:57"`, `"294277-01-01 00:00:00"`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                                         |
| timestamp         | date                           | `"4714-11-24 BC"`, `"2000-01-02"`, `"294276-12-31"`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| timestamp         | time / time(0)                 | `"00:00:00"`, `"12:34:56.789123"`, `"23:59:59.999999"`, `NULL`, `NULL` / `"00:00:00"`, `"12:34:57"`, `"24:00:00"`, `NULL`, `NULL`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| timestamp         | timestamptz / timestamptz(0)   | `"4714-11-24 00:00:00+00 BC"`, `"2000-01-02 12:34:56.789123+00"`, `"294276-12-31 23:59:59.999999+00"`, `"infinity"`, `"-infinity"` / `"4714-11-24 00:00:00+00 BC"`, `"2000-01-02 12:34:57+00"`, `"294277-01-01 00:00:00+00"`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                       |
| timestamp         | timestamp / timestamp(0)       | `"4714-11-24 00:00:00 BC"`, `"2000-01-02 12:34:56.789123"`, `"294276-12-31 23:59:59.999999"`, `"infinity"`, `"-infinity"` / `"4714-11-24 00:00:00 BC"`, `"2000-01-02 12:34:57"`, `"294277-01-01 00:00:00"`, `"infinity"`, `"-infinity"`                                                                                                                                                                                                                                                                                                                         |

The same inputs and targets were also retyped in a STORED generated column. For each `L`, `S` and `T`, the harness ran this batch in its own implicit transaction. The batch rolled back on error.

```sql
CREATE TEMP TABLE assignment_probe (raw S, v S GENERATED ALWAYS AS (raw) STORED);
INSERT INTO assignment_probe(raw) VALUES (CAST(L AS S));
ALTER TABLE assignment_probe ALTER COLUMN v TYPE T;
SELECT v::text AS v FROM assignment_probe;
DROP TABLE assignment_probe;
```

The results matched the explicit matrix except for these source spellings, which raised `22001`.

| `S → T`                          | Source spellings            |
| -------------------------------- | --------------------------- |
| boolean → character              | `"true"`, `"false"`         |
| boolean → character(2)           | `"true"`, `"false"`         |
| boolean → varchar(2)             | `"true"`, `"false"`         |
| character → character            | `"abc"`, `"ab "`, `"é漢字"` |
| character → character(2)         | `"abc"`, `"é漢字"`          |
| character → varchar(2)           | `"abc"`, `"é漢字"`          |
| character varying → character    | `"abc"`, `"ab "`, `"é漢字"` |
| character varying → character(2) | `"abc"`, `"é漢字"`          |
| character varying → varchar(2)   | `"abc"`, `"é漢字"`          |
| text → character                 | `"abc"`, `"ab "`, `"é漢字"` |
| text → character(2)              | `"abc"`, `"é漢字"`          |
| text → varchar(2)                | `"abc"`, `"é漢字"`          |

### P24. Numeric input validation and finite bounds

PostgreSQL 18.7 (180007), 2026-12-05.

```sql
SELECT pg_input_is_valid(v::text,'real')::text AS r, pg_input_is_valid(v::text,'float8')::text AS d FROM (VALUES (1e-46::numeric),(1e-1000),(1e1000),('NaN'),('Infinity'),('-Infinity')) t(v);
SELECT v::text, v::real::text AS narrowed FROM (VALUES (1e-46::numeric), (-1e-46)) t(v);
SELECT (v::numeric::float8)::text FROM (VALUES (repeat('9',131072))) t(v);
SELECT (('-' || v)::numeric::float8)::text FROM (VALUES (repeat('9',131072))) t(v);
SELECT (v::double precision)::text AS v FROM (VALUES (('0.' || repeat('0',16382) || '1')::numeric)) t(v);
SELECT v::text, v::numeric(2,1)::text AS narrowed, pg_input_is_valid(v::text,'numeric(2,1)')::text AS input FROM (VALUES (9.94::numeric), (1.25), ('NaN')) t(v);
SELECT v::text, pg_input_is_valid(v::text,'numeric(2,1)')::text AS input FROM (VALUES (9.95::numeric), ('Infinity'), ('-Infinity')) t(v);
```

Results in statement order.

1. (`"false"`, `"true"`), (`"false"`, `"false"`), (`"false"`, `"false"`), (`"true"`, `"true"`), (`"true"`, `"true"`), (`"true"`, `"true"`).
2. SQLSTATE `22003`.
3. SQLSTATE `22003`.
4. SQLSTATE `22003`.
5. SQLSTATE `22003`.
6. (`"9.94"`, `"9.9"`, `"true"`), (`"1.25"`, `"1.3"`, `"true"`), (`"NaN"`, `"NaN"`, `"true"`).
7. (`"9.95"`, `"false"`), (`"Infinity"`, `"false"`), (`"-Infinity"`, `"false"`).

### P25. Exact floating-point comparison and narrowing bounds

PostgreSQL 18.7 (180007), 2026-12-05. The `float8send` bytes give the sign, exponent and fraction. The first query uses normal numbers and compares the decoded value to the original bigint in `numeric`.

```sql
WITH sample(v) AS (
  VALUES ('-9223372036854775808'::bigint), ('9223372036854775807'),
         ('9007199254740993'), ('9007199254740992')
), bits AS (
  SELECT v, ('x' || encode(float8send(v::float8), 'hex'))::bit(64) AS b FROM sample
), fields AS (
  SELECT v, substring(b,1,1)::integer AS sign, substring(b,2,11)::integer AS exp,
         substring(b,13,52)::bigint AS fraction FROM bits
), exact AS (
  SELECT v, (1 - 2*sign) * (4503599627370496 + fraction)::numeric
            * power(2::numeric, exp - 1075) AS decoded FROM fields
)
SELECT v::text, scale(trim_scale(decoded))::text AS scale, trim_scale(decoded)::text AS decoded,
       (v = decoded)::text AS equal FROM exact;
SELECT (3.4028235677973366e38::float8 = power(2::float8,128) - power(2::float8,103))::text AS upper, (7.006492321624085e-46::float8 = power(2::float8,-150))::text AS lower;
SELECT (7.006492321624085e-46::float8::real)::text;
SELECT (3.4028235677973366e38::float8::real)::text;
SELECT (7.006492321624087e-46::float8::real)::text AS lo, (3.4028235677973362e38::float8::real)::text AS hi;
SELECT encode(float8send(v), 'hex')::text AS bytes, (v = 0)::text AS is_zero FROM (VALUES (0::float8), ('-0'::float8)) t(v);
```

Results in statement order.

1. (`"-9223372036854775808"`, `"0"`, `"-9223372036854775808"`, `"true"`), (`"9223372036854775807"`, `"0"`, `"9223372036854775808"`, `"false"`), (`"9007199254740993"`, `"0"`, `"9007199254740992"`, `"false"`), (`"9007199254740992"`, `"0"`, `"9007199254740992"`, `"true"`).
2. (`"true"`, `"true"`).
3. SQLSTATE `22003`.
4. SQLSTATE `22003`.
5. (`"1e-45"`, `"3.4028235e+38"`).
6. (`"0000000000000000"`, `"true"`), (`"8000000000000000"`, `"true"`).

### P26. Temporal bounds, precision and session dependence

PostgreSQL 18.7 (180007), 2026-12-05. P23 includes both infinities for each temporal type that has them. The rounded timestamp can be written by ALTER even though the same spelling fails timestamp input validation.

```sql
SELECT ('294276-12-31'::date::timestamp)::text AS hi, ('4714-11-24 BC'::date::timestamp)::text AS lo;
SELECT ('294277-01-01'::date::timestamp)::text;
SELECT (('294276-12-31 23:59:59.999999'::timestamp)::timestamp(0))::text AS v, pg_input_is_valid('294277-01-01 00:00:00', 'timestamp')::text;
CREATE TABLE ts (v timestamp); INSERT INTO ts VALUES ('294276-12-31 23:59:59.999999'); ALTER TABLE ts ALTER v TYPE timestamp(0) USING v::timestamp(0);
SELECT v::text, (v::date)::text AS d, (v::time)::text AS t FROM ts;
SELECT v::text, (v::timestamp(0))::text AS same, (v::timestamptz)::text AS with_zone FROM ts;
SELECT v::text, v::interval::text AS i, v::interval::time::text AS rt, extract(epoch FROM v)::text AS exact_time, extract(epoch FROM v::interval)::text AS exact_interval FROM (VALUES ('24:00'::time), ('12:00:00.123456')) t(v);
SELECT (('1 day -24:00'::interval)::time)::text AS clock, ('1 day -24:00'::interval = '0 seconds'::interval)::text AS interval_equal, (interval_send('1 day -24:00'::interval) = interval_send('0 seconds'::interval))::text AS components_equal;
SELECT ('2562047788:00:54.775307'::interval::interval(3))::text AS hi, ('-2562047788:00:54.775307'::interval::interval(3))::text AS lo;
SELECT ('2562047788:00:54.775308'::interval::interval(3))::text AS hi;
SELECT ('-2562047788:00:54.775308'::interval::interval(3))::text AS lo;
SELECT ('-2562047788:00:54.775309'::interval::interval(3))::text AS lo;
```

Results in statement order.

1. (`"294276-12-31 00:00:00"`, `"4714-11-24 00:00:00 BC"`).
2. SQLSTATE `22008`.
3. (`"294277-01-01 00:00:00"`, `"false"`).
4. Succeeded.
5. (`"294277-01-01 00:00:00"`, `"294277-01-01"`, `"00:00:00"`).
6. SQLSTATE `22008`.
7. (`"24:00:00"`, `"24:00:00"`, `"00:00:00"`, `"86400.000000"`, `"86400.000000"`), (`"12:00:00.123456"`, `"12:00:00.123456"`, `"12:00:00.123456"`, `"43200.123456"`, `"43200.123456"`).
8. (`"00:00:00"`, `"true"`, `"false"`).
9. (`"2562047788:00:54.775"`, `"-2562047788:00:54.775"`).
10. SQLSTATE `22008`.
11. (`"-2562047788:00:54.775"`).
12. SQLSTATE `22008`.

Run the SELECT after `SET TimeZone TO 'UTC'` and again after `SET TimeZone TO 'America/New_York'`.

```sql
SELECT ('2000-01-02 12:34:56'::timestamp::timestamptz)::text AS a,
       ('2000-01-02 12:34:56+00'::timestamptz::timestamp)::text AS b,
       ('2000-01-02'::date::timestamptz)::text AS c,
       ('2000-01-02 02:00:00+00'::timestamptz::date)::text AS d,
       ('2000-01-02 02:00:00+00'::timestamptz::time)::text AS e,
       ('2000-01-02 02:00:00+00'::timestamptz::timetz)::text AS f;
```

Column order is a through f.

- UTC returned `2000-01-02 12:34:56+00`, `2000-01-02 12:34:56`, `2000-01-02 00:00:00+00`, `2000-01-02`, `02:00:00`, `02:00:00+00`.
- America/New_York returned `2000-01-02 12:34:56-05`, `2000-01-02 07:34:56`, `2000-01-02 00:00:00-05`, `2000-01-01`, `21:00:00`, `21:00:00-05`.

### P27. Enum, JSON and array conversion

PostgreSQL 18.7 (180007), 2026-12-05.

```sql
CREATE TYPE e1 AS ENUM ('red','x ', 'abc'); CREATE TYPE e2 AS ENUM ('red','x ');
SELECT v::text, (v::varchar(2))::text AS vc, (v::char(2))::text AS bp, (v::text::e2)::text AS converted FROM (VALUES ('red'::e1), ('x ')) t(v);
SELECT ('abc'::e1::text::e2)::text;
SELECT v, pg_input_is_valid(v, 'jsonb')::text FROM (VALUES ('{"a":1}'), ('"\u0000"'), ('1e1000000'), ('"\ud800"')) AS t(v);
SELECT (ARRAY['abc','xy',NULL]::text[]::varchar(2)[])::text, ('[0:1][4:5]={{abc,d},{NULL,e}}'::text[][]::varchar(2)[][])::text AS multidim;
CREATE TABLE sa (raw text[], v varchar(5)[] GENERATED ALWAYS AS (raw) STORED); INSERT INTO sa(raw) VALUES (ARRAY['abc','xy',NULL]);
ALTER TABLE sa ALTER COLUMN v TYPE varchar(2)[];
SELECT v::text FROM sa;
SELECT v::text, v::varchar(2)::text AS converted, pg_input_is_valid(v,'varchar(2)')::text AS assignment FROM (VALUES ('abc'),('ab '),('ab '),('é漢字')) t(v);
SELECT (v::text::boolean)::text AS b_text, (v::char(1)::boolean)::text AS b_char, (v::varchar(1)::boolean)::text AS b_varchar FROM (VALUES (false), (true)) t(v);
SELECT castcontext::text FROM pg_cast WHERE castsource = 'text'::regtype AND casttarget = 'integer'::regtype;
```

Results in statement order.

1. Succeeded.
2. (`"red"`, `"re"`, `"re"`, `"red"`), (`"x "`, `"x "`, `"x"`, `"x "`).
3. SQLSTATE `22P02`.
4. (`"{\"a\":1}"`, `"true"`), (`"\"\\u0000\""`, `"false"`), (`"1e1000000"`, `"false"`), (`"\"\\ud800\""`, `"false"`).
5. (`"{ab,xy,NULL}"`, `"[0:1][4:5]={{ab,d},{NULL,e}}"`).
6. Succeeded.
7. SQLSTATE `22001`.
8. (`"{abc,xy,NULL}"`).
9. (`"abc"`, `"ab"`, `"false"`), (`"ab "`, `"ab"`, `"true"`), (`"ab "`, `"ab"`, `"false"`), (`"é漢字"`, `"é漢"`, `"false"`).
10. (`"false"`, `"false"`, `"false"`), (`"true"`, `"true"`, `"true"`).
11. No rows.

`generate` reports `UnsupportedTypeChange` for `text → integer` in the `unsupported-type-change` migration fixture. The explicit `text → integer` SQL in P17 illustrates guard and fallback syntax.

### P28. Generated column retypes

PostgreSQL 18.7 (180007), 2026-12-05. Each ALTER ran as a separate statement.

```sql
CREATE TABLE generated_probe (
  raw numeric,
  s numeric(16,0) GENERATED ALWAYS AS (raw) STORED,
  v numeric(16,0) GENERATED ALWAYS AS (raw) VIRTUAL
);
INSERT INTO generated_probe (raw) VALUES (9007199254740992.1), (9007199254740992.2);
SELECT raw::text, s::text, v::text, s::numeric(17,1)::text AS converted
FROM generated_probe ORDER BY raw;
ALTER TABLE generated_probe ALTER COLUMN s TYPE numeric(17,1);
ALTER TABLE generated_probe ALTER COLUMN v TYPE numeric(17,1);
SELECT raw::text, s::text, v::text FROM generated_probe ORDER BY raw;
ALTER TABLE generated_probe ALTER COLUMN s TYPE numeric(3,2);
ALTER TABLE generated_probe ALTER COLUMN s TYPE numeric(3,2) USING s::numeric(3,2);
CREATE TABLE generated_varchar_probe (
  raw text,
  s varchar(5) GENERATED ALWAYS AS (raw) STORED
);
INSERT INTO generated_varchar_probe (raw) VALUES ('abc');
SELECT s::text AS source, s::varchar(2)::text AS explicit_cast FROM generated_varchar_probe;
ALTER TABLE generated_varchar_probe ALTER COLUMN s TYPE varchar(2);
ALTER TABLE generated_varchar_probe ALTER COLUMN s TYPE varchar(2) USING s::varchar(2);
UPDATE generated_varchar_probe SET raw = 'ab ';
ALTER TABLE generated_varchar_probe ALTER COLUMN s TYPE varchar(2);
SELECT raw::text, s::text FROM generated_varchar_probe;
```

The first SELECT returned these rows in column order.

- (`9007199254740992.1`, `9007199254740992`, `9007199254740992`, `9007199254740992.0`)
- (`9007199254740992.2`, `9007199254740992`, `9007199254740992`, `9007199254740992.0`)

Both widening ALTERs succeeded. The second SELECT returned these rows.

- (`9007199254740992.1`, `9007199254740992.0`, `9007199254740992.1`)
- (`9007199254740992.2`, `9007199254740992.0`, `9007199254740992.2`)

The STORED values followed the conversion of the old stored values. The VIRTUAL values followed the expression under the new type. The narrowing numeric ALTERs raised `22003` and `42611` respectively. The first varchar SELECT returned (`"abc"`, `"ab"`). The first two varchar ALTERs raised `22001` and `42611`. After the UPDATE, the assignment retype succeeded and the final SELECT returned (`"ab "`, `"ab"`).

### P29. pgvector availability in the pinned harness

PostgreSQL 18.7 (180007), 2026-12-05.

```sql
SELECT name, default_version FROM pg_available_extensions WHERE name = 'vector';
```

Results in statement order.

1. No rows.

## Decisions

### Roadmap decisions

- A possibly lossy conversion asks one loss question. **Accept loss** permits loss on convertible values, and **guard** aborts if any convertible value would lose information (P1, P4, P11, P16).
- A possibly failing conversion asks one failure question. **Accept failure** runs a guard that aborts before conversion. **Fallback** substitutes the supplied literal for failing values. SQLite uses static constraint names identifying the table, column, target type and check. PostgreSQL includes the count in the guard reason (P11, P15, P17, P19, P21).
- `generate` validates that a fallback literal fits the target type, `NOT NULL`, length and any `CHECK` that can be evaluated. The answer has the extensible shape `{ "fallback": { "literal": … } }`. P11 and P17 exercise the literal branch, P23 shows native modifier enforcement, and P28 shows why the engine must allow the conversion to write the literal.
- The loss test checks the target type and exact round trip. A reverse cast that can recover the original by clamping or rounding follows the exact comparison rule below (P1, P9, P22, P25). The round trip also detects lost spelling, as in `'0012'` → `12` → `'12'` (P4).
- SQLite checks the old table through the scratch guard before copying. The copy converts with an explicit `CAST` and the fallback `CASE` when selected. The conversion and guard use the same explicit result, including NUMERIC storage normalization (P2, P11, P15).
- A conversion with both possibilities asks both questions. A conversion with one possibility asks only its question. A lossless, always-convertible change asks neither and adds no guard. P3 and P4 show how the same declared pair can require different questions as the source domain changes. P23 records the range of PostgreSQL cases.

The remaining roadmap items are settled below. PostgreSQL uses its existing scratch guard under lock immediately before `ALTER COLUMN … TYPE` (P19, P21). The enum `USING` path may fail when target label membership is unproven (P19, P27). Pairs that may fail and lack a reliable convertibility predicate are refused at generate (P6, P8).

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

### Type-change guards neither add nor remove supported pairs

Choice:

1. This ADR changes how `generate` and the migration treat the type changes `generate` already accepts. It adds no supported type pair. It removes none, except through the refusals this ADR records (decision "Refuse pairs without a reliable convertibility predicate"). In PostgreSQL the supported pairs are the assignment casts listed in `libs/postgresql/src/migration/casts.ts`, the enum `USING` paths of `libs/postgresql/src/migration/lower.ts` and the pgvector same-base modifier changes. Every other pair keeps `UnsupportedTypeChange`.
2. PostgreSQL `text → integer` has no cast in `pg_cast` (P27, last statement: no rows), and `generate` refuses it today (the `unsupported-type-change` migration fixture). It stays refused. The SQL in P17 only illustrates the guard and fallback forms. The TCG-04 acceptance item for `text → integer` is met by a test showing that `generate` still reports `UnsupportedTypeChange` for it and writes no migration. The native tests of each classification and answer use accepted pairs. They cover `numeric → integer`, `varchar(n)` narrowing and `timestamptz → timestamp`. They cover a failing text source, with the accept-failure guard and the fallback, through `text → enum` with a label missing from the target.
3. The rule covers every similar case without a new decision. When a roadmap acceptance item, a probe or a test names a pair that `generate` refuses, the refusal is kept and tested as a refusal. A probe's SQL for such a pair only illustrates syntax. Supporting a new pair is a scope change that only the user may decide.

Reason: the roadmap's goal describes PostgreSQL retyping a column when `pg_cast` has an assignment cast. TCG-04 classifies each castable type change. Accepting `text → integer` would mean `generate` produces a migration with an I/O-conversion `USING` for a pair it refuses today. That is new behavior users see, which the roadmap's scope does not describe. Keeping the refusal adds no question, no answer, no refusal at generate and no new failure at apply.

Rejected: supporting `text → integer`, and with it the other text-to-type I/O conversions. That adds supported pairs, which only the user may decide. P17 shows that `pg_input_is_valid(v, 'integer')` would give a reliable convertibility predicate if the user later adds that scope.

### Core question flow for retyped columns

Choice:

1. Core asks the type-change questions for every column pair that a changed table carries over and that the dialect classifies: a `ColumnChanged` or an unchanged column, in a changed table or in a table paired by a rename answer, and a `ColumnRenamed` (`pairedColumns`, libs/core/src/diff.ts). A table option can change how a column with the same declaration stores values (SQLite `STRICT`), so the dialect decides whether a pair converts: PostgreSQL classifies only a changed declared type, and SQLite follows its specification below. A question that exists only because of a rename answer is a nested question, handled like the column questions of a renamed table today: `mergeMigrationDecisions` adds it, the interactive prompt asks it in its next round, a decision file without it fails resolution with `MigrationDecisionError` asking to rerun with `--merge-decisions`, and changing the rename answer withdraws it. A column answered `drop` and an added column are not conversions and ask nothing.
2. Core reads the hook from the dialect's optional `typeChange` field, passed to `prepareMigrationDecisions`, `mergeMigrationDecisions` and `resolveMigrationDecisions`. Without it core asks no type-change question, so a dialect without the hook, including every experimental dialect, keeps its current type-change behavior.
3. `classify` returns no classification when there is no conversion to classify: an unchanged base type with equal modifiers, a recomputed generated destination, or a pair the dialect does not support or refuses under this ADR. Core asks nothing for it. The dialect's lowering reports unsupported and refused pairs as it does today (PostgreSQL `UnsupportedTypeChange`), so `generate` writes no migration for them.
4. The question text names the column by the target table's catalog, schema and name parts that are present and the target column name, joined with dots (`public.probe.v`, `t.c`), and uses the source and target types as the dialect displays them. The decision's `table` and `column` fields name the source table identity and the source column key, as the existing column decisions do. Guard names and reasons use the same column label.
5. Merging carries an answer forward by decision ID. The ID names the source and target types as the dialect displays them, so an answer is carried only to the same conversion: when either type changes between reviews, its questions return to pending, since accepting one loss does not accept another. A carried fallback stays only while the dialect still accepts its literal for the fresh target column; otherwise the question returns to pending. Resolution validates every fallback literal through the dialect and fails with `MigrationDecisionError`, quoting the dialect's reason, when it does not fit.
6. The interactive prompt lists the protective answer first and preselects it (`guard` for the loss question, `accept_failure` for the failure question), as it lists and preselects `drop_if_empty` for drops. Choosing the fallback asks for the literal as JSON text (`7`, `"unknown"`, `null`). Text that is not JSON, or a literal the dialect refuses, is reported with the reason and asked again.
7. A CHECK counts as evaluable for a fallback literal when its expression reads only the target column and literals through comparison operators, `AND`, `OR`, `NOT`, `IN` lists of literals, `BETWEEN` and `IS [NOT] NULL`, and the dialect can reproduce the engine's comparison for its operands. The dialect evaluates it with SQL three-valued logic: a CHECK that yields NULL passes. Any other CHECK, including a collation-dependent text ordering the dialect cannot reproduce, is not evaluable at `generate`. The engine still enforces it when the migration writes the literal, and a violation aborts the migration before commit.
8. A fallback literal is the JSON form of the converted value: a JSON number for a numeric target, a JSON boolean for a boolean target, a JSON string for a text, enum or temporal target and for the text of a `json` or `jsonb` target, a JSON array of element literals of the target's rank for an array target, and `null` for SQL NULL. It fits the target type only when the dialect can prove that the engine stores it unchanged, with the type or storage class the conversion gives convertible values (SQLite: the destination affinity's storage class, with no affinity conversion; PostgreSQL: the target type and its modifiers, with no rounding or truncation). A literal the dialect cannot prove, such as a spelling outside the canonical input forms it checks or a number the JSON parser does not represent exactly, does not fit. The CLI refuses such a number where it reads JSON (decision files and the interactive prompt): a number token fits only when its decimal value equals that of the parsed number as JavaScript prints it, which is the spelling the generated SQL uses. A library caller passes already parsed values and owns that check. A SQLite STRICT `ANY` destination accepts every storage class, so a fallback of any storage class fits it, although convertible values become INTEGER or REAL: the column declares no type the literal could contradict, and the literal is stored as written.

Reason: Invariant 1 requires guards on every retyped column, including one paired by a rename answer. The existing nested-question mechanism is how a pending decision that depends on a rename answer stops `generate` today (roadmap TCG-02: a pending one stops generate like today's pending decisions). Invariant 7 puts cast semantics, support and refusals in the dialect, and the roadmap's scope keeps experimental dialects unchanged. Revalidating a carried fallback, and the fit and CHECK rules, apply the Decided rule that a fallback literal must fit the target column at `generate`, preferring refusal of a literal over a write the dialect cannot prove. Preselecting the protective answer prefers guards to silent conversion. These rules use the two question kinds and four answers of the roadmap, and add no refusal of a type change at generate and no new kind of failure at apply.

Rejected: asking type-change questions on the unpaired removed and added columns before the rename answer, because no conversion exists until the pairing is answered. Reporting refusals from `classify` in core, because support rules belong to the dialect and its lowering already reports them.

### A conversion reads the values the column holds when it runs

Choice:

1. A type change is classified, guarded and given a fallback for the values that the source column holds when the conversion runs, after every earlier step of the same migration. The values declared by the source snapshot do not count. The target is the target type as it exists at that moment. This rule covers every later probe of this family without a new decision: whenever an earlier step of the migration changes what the source column can hold or what the target accepts, the changed domain is used by the classification, the loss proofs over finite domains, the convertibility and loss predicates, and the fallback fit.
2. PostgreSQL renames enum types and labels (`RENAME TO`, `RENAME VALUE`, phase 2d) before any `ALTER COLUMN … TYPE`. The source domain of an enum source, or of an enum array element, is therefore its before labels mapped through the accepted label renames of that enum. The target enum's labels are those of the target schema. A `USING` retype still refuses labels added in the same transaction (`NewEnumValueUsed`), unchanged.
3. Renames come only from answers. Core passes the accepted enum and label renames to the dialect with each type change, in the optional field `TypeChange.enumRenames`. That field holds the `EnumRenames` that `diffEnums` already reads, and an absent field means no rename. `classify` and `validateFallback` read it wherever it changes the source or target domain. SQLite has no enums and ignores it.
4. The classification then depends on those answers. So when a migration has an enum or label question that offers a rename candidate, all its type-change questions are nested questions of the enum questions. This is the mechanism decided for column and table renames in "Core question flow for retyped columns", point 1:
   - Core computes them only once every enum and label question is answered.
   - `mergeMigrationDecisions` adds them.
   - The interactive prompt asks them in a following round.
   - A decision file without them fails resolution with `MigrationDecisionError` asking to rerun with `--merge-decisions`.
   - Changing an enum or label answer recomputes them. A carried answer keeps its decision ID and stays only while its question still exists. A carried fallback is revalidated (point 5).

   Core treats data types as opaque, so it defers every type-change question of such a migration, not only those of enum columns. A migration without such an enum question keeps today's flow.

5. Guard and fallback SQL already run on the stored values immediately before the ALTER, after the renames. Their row predicates need no change. Only the static proofs read the mapped domains: the classification, the losslessness proof over a label set and the fallback fit.

Facts (2026-12-06, PostgreSQL 18.7, TCG-04-3 implementation probe): label `a` of the source enum was renamed to `too_long` in the same migration. The cast of the column to an enum whose only label is `a` then failed with SQLSTATE `22P02`, and the cast to `varchar(1)` truncated the value to `t`. Core had classified both conversions from the original label `a` as lossless, so neither asked a question or added a guard.

Reason: invariant 1 (every retyped column is guarded) and the PostgreSQL specification's rule "Classify and guard the operation the migration actually performs" require the domain at conversion time. Classifying the snapshot let a failing conversion and a lossy one through without a question. The rule reuses the nested-question mechanism, the two question kinds and the four answers. It adds no refusal at generate and no new failure at apply. It leaves the rename decisions unchanged, and a rename and a retype still work in a single migration.

Rejected: requiring the label rename and the retype in separate migrations, because that is a new refusal at generate, which only the user may decide. Letting the dialect guess renames from the snapshots, because the pairing of removed and added labels is the user's answer. Making core read column types so that it defers only enum columns, because core treats dialect types as opaque.

### Extension types: dimension predicates and fallback literals

Choice:

1. A convertibility or loss predicate on an extension type reads the value in its own base type. It uses a function that the extension defines for that exact base type. When there is none, it decodes the field from the base type's binary send function, as the interval narrowing predicate decodes `interval_send`. It never casts the value to another type to reach a function, because such a cast can fail on, or narrow, the domain the predicate must cover. When neither form exists, the decision "Refuse pairs without a reliable convertibility predicate" applies.
2. For pgvector, the convertibility predicate of "Add or change the dimension modifier to `n`" is therefore:
   - `vector`: `vector_dims(v) = n`;
   - `halfvec`: `vector_dims(v) = n`, through the `halfvec` overload;
   - `sparsevec`: the dimension decoded as a signed big-endian 32-bit integer from the first four bytes of `sparsevec_send(v)` equals `n`. It reads these bytes through "An extension send format is read through array_send".

   NULL is convertible. Every non-NULL value with another dimension fails, and the failure guard counts it before the ALTER.

3. A fallback literal for a pgvector target is a JSON string holding the type's text input. Under point 8 of "Core question flow for retyped columns", a spelling outside the canonical forms the dialect checks does not fit. It fits only in these forms:
   - `vector` and `halfvec`: `[e1,…,ek]` with no spaces, `k ≥ 1`, `k` at most 16,000 and equal to the target's dimension modifier when present;
   - `sparsevec`: `{i1:e1,…,im:em}/d` with no spaces, `d ≥ 1`, `d` at most 1,000,000,000 and equal to the target's dimension modifier when present, indices strictly increasing integers in `1..d` written without sign or leading zeros, `m` at most 16,000, and every `ei` non-zero (`{}/d` is the zero vector);
   - each element spelled as a JSON number, finite, not negative zero, and exactly representable in the element type: IEEE 754 binary32 for `vector` and `sparsevec`, IEEE 754 binary16 for `halfvec`.

   Any other string, and any non-string literal other than `null`, does not fit.

4. The rule covers every later probe of this family without a new decision. Another extension type, or another pgvector version, uses the same order: a function on its own type, then its own send format, then refusal. Its fallback literal fits only in a canonical text form whose every element the dialect proves exact.

Facts (2026-12-06, pgvector 0.8.2 source, TCG-04-4 implementation): `sql/vector.sql` defines `vector_dims` for `vector` and `halfvec` only. The casts from `sparsevec` to `vector` and to `halfvec` are assignment-only. Both dense types cap the dimension at 16,000 while `sparsevec` allows up to 1,000,000,000 (`src/sparsevec.h`), so a cast-based predicate would raise on a valid sparse value. `sparsevec_send` (`src/sparsevec.c`) writes the dimension first as a 32-bit integer. pgvector documents at most 16,000 non-zero elements for `sparsevec`. The pinned PostgreSQL 18.7 server has no pgvector (P29), so native tests of these predicates skip with the reason "extension vector is not available on this server".

Reason: invariant 1 (every retyped column is guarded) and invariant 3 (no invented values) need a predicate that is exact over the whole source domain. A predicate that casts `sparsevec` to a dense type would abort the guard itself on valid values above 16,000 dimensions, a failure at apply that the roadmap does not describe. The send format is the type's own fixed binary contract, and ADR 0042 already decodes `interval_send` the same way. Point 8 of "Core question flow for retyped columns" refuses any literal the dialect cannot prove the engine stores unchanged. The forms above are those the dialect can check exactly, element by element. The rule adds no question kind, no answer, no refusal of a type change at generate and no new kind of failure at apply.

Rejected: casting `sparsevec` to `vector` or `halfvec` to call `vector_dims`, because it fails above 16,000 dimensions. Parsing the `/d` suffix of the text output, because it depends on output formatting where the send format is fixed. Accepting a JSON array literal for a vector target, because point 8 reserves JSON arrays for SQL array targets.

### A fallback needs a predicate the conversion's SQL accepts

Choice:

1. A fallback literal fits the target column only when the dialect has a convertibility predicate that the engine accepts inside the SQL that carries the literal: the SQLite copy `CASE`, or the PostgreSQL `USING CASE … END` of `ALTER COLUMN … TYPE`. Sometimes the only reliable predicate for a pair uses SQL that this context forbids. The failure question is then still asked, and the failure guard still evaluates that predicate before the conversion, where the SQL is allowed. But no fallback literal fits, `null` included. `generate` rejects a fallback answer through the existing check that a fallback literal fits the target column, and "accept failure" is the only answer it accepts to that failure question. This applies point 4 of "A fallback literal fits only a column the conversion can write": the engine forbids the fallback's SQL form for that pair.
2. PostgreSQL rejects subqueries and set-returning functions in an `ALTER COLUMN … TYPE … USING` transform. For an array pair of the same declared rank, the failure guard applies the scalar predicate to every non-NULL element through `unnest` in a subquery, which the guard's `INSERT … SELECT` accepts. The fallback needs a subquery-free form of the same element predicate that is exact over the whole element domain, such as:
   - comparisons with `ALL` over the array;
   - `array_replace`;
   - typed array input through `pg_input_is_valid`;
   - a regular expression of bounded size over the `array_send` payload.

   Where the dialect has such a form, the fallback fits as before. This is the case for the existing numeric, floating-point, temporal, interval and enum array paths.

3. pgvector arrays (`vector[]`, `halfvec[]`, `sparsevec[]`) of the same declared rank:
   - Equal modifiers, and removing the dimension modifier, are lossless, as for a scalar.
   - Adding or changing the dimension modifier to `n` may fail, as for a scalar. The failure guard counts a row when any non-NULL element fails the scalar predicate of "Extension types: dimension predicates and fallback literals": `vector_dims(element) = n` for `vector` and `halfvec`, and the dimension decoded from the first four bytes of `sparsevec_send(element)` (through "An extension send format is read through array_send") for `sparsevec`. The element is reached through `unnest` and is never cast to another vector type.
   - No fallback fits these pairs. The dimension of an element has no subquery-free form that is exact over the domain:
     - The extension decision rejects parsing the text output.
     - A regular expression over the `array_send` payload would have to consume elements of up to 64,000 bytes field by field. The repetition counts that needs go far beyond PostgreSQL's regular-expression bound of 255, and the dialect cannot prove that PostgreSQL compiles the automaton that nesting them would need.
   - The pairs stay supported. `generate` refuses none of them.
4. The rule covers every later probe of this family without a new decision. Whenever a probe or an implementation shows that a pair's only reliable convertibility predicate cannot appear in the SQL that carries the fallback, the pair keeps its failure question and guard and no fallback fits. A later subquery-free predicate that is exact over the whole domain may replace it without a new decision, and the fallback then fits.

Facts (2026-12-06, TCG-04-4-c implementation): `generate` accepts `vector(2)[] → vector(3)[]` and the equivalent `halfvec` and `sparsevec` changes. PostgreSQL 18.7 rejected an element-wise subquery inside `ALTER … USING` with SQLSTATE `0A000`. The existing array predicates in `libs/postgresql/src/migration/type-change.ts` avoid subqueries in `USING`: `binaryArrayFits` over `array_send`, `ALL` comparisons, and `enumArrayFits` through typed array input. The pinned server has no pgvector (P29).

Reason: invariant 1 (every retyped column is guarded) holds through the failure guard. Invariant 3 (no invented values) holds because no fallback is written without an exact predicate. The rule keeps the decision "Type-change guards neither add nor remove supported pairs". It uses the two existing question kinds, the four existing answers and the existing fit check. It adds no refusal of a type change at generate and no new kind of failure at apply. It prefers the guard to a conversion the dialect cannot check.

Rejected:

- Refusing pgvector array dimension changes at generate, because that is a new refusal, which only the user may decide.
- A fallback predicate over the text output, which the extension decision rejects.
- A lowering that computes convertibility in a separate step before the ALTER, because it changes the `USING CASE … END` fallback form that the roadmap describes.

### An extension send format is read through array_send

Choice:

1. Point 1 of "Extension types: dimension predicates and fallback literals" may decode a field from an extension type's binary send function. When the dialect's extension catalog does not list that send function (ADR 0026 leaves type input and output functions out), the predicate still reads the same send format. It goes through the built-in `array_send` applied to a one-element array of the value, `array_send(ARRAY[v])`. PostgreSQL's array binary format writes, for a one-dimensional array without NULLs: the number of dimensions, the has-NULL flag, the element type OID, the dimension length and the lower bound (five 32-bit integers, 20 bytes), then the element's byte length (4 bytes), then the element's send output. The element's send output therefore starts at zero-based byte offset 24 (`get_byte(…, 24)`, or `substr(…, 25)` in 1-based form).
2. For pgvector `sparsevec`, the convertibility predicate of "Add or change the dimension modifier to `n`" is: the signed big-endian 32-bit integer at zero-based bytes 24 to 27 of `array_send(ARRAY[v])` equals `n`. Decode it byte by byte with `get_byte`, the most significant byte signed, as the interval narrowing predicate decodes `interval_send`. The predicate is evaluated only on a non-NULL value. NULL stays convertible through the CASE or the guard's `IS NOT NULL` test, so the array never carries a NULL and the offset is fixed. The same predicate applies to each non-NULL element of a `sparsevec[]` in the `unnest` failure guard. `sparsevec` arrays still accept no fallback.
3. The form is subquery-free and uses only built-in functions, so it is valid in the guard's `INSERT … SELECT` and in the `USING CASE … END` of the scalar fallback. It never casts the value to another type.
4. The rule covers the whole family without a new decision. Any extension type whose send function the catalog leaves out is read the same way, at the same offset. The extension catalog of ADR 0026 is unchanged.

Facts (2026-12-06, TCG-04-4-c-b implementation): static replay reported `UndeclaredFunction` for `sparsevec_send` because ADR 0026 leaves type input and output functions out of the extension catalog. `array_send` is a built-in function (`libs/postgresql/src/model/builtin-functions.ts`) and `binaryArrayFits` in `libs/postgresql/src/migration/type-change.ts` already uses it. For a one-dimensional array, `array_send` calls the element type's send function and writes its output after the 20-byte header and the 4-byte element length. `sparsevec_send` writes the dimension first, as a 32-bit integer (pgvector 0.8.2 `src/sparsevec.c`). The implementation checks the offset natively on PostgreSQL 18 with a built-in type, because the pinned server has no pgvector (P29).

Reason: invariant 1 (every retyped column is guarded) and invariant 3 (no invented values) need the exact predicate already decided. The predicate reads the same bytes through a function replay already resolves. The rule adds no question kind, no answer, no refusal at generate and no new failure at apply. It changes nothing users can write in their schema.

Rejected:

- Admitting `sparsevec_send` to the extension catalog: it contradicts ADR 0026, which leaves type input and output functions out, and it would make the function callable from user SQL.
- Resolving `sparsevec_send` only during migration replay: it adds a second resolution path that an edited migration could reach.
- Parsing the `/d` suffix of the text output, or casting to a dense type: both are already rejected by "Extension types: dimension predicates and fallback literals".

## Shared specification

Use the qualified column name and the dialect's displayed source and target types in both questions. The text is the same in the prompt and the decision document.

| Kind                  | Question                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `type_change_loss`    | How should the migration handle values that would lose information when converting {column} from {sourceType} to {targetType}? |
| `type_change_failure` | How should the migration handle values that cannot convert when changing {column} from {sourceType} to {targetType}?           |

The decision file retains `{ "version": 1, "before": …, "after": …, "decisions": […] }`, with `$schema` added by the file writer. Each new decision has `id`, `table`, `column`, `kind`, `question` and `resolution`. The two kinds use distinct IDs for the same paired column. An ID is the JSON array of the kind, the source and target table keys, the source and target column keys, and the source and target types as the dialect displays them. The generated `-- uncutsql-decisions:` line carries the same resolved envelope as single-line JSON without `$schema`. Both use these `resolution` values:

| Question                | Resolution JSON                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------- |
| Existing drop or rename | `{ "action": "drop" }`, `{ "action": "drop_if_empty" }`, `{ "action": "rename", "target": "new_name" }` |
| Conversion loss         | `{ "action": "accept_loss" }` or `{ "action": "guard" }`                                                |
| Conversion failure      | `{ "action": "accept_failure" }` or `{ "fallback": { "literal": 7 } }`                                  |

The existing removal subjects, rename candidates and eligibility rules remain as defined in `decisions.ts`. For a column whose fallback SQL the engine forbids, **accept failure** is the only valid answer to the failure question. Each unanswered item in the decision file has `{ "action": "pending" }`. Like existing decisions, a missing or pending required answer fails resolution with `MigrationDecisionError` and the pending review document, before lowering or writing a migration. The prompt requires an explicit answer from the user.

Add the optional `Dialect.typeChange` field in `libs/core/src/dialect.ts` with type `TypeChangeSupport`. Its `classify` operation takes a `TypeChange` (the paired source and target `DatabaseColumn` values and their table and schema context) and classifies supported value conversions as `TypeChangeClassification`: `lossless`, `may_lose`, `may_fail`, or `both`. Apply the dialect's existing support rules and the refusals in this ADR before asking questions. A recomputed generated destination has no conversion to classify. `validateFallback` takes the same `TypeChange` and a `TypeChangeLiteral`, carried as a JSON `SchemaValue`. It verifies during `generate` that the literal can be written and satisfies target type, `NOT NULL`, length and any `CHECK` evaluable for that literal. When the engine forbids the literal-bearing conversion SQL for the destination, every fallback fails validation.

Core owns the `TypeChangeDecision` questions and answers and passes the resolved answers on the logical migration. The dialect owns classification, literal validation, cast semantics, guard SQL and fallback SQL. Core never interprets SQL text. Guards are hashed with the generated SQL, accepted by the driver allowlists and replayed as ordinary statements. They leave no change in the resulting structure.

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

Use the same table for changes of declaration with unchanged affinity. A converting copy uses an explicit CAST even when the affinity stays the same. For example, non-STRICT INTEGER to BIGINT can truncate a stored REAL and fails on `'12abc'`; it is **both**. A proven identity on an enforced source, such as STRICT INT to INTEGER with the same key semantics, is lossless. An unchanged declaration has no type-change expression. Declarations compare case-insensitively (`text` to `TEXT` is unchanged). The same declaration still converts when the destination applies an affinity the source did not: an `ANY` column of a STRICT table stores values as given, while the same declaration in an ordinary table has NUMERIC affinity, so dropping `STRICT` converts it from the all-classes row to NUMERIC (**both**). Adding `STRICT` to an `ANY` column stores the copied values as given and converts nothing.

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

Replace the `TypeConversion` warning with the loss question for a possibly lossy pair and the failure question for a possibly failing pair. Ask both when both apply. Keep `UnsupportedTypeChange` for unsupported pairs.

Classify and guard the operation the migration actually performs. For ordinary PostgreSQL retypes, use the explicit cast in `USING`. For STORED generated retypes, use native assignment semantics on the old stored value (P28). For SQLite, use the explicit cast followed by the target's storage affinity.

### Cast evidence

- P17, P23, P27 and P28 distinguish explicit truncation from assignment overflow, including the exception for excess ASCII spaces.
- P16 and P23 show that numeric-to-integer rounds ties away from zero, while float-to-integer rounds ties to even. Nonfinite inputs and rounded values outside the target bounds fail at all three integer widths. P24 shows which inputs survive numeric typmods and the floating input functions.
- P16 and P22 rule out mixed-type equality and the built-in float-to-numeric cast for detecting bigint precision loss. P25 decodes the binary significand and exponent and detects loss at the positive bigint bound.
- P18, P20, P23 and P26 identify the temporal casts that read the session or produce NULL from infinities. The session rule rejects dependent values, and admits infinities only where the cast preserves their sign.

### Pairs

The tables cover the currently accepted built-in pairs in `casts.ts` and enum paths in `lower.ts`. Predicates below refer to the non-NULL source `v` and the successful converted value `w`. NULL passes through. Evaluate a loss predicate only after convertibility succeeds. “Always” needs no failure guard, and “none” in the loss column needs no loss guard. The two predicates give the classification where it varies with modifiers or known labels. A potentially failing pair without a reliable convertibility predicate is refused at generate. An unchanged built-in base type with equal modifiers needs no conversion check.

For array pairs of the same declared rank, apply the scalar predicates to every non-NULL element. Count a row once for each kind of violation it has. The native cast keeps the shape, lower bounds and NULL elements (P27). A failure fallback replaces the column value, as for the enum array path. A rank change remains unsupported.

#### Numbers

`int2`, `int4` and `int8` denote smallint, integer and bigint. The target's exact signed bounds are `[-32768, 32767]`, `[-2147483648, 2147483647]` and `[-9223372036854775808, 9223372036854775807]`. For float-to-integer, compute the rounded value with `round(v::float8)` and compare the lower bound inclusively and the next power of two above the upper bound exclusively, in float8. In particular, casting the bigint upper bound to float8 gives the exclusive endpoint.

In the numeric comparisons below, decode finite floats from `float8send` after lossless widening of real to float8. For exponent field `E` and fraction `F`, the absolute value is `(2^52 + F) × 2^(E−1075)` for normal values and `F × 2^(−1074)` for subnormals. Apply the encoded sign. For a negative exponent `−k`, use exact integer multiplication by `5^k` and decimal scaling by `10^(−k)`; for a nonnegative exponent use exact integer powers of two. Treat NaN and each infinity as matching only the same special value. Preserve signed zero where the target supports it. A negative floating zero loses its sign on conversion to integer or numeric.

| Pair                                                                     | Classification                                                                                 | Convertibility                                                                                                                                                                                                                            | Loss                                                                                     |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| int2 → int4, int8, real, double precision; int4 → int8, double precision | Lossless                                                                                       | Always                                                                                                                                                                                                                                    | None                                                                                     |
| int8 → int4, int2; int4 → int2                                           | May fail                                                                                       | Source within the exact target bounds                                                                                                                                                                                                     | None                                                                                     |
| int4 → real; int8 → real, double precision                               | May lose                                                                                       | Always                                                                                                                                                                                                                                    | Exact decoded float differs from the original integer                                    |
| int2, int4, int8 → numeric                                               | Lossless, or may fail with a narrower modifier                                                 | Unbounded is always convertible. For `numeric(p,s)` the integer must satisfy `abs(v::numeric) < 10^(p−s)`. A bounded target that covers both source bounds needs no predicate.                                                            | None                                                                                     |
| numeric → int2, int4, int8                                               | Both, or may fail only for a scale-zero source                                                 | `round(v)` within the exact target bounds. If the source modifier proves every finite rounded value fits, only NaN can fail.                                                                                                              | `w::numeric` differs from `v`                                                            |
| numeric → real, double precision                                         | Both when the modifier admits loss and range failure, otherwise test only the applicable risks | `pg_input_is_valid(v::text, 'real')` or `pg_input_is_valid(v::text, 'double precision')` using the native numeric spelling (P24). For bounded numeric the finite range and nonzero resolution can prove this always succeeds.             | Exact decoded float differs from the original numeric                                    |
| real → double precision                                                  | Lossless                                                                                       | Always                                                                                                                                                                                                                                    | None                                                                                     |
| double precision → real                                                  | Both                                                                                           | Zero, a special value, or finite `2^-150 < abs(v) < 2^128 − 2^103` in float8 (P25)                                                                                                                                                        | `w::float8` differs from `v`                                                             |
| real, double precision → int2, int4, int8                                | Both                                                                                           | Rounded float8 in the target range as described above                                                                                                                                                                                     | Integer in exact numeric differs from the decoded source, or the source is negative zero |
| real, double precision → numeric                                         | May lose when unbounded, both with a modifier                                                  | Unbounded is always convertible. For bounded use `pg_input_is_valid((v::numeric)::text, 'numeric(p,s)')`. Apply the typmod to the actual intermediate numeric produced by the engine (P22–P24).                                           | Target numeric differs from the decoded source, or the source is negative zero           |
| numeric → numeric                                                        | Lossless if both predicates are unnecessary, otherwise may lose, may fail, or both             | Unbounded is always convertible. Bounded uses `pg_input_is_valid(v::text, 'numeric(p,s)')`, including NaN and rejecting infinities. For a bounded source, both finite endpoints survive if their rounded magnitudes are below `10^(p−s)`. | `w` differs from `v`. Lowering the source scale can lose on convertible values.          |

For numeric typmods, prove the risks from the values actually admitted by both modifiers. A bounded source `numeric(q,r)` admits NaN and the finite grid of step `10^(−r)` up to magnitude `10^(q−r) − 10^(−r)`. A lower target scale can round across the target bound. For numeric-to-float, all finite grid values are exactly representable only when the grid is integral and its range is within consecutive exact integers of the target float. The finite endpoints and the smallest nonzero magnitude bound overflow and underflow respectively.

#### Text, boolean, JSON and enums

Compare spellings under `COLLATE "C"`. Bare `character` has length 1. Character sources use their text representation, because right padding in `character(n)` does not distinguish values of that type. Text and varchar sources retain significant spaces. A source text converted to a character target can therefore lose trailing spaces regardless of its length.

| Pair                                                      | Classification                                                                                                                                                                                                         | Convertibility                                                                                                                                              | Loss                                                                                                                                                                                                            |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| boolean → text, varchar, character                        | Lossless for explicit casts. STORED bounded character targets may fail.                                                                                                                                                | Explicit casts and unbounded assignment always convert. Bounded assignment requires `char_length(v::text) <= n` unless both boolean spellings fit.          | None. Even the shortest explicit spellings cast back to the original boolean (P27).                                                                                                                             |
| character, varchar → text                                 | Lossless                                                                                                                                                                                                               | Always                                                                                                                                                      | None                                                                                                                                                                                                            |
| text, varchar, character → varchar; character → character | May lose for an explicit cast that can truncate. Assignment is both for text and varchar sources that can exceed the bound, and may fail for character sources that can exceed it. A fitting source bound is lossless. | Explicit casts and unbounded assignment always convert. Bounded assignment needs `char_length(rtrim(v::text, ' ')) <= n` unless the source bound proves it. | Compare `v::text` and `w::text`. For character sources, any assignment that passes the length test preserves the value. For text and varchar, discarded excess spaces are a loss even when assignment succeeds. |
| text, varchar → character                                 | May lose for explicit casts. Both for assignment unless a fitting source bound rules out failure.                                                                                                                      | Same bounded length predicate as above for assignment. Explicit casts always convert.                                                                       | Compare `v::text` and `w::text`, including trailing spaces in the source.                                                                                                                                       |
| json → jsonb                                              | Both                                                                                                                                                                                                                   | `pg_input_is_valid(v::text, 'jsonb')` checks the same JSON spelling consumed by the cast (P27).                                                             | `w::json::text` differs from `v::text`. This catches changes to whitespace, key order and duplicate keys.                                                                                                       |
| jsonb → json                                              | Lossless                                                                                                                                                                                                               | Always                                                                                                                                                      | None. The JSONB round trip preserves the original JSONB value.                                                                                                                                                  |
| text, varchar, character, enum → enum                     | May fail unless the complete source domain is proven to fit, then lossless                                                                                                                                             | Exact membership of `v::text` in the target labels                                                                                                          | None. The successful conversion keeps the label spelling.                                                                                                                                                       |
| enum → text, varchar, character                           | May lose if a label would change under the explicit cast, otherwise lossless                                                                                                                                           | Always                                                                                                                                                      | Compare converted and original label spellings. Evaluate the finite label set to prove losslessness, including trailing spaces for character targets.                                                           |

#### Date, time, timestamp and interval

`timestamp` and `time` without qualification mean the types without a time zone. Compare temporal values in their native exact representation. For an interval compare its month, day and microsecond components, for example with `interval_send`; interval equality can equate distinct components (P26).

| Pair                                                                           | Classification                                       | Convertibility                                                                                                                                                                                                                                                                                                                                                                                                         | Loss                                                                                                                                        |
| ------------------------------------------------------------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| date → timestamp                                                               | May fail                                             | Both infinities and finite dates in `[4714-11-24 BC, 294276-12-31]`                                                                                                                                                                                                                                                                                                                                                    | None. A successful cast preserves the date at midnight.                                                                                     |
| date → timestamptz; timestamp ↔ timestamptz; timestamptz → date                | May fail                                             | `NOT isfinite(v)`. Only the two infinities convert independently of the session.                                                                                                                                                                                                                                                                                                                                       | None. The sign of infinity survives in both domains.                                                                                        |
| time → timetz; timestamptz → time, timetz                                      | May fail                                             | False. Finite values read the session and the timestamptz infinities become NULL.                                                                                                                                                                                                                                                                                                                                      | None. No non-NULL value qualifies for the loss check.                                                                                       |
| timestamp → time                                                               | Both                                                 | `isfinite(v)`                                                                                                                                                                                                                                                                                                                                                                                                          | True. The date is discarded and the reverse cast is unavailable.                                                                            |
| timestamp → date                                                               | May lose                                             | Always                                                                                                                                                                                                                                                                                                                                                                                                                 | Finite source time differs from midnight. This compares date and time components exactly even for the upper-bound rounded timestamp in P26. |
| timetz → time                                                                  | May lose                                             | Always                                                                                                                                                                                                                                                                                                                                                                                                                 | True. The offset is discarded and the reverse cast supplies a session-dependent offset.                                                     |
| time → interval                                                                | Lossless at sufficient precision, otherwise may lose | Always                                                                                                                                                                                                                                                                                                                                                                                                                 | Compare the exact epochs of `v` and `w`. The reverse cast wraps `24:00` to `00:00`, so the epoch comparison is required (P26).              |
| interval → time                                                                | Both                                                 | `isfinite(v)`                                                                                                                                                                                                                                                                                                                                                                                                          | The components of `w::interval` differ from those of `v`. This catches discarded months and days, clock wrap, and target rounding.          |
| time → time; timetz → timetz; timestamp → timestamp; timestamptz → timestamptz | Lossless at sufficient precision, otherwise may lose | Always                                                                                                                                                                                                                                                                                                                                                                                                                 | `w` differs from `v`                                                                                                                        |
| interval → interval                                                            | Lossless at sufficient precision, otherwise both     | Unbounded precision and widening always convert. For narrowing to `p`, admit infinities. For a finite interval decode its signed microsecond component `u` from the first eight bytes of `interval_send(v)`. With `h = 10^(6−p)/2`, require `u <= 2^63−1−h` for nonnegative `u` and `u >= −2^63+h` for negative `u`. The intermediate addition or subtraction can overflow even if the rounded result would fit (P26). | Compare the exact interval components.                                                                                                      |

#### Generated columns and extension modifiers

A STORED generated retype uses the assignment rules above. Its guards run before the ALTER on the old stored values. For example, narrowing varchar requires a failure guard: a value with more than the target number of characters after trimming trailing ASCII spaces raises `22001` (P23, P28). Only “accept failure” fits its failure question, because PostgreSQL prohibits the fallback's `USING` clause (P28). A VIRTUAL generated destination recomputes and asks neither question. The existing generated enum refusal still applies.

The pinned server does not provide pgvector (P29). The following same-base pgvector rules are hypotheses for TCG-04 to check on PostgreSQL 18 with pgvector installed, per [ADR 0026](./0026-postgresql-extensions.md), Decision 9. On a server without it, native tests that require pgvector skip with the reason “extension vector is not available on this server”.

| Pair for `vector`, `halfvec` or `sparsevec` | Classification | Convertibility                                                                                                                            | Loss                        |
| ------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Equal modifiers                             | Lossless       | Always                                                                                                                                    | None                        |
| Remove the dimension modifier               | Lossless       | Always                                                                                                                                    | None                        |
| Add or change the dimension modifier to `n` | May fail       | The stored dimension equals `n`, read per base type as the decision "Extension types: dimension predicates and fallback literals" states. | None for convertible values |

Use the failure guard for a dimension count change. Every non-NULL value with a different dimension count fails under this hypothesis. Other extension-type changes retain `UnsupportedTypeChange`.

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

## Implementation slices

1. **TCG-02, core and decision I/O.** Use the core and CLI files in the inventory for classification and fallback hooks, decision preparation and review, the logical migration, the prompt, the JSON schema and the migration line. Extend `libs/core/tests/decisions.test.ts` and `libs/core/tests/enum-decisions.test.ts` for all classifications, invalid fallback, pending answers, and the existing drop and rename flows. Extend `libs/cli/tests/generate.test.ts` to round-trip all four answers through the decision file and migration line and check that pending answers prevent publication.
2. **TCG-03, SQLite.** Implement the shared classification, fallback validation, pre-copy guards and explicit copy expressions in the SQLite files in the inventory. Extend `libs/sqlite/tests/migration.test.ts` and `libs/sqlite/tests/script-replay.test.ts` for STRICT, non-STRICT, STRICT ANY, generated sources copied to writable targets, recomputed generated destinations and `WITHOUT ROWID` tables. Use `libs/sqlite-driver/tests/replay-native.test.ts` for native generated migrations covering every classification and answer. Assert the static constraint names, rollback with no copied rows on failure, exact results for accepted loss and fallback, and no question or guard for lossless changes. Compare static replay of each generated migration with the target structure. Exercise the same paths in `libs/d1/tests/replay.test.ts` and `libs/libsql/tests/native/replay.test.ts`. Confirm D1's transactional batch and the shared NUMERIC normalization and exact comparisons described above.
3. **TCG-04, PostgreSQL.** Use the dialect, casts, lowering and encoder files in the inventory. Extend `libs/postgresql/tests/migration.test.ts`, `libs/postgresql/tests/enum-migrations.test.ts` and `libs/postgresql/tests/native/migrations.ts`. On PostgreSQL 18, generate and apply migrations on accepted pairs for every classification and answer. Cover `numeric → integer`, `varchar(n)` narrowing, `timestamptz → timestamp`, and `text → enum` with a missing target label under both accept failure and fallback. Assert that `text → integer` still reports `UnsupportedTypeChange` and writes no migration. Check guard placement before the ALTER, counts, rollback, fallback results and the STORED generated column restriction. Cover the existing allowlist in `libs/postgresql-driver/tests/script.test.ts` and compare each generated migration's static replay with the target structure using `libs/postgresql-driver/tests/replay-static.native.test.ts`. Check the pgvector dimension predicate and its signatures for all three base types on PostgreSQL 18 with pgvector installed. Skip extension-dependent tests with “extension vector is not available on this server” when unavailable (P29).
4. **TCG-05, documentation and release.** Update the decisions section of `libs/cli/README.md` with both questions, all four answers, literal validation and one example per dialect. Record maintainer contracts and test coverage in the affected packages' `DEVELOPMENT.md` files. Add entries in `.changeset/` for the changed packages and verify that the examples reflect generated behavior and the changesets describe the user-visible change.
