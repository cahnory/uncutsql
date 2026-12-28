// `COPY` in replay (ADR 0075 Decision 8, PGS-05-3 and PGS-05-4): what replay refuses is what
// PostgreSQL 18 refuses, with its message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import {
  accepted,
  freezeAccepted,
  freezeRefusals,
  fromAccepted,
  fromRefusals,
  optionRefusals,
  queryRefusals,
  readerRefusals,
  relationRefusals,
  setup,
} from "../copy-scripts.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { refusalDisagreements } from "./session-settings.ts";

/** The diagnostic code of each SQLSTATE these scripts get. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "22023": "IncompatibleChange",
  "25006": "ReadOnlyTransaction",
  "42601": "IncompatibleChange",
  "42701": "DuplicateColumn",
  "42703": "UndeclaredColumn",
  "42803": "IncompatibleChange",
  "42809": "WrongObjectKind",
  "42P01": "UndeclaredTable",
  "42P02": "IncompatibleChange",
  "42P10": "IncompatibleChange",
  "42P20": "IncompatibleChange",
  "55000": "IncompatibleChange",
};

export const copyTests = (native: Native, server: NativeServer): void => {
  const agrees = async (scripts: readonly (readonly string[])[]) =>
    assert.deepEqual(await refusalDisagreements(server, scripts, codes), []);

  native("the relations COPY TO refuses are PostgreSQL's", () =>
    agrees(relationRefusals.map(({ script }) => script)),
  );

  native("the options COPY refuses are PostgreSQL's", () =>
    agrees(optionRefusals.map(({ script }) => script)),
  );

  native("the queries COPY TO refuses are PostgreSQL's", () =>
    agrees([...queryRefusals, ...readerRefusals].map(({ script }) => script)),
  );

  native("what COPY TO runs on PostgreSQL, replay accepts", () => agrees(accepted));

  native("what COPY FROM refuses is PostgreSQL's", () =>
    agrees([...fromRefusals.map(({ script }) => script), ...fromAccepted]),
  );

  native("when COPY FREEZE is accepted is PostgreSQL's", () =>
    agrees([...freezeRefusals.map(({ script }) => script), ...freezeAccepted]),
  );

  native("COPY FROM applies no rule and takes the identity value given", () =>
    server.withDatabase(async (client) => {
      for (const statement of [
        ...setup,
        "CREATE TABLE u (i integer GENERATED ALWAYS AS IDENTITY, b integer DEFAULT 7)",
        "CREATE RULE r AS ON INSERT TO u DO INSTEAD INSERT INTO t (a) VALUES (2)",
        "COPY u (i) FROM PROGRAM 'echo 42'",
      ]) {
        await client.query(statement);
      }
      const { rows } = await client.query(
        "SELECT i, b, (SELECT count(*)::int FROM t) AS inserted FROM u",
      );
      assert.deepEqual(rows, [{ b: 7, i: 42, inserted: 1 }]);
    }),
  );
};
