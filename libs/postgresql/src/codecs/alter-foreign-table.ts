import type { Codec } from "@uncutsql/codec";

import { alterTableRule } from "./alter-table.ts";
import type { AlterTable, AlterTableRules } from "./alter-table.ts";

/**
 * `ALTER FOREIGN TABLE [IF EXISTS] [ONLY] name [*] action [, …]` (ADR 0073 Decision 9.2): the
 * `ALTER TABLE` node with `foreign: true`, and the actions of PostgreSQL's `alter_table_cmds`
 * without the `ALTER TABLE`-only statements. `ATTACH PARTITION`, `DETACH PARTITION` and `RENAME
 * CONSTRAINT` are syntax errors there; the other actions that the engine refuses on a foreign table
 * (`SET TABLESPACE`, `CLUSTER ON`, …) parse, and replay refuses them with the engine's message.
 */
export const alterForeignTableRule = (rules: AlterTableRules): Codec<AlterTable> =>
  alterTableRule({ ...rules, foreign: true });
