// Checks of statements that reach the whole cluster (tablespaces, databases, ALTER SYSTEM): they
// run on the embedded cluster only, outside a transaction block, with in-place tablespaces.
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

export const clusterChecks =
  (native: Native, server: NativeServer, reason: string) =>
  (name: string, body: (client: Client) => Promise<void>): void =>
    native(name, async (t) => {
      if (server.config.kind !== "embedded") {
        t.skip(`${reason}: the embedded server only`);
        return;
      }
      await server.withDatabase(async (client) => {
        await client.query("SET allow_in_place_tablespaces = on");
        await body(client);
      });
    });
