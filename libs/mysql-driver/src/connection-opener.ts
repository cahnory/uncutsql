// The internal connection-opener seam of the executor (ADR 0010): `withConnection` opens
// connections through this reference, whose default is the real mysql2 opener. Pure tests
// provide a statement-recording fake connection with `Effect.provideService`, which lets the
// whole apply loop run without a server. Genuinely internal: this module is not exported from
// the package entry nor from the development ./testing export; tests import it by relative path.
import { Context } from "effect";
import type { Effect } from "effect";

import { openConnection } from "./connection.ts";
import type { MysqlConnection, MysqlSessionSettings, MysqlTarget } from "./connection.ts";
import type { MysqlExecutionError } from "./error.ts";

export const ConnectionOpener = Context.Reference<
  (
    target: MysqlTarget,
    settings?: MysqlSessionSettings,
  ) => Effect.Effect<MysqlConnection, MysqlExecutionError>
>("@uncutsql/mysql-driver/ConnectionOpener", { defaultValue: () => openConnection });
