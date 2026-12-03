CREATE TABLE public."UserSettings" (
  id TEXT NOT NULL,
  "userUid" TEXT NOT NULL,
  properties JSONB NOT NULL,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  CONSTRAINT "UserSettings_pkey" PRIMARY KEY (id),
  CONSTRAINT "UserSettings_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "UserSettings_userUid_key" ON public."UserSettings" ("userUid");