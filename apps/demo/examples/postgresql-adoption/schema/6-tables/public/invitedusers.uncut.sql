CREATE TABLE public."InvitedUsers" (
  "adminUid" TEXT NOT NULL,
  "adminEmail" TEXT NOT NULL,
  "inviteeEmail" TEXT NOT NULL,
  "invitedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InvitedUsers_adminUid_fkey" FOREIGN KEY ("adminUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "InvitedUsers_inviteeEmail_key" ON public."InvitedUsers" ("inviteeEmail");