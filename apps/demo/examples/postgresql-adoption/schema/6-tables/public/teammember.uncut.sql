CREATE TABLE public."TeamMember" (
  id TEXT NOT NULL,
  role public."TeamAccessRole" NOT NULL,
  "userUid" TEXT NOT NULL,
  "teamID" TEXT NOT NULL,
  CONSTRAINT "TeamMember_pkey" PRIMARY KEY (id),
  CONSTRAINT "TeamMember_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TeamMember_teamID_userUid_key" ON public."TeamMember" ("teamID", "userUid");