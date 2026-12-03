CREATE TABLE public."PersonalAccessToken" (
  id TEXT NOT NULL,
  "userUid" TEXT NOT NULL,
  label TEXT NOT NULL,
  token TEXT NOT NULL,
  "expiresOn" TIMESTAMP(3) WITH TIME ZONE,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  CONSTRAINT "PersonalAccessToken_pkey" PRIMARY KEY (id),
  CONSTRAINT "PersonalAccessToken_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PersonalAccessToken_token_key" ON public."PersonalAccessToken" (token);