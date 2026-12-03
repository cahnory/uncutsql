CREATE TABLE public."MockServer" (
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  subdomain TEXT NOT NULL,
  "creatorUid" TEXT,
  "collectionID" TEXT NOT NULL,
  "workspaceType" public."WorkspaceType" NOT NULL,
  "workspaceID" TEXT NOT NULL,
  "delayInMs" INTEGER NOT NULL DEFAULT 0,
  "isPublic" BOOLEAN NOT NULL DEFAULT TRUE,
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "hitCount" INTEGER NOT NULL DEFAULT 0,
  "lastHitAt" TIMESTAMP(3) WITH TIME ZONE,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  "deletedAt" TIMESTAMP(3) WITH TIME ZONE,
  CONSTRAINT "MockServer_creatorUid_fkey" FOREIGN KEY ("creatorUid") REFERENCES public."User" (uid) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "MockServer_pkey" PRIMARY KEY (id)
);
CREATE UNIQUE INDEX "MockServer_subdomain_key" ON public."MockServer" (subdomain);