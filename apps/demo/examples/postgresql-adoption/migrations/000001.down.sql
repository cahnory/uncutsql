-- WARNING: Dropping table public.Account removes all its data.
-- WARNING: Dropping table public.InfraConfig removes all its data.
-- WARNING: Dropping table public.InfraToken removes all its data.
-- WARNING: Dropping table public.InvitedUsers removes all its data.
-- WARNING: Dropping table public.MockServer removes all its data.
-- WARNING: Dropping table public.MockServerActivity removes all its data.
-- WARNING: Dropping table public.MockServerLog removes all its data.
-- WARNING: Dropping table public.PersonalAccessToken removes all its data.
-- WARNING: Dropping table public.PublishedDocs removes all its data.
-- WARNING: Dropping table public.Shortcode removes all its data.
-- WARNING: Dropping table public.Team removes all its data.
-- WARNING: Dropping table public.TeamCollection removes all its data.
-- WARNING: Dropping table public.TeamEnvironment removes all its data.
-- WARNING: Dropping table public.TeamInvitation removes all its data.
-- WARNING: Dropping table public.TeamMember removes all its data.
-- WARNING: Dropping table public.TeamRequest removes all its data.
-- WARNING: Dropping table public.User removes all its data.
-- WARNING: Dropping table public.UserCollection removes all its data.
-- WARNING: Dropping table public.UserEnvironment removes all its data.
-- WARNING: Dropping table public.UserHistory removes all its data.
-- WARNING: Dropping table public.UserRequest removes all its data.
-- WARNING: Dropping table public.UserSettings removes all its data.
-- WARNING: Dropping table public.VerificationToken removes all its data.
BEGIN;
LOCK TABLE public."Account" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."InfraConfig" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."InfraToken" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."InvitedUsers" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."MockServer" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."MockServerActivity" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."MockServerLog" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."PersonalAccessToken" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."PublishedDocs" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."Shortcode" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."Team" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."TeamCollection" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."TeamEnvironment" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."TeamInvitation" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."TeamMember" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."TeamRequest" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."User" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."UserCollection" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."UserEnvironment" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."UserHistory" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."UserRequest" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."UserSettings" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public."VerificationToken" IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.Account contains data', 1 FROM public."Account" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.InfraConfig contains data', 1 FROM public."InfraConfig" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.InfraToken contains data', 1 FROM public."InfraToken" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.InvitedUsers contains data', 1 FROM public."InvitedUsers" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.MockServer contains data', 1 FROM public."MockServer" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.MockServerActivity contains data', 1 FROM public."MockServerActivity" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.MockServerLog contains data', 1 FROM public."MockServerLog" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.PersonalAccessToken contains data', 1 FROM public."PersonalAccessToken" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.PublishedDocs contains data', 1 FROM public."PublishedDocs" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.Shortcode contains data', 1 FROM public."Shortcode" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.Team contains data', 1 FROM public."Team" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamCollection contains data', 1 FROM public."TeamCollection" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamEnvironment contains data', 1 FROM public."TeamEnvironment" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamInvitation contains data', 1 FROM public."TeamInvitation" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamMember contains data', 1 FROM public."TeamMember" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamRequest contains data', 1 FROM public."TeamRequest" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.User contains data', 1 FROM public."User" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserCollection contains data', 1 FROM public."UserCollection" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserEnvironment contains data', 1 FROM public."UserEnvironment" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserHistory contains data', 1 FROM public."UserHistory" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserRequest contains data', 1 FROM public."UserRequest" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserSettings contains data', 1 FROM public."UserSettings" LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.VerificationToken contains data', 1 FROM public."VerificationToken" LIMIT 1;
DROP TABLE pg_temp."__uncutsql_drop_guard";
DROP TRIGGER trigger_sync_mock_examples_team_request ON public."TeamRequest";
DROP TRIGGER trigger_sync_mock_examples_user_request ON public."UserRequest";
DROP TABLE public."Account", public."InfraConfig", public."InfraToken", public."InvitedUsers", public."MockServer", public."MockServerActivity", public."MockServerLog", public."PersonalAccessToken", public."PublishedDocs", public."Shortcode", public."Team", public."TeamCollection", public."TeamEnvironment", public."TeamInvitation", public."TeamMember", public."TeamRequest", public."User", public."UserCollection", public."UserEnvironment", public."UserHistory", public."UserRequest", public."UserSettings", public."VerificationToken";
DROP FUNCTION public.sync_mock_examples() RESTRICT;
DROP TYPE public."MockServerAction";
DROP TYPE public."ReqType";
DROP TYPE public."TeamAccessRole";
DROP TYPE public."WorkspaceType";
DROP EXTENSION pg_trgm;
COMMIT;