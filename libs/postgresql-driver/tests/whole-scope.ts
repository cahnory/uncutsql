// Test support: the scope of a live database as it is, every user namespace and every
// database-wide object, as `extract` reads it.
import { Effect } from "effect";

import type { PostgresSession } from "../src/connection.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { everyObject } from "../src/scope.ts";
import type { Scope } from "../src/scope.ts";

/** Every user namespace of the database `client` is connected to, and every database-wide object. */
export const wholeScope = async (client: PostgresSession): Promise<Scope> => ({
  namespaces: await Effect.runPromise(listUserNamespaces(client)),
  objects: everyObject,
});

/** `namespaces` with every database-wide object. */
export const wholeObjects = (namespaces: readonly string[]): Scope => ({
  namespaces,
  objects: everyObject,
});
