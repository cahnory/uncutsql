CREATE TABLE public."Shortcode" (
  id TEXT NOT NULL,
  request JSONB NOT NULL,
  "creatorUid" TEXT,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "embedProperties" JSONB,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Shortcode_creatorUid_fkey" FOREIGN KEY ("creatorUid") REFERENCES public."User" (uid) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Shortcode_pkey" PRIMARY KEY (id)
);
CREATE UNIQUE INDEX "Shortcode_id_creatorUid_key" ON public."Shortcode" (id, "creatorUid");
CREATE UNIQUE INDEX "Shortcode_id_key" ON public."Shortcode" (id);