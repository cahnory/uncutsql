// Canonical snapshots of the MySQL server-wide state used by the native coverage check. Every
// column is read and sorted by name; secrets are hashed, and each server directory is normalized.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import type { Connection, RowDataPacket } from "mysql2/promise";

export type ServerSnapshot = Readonly<Record<string, readonly string[]>>;

interface StateQuery {
  readonly ignoreColumns?: readonly string[];
  readonly redactJsonColumns?: readonly string[];
  readonly redactVariables?: boolean;
  readonly secrets?: readonly string[];
  readonly source: string;
  readonly sql: string;
}

// These values change as a consequence of ordinary statements, not because a probe leaked an object.
// Keep the list explicit: excluding a whole variable family would hide intentional SET GLOBAL probes.
const volatileVariables: ReadonlySet<string> = new Set([
  "binlog_snapshot_position",
  "gtid_executed",
  "gtid_purged",
]);

const secretKeys: ReadonlySet<string> = new Set([
  "authentication_string",
  "passwd",
  "password",
  "private_key",
  "pwd",
  "secret",
  "token",
]);

const isSecretKey = (key: string): boolean => {
  const normalized = key.toLowerCase();
  return (
    secretKeys.has(normalized) ||
    normalized.endsWith("_password") ||
    normalized.endsWith("_pwd") ||
    normalized.endsWith("_secret") ||
    normalized.endsWith("_token")
  );
};

const queries: readonly StateQuery[] = [
  {
    redactJsonColumns: ["User_attributes"],
    secrets: ["authentication_string"],
    source: "mysql.user",
    sql: "SELECT * FROM mysql.user ORDER BY User, Host",
  },
  {
    source: "mysql.role_edges",
    sql: "SELECT * FROM mysql.role_edges ORDER BY FROM_USER, FROM_HOST, TO_USER, TO_HOST",
  },
  {
    source: "mysql.default_roles",
    sql: "SELECT * FROM mysql.default_roles ORDER BY USER, HOST, DEFAULT_ROLE_USER, DEFAULT_ROLE_HOST",
  },
  {
    source: "mysql.db",
    sql: "SELECT * FROM mysql.db ORDER BY Host, Db, User",
  },
  {
    source: "mysql.tables_priv",
    sql: "SELECT * FROM mysql.tables_priv ORDER BY Host, Db, User, Table_name",
  },
  {
    source: "mysql.columns_priv",
    sql: "SELECT * FROM mysql.columns_priv ORDER BY Host, Db, User, Table_name, Column_name",
  },
  {
    source: "mysql.procs_priv",
    sql: "SELECT * FROM mysql.procs_priv ORDER BY Host, Db, User, Routine_name, Routine_type",
  },
  {
    source: "mysql.global_grants",
    sql: "SELECT * FROM mysql.global_grants ORDER BY USER, HOST, PRIV",
  },
  // Replication metadata lives outside the grant tables. RESET REPLICA ALL must remove every
  // channel and worker row, not merely make SHOW REPLICA STATUS empty on the default channel.
  {
    secrets: ["User_password"],
    source: "mysql.slave_master_info",
    sql: "SELECT * FROM mysql.slave_master_info",
  },
  { source: "mysql.slave_relay_log_info", sql: "SELECT * FROM mysql.slave_relay_log_info" },
  { source: "mysql.slave_worker_info", sql: "SELECT * FROM mysql.slave_worker_info" },
  {
    source: "performance_schema.replication_applier_configuration",
    sql: "SELECT * FROM performance_schema.replication_applier_configuration",
  },
  {
    source: "performance_schema.replication_applier_status",
    sql: "SELECT * FROM performance_schema.replication_applier_status",
  },
  {
    source: "performance_schema.replication_connection_configuration",
    sql: "SELECT * FROM performance_schema.replication_connection_configuration",
  },
  {
    source: "performance_schema.replication_connection_status",
    sql: "SELECT * FROM performance_schema.replication_connection_status",
  },
  {
    secrets: ["Password"],
    source: "mysql.servers",
    sql: "SELECT * FROM mysql.servers ORDER BY Server_name",
  },
  {
    source: "mysql.plugin",
    sql: "SELECT * FROM mysql.plugin ORDER BY name, dl",
  },
  {
    source: "mysql.func",
    sql: "SELECT * FROM mysql.func ORDER BY name, dl",
  },
  {
    source: "mysql.component",
    sql: "SELECT * FROM mysql.component ORDER BY component_id",
  },
  {
    // UNINSTALL PLUGIN leaves a DELETED row for some plugins (version_tokens) until restart.
    // mysql.plugin above is the installed-state authority; a DELETED row is not a leaked plugin.
    source: "information_schema.PLUGINS",
    sql: "SELECT * FROM INFORMATION_SCHEMA.PLUGINS WHERE PLUGIN_STATUS <> 'DELETED' ORDER BY PLUGIN_NAME, PLUGIN_VERSION",
  },
  {
    source: "information_schema.RESOURCE_GROUPS",
    sql: "SELECT * FROM INFORMATION_SCHEMA.RESOURCE_GROUPS ORDER BY RESOURCE_GROUP_NAME",
  },
  {
    source: "information_schema.ST_SPATIAL_REFERENCE_SYSTEMS",
    sql: "SELECT * FROM INFORMATION_SCHEMA.ST_SPATIAL_REFERENCE_SYSTEMS ORDER BY SRS_ID",
  },
  {
    // Native restore A/B: ALLOCATED_SIZE grows after a clean restart while the tablespace identity,
    // FILE_SIZE and STATE stay identical. Keep every other column so logical tablespace leaks remain visible.
    ignoreColumns: ["ALLOCATED_SIZE"],
    source: "information_schema.INNODB_TABLESPACES",
    sql: "SELECT * FROM INFORMATION_SCHEMA.INNODB_TABLESPACES WHERE SPACE_TYPE IN ('General', 'Undo') ORDER BY NAME",
  },
  {
    redactVariables: true,
    source: "performance_schema.persisted_variables",
    sql: "SELECT * FROM performance_schema.persisted_variables ORDER BY VARIABLE_NAME",
  },
  {
    redactVariables: true,
    source: "performance_schema.global_variables",
    sql: "SELECT * FROM performance_schema.global_variables ORDER BY VARIABLE_NAME",
  },
  { source: "xa_recover", sql: "XA RECOVER" },
];

