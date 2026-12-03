-- uncutsql-chain v1 root f5aa9deffe7c7a49893c3fbcacae9f98a557a973bbd6bbe8478a629f516d54d2
-- uncutsql-down v1
-- | -- WARNING: Dropping table public.Account removes all its data.
-- | -- WARNING: Dropping table public.InfraConfig removes all its data.
-- | -- WARNING: Dropping table public.InfraToken removes all its data.
-- | -- WARNING: Dropping table public.InvitedUsers removes all its data.
-- | -- WARNING: Dropping table public.MockServer removes all its data.
-- | -- WARNING: Dropping table public.MockServerActivity removes all its data.
-- | -- WARNING: Dropping table public.MockServerLog removes all its data.
-- | -- WARNING: Dropping table public.PersonalAccessToken removes all its data.
-- | -- WARNING: Dropping table public.PublishedDocs removes all its data.
-- | -- WARNING: Dropping table public.Shortcode removes all its data.
-- | -- WARNING: Dropping table public.Team removes all its data.
-- | -- WARNING: Dropping table public.TeamCollection removes all its data.
-- | -- WARNING: Dropping table public.TeamEnvironment removes all its data.
-- | -- WARNING: Dropping table public.TeamInvitation removes all its data.
-- | -- WARNING: Dropping table public.TeamMember removes all its data.
-- | -- WARNING: Dropping table public.TeamRequest removes all its data.
-- | -- WARNING: Dropping table public.User removes all its data.
-- | -- WARNING: Dropping table public.UserCollection removes all its data.
-- | -- WARNING: Dropping table public.UserEnvironment removes all its data.
-- | -- WARNING: Dropping table public.UserHistory removes all its data.
-- | -- WARNING: Dropping table public.UserRequest removes all its data.
-- | -- WARNING: Dropping table public.UserSettings removes all its data.
-- | -- WARNING: Dropping table public.VerificationToken removes all its data.
-- | BEGIN;
-- | LOCK TABLE public."Account" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."InfraConfig" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."InfraToken" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."InvitedUsers" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."MockServer" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."MockServerActivity" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."MockServerLog" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."PersonalAccessToken" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."PublishedDocs" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."Shortcode" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."Team" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."TeamCollection" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."TeamEnvironment" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."TeamInvitation" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."TeamMember" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."TeamRequest" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."User" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."UserCollection" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."UserEnvironment" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."UserHistory" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."UserRequest" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."UserSettings" IN ACCESS EXCLUSIVE MODE;
-- | LOCK TABLE public."VerificationToken" IN ACCESS EXCLUSIVE MODE;
-- | CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.Account contains data', 1 FROM public."Account" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.InfraConfig contains data', 1 FROM public."InfraConfig" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.InfraToken contains data', 1 FROM public."InfraToken" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.InvitedUsers contains data', 1 FROM public."InvitedUsers" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.MockServer contains data', 1 FROM public."MockServer" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.MockServerActivity contains data', 1 FROM public."MockServerActivity" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.MockServerLog contains data', 1 FROM public."MockServerLog" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.PersonalAccessToken contains data', 1 FROM public."PersonalAccessToken" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.PublishedDocs contains data', 1 FROM public."PublishedDocs" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.Shortcode contains data', 1 FROM public."Shortcode" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.Team contains data', 1 FROM public."Team" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamCollection contains data', 1 FROM public."TeamCollection" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamEnvironment contains data', 1 FROM public."TeamEnvironment" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamInvitation contains data', 1 FROM public."TeamInvitation" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamMember contains data', 1 FROM public."TeamMember" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.TeamRequest contains data', 1 FROM public."TeamRequest" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.User contains data', 1 FROM public."User" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserCollection contains data', 1 FROM public."UserCollection" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserEnvironment contains data', 1 FROM public."UserEnvironment" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserHistory contains data', 1 FROM public."UserHistory" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserRequest contains data', 1 FROM public."UserRequest" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.UserSettings contains data', 1 FROM public."UserSettings" LIMIT 1;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.VerificationToken contains data', 1 FROM public."VerificationToken" LIMIT 1;
-- | DROP TABLE pg_temp."__uncutsql_drop_guard";
-- | DROP TRIGGER trigger_sync_mock_examples_team_request ON public."TeamRequest";
-- | DROP TRIGGER trigger_sync_mock_examples_user_request ON public."UserRequest";
-- | DROP TABLE public."Account", public."InfraConfig", public."InfraToken", public."InvitedUsers", public."MockServer", public."MockServerActivity", public."MockServerLog", public."PersonalAccessToken", public."PublishedDocs", public."Shortcode", public."Team", public."TeamCollection", public."TeamEnvironment", public."TeamInvitation", public."TeamMember", public."TeamRequest", public."User", public."UserCollection", public."UserEnvironment", public."UserHistory", public."UserRequest", public."UserSettings", public."VerificationToken";
-- | DROP FUNCTION public.sync_mock_examples() RESTRICT;
-- | DROP TYPE public."MockServerAction";
-- | DROP TYPE public."ReqType";
-- | DROP TYPE public."TeamAccessRole";
-- | DROP TYPE public."WorkspaceType";
-- | DROP EXTENSION pg_trgm;
-- | COMMIT;
-- uncutsql-up
BEGIN;
CREATE EXTENSION pg_trgm SCHEMA public VERSION '1.6';
CREATE TYPE public."MockServerAction" AS ENUM ('CREATED', 'DELETED', 'ACTIVATED', 'DEACTIVATED');
CREATE TYPE public."ReqType" AS ENUM ('REST', 'GQL');
CREATE TYPE public."TeamAccessRole" AS ENUM ('OWNER', 'VIEWER', 'EDITOR');
CREATE TYPE public."WorkspaceType" AS ENUM ('USER', 'TEAM');
CREATE FUNCTION public.sync_mock_examples() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW."mockExamples" := jsonb_build_object(
    'examples',
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'key', key,
            'name', value->>'name',
            'endpoint', value->'originalRequest'->>'endpoint',
            'method', value->'originalRequest'->>'method',
            'headers', COALESCE(value->'originalRequest'->'headers', '[]'::jsonb),
            'statusCode', (value->>'code')::int,
            'statusText', value->>'status',
            'responseBody', value->>'body',
            'responseHeaders', COALESCE(value->'headers', '[]'::jsonb),
            'operationName', value->>'operationName',
            'operationType', value->>'operationType'
          )
        )
        FROM jsonb_each(NEW.request->'responses') AS responses(key, value)
        WHERE jsonb_typeof(NEW.request->'responses') = 'object'
      ),
      '[]'::jsonb
    )
  );

  RETURN NEW;
