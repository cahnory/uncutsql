CREATE TABLE public."TeamCollection" (
  id TEXT NOT NULL,
  "parentID" TEXT,
  "teamID" TEXT NOT NULL,
  title TEXT NOT NULL,
  "orderIndex" INTEGER NOT NULL,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  data JSONB,
  CONSTRAINT "TeamCollection_parentID_fkey" FOREIGN KEY ("parentID") REFERENCES public."TeamCollection" (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "TeamCollection_pkey" PRIMARY KEY (id),
  CONSTRAINT "TeamCollection_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "TeamCollection_teamID_parentID_orderIndex_key" UNIQUE ("teamID", "parentID", "orderIndex") DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX "TeamCollection_title_trgm_idx" ON public."TeamCollection" USING gin (title gin_trgm_ops);