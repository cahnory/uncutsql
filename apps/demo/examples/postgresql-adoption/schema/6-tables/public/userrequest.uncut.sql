CREATE TABLE public."UserRequest" (
  id TEXT NOT NULL,
  "collectionID" TEXT NOT NULL,
  "userUid" TEXT NOT NULL,
  title TEXT NOT NULL,
  request JSONB NOT NULL,
  type public."ReqType" NOT NULL,
  "orderIndex" INTEGER NOT NULL,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  "mockExamples" JSONB,
  CONSTRAINT "UserRequest_collectionID_fkey" FOREIGN KEY ("collectionID") REFERENCES public."UserCollection" (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "UserRequest_pkey" PRIMARY KEY (id),
  CONSTRAINT "UserRequest_userUid_collectionID_orderIndex_key" UNIQUE ("userUid", "collectionID", "orderIndex") DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT "UserRequest_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX idx_mock_examples_user_requests_gin ON public."UserRequest" USING gin ("mockExamples");
CREATE TRIGGER trigger_sync_mock_examples_user_request BEFORE INSERT OR UPDATE OF request ON public."UserRequest" FOR EACH ROW EXECUTE FUNCTION public.sync_mock_examples();