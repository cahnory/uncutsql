CREATE TABLE public."TeamInvitation" (
  id TEXT NOT NULL,
  "teamID" TEXT NOT NULL,
  "creatorUid" TEXT NOT NULL,
  "inviteeEmail" TEXT NOT NULL,
  "inviteeRole" public."TeamAccessRole" NOT NULL,
  CONSTRAINT "TeamInvitation_pkey" PRIMARY KEY (id),
  CONSTRAINT "TeamInvitation_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "TeamInvitation_teamID_idx" ON public."TeamInvitation" ("teamID");
CREATE UNIQUE INDEX "TeamInvitation_teamID_inviteeEmail_key" ON public."TeamInvitation" ("teamID", "inviteeEmail");