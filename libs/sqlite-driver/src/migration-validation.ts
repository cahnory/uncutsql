import { createHash } from "node:crypto";

export const digest = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

export const invalidMigrationMessage = "Invalid migration IDs, SQL or checksums";
