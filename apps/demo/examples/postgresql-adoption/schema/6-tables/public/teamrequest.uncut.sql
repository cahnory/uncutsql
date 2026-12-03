CREATE TABLE public."TeamRequest" (
  id TEXT NOT NULL,
  "collectionID" TEXT NOT NULL,
  "teamID" TEXT NOT NULL,
  title TEXT NOT NULL,
  request JSONB NOT NULL,
  "orderIndex" INTEGER NOT NULL,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  "mockExamples" JSONB,
  CONSTRAINT "TeamRequest_collectionID_fkey" FOREIGN KEY ("collectionID") REFERENCES public."TeamCollection" (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "TeamRequest_pkey" PRIMARY KEY (id),
  CONSTRAINT "TeamRequest_teamID_collectionID_orderIndex_key" UNIQUE ("teamID", "collectionID", "orderIndex") DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT "TeamRequest_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "TeamRequest_title_trgm_idx" ON public."TeamRequest" USING gin (title gin_trgm_ops);
CREATE INDEX idx_mock_examples_team_requests_gin ON public."TeamRequest" USING gin ("mockExamples");
CREATE TRIGGER trigger_sync_mock_examples_team_request BEFORE INSERT OR UPDATE OF request ON public."TeamRequest" FOR EACH ROW EXECUTE FUNCTION public.sync_mock_examples();