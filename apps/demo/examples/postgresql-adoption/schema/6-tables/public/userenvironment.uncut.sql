CREATE TABLE public."UserEnvironment" (
  id TEXT NOT NULL,
  "userUid" TEXT NOT NULL,
  name TEXT,
  variables JSONB NOT NULL,
  "isGlobal" BOOLEAN NOT NULL,
  CONSTRAINT "UserEnvironment_pkey" PRIMARY KEY (id),
  CONSTRAINT "UserEnvironment_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE
);