END;
$$;
CREATE TABLE public."Account" (
  id TEXT CONSTRAINT "Account_id_not_null" NOT NULL,
  "userId" TEXT CONSTRAINT "Account_userId_not_null" NOT NULL,
  provider TEXT CONSTRAINT "Account_provider_not_null" NOT NULL,
  "providerAccountId" TEXT CONSTRAINT "Account_providerAccountId_not_null" NOT NULL,
  "providerRefreshToken" TEXT,
  "providerAccessToken" TEXT,
  "providerScope" TEXT,
  "loggedIn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "Account_loggedIn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Account_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."InfraConfig" (
  id TEXT CONSTRAINT "InfraConfig_id_not_null" NOT NULL,
  name TEXT CONSTRAINT "InfraConfig_name_not_null" NOT NULL,
  value TEXT,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "InfraConfig_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "InfraConfig_updatedOn_not_null" NOT NULL,
  "isEncrypted" BOOLEAN CONSTRAINT "InfraConfig_isEncrypted_not_null" NOT NULL DEFAULT FALSE,
  "lastSyncedEnvFileValue" TEXT,
  CONSTRAINT "InfraConfig_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."InfraToken" (
  id TEXT CONSTRAINT "InfraToken_id_not_null" NOT NULL,
  "creatorUid" TEXT CONSTRAINT "InfraToken_creatorUid_not_null" NOT NULL,
  label TEXT CONSTRAINT "InfraToken_label_not_null" NOT NULL,
  token TEXT CONSTRAINT "InfraToken_token_not_null" NOT NULL,
  "expiresOn" TIMESTAMP(3) WITH TIME ZONE,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "InfraToken_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "InfraToken_updatedOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InfraToken_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."InvitedUsers" (
  "adminUid" TEXT CONSTRAINT "InvitedUsers_adminUid_not_null" NOT NULL,
  "adminEmail" TEXT CONSTRAINT "InvitedUsers_adminEmail_not_null" NOT NULL,
  "inviteeEmail" TEXT CONSTRAINT "InvitedUsers_inviteeEmail_not_null" NOT NULL,
  "invitedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "InvitedUsers_invitedOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE public."MockServer" (
  id TEXT CONSTRAINT "MockServer_id_not_null" NOT NULL,
  name TEXT CONSTRAINT "MockServer_name_not_null" NOT NULL,
  subdomain TEXT CONSTRAINT "MockServer_subdomain_not_null" NOT NULL,
  "creatorUid" TEXT,
  "collectionID" TEXT CONSTRAINT "MockServer_collectionID_not_null" NOT NULL,
  "workspaceType" public."WorkspaceType" CONSTRAINT "MockServer_workspaceType_not_null" NOT NULL,
  "workspaceID" TEXT CONSTRAINT "MockServer_workspaceID_not_null" NOT NULL,
  "delayInMs" INTEGER CONSTRAINT "MockServer_delayInMs_not_null" NOT NULL DEFAULT 0,
  "isPublic" BOOLEAN CONSTRAINT "MockServer_isPublic_not_null" NOT NULL DEFAULT TRUE,
  "isActive" BOOLEAN CONSTRAINT "MockServer_isActive_not_null" NOT NULL DEFAULT TRUE,
  "hitCount" INTEGER CONSTRAINT "MockServer_hitCount_not_null" NOT NULL DEFAULT 0,
  "lastHitAt" TIMESTAMP(3) WITH TIME ZONE,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "MockServer_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "MockServer_updatedOn_not_null" NOT NULL,
  "deletedAt" TIMESTAMP(3) WITH TIME ZONE,
  CONSTRAINT "MockServer_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."MockServerActivity" (
  id TEXT CONSTRAINT "MockServerActivity_id_not_null" NOT NULL,
  "mockServerID" TEXT CONSTRAINT "MockServerActivity_mockServerID_not_null" NOT NULL,
  action public."MockServerAction" CONSTRAINT "MockServerActivity_action_not_null" NOT NULL,
  "performedBy" TEXT,
  "performedAt" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "MockServerActivity_performedAt_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MockServerActivity_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."MockServerLog" (
  id TEXT CONSTRAINT "MockServerLog_id_not_null" NOT NULL,
  "mockServerID" TEXT CONSTRAINT "MockServerLog_mockServerID_not_null" NOT NULL,
  "requestMethod" TEXT CONSTRAINT "MockServerLog_requestMethod_not_null" NOT NULL,
  "requestPath" TEXT CONSTRAINT "MockServerLog_requestPath_not_null" NOT NULL,
  "requestHeaders" JSONB CONSTRAINT "MockServerLog_requestHeaders_not_null" NOT NULL,
  "requestBody" JSONB,
  "requestQuery" JSONB,
  "responseStatus" INTEGER CONSTRAINT "MockServerLog_responseStatus_not_null" NOT NULL,
  "responseHeaders" JSONB CONSTRAINT "MockServerLog_responseHeaders_not_null" NOT NULL,
  "responseBody" JSONB,
  "responseTime" INTEGER CONSTRAINT "MockServerLog_responseTime_not_null" NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "executedAt" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "MockServerLog_executedAt_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MockServerLog_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."PersonalAccessToken" (
  id TEXT CONSTRAINT "PersonalAccessToken_id_not_null" NOT NULL,
  "userUid" TEXT CONSTRAINT "PersonalAccessToken_userUid_not_null" NOT NULL,
  label TEXT CONSTRAINT "PersonalAccessToken_label_not_null" NOT NULL,
  token TEXT CONSTRAINT "PersonalAccessToken_token_not_null" NOT NULL,
  "expiresOn" TIMESTAMP(3) WITH TIME ZONE,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "PersonalAccessToken_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "PersonalAccessToken_updatedOn_not_null" NOT NULL,
  CONSTRAINT "PersonalAccessToken_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."PublishedDocs" (
  id TEXT CONSTRAINT "PublishedDocs_id_not_null" NOT NULL,
  title TEXT CONSTRAINT "PublishedDocs_title_not_null" NOT NULL,
  "collectionID" TEXT CONSTRAINT "PublishedDocs_collectionID_not_null" NOT NULL,
  "creatorUid" TEXT CONSTRAINT "PublishedDocs_creatorUid_not_null" NOT NULL,
  version TEXT CONSTRAINT "PublishedDocs_version_not_null" NOT NULL,
  "autoSync" BOOLEAN CONSTRAINT "PublishedDocs_autoSync_not_null" NOT NULL,
  "documentTree" JSONB,
  "workspaceType" public."WorkspaceType" CONSTRAINT "PublishedDocs_workspaceType_not_null" NOT NULL,
  "workspaceID" TEXT CONSTRAINT "PublishedDocs_workspaceID_not_null" NOT NULL,
  metadata JSONB,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "PublishedDocs_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "PublishedDocs_updatedOn_not_null" NOT NULL,
  slug TEXT CONSTRAINT "PublishedDocs_slug_not_null" NOT NULL,
  "environmentID" TEXT,
  "environmentName" TEXT,
  "environmentVariables" JSONB,
  CONSTRAINT "PublishedDocs_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."Shortcode" (
  id TEXT CONSTRAINT "Shortcode_id_not_null" NOT NULL,
  request JSONB CONSTRAINT "Shortcode_request_not_null" NOT NULL,
  "creatorUid" TEXT,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "Shortcode_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "embedProperties" JSONB,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "Shortcode_updatedOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Shortcode_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."Team" (
  id TEXT CONSTRAINT "Team_id_not_null" NOT NULL,
  name TEXT CONSTRAINT "Team_name_not_null" NOT NULL,
  CONSTRAINT "Team_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."TeamCollection" (
  id TEXT CONSTRAINT "TeamCollection_id_not_null" NOT NULL,
  "parentID" TEXT,
  "teamID" TEXT CONSTRAINT "TeamCollection_teamID_not_null" NOT NULL,
  title TEXT CONSTRAINT "TeamCollection_title_not_null" NOT NULL,
  "orderIndex" INTEGER CONSTRAINT "TeamCollection_orderIndex_not_null" NOT NULL,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "TeamCollection_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "TeamCollection_updatedOn_not_null" NOT NULL,
  data JSONB,
  CONSTRAINT "TeamCollection_pkey" PRIMARY KEY (id),
  CONSTRAINT "TeamCollection_teamID_parentID_orderIndex_key" UNIQUE ("teamID", "parentID", "orderIndex") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE public."TeamEnvironment" (
  id TEXT CONSTRAINT "TeamEnvironment_id_not_null" NOT NULL,
  "teamID" TEXT CONSTRAINT "TeamEnvironment_teamID_not_null" NOT NULL,
  name TEXT CONSTRAINT "TeamEnvironment_name_not_null" NOT NULL,
  variables JSONB CONSTRAINT "TeamEnvironment_variables_not_null" NOT NULL,
  CONSTRAINT "TeamEnvironment_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."TeamInvitation" (
  id TEXT CONSTRAINT "TeamInvitation_id_not_null" NOT NULL,
  "teamID" TEXT CONSTRAINT "TeamInvitation_teamID_not_null" NOT NULL,
  "creatorUid" TEXT CONSTRAINT "TeamInvitation_creatorUid_not_null" NOT NULL,
  "inviteeEmail" TEXT CONSTRAINT "TeamInvitation_inviteeEmail_not_null" NOT NULL,
  "inviteeRole" public."TeamAccessRole" CONSTRAINT "TeamInvitation_inviteeRole_not_null" NOT NULL,
  CONSTRAINT "TeamInvitation_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."TeamMember" (
  id TEXT CONSTRAINT "TeamMember_id_not_null" NOT NULL,
  role public."TeamAccessRole" CONSTRAINT "TeamMember_role_not_null" NOT NULL,
  "userUid" TEXT CONSTRAINT "TeamMember_userUid_not_null" NOT NULL,
  "teamID" TEXT CONSTRAINT "TeamMember_teamID_not_null" NOT NULL,
  CONSTRAINT "TeamMember_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."TeamRequest" (
  id TEXT CONSTRAINT "TeamRequest_id_not_null" NOT NULL,
  "collectionID" TEXT CONSTRAINT "TeamRequest_collectionID_not_null" NOT NULL,
  "teamID" TEXT CONSTRAINT "TeamRequest_teamID_not_null" NOT NULL,
  title TEXT CONSTRAINT "TeamRequest_title_not_null" NOT NULL,
  request JSONB CONSTRAINT "TeamRequest_request_not_null" NOT NULL,
  "orderIndex" INTEGER CONSTRAINT "TeamRequest_orderIndex_not_null" NOT NULL,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "TeamRequest_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "TeamRequest_updatedOn_not_null" NOT NULL,
  "mockExamples" JSONB,
  CONSTRAINT "TeamRequest_pkey" PRIMARY KEY (id),
  CONSTRAINT "TeamRequest_teamID_collectionID_orderIndex_key" UNIQUE ("teamID", "collectionID", "orderIndex") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE public."User" (
  uid TEXT CONSTRAINT "User_uid_not_null" NOT NULL,
  "displayName" TEXT,
  email TEXT,
  "photoURL" TEXT,
  "isAdmin" BOOLEAN CONSTRAINT "User_isAdmin_not_null" NOT NULL DEFAULT FALSE,
  "refreshToken" TEXT,
  "currentRESTSession" JSONB,
  "currentGQLSession" JSONB,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "User_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastLoggedOn" TIMESTAMP(3) WITH TIME ZONE,
  "lastActiveOn" TIMESTAMP(3) WITH TIME ZONE,
  CONSTRAINT "User_pkey" PRIMARY KEY (uid)
);
CREATE TABLE public."UserCollection" (
  id TEXT CONSTRAINT "UserCollection_id_not_null" NOT NULL,
  "parentID" TEXT,
  "userUid" TEXT CONSTRAINT "UserCollection_userUid_not_null" NOT NULL,
  title TEXT CONSTRAINT "UserCollection_title_not_null" NOT NULL,
  "orderIndex" INTEGER CONSTRAINT "UserCollection_orderIndex_not_null" NOT NULL,
  type public."ReqType" CONSTRAINT "UserCollection_type_not_null" NOT NULL,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "UserCollection_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "UserCollection_updatedOn_not_null" NOT NULL,
  data JSONB,
  CONSTRAINT "UserCollection_pkey" PRIMARY KEY (id),
  CONSTRAINT "UserCollection_userUid_parentID_orderIndex_key" UNIQUE ("userUid", "parentID", "orderIndex") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE public."UserEnvironment" (
  id TEXT CONSTRAINT "UserEnvironment_id_not_null" NOT NULL,
  "userUid" TEXT CONSTRAINT "UserEnvironment_userUid_not_null" NOT NULL,
  name TEXT,
  variables JSONB CONSTRAINT "UserEnvironment_variables_not_null" NOT NULL,
  "isGlobal" BOOLEAN CONSTRAINT "UserEnvironment_isGlobal_not_null" NOT NULL,
  CONSTRAINT "UserEnvironment_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."UserHistory" (
  id TEXT CONSTRAINT "UserHistory_id_not_null" NOT NULL,
  "userUid" TEXT CONSTRAINT "UserHistory_userUid_not_null" NOT NULL,
  "reqType" public."ReqType" CONSTRAINT "UserHistory_reqType_not_null" NOT NULL,
  request JSONB CONSTRAINT "UserHistory_request_not_null" NOT NULL,
  "responseMetadata" JSONB CONSTRAINT "UserHistory_responseMetadata_not_null" NOT NULL,
  "isStarred" BOOLEAN CONSTRAINT "UserHistory_isStarred_not_null" NOT NULL,
  "executedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "UserHistory_executedOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserHistory_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."UserRequest" (
  id TEXT CONSTRAINT "UserRequest_id_not_null" NOT NULL,
  "collectionID" TEXT CONSTRAINT "UserRequest_collectionID_not_null" NOT NULL,
  "userUid" TEXT CONSTRAINT "UserRequest_userUid_not_null" NOT NULL,
  title TEXT CONSTRAINT "UserRequest_title_not_null" NOT NULL,
  request JSONB CONSTRAINT "UserRequest_request_not_null" NOT NULL,
  type public."ReqType" CONSTRAINT "UserRequest_type_not_null" NOT NULL,
  "orderIndex" INTEGER CONSTRAINT "UserRequest_orderIndex_not_null" NOT NULL,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "UserRequest_createdOn_not_null" NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "UserRequest_updatedOn_not_null" NOT NULL,
  "mockExamples" JSONB,
  CONSTRAINT "UserRequest_pkey" PRIMARY KEY (id),
  CONSTRAINT "UserRequest_userUid_collectionID_orderIndex_key" UNIQUE ("userUid", "collectionID", "orderIndex") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE public."UserSettings" (
  id TEXT CONSTRAINT "UserSettings_id_not_null" NOT NULL,
  "userUid" TEXT CONSTRAINT "UserSettings_userUid_not_null" NOT NULL,
  properties JSONB CONSTRAINT "UserSettings_properties_not_null" NOT NULL,
  "updatedOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "UserSettings_updatedOn_not_null" NOT NULL,
  CONSTRAINT "UserSettings_pkey" PRIMARY KEY (id)
);
CREATE TABLE public."VerificationToken" (
  "deviceIdentifier" TEXT CONSTRAINT "VerificationToken_deviceIdentifier_not_null" NOT NULL,
  token TEXT CONSTRAINT "VerificationToken_token_not_null" NOT NULL,
  "userUid" TEXT CONSTRAINT "VerificationToken_userUid_not_null" NOT NULL,
  "expiresOn" TIMESTAMP(3) WITH TIME ZONE CONSTRAINT "VerificationToken_expiresOn_not_null" NOT NULL
);
ALTER TABLE public."Account" ADD CONSTRAINT "Account_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."InvitedUsers" ADD CONSTRAINT "InvitedUsers_adminUid_fkey" FOREIGN KEY ("adminUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."MockServer" ADD CONSTRAINT "MockServer_creatorUid_fkey" FOREIGN KEY ("creatorUid") REFERENCES public."User" (uid) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE public."MockServerActivity" ADD CONSTRAINT "MockServerActivity_mockServerID_fkey" FOREIGN KEY ("mockServerID") REFERENCES public."MockServer" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."MockServerLog" ADD CONSTRAINT "MockServerLog_mockServerID_fkey" FOREIGN KEY ("mockServerID") REFERENCES public."MockServer" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."PersonalAccessToken" ADD CONSTRAINT "PersonalAccessToken_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."Shortcode" ADD CONSTRAINT "Shortcode_creatorUid_fkey" FOREIGN KEY ("creatorUid") REFERENCES public."User" (uid) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE public."TeamCollection" ADD CONSTRAINT "TeamCollection_parentID_fkey" FOREIGN KEY ("parentID") REFERENCES public."TeamCollection" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."TeamCollection" ADD CONSTRAINT "TeamCollection_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."TeamEnvironment" ADD CONSTRAINT "TeamEnvironment_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."TeamInvitation" ADD CONSTRAINT "TeamInvitation_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."TeamMember" ADD CONSTRAINT "TeamMember_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."TeamRequest" ADD CONSTRAINT "TeamRequest_collectionID_fkey" FOREIGN KEY ("collectionID") REFERENCES public."TeamCollection" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."TeamRequest" ADD CONSTRAINT "TeamRequest_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."UserCollection" ADD CONSTRAINT "UserCollection_parentID_fkey" FOREIGN KEY ("parentID") REFERENCES public."UserCollection" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."UserCollection" ADD CONSTRAINT "UserCollection_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."UserEnvironment" ADD CONSTRAINT "UserEnvironment_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."UserHistory" ADD CONSTRAINT "UserHistory_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."UserRequest" ADD CONSTRAINT "UserRequest_collectionID_fkey" FOREIGN KEY ("collectionID") REFERENCES public."UserCollection" (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."UserRequest" ADD CONSTRAINT "UserRequest_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."UserSettings" ADD CONSTRAINT "UserSettings_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."VerificationToken" ADD CONSTRAINT "VerificationToken_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE;
CREATE UNIQUE INDEX "Account_provider_providerAccountId_key" ON public."Account" (provider, "providerAccountId");
CREATE UNIQUE INDEX "InfraConfig_name_key" ON public."InfraConfig" (name);
CREATE UNIQUE INDEX "InfraToken_token_key" ON public."InfraToken" (token);
CREATE UNIQUE INDEX "InvitedUsers_inviteeEmail_key" ON public."InvitedUsers" ("inviteeEmail");
CREATE UNIQUE INDEX "MockServer_subdomain_key" ON public."MockServer" (subdomain);
CREATE INDEX "MockServerActivity_mockServerID_idx" ON public."MockServerActivity" ("mockServerID");
CREATE INDEX "MockServerLog_mockServerID_executedAt_idx" ON public."MockServerLog" ("mockServerID", "executedAt");
CREATE INDEX "MockServerLog_mockServerID_idx" ON public."MockServerLog" ("mockServerID");
CREATE UNIQUE INDEX "PersonalAccessToken_token_key" ON public."PersonalAccessToken" (token);
CREATE INDEX "PublishedDocs_collectionID_idx" ON public."PublishedDocs" ("collectionID");
CREATE UNIQUE INDEX "PublishedDocs_slug_version_key" ON public."PublishedDocs" (slug, version);
CREATE UNIQUE INDEX "Shortcode_id_creatorUid_key" ON public."Shortcode" (id, "creatorUid");
CREATE UNIQUE INDEX "Shortcode_id_key" ON public."Shortcode" (id);
CREATE INDEX "TeamCollection_title_trgm_idx" ON public."TeamCollection" USING gin (title gin_trgm_ops);
CREATE INDEX "TeamInvitation_teamID_idx" ON public."TeamInvitation" ("teamID");
CREATE UNIQUE INDEX "TeamInvitation_teamID_inviteeEmail_key" ON public."TeamInvitation" ("teamID", "inviteeEmail");
CREATE UNIQUE INDEX "TeamMember_teamID_userUid_key" ON public."TeamMember" ("teamID", "userUid");
CREATE INDEX "TeamRequest_title_trgm_idx" ON public."TeamRequest" USING gin (title gin_trgm_ops);
CREATE INDEX idx_mock_examples_team_requests_gin ON public."TeamRequest" USING gin ("mockExamples");
CREATE UNIQUE INDEX "User_email_key" ON public."User" (email);
CREATE INDEX idx_mock_examples_user_requests_gin ON public."UserRequest" USING gin ("mockExamples");
CREATE UNIQUE INDEX "UserSettings_userUid_key" ON public."UserSettings" ("userUid");
CREATE UNIQUE INDEX "VerificationToken_deviceIdentifier_token_key" ON public."VerificationToken" ("deviceIdentifier", token);
CREATE UNIQUE INDEX "VerificationToken_token_key" ON public."VerificationToken" (token);
CREATE TRIGGER trigger_sync_mock_examples_team_request BEFORE INSERT OR UPDATE OF request ON public."TeamRequest" FOR EACH ROW EXECUTE FUNCTION public.sync_mock_examples();
CREATE TRIGGER trigger_sync_mock_examples_user_request BEFORE INSERT OR UPDATE OF request ON public."UserRequest" FOR EACH ROW EXECUTE FUNCTION public.sync_mock_examples();
COMMIT;
