CREATE TABLE public."InfraConfig" (
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  "isEncrypted" BOOLEAN NOT NULL DEFAULT FALSE,
  "lastSyncedEnvFileValue" TEXT,
  CONSTRAINT "InfraConfig_pkey" PRIMARY KEY (id)
);
CREATE UNIQUE INDEX "InfraConfig_name_key" ON public."InfraConfig" (name);