const canonicalValue = (value: unknown, directory?: string): unknown => {
  let canonical: unknown;
  if (value === undefined || value === null) {
    canonical = null;
  } else if (value instanceof Date) {
    canonical = value.toISOString();
  } else if (typeof value === "bigint") {
    canonical = value.toString();
  } else if (value instanceof Uint8Array) {
    canonical = `0x${Buffer.from(value).toString("hex")}`;
  } else if (typeof value === "object") {
    canonical = JSON.stringify(value);
  } else {
    canonical = value;
  }
  return typeof canonical === "string" && directory !== undefined
    ? canonical.replaceAll(directory, "<server>")
    : canonical;
};

const hashInput = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("hex");
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

const secretHash = (value: unknown) =>
  value === undefined || value === null
    ? null
    : `sha256:${createHash("sha256").update(hashInput(value)).digest("hex")}`;

const redactNested = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((entry) => redactNested(entry));
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value).toString("hex")}`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) =>
          isSecretKey(key)
            ? ([key, secretHash(record[key])] as const)
            : ([key, redactNested(record[key])] as const),
        ),
    );
  }
  return value;
};

/** Redact secrets in a JSON column without hiding changes to its non-secret attributes. */
const redactJson = (value: unknown): unknown => {
  if (value === undefined || value === null) {
    return null;
  }
  const text =
    typeof value === "string"
      ? value
      : value instanceof Uint8Array
        ? Buffer.from(value).toString("utf8")
        : undefined;
  if (text !== undefined) {
    try {
      return JSON.stringify(redactNested(JSON.parse(text)));
    } catch {
      return secretHash(text);
    }
  }
  return JSON.stringify(redactNested(value));
};

/** One row as sorted [column, value] pairs, with secrets replaced by their SHA-256. */
const canonicalRow = (query: StateQuery, row: RowDataPacket, directory?: string) =>
  JSON.stringify(
    Object.keys(row)
      .filter((column) => !query.ignoreColumns?.includes(column))
      .sort()
      .map((column) => {
        const value = row[column];
        const secret =
          query.secrets?.includes(column) ||
          (query.redactVariables === true &&
            column === "VARIABLE_VALUE" &&
            isSecretKey(String(row["VARIABLE_NAME"])));
        return [
          column,
          secret
            ? secretHash(value)
            : query.redactJsonColumns?.includes(column)
              ? redactJson(value)
              : canonicalValue(value, directory),
        ];
      }),
  );

/** Reads every source and returns sorted, canonical JSON rows. */
export const snapshotServer = async (
  client: Connection,
  directory?: string,
): Promise<ServerSnapshot> => {
  const snapshot: Record<string, string[]> = {};
  for (const query of queries) {
    const [rows] = await client.query<RowDataPacket[]>(query.sql);
    snapshot[query.source] = rows
      .filter(
        (row) =>
          query.source !== "performance_schema.global_variables" ||
          !volatileVariables.has(String(row["VARIABLE_NAME"])),
      )
      .map((row) => canonicalRow(query, row, directory))
      .sort();
  }
  return snapshot;
};

/** The sources and rows added or removed between two snapshots. */
export const stateDifferences = (
  before: ServerSnapshot,
  after: ServerSnapshot,
): readonly string[] => {
  const differences: string[] = [];
  const sources = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const source of sources) {
    const oldRows = before[source] ?? [];
    const newRows = after[source] ?? [];
    const removed = oldRows.filter((row) => !newRows.includes(row));
    const added = newRows.filter((row) => !oldRows.includes(row));
    if (removed.length > 0) {
      differences.push(`${source}: removed ${removed.join(", ")}`);
    }
    if (added.length > 0) {
      differences.push(`${source}: added ${added.join(", ")}`);
    }
  }
  return differences;
};
