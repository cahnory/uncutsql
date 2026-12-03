CREATE TABLE public."UserCollection" (
  id TEXT NOT NULL,
  "parentID" TEXT,
  "userUid" TEXT NOT NULL,
  title TEXT NOT NULL,
  "orderIndex" INTEGER NOT NULL,
  type public."ReqType" NOT NULL,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  data JSONB,
  CONSTRAINT "UserCollection_parentID_fkey" FOREIGN KEY ("parentID") REFERENCES public."UserCollection" (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "UserCollection_pkey" PRIMARY KEY (id),
  CONSTRAINT "UserCollection_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "UserCollection_userUid_parentID_orderIndex_key" UNIQUE ("userUid", "parentID", "orderIndex") DEFERRABLE INITIALLY DEFERRED
);