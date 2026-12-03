CREATE TABLE public."PublishedDocs" (
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  "collectionID" TEXT NOT NULL,
  "creatorUid" TEXT NOT NULL,
  version TEXT NOT NULL,
  "autoSync" BOOLEAN NOT NULL,
  "documentTree" JSONB,
  "workspaceType" public."WorkspaceType" NOT NULL,
  "workspaceID" TEXT NOT NULL,
  metadata JSONB,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  slug TEXT NOT NULL,
  "environmentID" TEXT,
  "environmentName" TEXT,
  "environmentVariables" JSONB,
  CONSTRAINT "PublishedDocs_pkey" PRIMARY KEY (id)
);
CREATE INDEX "PublishedDocs_collectionID_idx" ON public."PublishedDocs" ("collectionID");
CREATE UNIQUE INDEX "PublishedDocs_slug_version_key" ON public."PublishedDocs" (slug, version);