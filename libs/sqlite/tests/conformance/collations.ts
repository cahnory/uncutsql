// Probes behind ADR 0048 D5 (DMG-16-8): what collations change about comparisons, keys, lengths
// and case mapping. Facts only; results are tabled in `libs/sqlite/DEVELOPMENT.md`.
// Registered by the `collations.test.ts` of each driver that runs them on its engine.
import assert from "node:assert/strict";
import { test } from "node:test";

/** What the probes use of a driver's connection. */
interface Connection {
  readonly all: (sql: string) => readonly Readonly<Record<string, unknown>>[];
  readonly close: () => void;
  readonly exec: (sql: string) => void;
}

interface Engine<C extends Connection> {
  readonly connector: (target: string, access: "write") => C;
  readonly name: string;
  readonly skip?: string | boolean | undefined;
}

// Literals are built with `char()` so that the source file holds only ASCII.
/** `é` precomposed (U+00E9), with its decomposed form (U+0065 U+0301) and `É` (U+00C9). */
const accented = "char(233)";
const decomposed = "char(101, 769)";
const capital = "char(201)";
/** `ß` (U+00DF). */
const sharp = "char(223)";
/** Three characters: `é` (2 bytes), `€` (3 bytes) and U+1D11E (4 bytes). */
const multibyte = "char(233, 8364, 119070)";

export const collationProbes = <C extends Connection>(engine: Engine<C>): void => {
  /** Runs `check` on a fresh `:memory:` connection, closed afterwards. */
  const withConnection = (check: (connection: C) => void) => {
    const connection = engine.connector(":memory:", "write");
    try {
      check(connection);
    } finally {
      connection.close();
    }
  };
  const row = (connection: C, sql: string) => ({ ...connection.all(sql)[0] });

  test(
    `${engine.name} collation probe: case under BINARY, NOCASE and RTRIM`,
    { skip: engine.skip },
    () => {
      withConnection((connection) => {
        assert.deepEqual(
          row(
            connection,
            "SELECT 'a' = 'A' COLLATE BINARY AS binary, 'a' = 'A' COLLATE NOCASE AS nocase, 'a' = 'A' COLLATE RTRIM AS rtrim",
          ),
          { binary: 0, nocase: 1, rtrim: 0 },
        );
      });
    },
  );

  test(
    `${engine.name} collation probe: trailing spaces under BINARY and RTRIM`,
    { skip: engine.skip },
    () => {
      withConnection((connection) => {
        assert.deepEqual(
          row(
            connection,
            "SELECT 'a ' = 'a' COLLATE BINARY AS binary, 'a ' = 'a' COLLATE RTRIM AS rtrim",
          ),
          { binary: 0, rtrim: 1 },
        );
      });
    },
  );

  test(`${engine.name} collation probe: non-ASCII case under NOCASE`, { skip: engine.skip }, () => {
    withConnection((connection) => {
      assert.deepEqual(
        row(
          connection,
          `SELECT ${accented} = ${capital} COLLATE NOCASE AS nocase, ${accented} = ${capital} COLLATE BINARY AS binary`,
        ),
        { binary: 0, nocase: 0 },
      );
    });
  });

  test(
    `${engine.name} collation probe: precomposed and decomposed é`,
    { skip: engine.skip },
    () => {
      withConnection((connection) => {
        assert.deepEqual(
          row(
            connection,
            `SELECT ${accented} = ${decomposed} COLLATE BINARY AS binary, ${accented} = ${decomposed} COLLATE NOCASE AS nocase`,
          ),
          { binary: 0, nocase: 0 },
        );
      });
    },
  );

  test(
    `${engine.name} collation probe: a column's NOCASE against an explicit BINARY`,
    { skip: engine.skip },
    () => {
      withConnection((connection) => {
        connection.exec("CREATE TABLE t (c TEXT COLLATE NOCASE); INSERT INTO t VALUES ('a');");
        assert.deepEqual(
          row(
            connection,
            "SELECT (SELECT count(*) FROM t WHERE c = 'A') AS declared, (SELECT count(*) FROM t WHERE c = 'A' COLLATE BINARY) AS explicit",
          ),
          { declared: 1, explicit: 0 },
        );
      });
    },
  );

  test(
    `${engine.name} collation probe: a UNIQUE index on a NOCASE column`,
    { skip: engine.skip },
    () => {
      withConnection((connection) => {
        connection.exec(
          "CREATE TABLE u (c TEXT COLLATE NOCASE); CREATE UNIQUE INDEX u_c ON u (c); INSERT INTO u VALUES ('a');",
        );
        assert.throws(
          () => connection.exec("INSERT INTO u VALUES ('A')"),
          /UNIQUE constraint failed/,
        );
        assert.deepEqual(row(connection, "SELECT count(*) AS n FROM u"), { n: 1 });
      });
    },
  );

  test(
    `${engine.name} collation probe: length counts characters under any collation`,
    { skip: engine.skip },
    () => {
      withConnection((connection) => {
        assert.deepEqual(
          row(
            connection,
            `SELECT length(${multibyte}) AS chars, octet_length(${multibyte}) AS bytes, length(${multibyte} COLLATE BINARY) AS binary, length(${multibyte} COLLATE NOCASE) AS nocase, length(${multibyte} COLLATE RTRIM) AS rtrim`,
          ),
          { binary: 3, bytes: 9, chars: 3, nocase: 3, rtrim: 3 },
        );
      });
    },
  );

  test(
    `${engine.name} collation probe: upper and lower map ASCII only`,
    { skip: engine.skip },
    () => {
      withConnection((connection) => {
        assert.deepEqual(
          row(
            connection,
            `SELECT upper('a') = 'A' AS ascii, upper(${sharp}) = ${sharp} AS sharp, lower(${capital}) = ${capital} AS capital, upper(${accented}) = ${accented} AS accented`,
          ),
          { accented: 1, ascii: 1, capital: 1, sharp: 1 },
        );
      });
    },
  );
};
