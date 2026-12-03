CREATE TABLE public."UserHistory" (
  id TEXT NOT NULL,
  "userUid" TEXT NOT NULL,
  "reqType" public."ReqType" NOT NULL,
  request JSONB NOT NULL,
  "responseMetadata" JSONB NOT NULL,
  "isStarred" BOOLEAN NOT NULL,
  "executedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserHistory_pkey" PRIMARY KEY (id),
  CONSTRAINT "UserHistory_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE
);