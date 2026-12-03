-- The CONCURRENTLY opt-in of ADR 0030. The native checks run each concurrent statement as a query
-- of its own, since a multi-statement query is a transaction block.
CREATE TABLE "Event" (id bigint PRIMARY KEY, "tenantId" uuid NOT NULL, created timestamptz);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Event_tenant_idx" ON "Event" ("tenantId", created DESC);
CREATE UNIQUE INDEX CONCURRENTLY event_tenant_id ON public."Event" ("tenantId", id);
