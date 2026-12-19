// MySQL 8.4 accounts and privileges: CREATE USER, ALTER USER, DROP USER and RENAME USER, Roles
// (CREATE ROLE, DROP ROLE, SET DEFAULT ROLE, SET ROLE), GRANT, REVOKE and SET PASSWORD — the seven
// MYP sections of MSC-05. Forms follow each statement's Synopsis in the MySQL 8.4 Reference Manual,
// never what the dialect parses. Account, role and object names are lower case and start with
// `cov_`. Every account and role a setup or probe creates is dropped in cleanup, users before
// roles, so the server-wide sweep (mysql-state.ts) stays clean: DROP USER removes the account's
// rows from every grant table, and the one grant this module makes to 'root'@'localhost' (the
// SET ROLE probes) is revoked explicitly in cleanup. Five items use ownServer: the
// mysql_native_password probe runs on a disposable server started with --mysql-native-password=ON
// (ownServerArgs, because the plugin is disabled by default), and the four current-account password
// items (ALTER USER ... REPLACE, ALTER USER USER(), no-FOR SET PASSWORD, SET PASSWORD ... REPLACE)
// mutate 'root'@'localhost' on a disposable copy. Five multifactor items (CREATE USER 2FA/3FA,
// ALTER USER ADD/MODIFY/DROP factor) share the mfaSetup/mfaCleanup fixture on the main server —
// INSTALL PLUGIN mysql_no_login SONAME 'mysql_no_login.so' plus SET GLOBAL authentication_policy =
// '*,mysql_no_login,mysql_no_login', reversed in cleanup — proven on pinned 8.4.13.1 by the parent
// native experiments 2026-12-19 (the manual's LDAP/WebAuthn factor examples need Enterprise
// server-side plugins the pinned community archive does not ship); no statement here stops or
// replaces the server itself, and no item uses openTransaction (account statements commit
// implicitly, ADR 0071 Context fact 2).
//
// Native status: validate run7 on 2026-12-19 passed the final 83 forms, 209 positive probes and
// 21 rejection probes on pinned 8.4.13.1 with zero engine failures, catalog mistakes or sweep
// differences. Final inventory: 1 skipNative item (2 probes, INITIAL AUTHENTICATION) and 5
// ownServer items (8 probes), one of which (mysql_native_password) uses ownServerArgs
// ['--mysql-native-password=ON']. The four current-account password ownServer items use the
// ownReadiness fix (reusing the still-authenticated ownAdmin connection when a fresh
// root/empty-password connection is refused after a probe left root's credential non-empty).
// Run7 also proved the multifactor items, their repeated ADD/MODIFY variants and the
// mfaSetup/mfaCleanup fixture cleanup through the harness. Every skipNative gives the real reason
// the native check cannot run the item. Only INITIAL AUTHENTICATION remains skipped: it configures
// FIDO/WebAuthn passwordless authentication and needs Enterprise server-side
// authentication_webauthn, which the pinned community archive does not ship (lib/plugin holds only
// the client-side authentication_*_client libraries, per multifactor-authentication.html).
// The multifactor factor forms are not skipped: they run on the main server with the mysql_no_login
// policy fixture (mfaSetup/mfaCleanup), and the current-account password forms run as ownServer
// items on disposable copies (reasons on each item and on the currentAccountPassword constant).
//
// Excluded under ACCEPTED ADR 0064 Decision 1.1 (a form the grammar reads but the pinned server
// refuses to run is not a target): the ALTER USER registration forms (factor INITIATE REGISTRATION |
// FINISH REGISTRATION SET CHALLENGE_RESPONSE AS 'auth_string' | factor UNREGISTER) are not
// catalogued. The pinned community build lacks Enterprise server-side authentication_webauthn
// (multifactor-authentication.html; lib/plugin ships only the client-side
// authentication_webauthn_client.so), and FINISH REGISTRATION needs a live FIDO2 authenticator
// challenge/response — alter-user.html says the mysql client's --register-factor option generates
// and executes these statements and that they are "not intended for manual execution" — so no valid
// static setup exists, so these forms are excluded rather than catalogued as skipNative. The parent mirrors this exclusion in
// apps/syntax-coverage/DEVELOPMENT.md, the roadmaps and Proposed ADR 0071 (Decision 1.1 scope list,
// Decision 4.3, Decision 11.1, open question 5), as the NDB-only exclusions are recorded.
//
// Rejection probes are grammar refusals only (clause order, option combinations, reserved words,
// the privilege-level matrix), per ADR 0053 Decision 1.4: state-dependent refusals (duplicate or
// missing account, a grant the account does not hold, a default role not granted) are replay-level
// refusals owned by MYP-02..04 and are not catalogued here, because the report measures rejection
// probes by parse. The ATTRIBUTE 'cov_not_json' rejection probe (CREATE USER user ATTRIBUTE
// 'json_object') is retained as a static value-domain rule: JSON validity and the required JSON
// object (ADR 0071 Decision 4.1) are properties of the literal that a parser can check without any
// server state, not a refusal that only replay can give. The audit of all 21 rejection probes
// against ADR 0053 Decision 1.4 found the other 20 are grammar, option, reserved-word or
// privilege-level-matrix refusals, state-independent and run- or experiment-proven. Remaining
// uncertainties, detailed in the task
// report: the role-cycle refusal of ADR 0071 Decision 4.4 contradicts grant.html ("circular grant
// references are permitted") and is left unprobed either way; dynamic privileges registered by
// plugins the pinned server does not load are not probed; and whether the engine refuses REVOKE
// ALTER ROUTINE at the routine level as
// a rule or only without the PROCEDURE keyword is undetermined — run1 proved the no-keyword form
// refused, the with-keyword variant is left unprobed, and the positive moved to the database level.
import type { Section } from "../../src/catalog.ts";
import { doc, item } from "./setup.ts";

/** `DROP USER IF EXISTS` for each account, then `DROP ROLE IF EXISTS` for each role, joined for
 * `cleanup`: users first, so default-role and role-edge rows naming a role go away with their
 * grantees and the sweep stays clean (MSC-05). */
const dropAll = (users: readonly string[] = [], roles: readonly string[] = []): string =>
  [
    ...users.map((account) => `DROP USER IF EXISTS ${account};`),
    ...roles.map((role) => `DROP ROLE IF EXISTS ${role};`),
  ].join("\n");

/** `CREATE USER` for each account, joined for `setup`. */
const createUsers = (...accounts: readonly string[]): string =>
  accounts.map((account) => `CREATE USER ${account};`).join("\n");

/** `CREATE ROLE` for each role, joined for `setup`. */
const createRoles = (...roles: readonly string[]): string =>
  roles.map((role) => `CREATE ROLE ${role};`).join("\n");

/** The MFA fixture shared by the multifactor items: install the mysql_no_login server plugin the
 * pinned archive ships (lib/plugin/mysql_no_login.so) and name it for factors 2 and 3 in
 * authentication_policy, which gives shorthand IDENTIFIED BY clauses a default plugin for those
 * factors — pluggable.html, The Default Authentication Plugin, errors a factor 2/3 clause naming no
 * plugin with ERROR 1524 when the policy element is * or empty. Proven on pinned 8.4.13.1 by the
 * parent native experiments 2026-12-19; run7 confirms through the harness. Factors 2 and 3 still
 * refuse internal-credential plugins (caching_sha2_password, mysql_native_password) per
 * multifactor-authentication.html, which is why the fixture names mysql_no_login instead of the
 * manual's Enterprise-only LDAP/WebAuthn examples. */
const mfaPolicySetup =
  "INSTALL PLUGIN mysql_no_login SONAME 'mysql_no_login.so';\nSET GLOBAL authentication_policy = '*,mysql_no_login,mysql_no_login';";

/** `setup` for a multifactor ALTER item: the plugin/policy fixture, then the account state its
 * probes need (the CREATE USER items use mfaPolicySetup alone, their probes creating the account). */
const mfaSetup = (accountSetup: string): string => `${mfaPolicySetup}\n${accountSetup}`;

/** `cleanup` for a multifactor item: drop the cov_ accounts, reset authentication_policy to DEFAULT
 * before uninstalling the plugin the policy named, so the account, global-variable, mysql.plugin and
 * INFORMATION_SCHEMA.PLUGINS sweeps stay clean (the existing mysql_no_login item proves the
 * install/uninstall path on the main server). */
const mfaCleanup = (users: readonly string[]): string =>
  `${dropAll(users)}\nSET GLOBAL authentication_policy = DEFAULT;\nUNINSTALL PLUGIN mysql_no_login;`;

/** The 3FA account state the MODIFY and DROP factor probes need: factors 2 and 3 present, both
 * mysql_no_login named AS, mirroring the manual's 3FA example shape (create-user.html) with the
 * plugin the parent native experiments 2026-12-19 proved on pinned 8.4.13.1. */
const covThreeFactorAccount =
  "'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'cov_pw' AND IDENTIFIED WITH mysql_no_login AS 'cov_no_login' AND IDENTIFIED WITH mysql_no_login AS 'cov_no_login3'";

/** The shared reason the current-account password forms need a disposable ownServer copy: every
 * probe session runs as 'root'@'localhost', the account the harness connects with, left with an
 * empty password by --initialize-insecure; mutating it on the main server would fail every later
 * connection until restored and would dirty the sweep, which compares every column of mysql.user
 * including Password_last_changed and which no cleanup restores (the harness's password-mutation
 * test proves the sweep detects exactly that), so each probe runs on a disposable copy of the
 * template whose mutation is discarded with the server. */
const currentAccountPassword =
  "every probe session runs as 'root'@'localhost', the account the harness connects with, left with an empty password by --initialize-insecure; mutating it on the main server would fail every later connection until restored and would dirty the sweep, which compares every column of mysql.user including Password_last_changed and which no cleanup restores — the harness's password-mutation test proves the sweep detects exactly that — so the probe runs on a disposable copy of the template whose mutation is discarded with the server";

/** A genuinely valid caching_sha2_password hash, in the format Caching_sha2_password::deserialize
 * accepts (sql/auth/sha2_password.cc, 8.4 source): DELIMITER 'A' DELIMITER <3 hex digits of
 * rounds/1000> DELIMITER <salt of SALT_LENGTH=20> <digest of STORED_SHA256_DIGEST_LENGTH=43>, 70
 * chars. Computed with my_crypt_genhash (mysys/crypt_genhash_impl.cc, Drepper SHA-256 crypt, 5000
 * rounds — the caching_sha2_digest_rounds default) for the cleartext 'cov_pw' and the salt
 * 'covsaltsaltcovsalt01'; the port was verified against `openssl passwd -5` and the Drepper
 * SHA-crypt.txt test vectors. Run1 proved arbitrary strings are refused with ER_PASSWORD_FORMAT
 * ("The password hash doesn't have the expected format.", raised from the plugin's
 * validate_authentication_string hook in sql/auth/sql_user.cc); run2 proved both the string and
 * the hexadecimal forms accepted. */
const covHash = "$A$005$covsaltsaltcovsalt01pq6hihc54ewpzrCH.Lvc3A.fUkemp5vtLEm2YBTf1c0";

/** The same hash as an unquoted hexadecimal literal (create-user.html: a hashed string can be a
 * string literal or a hexadecimal value, which must not be quoted). Run1 proved the hex literal
 * parses and reaches hash validation (its failure was ER_PASSWORD_FORMAT on the decoded content,
 * not a syntax error); run2 proved the valid-hash hexadecimal form accepted. */
const covHashHex =
  "0x24412430303524636f7673616c7473616c74636f7673616c7430317071366869686335346577707a7243482e4c766333412e66556b656d703576744c456d3259425466316330";

export const accountSections: Section[] = [
  {
    items: [
      item(
        "CREATE USER user [, user] ...",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost'",
          "CREATE USER cov_u@localhost",
          "CREATE USER cov_u",
          "CREATE USER 'cov_u'@'localhost', 'cov_v'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'", "'cov_u'@'%'", "'cov_v'@'localhost'"]),
          note: "The account name is 'user_name'@'host_name', quoted or unquoted, and the host defaults to '%' when omitted (create-user.html, Specifying Account Names), so the third probe creates 'cov_u'@'%'; cleanup drops every account a probe can create.",
        },
      ),
      item(
        "CREATE USER IF NOT EXISTS user [, user] ...",
        doc("create-user"),
        [
          "CREATE USER IF NOT EXISTS 'cov_u'@'localhost'",
          "CREATE USER IF NOT EXISTS 'cov_v'@'localhost'",
          "CREATE USER IF NOT EXISTS 'cov_u'@'localhost', 'cov_v'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'", "'cov_v'@'localhost'"]),
          note: "IF NOT EXISTS produces a warning for each account that already exists instead of an error, and keeps it (create-user.html); setup pre-creates 'cov_u'@'localhost'.",
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "CREATE USER user IDENTIFIED BY 'auth_string'",
        doc("create-user"),
        ["CREATE USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_pw'"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "The cleartext string is passed to the default plugin (caching_sha2_password) for hashing (create-user.html); run1 proved the probe accepted. Rejection probe: the synopsis allows one auth_option per account, so IDENTIFIED BY twice is refused — refused natively in run1.",
          rejects: ["CREATE USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_a' IDENTIFIED BY 'cov_b'"],
        },
      ),
      item(
        "CREATE USER user IDENTIFIED BY RANDOM PASSWORD",
        doc("create-user"),
        ["CREATE USER 'cov_u'@'localhost' IDENTIFIED BY RANDOM PASSWORD"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Returns the generated cleartext password as a result set (create-user.html); the engine accepts it, although the driver refuses the form in migrations because a migration would lose the result (ADR 0071 Decision 11.1).",
        },
      ),
      item(
        "CREATE USER user IDENTIFIED WITH auth_plugin",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password",
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH sha256_password",
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH 'caching_sha2_password'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "The plugin name can be a quoted string literal or an unquoted name, and the credentials are cleared to the empty string (create-user.html). caching_sha2_password is the default plugin and sha256_password is built into the server (sha256-pluggable-authentication.html); run1 proved all three probes accepted, so both plugins are ACTIVE on the pinned server.",
        },
      ),
      item(
        "CREATE USER user IDENTIFIED WITH auth_plugin BY 'auth_string'",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'cov_pw'",
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH sha256_password BY 'cov_pw'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Run1 proved both probes accepted, so sha256_password is ACTIVE on the pinned server.",
        },
      ),
      item(
        "CREATE USER user IDENTIFIED WITH auth_plugin BY RANDOM PASSWORD",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password BY RANDOM PASSWORD",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Returns the generated password as a result set (create-user.html).",
        },
      ),
      item(
        "CREATE USER user IDENTIFIED WITH auth_plugin AS 'auth_string'",
        doc("create-user"),
        [
          `CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password AS '${covHash}'`,
          `CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password AS ${covHashHex}`,
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "AS stores the string as is, and a hashed string can be a string literal or an unquoted hexadecimal value (create-user.html). Run1 proved the engine validates the hash format at creation (ER_PASSWORD_FORMAT on 'cov_hash' and on the hex of 'cov_hash'), so both probes now use covHash, a hash computed with the 8.4 source algorithm for the cleartext 'cov_pw' — see the covHash comment; run2 proved the string form and the hex form accepted.",
        },
      ),
      item(
        "CREATE USER user IDENTIFIED WITH mysql_native_password BY 'auth_string'",
        doc("create-user"),
        ["CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH mysql_native_password BY 'cov_pw'"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "The same auth_option grammar as the IDENTIFIED WITH items above, probed with the plugin the manual's examples use; plugin names are recorded as written and not checked (ADR 0071 Decision 4.2). The parent native experiment 2026-12-19 proved that a server started with --mysql-native-password=ON has the plugin ACTIVE and that the CREATE USER probe and the DROP USER cleanup both succeed; run6 confirmed both through the harness on the disposable server below with zero engine failures.",
          ownServer:
            "mysql_native_password is disabled by default in MySQL 8.4 (native-pluggable-authentication.html) and the pinned server starts with --no-defaults, so the main server refuses the probe with ERROR 1524 (plugin not loaded); every probe needs a disposable server started with --mysql-native-password=ON",
          ownServerArgs: ["--mysql-native-password=ON"],
        },
      ),
      item(
        "CREATE USER user IDENTIFIED WITH mysql_no_login",
        doc("create-user"),
        ["CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH mysql_no_login"],
        {
          cleanup: `${dropAll(["'cov_u'@'localhost'"])}\nUNINSTALL PLUGIN mysql_no_login;`,
          note: "mysql_no_login.so ships in the pinned archive's lib/plugin but is not loaded at startup, so setup installs it and cleanup uninstalls it to keep the mysql.plugin and INFORMATION_SCHEMA.PLUGINS sweep clean (no-login-pluggable-authentication.html). Run1 proved the whole path: INSTALL PLUGIN mysql_no_login SONAME 'mysql_no_login.so' succeeded, the account form was accepted, and cleanup dropped the account and uninstalled the plugin with no sweep difference.",
          setup: "INSTALL PLUGIN mysql_no_login SONAME 'mysql_no_login.so';",
        },
      ),
      item(
        "CREATE USER user auth_option AND 2fa_auth_option",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_pw' AND IDENTIFIED BY 'cov_pw2'",
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'cov_pw' AND IDENTIFIED WITH mysql_no_login AS 'cov_no_login'",
        ],
        {
          cleanup: mfaCleanup(["'cov_u'@'localhost'"]),
          note: "Two-factor forms of the create-user.html Synopsis. The shorthand probe names no plugin for factor 2, so it needs the policy fixture: under the default authentication_policy '*,,' a factor 2/3 clause naming no plugin errors with ERROR 1524 (pluggable.html, The Default Authentication Plugin), while the fixture policy '*,mysql_no_login,mysql_no_login' makes mysql_no_login the factor 2 default. The named probe uses mysql_no_login AS, the server-side plugin the pinned archive ships (lib/plugin/mysql_no_login.so); the parent native experiments 2026-12-19 proved both forms on pinned 8.4.13.1, and validate run7 passed both through the harness with the mfaSetup/mfaCleanup fixture.",
          setup: mfaPolicySetup,
        },
      ),
      item(
        "CREATE USER user auth_option AND 2fa_auth_option AND 3fa_auth_option",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'cov_pw' AND IDENTIFIED WITH mysql_no_login AS 'cov_no_login' AND IDENTIFIED WITH mysql_no_login",
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_pw' AND IDENTIFIED BY 'cov_pw2' AND IDENTIFIED BY 'cov_pw3'",
        ],
        {
          cleanup: mfaCleanup(["'cov_u'@'localhost'"]),
          note: "The three-factor form of the create-user.html Synopsis. The named probe mirrors the manual's 3FA example shape with mysql_no_login for factors 2 and 3 — named AS for factor 2, bare for factor 3, both proven by the parent native experiments 2026-12-19 on pinned 8.4.13.1 — and the shorthand probe names no plugin for factors 2 and 3, which the fixture policy makes default to mysql_no_login (pluggable.html, The Default Authentication Plugin; proven as shorthand 3FA). Validate run7 passed this configuration through the harness.",
          setup: mfaPolicySetup,
        },
      ),
      item(
        "CREATE USER user IDENTIFIED WITH auth_plugin INITIAL AUTHENTICATION IDENTIFIED BY {RANDOM PASSWORD | 'auth_string'}",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH authentication_webauthn INITIAL AUTHENTICATION IDENTIFIED BY RANDOM PASSWORD",
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED WITH authentication_webauthn INITIAL AUTHENTICATION IDENTIFIED BY 'cov_pw'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "INITIAL AUTHENTICATION configures FIDO/WebAuthn passwordless authentication (create-user.html); both probes use the manual's example plugin authentication_webauthn and cover the {RANDOM PASSWORD | 'auth_string'} alternatives. The previous second probe named authentication_fido, which appears only once in the manual (pluggable.html) and is not the plugin the initial_auth_option documentation names, so it was corrected to authentication_webauthn.",
          skipNative:
            "INITIAL AUTHENTICATION needs Enterprise server-side authentication_webauthn (multifactor-authentication.html), which the pinned community archive does not ship (lib/plugin holds only the client-side authentication_webauthn_client.so); passwordless accounts also require PASSWORDLESS_USER_ADMIN (alter-user.html). The parent native experiments 2026-12-19 did not cover this form",
        },
      ),
      item(
        "CREATE USER user DEFAULT ROLE role [, role] ...",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' DEFAULT ROLE 'cov_r'@'localhost'",
          "CREATE USER 'cov_u'@'localhost' DEFAULT ROLE 'cov_r'@'localhost', 'cov_s'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"], ["'cov_r'@'localhost'", "'cov_s'@'localhost'"]),
          note: "The named roles must exist when CREATE USER runs, otherwise the statement raises ER_USER_DOES_NOT_EXIST and no account is created (create-user.html); setup creates them. Unlike ALTER USER ... DEFAULT ROLE, the clause takes role names only, no NONE or ALL — the rejection probe names ALL, a reserved word, refused as a syntax error — refused natively in run1.",
          rejects: ["CREATE USER 'cov_u'@'localhost' DEFAULT ROLE ALL"],
          setup: createRoles("'cov_r'@'localhost'", "'cov_s'@'localhost'"),
        },
      ),
      item(
        "CREATE USER user REQUIRE {NONE | tls_option [[AND] tls_option] ...}",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' REQUIRE NONE",
          "CREATE USER 'cov_u'@'localhost' REQUIRE SSL",
          "CREATE USER 'cov_u'@'localhost' REQUIRE X509",
          "CREATE USER 'cov_u'@'localhost' REQUIRE CIPHER 'cov_cipher'",
          "CREATE USER 'cov_u'@'localhost' REQUIRE ISSUER 'cov_issuer'",
          "CREATE USER 'cov_u'@'localhost' REQUIRE SUBJECT 'cov_subject'",
          "CREATE USER 'cov_u'@'localhost' REQUIRE SUBJECT 'cov_subject' AND ISSUER 'cov_issuer' AND CIPHER 'cov_cipher'",
          "CREATE USER 'cov_u'@'localhost' REQUIRE SUBJECT 'cov_subject' ISSUER 'cov_issuer'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Order does not matter and no option can be given twice (create-user.html); ISSUER, SUBJECT and CIPHER are only checked when a client connects, so dummy values are accepted at creation. Engine/manual divergence, proven by the parent native experiment 2026-12-19 on the pinned server: the manual says AND is optional between tls_options, but SSL and X509 are each exclusive in the engine — REQUIRE SSL AND X509, X509 AND SSL, SSL X509, SSL AND CIPHER, SSL CIPHER, X509 AND SUBJECT and X509 SUBJECT all fail with errno 1064 ER_PARSE_ERROR, while the juxtaposed non-SSL REQUIRE SUBJECT 'cov_subject' ISSUER 'cov_issuer' and the AND form both succeed. The juxtaposed positive above keeps optional AND positively covered (experiment-proven); the SSL/X509 combinations are rejection probes (experiment-proven refusals, errno 1064), and runs 1-2 proved the single-option and AND-combined probes accepted.",
          rejects: [
            "CREATE USER 'cov_u'@'localhost' REQUIRE SSL X509",
            "CREATE USER 'cov_u'@'localhost' REQUIRE SSL AND X509",
          ],
        },
      ),
      item(
        "CREATE USER user WITH resource_option [resource_option] ...",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' WITH MAX_QUERIES_PER_HOUR 500",
          "CREATE USER 'cov_u'@'localhost' WITH MAX_UPDATES_PER_HOUR 100",
          "CREATE USER 'cov_u'@'localhost' WITH MAX_CONNECTIONS_PER_HOUR 60",
          "CREATE USER 'cov_u'@'localhost' WITH MAX_USER_CONNECTIONS 10",
          "CREATE USER 'cov_u'@'localhost' WITH MAX_QUERIES_PER_HOUR 500 MAX_UPDATES_PER_HOUR 100",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Order does not matter and the last instance of a repeated limit wins (create-user.html).",
        },
      ),
      item(
        "CREATE USER user PASSWORD EXPIRE [DEFAULT | NEVER | INTERVAL N DAY]",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' PASSWORD EXPIRE",
          "CREATE USER 'cov_u'@'localhost' PASSWORD EXPIRE DEFAULT",
          "CREATE USER 'cov_u'@'localhost' PASSWORD EXPIRE NEVER",
          "CREATE USER 'cov_u'@'localhost' PASSWORD EXPIRE INTERVAL 180 DAY",
        ],
        { cleanup: dropAll(["'cov_u'@'localhost'"]) },
      ),
      item(
        "CREATE USER user PASSWORD HISTORY {DEFAULT | N}",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' PASSWORD HISTORY DEFAULT",
          "CREATE USER 'cov_u'@'localhost' PASSWORD HISTORY 6",
        ],
        { cleanup: dropAll(["'cov_u'@'localhost'"]) },
      ),
      item(
        "CREATE USER user PASSWORD REUSE INTERVAL {DEFAULT | N DAY}",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' PASSWORD REUSE INTERVAL DEFAULT",
          "CREATE USER 'cov_u'@'localhost' PASSWORD REUSE INTERVAL 360 DAY",
        ],
        { cleanup: dropAll(["'cov_u'@'localhost'"]) },
      ),
      item(
        "CREATE USER user PASSWORD REQUIRE CURRENT [DEFAULT | OPTIONAL]",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' PASSWORD REQUIRE CURRENT",
          "CREATE USER 'cov_u'@'localhost' PASSWORD REQUIRE CURRENT DEFAULT",
          "CREATE USER 'cov_u'@'localhost' PASSWORD REQUIRE CURRENT OPTIONAL",
        ],
        { cleanup: dropAll(["'cov_u'@'localhost'"]) },
      ),
      item(
        "CREATE USER user FAILED_LOGIN_ATTEMPTS N | PASSWORD_LOCK_TIME {N | UNBOUNDED}",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' FAILED_LOGIN_ATTEMPTS 4",
          "CREATE USER 'cov_u'@'localhost' PASSWORD_LOCK_TIME 2",
          "CREATE USER 'cov_u'@'localhost' PASSWORD_LOCK_TIME UNBOUNDED",
          "CREATE USER 'cov_u'@'localhost' FAILED_LOGIN_ATTEMPTS 4 PASSWORD_LOCK_TIME 2",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Both must be nonzero for failed-login tracking and temporary locking to occur (create-user.html).",
        },
      ),
      item(
        "CREATE USER user ACCOUNT LOCK | ACCOUNT UNLOCK",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' ACCOUNT LOCK",
          "CREATE USER 'cov_u'@'localhost' ACCOUNT UNLOCK",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "If several locking options are given, the last one wins (create-user.html).",
        },
      ),
      item(
        "CREATE USER user COMMENT 'comment_string'",
        doc("create-user"),
        ["CREATE USER 'cov_u'@'localhost' COMMENT 'cov comment'"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "COMMENT is a shortcut for an ATTRIBUTE whose only key is comment (create-user.html). Rejection probe: COMMENT and ATTRIBUTE cannot be combined in one CREATE USER, which the manual calls a syntax error — refused natively in run1.",
          rejects: [
            "CREATE USER 'cov_u'@'localhost' COMMENT 'cov comment' ATTRIBUTE '{\"cov_key\": \"cov_value\"}'",
          ],
        },
      ),
      item(
        "CREATE USER user ATTRIBUTE 'json_object'",
        doc("create-user"),
        ["CREATE USER 'cov_u'@'localhost' ATTRIBUTE '{\"cov_key\": \"cov_value\"}'"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "The attribute must be a valid JSON object (create-user.html; ADR 0071 Decision 4.1). Rejection probe: a string that is not JSON — refused natively in run1.",
          rejects: ["CREATE USER 'cov_u'@'localhost' ATTRIBUTE 'cov_not_json'"],
        },
      ),
      item(
        "CREATE USER user [auth_option] [, user [auth_option]] ... with per-account and global options combined",
        doc("create-user"),
        [
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_pw1', 'cov_v'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'cov_pw2'",
          "CREATE USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_pw' REQUIRE SSL WITH MAX_QUERIES_PER_HOUR 60 PASSWORD HISTORY 5 ACCOUNT LOCK",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'", "'cov_v'@'localhost'"]),
          note: "Each auth_option applies only to the account named immediately before it, while REQUIRE, WITH, password-management and locking options are global to the statement and apply to all named accounts (create-user.html).",
        },
      ),
    ],
    title: "CREATE USER",
  },
  {
    items: [
      item(
        "ALTER USER [IF EXISTS] user IDENTIFIED BY 'auth_string'",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_pw'",
          "ALTER USER IF EXISTS 'cov_u'@'localhost' IDENTIFIED BY 'cov_pw'",
          "ALTER USER IF EXISTS 'cov_gone'@'localhost' IDENTIFIED BY 'cov_pw'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "IF EXISTS produces a warning for each account that does not exist instead of an error (alter-user.html), hence the third probe, which names no setup account; run1 proved all three probes accepted. Rejection probe: DROP 1 FACTOR belongs to the factor grammar (factor is {2 | 3} FACTOR, 1 is not permitted — alter-user.html) and is attached to this runnable item, whose setup creates the account so the engine reaches the rule; run2 proves the refusal.",
          rejects: ["ALTER USER 'cov_u'@'localhost' DROP 1 FACTOR"],
          setup: createUsers("'cov_u'@'localhost' IDENTIFIED BY 'cov_old'"),
        },
      ),
      item(
        "ALTER USER user IDENTIFIED BY RANDOM PASSWORD",
        doc("alter-user"),
        ["ALTER USER 'cov_u'@'localhost' IDENTIFIED BY RANDOM PASSWORD"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Returns the generated password as a result set (alter-user.html).",
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user IDENTIFIED WITH auth_plugin",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password",
          "ALTER USER 'cov_u'@'localhost' IDENTIFIED WITH sha256_password",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Clears the credentials to the empty string and marks the password expired (alter-user.html); run1 proved both probes accepted, so sha256_password is ACTIVE on the pinned server.",
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user IDENTIFIED WITH auth_plugin BY 'auth_string'",
        doc("alter-user"),
        ["ALTER USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'cov_pw'"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user IDENTIFIED WITH auth_plugin BY RANDOM PASSWORD",
        doc("alter-user"),
        ["ALTER USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password BY RANDOM PASSWORD"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Returns the generated password as a result set (alter-user.html).",
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user IDENTIFIED WITH auth_plugin AS 'auth_string'",
        doc("alter-user"),
        [`ALTER USER 'cov_u'@'localhost' IDENTIFIED WITH caching_sha2_password AS '${covHash}'`],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Run1 proved the engine validates the hash format at creation (ER_PASSWORD_FORMAT on 'cov_hash'), so the probe uses covHash, computed with the 8.4 source algorithm for the cleartext 'cov_pw' — see the covHash comment; accepted natively in run2.",
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user IDENTIFIED BY 'auth_string' RETAIN CURRENT PASSWORD",
        doc("alter-user"),
        ["ALTER USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_new' RETAIN CURRENT PASSWORD"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "RETAIN CURRENT PASSWORD keeps the current password as the secondary one (alter-user.html); root holds CREATE USER, which permits manipulating another account's secondary password, so the probe can target 'cov_u'@'localhost'.",
          setup: createUsers("'cov_u'@'localhost' IDENTIFIED BY 'cov_old'"),
        },
      ),
      item(
        "ALTER USER user DISCARD OLD PASSWORD",
        doc("alter-user"),
        ["ALTER USER 'cov_u'@'localhost' DISCARD OLD PASSWORD"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Discards the secondary password if one exists (alter-user.html).",
          setup: createUsers("'cov_u'@'localhost' IDENTIFIED BY 'cov_old'"),
        },
      ),
      item(
        "ALTER USER user IDENTIFIED BY 'auth_string' REPLACE 'current_auth_string'",
        doc("alter-user"),
        ["ALTER USER 'root'@'localhost' IDENTIFIED BY 'cov_new' REPLACE 'cov_old'"],
        {
          note: "REPLACE is permitted only when changing the current user's own password (alter-user.html), so the probe targets the current account literally: every probe session runs as 'root'@'localhost', and setup first sets that account's password to 'cov_old' on the disposable copy so REPLACE 'cov_old' verifies it. The probe leaves root's credential non-empty ('cov_new'), which the main server's sweep would detect as a password mutation and which no cleanup restores — hence ownServer. The post-probe reconnection uses the parent's ownReadiness fix (reusing the still-authenticated ownAdmin when a fresh root/empty-password connection is refused), and run6 proved the probe accepted on the disposable copy with zero engine failures.",
          ownServer: `REPLACE is permitted only when changing the current user's own password (alter-user.html), so the probe must target the current account literally; ${currentAccountPassword}; setup first sets that account's password to 'cov_old' so REPLACE 'cov_old' verifies it`,
          setup: "ALTER USER 'root'@'localhost' IDENTIFIED BY 'cov_old'",
        },
      ),
      item(
        "ALTER USER USER() user_func_auth_option",
        doc("alter-user"),
        ["ALTER USER USER() IDENTIFIED BY 'cov_pw'", "ALTER USER USER() DISCARD OLD PASSWORD"],
        {
          note: "USER() names the current account without naming it literally (alter-user.html); on the disposable copy the current account is 'root'@'localhost'. The IDENTIFIED BY probe leaves root's credential non-empty, so its post-probe reconnection uses the parent's ownReadiness fix (reusing the still-authenticated ownAdmin when a fresh root/empty-password connection is refused); DISCARD OLD PASSWORD changes no password and is a no-op when no secondary password exists — run1 and run2 proved that form accepted on 'cov_u'@'localhost' holding only a primary password. Run6 proved both probes accepted on the disposable copy with zero engine failures.",
          ownServer: `USER() names the current account without naming it literally (alter-user.html), so the probes mutate the current account; ${currentAccountPassword}`,
        },
      ),
      item(
        "ALTER USER user ADD factor factor_auth_option [ADD factor factor_auth_option ...]",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' ADD 2 FACTOR IDENTIFIED WITH mysql_no_login AS 'cov_no_login'",
          "ALTER USER 'cov_u'@'localhost' ADD 2 FACTOR IDENTIFIED BY 'cov_pw'",
          "ALTER USER 'cov_u'@'localhost' ADD 2 FACTOR IDENTIFIED WITH mysql_no_login AS 'cov_no_login' ADD 3 FACTOR IDENTIFIED WITH mysql_no_login AS 'cov_no_login3'",
        ],
        {
          cleanup: mfaCleanup(["'cov_u'@'localhost'"]),
          note: "factor is {2 | 3} FACTOR (alter-user.html), and setup starts at 1FA because ADD appends a factor. The shorthand probe names no plugin, so it needs the policy fixture (pluggable.html, The Default Authentication Plugin: a factor 2/3 clause naming no plugin errors with ERROR 1524 under the default policy '*,,'); the parent native experiments 2026-12-19 proved shorthand ALTER ADD under the fixture policy on pinned 8.4.13.1. The named probe and the repeated ADD 2 ... ADD 3 ... probe — the Synopsis repetition alternative, previously unprobed — use mysql_no_login AS; validate run7 passed the exact repeated syntax through the harness.",
          setup: mfaSetup(createUsers("'cov_u'@'localhost' IDENTIFIED BY 'cov_pw'")),
        },
      ),
      item(
        "ALTER USER user MODIFY factor factor_auth_option [MODIFY factor factor_auth_option ...]",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' MODIFY 2 FACTOR IDENTIFIED WITH mysql_no_login AS 'cov_no_login2'",
          "ALTER USER 'cov_u'@'localhost' MODIFY 2 FACTOR IDENTIFIED WITH mysql_no_login AS 'cov_no_login2' MODIFY 3 FACTOR IDENTIFIED WITH mysql_no_login AS 'cov_no_login3'",
        ],
        {
          cleanup: mfaCleanup(["'cov_u'@'localhost'"]),
          note: "MODIFY factor requires the factor to exist (alter-user.html), so setup creates the account with factors 2 and 3 already present, both mysql_no_login named AS (covThreeFactorAccount, proven by the parent native experiments 2026-12-19 on pinned 8.4.13.1). The repeated MODIFY 2 ... MODIFY 3 ... probe covers the Synopsis repetition alternative, previously unprobed; validate run7 passed this configuration through the harness.",
          setup: mfaSetup(createUsers(covThreeFactorAccount)),
        },
      ),
      item(
        "ALTER USER user DROP factor [DROP factor ...]",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' DROP 2 FACTOR",
          "ALTER USER 'cov_u'@'localhost' DROP 2 FACTOR DROP 3 FACTOR",
        ],
        {
          cleanup: mfaCleanup(["'cov_u'@'localhost'"]),
          note: "factor is {2 | 3} FACTOR (alter-user.html); setup creates factors 2 and 3 with mysql_no_login so both probes have their factors present, as alter-user.html's DROP example drops an added factor. The parent native experiments 2026-12-19 proved ALTER DROP 2 FACTOR and DROP 2 FACTOR DROP 3 FACTOR on pinned 8.4.13.1; validate run7 passed this configuration through the harness. The DROP 1 FACTOR rejection probe stays on the runnable ALTER USER ... IDENTIFIED BY item (run2-proven refusal).",
          setup: mfaSetup(createUsers(covThreeFactorAccount)),
        },
      ),
      item(
        "ALTER USER [IF EXISTS] user DEFAULT ROLE {NONE | ALL | role [, role] ...}",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' DEFAULT ROLE NONE",
          "ALTER USER 'cov_u'@'localhost' DEFAULT ROLE ALL",
          "ALTER USER 'cov_u'@'localhost' DEFAULT ROLE 'cov_r'@'localhost'",
          "ALTER USER CURRENT_USER() DEFAULT ROLE NONE",
        ],
        {
          cleanup: `SET DEFAULT ROLE NONE TO 'root'@'localhost';\n${dropAll(["'cov_u'@'localhost'"], ["'cov_r'@'localhost'"])}`,
          note: "The named roles must exist and be granted to the account (alter-user.html), which setup arranges. CURRENT_USER is allowed as the target here, unlike SET DEFAULT ROLE — the last probe touches 'root'@'localhost', so cleanup resets its default roles to NONE first; run1 proved all four probes accepted.",
          setup: `${createUsers("'cov_u'@'localhost'")}\n${createRoles("'cov_r'@'localhost'")}\nGRANT 'cov_r'@'localhost' TO 'cov_u'@'localhost';`,
        },
      ),
      item(
        "ALTER USER user REQUIRE {NONE | tls_option [[AND] tls_option] ...}",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' REQUIRE NONE",
          "ALTER USER 'cov_u'@'localhost' REQUIRE SSL",
          "ALTER USER 'cov_u'@'localhost' REQUIRE X509",
          "ALTER USER 'cov_u'@'localhost' REQUIRE SUBJECT 'cov_subject' AND ISSUER 'cov_issuer'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user WITH resource_option [resource_option] ...",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' WITH MAX_QUERIES_PER_HOUR 90",
          "ALTER USER 'cov_u'@'localhost' WITH MAX_CONNECTIONS_PER_HOUR 20 MAX_USER_CONNECTIONS 2",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user PASSWORD EXPIRE [DEFAULT | NEVER | INTERVAL N DAY]",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' PASSWORD EXPIRE",
          "ALTER USER 'cov_u'@'localhost' PASSWORD EXPIRE NEVER",
          "ALTER USER 'cov_u'@'localhost' PASSWORD EXPIRE INTERVAL 180 DAY",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user PASSWORD HISTORY {DEFAULT | N}",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' PASSWORD HISTORY DEFAULT",
          "ALTER USER 'cov_u'@'localhost' PASSWORD HISTORY 5",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user PASSWORD REUSE INTERVAL {DEFAULT | N DAY}",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' PASSWORD REUSE INTERVAL DEFAULT",
          "ALTER USER 'cov_u'@'localhost' PASSWORD REUSE INTERVAL 360 DAY",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user PASSWORD REQUIRE CURRENT [DEFAULT | OPTIONAL]",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' PASSWORD REQUIRE CURRENT",
          "ALTER USER 'cov_u'@'localhost' PASSWORD REQUIRE CURRENT OPTIONAL",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user FAILED_LOGIN_ATTEMPTS N | PASSWORD_LOCK_TIME {N | UNBOUNDED}",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' FAILED_LOGIN_ATTEMPTS 3 PASSWORD_LOCK_TIME 2",
          "ALTER USER 'cov_u'@'localhost' PASSWORD_LOCK_TIME UNBOUNDED",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user ACCOUNT LOCK | ACCOUNT UNLOCK",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' ACCOUNT LOCK",
          "ALTER USER 'cov_u'@'localhost' ACCOUNT UNLOCK",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user COMMENT 'comment_string' | ATTRIBUTE 'json_object'",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' COMMENT 'cov comment'",
          "ALTER USER 'cov_u'@'localhost' ATTRIBUTE '{\"cov_key\": \"cov_value\"}'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "ALTER USER user [auth_option] [, user [auth_option]] ... with per-account and global options combined",
        doc("alter-user"),
        [
          "ALTER USER 'cov_u'@'localhost' IDENTIFIED BY 'cov_pw1', 'cov_v'@'localhost' IDENTIFIED BY 'cov_pw2' REQUIRE SSL WITH MAX_USER_CONNECTIONS 2 PASSWORD HISTORY 5",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'", "'cov_v'@'localhost'"]),
          note: "Each auth_option applies only to the account named immediately before it; the remaining options are global to the statement (alter-user.html).",
          setup: createUsers("'cov_u'@'localhost'", "'cov_v'@'localhost'"),
        },
      ),
    ],
    title: "ALTER USER",
  },
  {
    items: [
      item(
        "DROP USER user [, user] ...",
        doc("drop-user"),
        [
          "DROP USER 'cov_u'@'localhost'",
          "DROP USER 'cov_u'@'localhost', 'cov_v'@'localhost'",
          "DROP USER cov_u@localhost",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'", "'cov_v'@'localhost'"]),
          note: "DROP USER removes the account's rows from all grant tables (drop-user.html), so privileges granted to a dropped cov_ account leave no residue; cleanup is idempotent because each probe re-runs setup.",
          setup: createUsers("'cov_u'@'localhost'", "'cov_v'@'localhost'"),
        },
      ),
      item(
        "DROP USER IF EXISTS user [, user] ...",
        doc("drop-user"),
        ["DROP USER IF EXISTS 'cov_u'@'localhost'", "DROP USER IF EXISTS 'cov_gone'@'localhost'"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "IF EXISTS produces a warning for each account that does not exist instead of an error (drop-user.html).",
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "RENAME USER old_user TO new_user [, old_user TO new_user] ...",
        doc("rename-user"),
        [
          "RENAME USER 'cov_u'@'localhost' TO 'cov_v'@'localhost'",
          "RENAME USER cov_u@localhost TO cov_v@localhost",
          "RENAME USER cov_u TO cov_v",
          "RENAME USER 'cov_u'@'localhost' TO 'cov_v'@'localhost', 'cov_w'@'localhost' TO 'cov_x'@'localhost'",
        ],
        {
          cleanup: dropAll([
            "'cov_u'@'localhost'",
            "'cov_u'@'%'",
            "'cov_v'@'localhost'",
            "'cov_v'@'%'",
            "'cov_w'@'localhost'",
            "'cov_x'@'localhost'",
          ]),
          note: "RENAME USER moves the account's privileges and role grants to the new name (rename-user.html); the host defaults to '%' on both sides when omitted, hence the third probe and the '%' entries in cleanup, which drops old and new names because each probe re-runs setup.",
          setup: `${createUsers("'cov_u'@'localhost'", "cov_u", "'cov_w'@'localhost'")}`,
        },
      ),
    ],
    title: "DROP USER and RENAME USER",
  },
  {
    items: [
      item(
        "CREATE ROLE role [, role] ...",
        doc("create-role"),
        [
          "CREATE ROLE 'cov_r'@'localhost'",
          "CREATE ROLE cov_r",
          "CREATE ROLE 'cov_r'@'localhost', 'cov_s'@'localhost'",
        ],
        {
          cleanup: dropAll([], ["'cov_r'@'localhost'", "'cov_r'@'%'", "'cov_s'@'localhost'"]),
          note: "A role is an account that is locked, has no password and uses the default authentication plugin, and the host defaults to '%' when omitted (create-role.html). Rejection probe: the CREATE ROLE synopsis takes no auth_option, so IDENTIFIED BY is refused — refused natively in run1.",
          rejects: ["CREATE ROLE 'cov_r'@'localhost' IDENTIFIED BY 'cov_pw'"],
        },
      ),
      item(
        "CREATE ROLE IF NOT EXISTS role [, role] ...",
        doc("create-role"),
        [
          "CREATE ROLE IF NOT EXISTS 'cov_r'@'localhost'",
          "CREATE ROLE IF NOT EXISTS 'cov_s'@'localhost'",
        ],
        {
          cleanup: dropAll([], ["'cov_r'@'localhost'", "'cov_s'@'localhost'"]),
          note: "IF NOT EXISTS produces a warning for each role that already exists (create-role.html); setup pre-creates 'cov_r'@'localhost'.",
          setup: createRoles("'cov_r'@'localhost'"),
        },
      ),
      item(
        "DROP ROLE role [, role] ...",
        doc("drop-role"),
        ["DROP ROLE 'cov_r'@'localhost'", "DROP ROLE 'cov_r'@'localhost', 'cov_s'@'localhost'"],
        {
          cleanup: dropAll([], ["'cov_r'@'localhost'", "'cov_s'@'localhost'"]),
          note: "A dropped role is automatically revoked from every account it was granted to (drop-role.html).",
          setup: createRoles("'cov_r'@'localhost'", "'cov_s'@'localhost'"),
        },
      ),
      item(
        "DROP ROLE IF EXISTS role [, role] ...",
        doc("drop-role"),
        ["DROP ROLE IF EXISTS 'cov_r'@'localhost'", "DROP ROLE IF EXISTS 'cov_gone'@'localhost'"],
        {
          cleanup: dropAll([], ["'cov_r'@'localhost'"]),
          note: "IF EXISTS produces a warning for each role that does not exist (drop-role.html).",
          setup: createRoles("'cov_r'@'localhost'"),
        },
      ),
      item(
        "SET DEFAULT ROLE {NONE | ALL | role [, role] ...} TO user [, user] ...",
        doc("set-default-role"),
        [
          "SET DEFAULT ROLE NONE TO 'cov_u'@'localhost'",
          "SET DEFAULT ROLE ALL TO 'cov_u'@'localhost'",
          "SET DEFAULT ROLE 'cov_r'@'localhost' TO 'cov_u'@'localhost'",
          "SET DEFAULT ROLE 'cov_r'@'localhost', 'cov_s'@'localhost' TO 'cov_u'@'localhost', 'cov_v'@'localhost'",
        ],
        {
          cleanup: dropAll(
            ["'cov_u'@'localhost'", "'cov_v'@'localhost'"],
            ["'cov_r'@'localhost'", "'cov_s'@'localhost'"],
          ),
          note: "The named roles must exist and be granted to each target account (set-default-role.html), which setup arranges; DROP USER removes the default_roles rows of the dropped account, and dropping users before roles keeps the sweep clean.",
          setup: `${createUsers("'cov_u'@'localhost'", "'cov_v'@'localhost'")}\n${createRoles("'cov_r'@'localhost'", "'cov_s'@'localhost'")}\nGRANT 'cov_r'@'localhost' TO 'cov_u'@'localhost';\nGRANT 'cov_r'@'localhost' TO 'cov_v'@'localhost';\nGRANT 'cov_s'@'localhost' TO 'cov_u'@'localhost';\nGRANT 'cov_s'@'localhost' TO 'cov_v'@'localhost';`,
        },
      ),
      item(
        "SET ROLE {DEFAULT | NONE | ALL}",
        doc("set-role"),
        ["SET ROLE DEFAULT", "SET ROLE NONE", "SET ROLE ALL"],
        {
          note: "With no roles granted to 'root'@'localhost' these activate nothing and need no setup; SET ROLE changes the active roles of the session only, never CURRENT_USER() (set-role.html; ADR 0071 Decision 8).",
        },
      ),
      item(
        "SET ROLE ALL EXCEPT role [, role] ...",
        doc("set-role"),
        [
          "SET ROLE ALL EXCEPT 'cov_r'@'localhost'",
          "SET ROLE ALL EXCEPT 'cov_r'@'localhost', 'cov_s'@'localhost'",
        ],
        {
          note: "The named roles need not exist or be granted to the account (set-role.html), so no setup is needed.",
        },
      ),
      item(
        "SET ROLE role [, role] ...",
        doc("set-role"),
        ["SET ROLE 'cov_r'@'localhost'", "SET ROLE 'cov_r'@'localhost', 'cov_s'@'localhost'"],
        {
          cleanup: `REVOKE 'cov_r'@'localhost' FROM 'root'@'localhost';\nREVOKE 'cov_s'@'localhost' FROM 'root'@'localhost';\n${dropAll([], ["'cov_r'@'localhost'", "'cov_s'@'localhost'"])}`,
          note: "The named roles must be granted to the session account, which is 'root'@'localhost' on every probe session — the only grant this module makes to root, revoked explicitly in cleanup so the role_edges sweep stays clean; root holds SUPER, which permits granting and revoking any role (grant.html). Run1 proved both probes accepted, so a role granted in setup is activatable by SET ROLE in the same session, and the cleanup revokes left no role_edges difference.",
          setup: `${createRoles("'cov_r'@'localhost'", "'cov_s'@'localhost'")}\nGRANT 'cov_r'@'localhost' TO 'root'@'localhost';\nGRANT 'cov_s'@'localhost' TO 'root'@'localhost';`,
        },
      ),
    ],
    title: "Roles",
  },
  {
    items: [
      item(
        "GRANT priv_type [, priv_type] ... ON *.* TO user_or_role [, user_or_role] ... [WITH GRANT OPTION] (global static privileges)",
        doc("grant"),
        [
          "GRANT SELECT, INSERT ON *.* TO 'cov_u'@'localhost'",
          "GRANT ALL ON *.* TO 'cov_u'@'localhost'",
          "GRANT ALL PRIVILEGES ON *.* TO 'cov_u'@'localhost'",
          "GRANT USAGE ON *.* TO 'cov_u'@'localhost' WITH GRANT OPTION",
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' WITH GRANT OPTION",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "ALL [PRIVILEGES] at the global level grants every static global privilege and every registered dynamic privilege except GRANT OPTION and PROXY (grant.html) — including SYSTEM_USER, which makes the account a system account; run1 proved all five probes accepted and cleanup dropped the system account with no sweep difference. USAGE means no privileges (grant.html).",
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "GRANT dynamic_privilege [, dynamic_privilege] ... ON *.* TO user_or_role [, user_or_role] ... [WITH GRANT OPTION] (global dynamic privileges)",
        doc("grant"),
        [
          "GRANT CONNECTION_ADMIN ON *.* TO 'cov_u'@'localhost'",
          "GRANT CONNECTION_ADMIN, BINLOG_ADMIN ON *.* TO 'cov_u'@'localhost'",
          "GRANT APPLICATION_PASSWORD_ADMIN ON *.* TO 'cov_u'@'localhost' WITH GRANT OPTION",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Dynamic privileges are global only (grant.html). The probes name privileges registered by the server core; privileges registered by plugins the pinned server does not load (AUDIT_*, FIREWALL_*, GROUP_REPLICATION_ADMIN, NDB_STORED_USER, TP_CONNECTION_ADMIN, VERSION_TOKEN_ADMIN, TELEMETRY_LOG_ADMIN) are not probed. Rejection probes: a dynamic privilege at the database level, alone and mixed with a static one — both refused natively in run1.",
          rejects: [
            "GRANT CONNECTION_ADMIN ON cov_db.* TO 'cov_u'@'localhost'",
            "GRANT SELECT, CONNECTION_ADMIN ON cov_db.* TO 'cov_u'@'localhost'",
          ],
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "GRANT priv_type [, priv_type] ... ON db_name.* | * TO user_or_role [, user_or_role] ... (database level)",
        doc("grant"),
        [
          "GRANT SELECT, INSERT ON cov_db.* TO 'cov_u'@'localhost'",
          "GRANT ALL ON cov_db.* TO 'cov_u'@'localhost'",
          "GRANT CREATE, DROP, EVENT, LOCK TABLES, REFERENCES ON cov_db.* TO 'cov_u'@'localhost'",
          "GRANT SELECT ON * TO 'cov_u'@'localhost'",
          "GRANT SELECT ON `cov\\_db`.* TO 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "ON * names the default database, cov_db on every probe session (grant.html). With partial_revokes off (the default), unescaped % and _ in a schema name are wildcards and \\_ and \\% read literally (partial-revokes.html); grant.html Object Quoting Guidelines documents the literal-underscore form as a quoted identifier, 'GRANT ... ON `foo\\_bar`.* TO ...', hence the backticked probe on cov_db, the database the harness creates before every probe — accepted natively in run2. Run1 proved the unquoted form 'GRANT SELECT ON cov\\_db.*' is a syntax error near '\\_db', so that form is the rejection probe below (run1-proven refusal); the unescaped wildcard pattern forms remain an ADR 0071 open question and are not probed. Rejection probe: FILE is global-only, so FILE ON db.* is refused — refused natively in run1.",
          rejects: [
            "GRANT FILE ON cov_db.* TO 'cov_u'@'localhost'",
            "GRANT SELECT ON cov\\_db.* TO 'cov_u'@'localhost'",
          ],
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "GRANT priv_type [, priv_type] ... ON [TABLE] db_name.tbl_name | tbl_name TO user_or_role [, user_or_role] ... (table level)",
        doc("grant"),
        [
          "GRANT SELECT, INSERT ON cov_db.cov_t TO 'cov_u'@'localhost'",
          "GRANT SELECT ON TABLE cov_db.cov_t TO 'cov_u'@'localhost'",
          "GRANT ALL ON cov_t TO 'cov_u'@'localhost'",
          "GRANT ALTER, CREATE, DELETE, DROP, INDEX, REFERENCES, SHOW VIEW, TRIGGER, UPDATE ON cov_db.cov_t TO 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "The table-level privileges are ALTER, CREATE, CREATE VIEW, DELETE, DROP, GRANT OPTION, INDEX, INSERT, REFERENCES, SELECT, SHOW VIEW, TRIGGER and UPDATE (grant.html); an unqualified table name resolves in the default database cov_db. Table privileges outlive DROP TABLE (grant.html), so cleanup drops the grantee account, which removes its tables_priv rows.",
          setup: `${createUsers("'cov_u'@'localhost'")}\nCREATE TABLE cov_t (a INT, b INT);`,
        },
      ),
      item(
        "GRANT priv_type (column_list) [, priv_type (column_list)] ... ON db_name.tbl_name TO user_or_role [, user_or_role] ... (column level)",
        doc("grant"),
        [
          "GRANT SELECT (a), INSERT (a, b) ON cov_db.cov_t TO 'cov_u'@'localhost'",
          "GRANT UPDATE (b) ON cov_t TO 'cov_u'@'localhost'",
          "GRANT REFERENCES (a) ON cov_db.cov_t TO 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Only INSERT, REFERENCES, SELECT and UPDATE take a column list (grant.html).",
          setup: `${createUsers("'cov_u'@'localhost'")}\nCREATE TABLE cov_t (a INT, b INT);`,
        },
      ),
      item(
        "GRANT priv_type [, priv_type] ... ON [FUNCTION | PROCEDURE] db_name.routine_name TO user_or_role [, user_or_role] ... (routine level)",
        doc("grant"),
        [
          "GRANT EXECUTE ON PROCEDURE cov_db.cov_p TO 'cov_u'@'localhost'",
          "GRANT EXECUTE ON FUNCTION cov_db.cov_f TO 'cov_u'@'localhost'",
          "GRANT EXECUTE, ALTER ROUTINE ON PROCEDURE cov_db.cov_p TO 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "The routine-level privileges are ALTER ROUTINE, EXECUTE and GRANT OPTION (grant.html). Engine/manual divergence, proven by the parent native experiment 2026-12-19 and run2: grant.html lists db_name.routine_name as a priv_level with an optional [object_type], but the engine requires the FUNCTION|PROCEDURE keyword for routine-level grants — the no-keyword GRANT EXECUTE, GRANT ALTER ROUTINE and GRANT EXECUTE, ALTER ROUTINE on cov_db.cov_p all fail with errno 1144 ER_ILLEGAL_GRANT_FOR_TABLE, while the PROCEDURE-keyword forms succeed. The third positive above uses the keyword (experiment-proven) and the no-keyword form is preserved as a rejection probe below. Run1 proved binary logging is enabled and that CREATE FUNCTION without DETERMINISTIC is refused at setup (error 1418), so the setup declares DETERMINISTIC (syntax objects.ts proves natively accepted); run2 proved that setup, both keyword positives and the column-list rejection — a column list on EXECUTE, which only INSERT, REFERENCES, SELECT and UPDATE take — refused. automatic_sp_privileges gives root EXECUTE and ALTER ROUTINE on the setup routines, and dropping cov_db after each probe drops the routines and their procs_priv rows (stored-routines-privileges.html).",
          rejects: [
            "GRANT EXECUTE (a) ON PROCEDURE cov_db.cov_p TO 'cov_u'@'localhost'",
            "GRANT EXECUTE, ALTER ROUTINE ON cov_db.cov_p TO 'cov_u'@'localhost'",
          ],
          setup: `${createUsers("'cov_u'@'localhost'")}\nCREATE PROCEDURE cov_p() SELECT 1;\nCREATE FUNCTION cov_f() RETURNS INT DETERMINISTIC RETURN 1;`,
        },
      ),
      item(
        "GRANT PROXY ON user_or_role TO user_or_role [, user_or_role] ... [WITH GRANT OPTION]",
        doc("grant"),
        [
          "GRANT PROXY ON 'cov_p'@'localhost' TO 'cov_u'@'localhost'",
          "GRANT PROXY ON 'cov_p'@'localhost' TO 'cov_u'@'localhost' WITH GRANT OPTION",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'", "'cov_p'@'localhost'"]),
          note: "PROXY must be the only privilege named and WITH GRANT OPTION the only WITH option (grant.html) — hence the rejection probe, refused natively in run1; run1 proved both positive probes accepted, and dropping either account removes its proxies_priv rows.",
          rejects: ["GRANT PROXY, SELECT ON 'cov_p'@'localhost' TO 'cov_u'@'localhost'"],
          setup: createUsers("'cov_u'@'localhost'", "'cov_p'@'localhost'"),
        },
      ),
      item(
        "GRANT role [, role] ... TO user_or_role [, user_or_role] ... [WITH ADMIN OPTION]",
        doc("grant"),
        [
          "GRANT 'cov_r'@'localhost' TO 'cov_u'@'localhost'",
          "GRANT 'cov_r'@'localhost', 'cov_s'@'localhost' TO 'cov_u'@'localhost' WITH ADMIN OPTION",
          "GRANT 'cov_r'@'localhost' TO 'cov_u'@'localhost', 'cov_v'@'localhost'",
          "GRANT 'cov_r'@'localhost' TO 'cov_s'@'localhost'",
          "GRANT 'cov_u'@'localhost' TO 'cov_v'@'localhost'",
        ],
        {
          cleanup: dropAll(
            ["'cov_u'@'localhost'", "'cov_v'@'localhost'"],
            ["'cov_r'@'localhost'", "'cov_s'@'localhost'"],
          ),
          note: "GRANT without ON grants roles and cannot mix privileges and roles in one statement (grant.html) — hence the first rejection probe; role grants take WITH ADMIN OPTION, not WITH GRANT OPTION — hence the second; run1 proved all five positive probes accepted and both rejections refused. Any account can be granted as a role (ADR 0071 Context fact 1), hence the last probe. Circular grants are documented as permitted (grant.html) although ADR 0071 Decision 4.4 expects a refusal — left unprobed either way; see the task report.",
          rejects: [
            "GRANT SELECT, 'cov_r'@'localhost' TO 'cov_u'@'localhost'",
            "GRANT 'cov_r'@'localhost' TO 'cov_u'@'localhost' WITH GRANT OPTION",
          ],
          setup: `${createUsers("'cov_u'@'localhost'", "'cov_v'@'localhost'")}\n${createRoles("'cov_r'@'localhost'", "'cov_s'@'localhost'")}`,
        },
      ),
      item(
        "GRANT priv_type [, priv_type] ... ON *.* TO user_or_role [, user_or_role] ... AS user [WITH ROLE {DEFAULT | NONE | ALL | ALL EXCEPT role [, role] ... | role [, role] ...}]",
        doc("grant"),
        [
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' AS 'cov_as'@'localhost'",
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' AS CURRENT_USER",
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' AS CURRENT_USER()",
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' AS 'cov_as'@'localhost' WITH ROLE DEFAULT",
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' AS 'cov_as'@'localhost' WITH ROLE NONE",
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' AS 'cov_as'@'localhost' WITH ROLE ALL",
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' AS 'cov_as'@'localhost' WITH ROLE ALL EXCEPT 'cov_r'@'localhost'",
          "GRANT SELECT ON *.* TO 'cov_u'@'localhost' AS 'cov_as'@'localhost' WITH ROLE 'cov_r'@'localhost'",
        ],
        {
          cleanup: dropAll(
            ["'cov_u'@'localhost'", "'cov_as'@'localhost'"],
            ["'cov_r'@'localhost'"],
          ),
          note: "AS is supported only for global privileges (ON *.*) and only restricts what is granted when the named user has partial-revoke restrictions, which needs partial_revokes on — off on the pinned server, so the probes exercise the grammar as no-ops (grant.html); the roles named by WITH ROLE must be granted to the named user, which setup arranges. Rejection probe: AS at the database level — refused natively in run1; run1 proved all eight positive probes accepted.",
          rejects: ["GRANT SELECT ON cov_db.* TO 'cov_u'@'localhost' AS 'cov_as'@'localhost'"],
          setup: `${createUsers("'cov_u'@'localhost'", "'cov_as'@'localhost'")}\n${createRoles("'cov_r'@'localhost'")}\nGRANT 'cov_r'@'localhost' TO 'cov_as'@'localhost';`,
        },
      ),
      item(
        "GRANT priv_type [, priv_type] ... ON db_name.* TO user_or_role [, user_or_role] ... (grantee forms)",
        doc("grant"),
        [
          "GRANT SELECT ON cov_db.* TO 'cov_u'@'localhost', 'cov_v'@'localhost'",
          "GRANT SELECT ON cov_db.* TO cov_u@localhost",
          "GRANT SELECT ON cov_db.* TO 'cov_r'@'localhost'",
          "GRANT SELECT ON cov_db.* TO cov_w",
        ],
        {
          cleanup: dropAll(
            ["'cov_u'@'localhost'", "'cov_v'@'localhost'", "'cov_w'@'%'"],
            ["'cov_r'@'localhost'"],
          ),
          note: "Grantees can be listed, unquoted, roles, or named without a host, which defaults to '%' — so the last probe targets 'cov_w'@'%', created in setup (grant.html, Specifying Account Names).",
          setup: `${createUsers("'cov_u'@'localhost'", "'cov_v'@'localhost'", "cov_w")}\n${createRoles("'cov_r'@'localhost'")}`,
        },
      ),
    ],
    title: "GRANT",
  },
  {
    items: [
      item(
        "REVOKE priv_type [, priv_type] ... ON *.* FROM user_or_role [, user_or_role] ... (global level)",
        doc("revoke"),
        [
          "REVOKE SELECT ON *.* FROM 'cov_u'@'localhost'",
          "REVOKE INSERT, SELECT ON *.* FROM 'cov_u'@'localhost'",
          "REVOKE CONNECTION_ADMIN ON *.* FROM 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "The last probe revokes a dynamic privilege, granted in a separate setup statement because static and dynamic privileges are not mixed in one GRANT here; REVOKE never cascades (ADR 0071 Context fact 6), and setup re-grants before every probe.",
          setup: `${createUsers("'cov_u'@'localhost'")}\nGRANT SELECT, INSERT ON *.* TO 'cov_u'@'localhost';\nGRANT CONNECTION_ADMIN ON *.* TO 'cov_u'@'localhost';`,
        },
      ),
      item(
        "REVOKE priv_type [, priv_type] ... ON db_name.* FROM user_or_role [, user_or_role] ... (database level)",
        doc("revoke"),
        [
          "REVOKE SELECT ON cov_db.* FROM 'cov_u'@'localhost'",
          "REVOKE INSERT, SELECT ON cov_db.* FROM 'cov_u'@'localhost'",
          "REVOKE ALTER ROUTINE ON cov_db.* FROM 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Run1 proved the first two probes accepted. The ALTER ROUTINE probe moved here from the routine-level item: run1 proved the engine refuses REVOKE ALTER ROUTINE at the routine level (errno 1144, ER_ILLEGAL_GRANT_FOR_TABLE) while grant.html lists database among ALTER ROUTINE's levels, so the positive revoke lives at the database level, granted in setup — accepted natively in run2.",
          setup: `${createUsers("'cov_u'@'localhost'")}\nGRANT SELECT, INSERT ON cov_db.* TO 'cov_u'@'localhost';\nGRANT ALTER ROUTINE ON cov_db.* TO 'cov_u'@'localhost';`,
        },
      ),
      item(
        "REVOKE priv_type [(column_list)] [, priv_type [(column_list)]] ... ON [TABLE] db_name.tbl_name | tbl_name FROM user_or_role [, user_or_role] ... (table and column level)",
        doc("revoke"),
        [
          "REVOKE SELECT ON cov_db.cov_t FROM 'cov_u'@'localhost'",
          "REVOKE SELECT ON TABLE cov_db.cov_t FROM 'cov_u'@'localhost'",
          "REVOKE UPDATE (a) ON cov_db.cov_t FROM 'cov_u'@'localhost'",
          "REVOKE INSERT ON cov_t FROM 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Table and column privileges outlive DROP TABLE (grant.html), so cleanup drops the grantee account, which removes its tables_priv and columns_priv rows.",
          setup: `${createUsers("'cov_u'@'localhost'")}\nCREATE TABLE cov_t (a INT, b INT);\nGRANT SELECT, INSERT ON cov_db.cov_t TO 'cov_u'@'localhost';\nGRANT UPDATE (a) ON cov_db.cov_t TO 'cov_u'@'localhost';`,
        },
      ),
      item(
        "REVOKE priv_type [, priv_type] ... ON [FUNCTION | PROCEDURE] db_name.routine_name FROM user_or_role [, user_or_role] ... (routine level)",
        doc("revoke"),
        ["REVOKE EXECUTE ON PROCEDURE cov_db.cov_p FROM 'cov_u'@'localhost'"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "Run1 proved the EXECUTE probe accepted and the setup's GRANT EXECUTE, ALTER ROUTINE ON PROCEDURE accepted. Run1 also proved the engine refuses REVOKE ALTER ROUTINE ON cov_db.cov_p (no PROCEDURE keyword) with errno 1144 ER_ILLEGAL_GRANT_FOR_TABLE 'Illegal GRANT/REVOKE command; please consult the manual to see which privileges can be used' (the only 8.4 error carrying that message, share/messages_to_clients.txt), even though the setup granted ALTER ROUTINE at that level — so that statement is the rejection probe below (run1-proven refusal), not a positive. The parent native experiment 2026-12-19 shows the same errno 1144 for no-keyword routine GRANTs while PROCEDURE-keyword forms succeed, which supports the omitted-keyword reading over a routine-level rule for ALTER ROUTINE; the with-keyword REVOKE variant remains unprobed and the ALTER ROUTINE positive lives in the database-level item. Dropping a routine drops its routine-level privileges (grant.html), and cleanup drops the account anyway.",
          rejects: ["REVOKE ALTER ROUTINE ON cov_db.cov_p FROM 'cov_u'@'localhost'"],
          setup: `${createUsers("'cov_u'@'localhost'")}\nCREATE PROCEDURE cov_p() SELECT 1;\nGRANT EXECUTE, ALTER ROUTINE ON PROCEDURE cov_db.cov_p TO 'cov_u'@'localhost';`,
        },
      ),
      item(
        "REVOKE ALL [PRIVILEGES], GRANT OPTION FROM user_or_role [, user_or_role] ... | REVOKE ALL ON *.* FROM user_or_role [, user_or_role] ...",
        doc("revoke"),
        [
          "REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'cov_u'@'localhost'",
          "REVOKE ALL, GRANT OPTION FROM 'cov_u'@'localhost', 'cov_v'@'localhost'",
          "REVOKE ALL ON *.* FROM 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'", "'cov_v'@'localhost'"]),
          note: "Both all-forms drop every global, database, table, column and routine privilege of the named accounts but no roles (revoke.html); run1 proved all three probes accepted. Rejection probe: the ALL, GRANT OPTION form takes no ON clause — refused natively in run1.",
          rejects: ["REVOKE ALL PRIVILEGES, GRANT OPTION ON *.* FROM 'cov_u'@'localhost'"],
          setup: `${createUsers("'cov_u'@'localhost'", "'cov_v'@'localhost'")}\nGRANT SELECT ON *.* TO 'cov_u'@'localhost';\nGRANT SELECT ON cov_db.* TO 'cov_v'@'localhost';`,
        },
      ),
      item(
        "REVOKE PROXY ON user_or_role FROM user_or_role [, user_or_role] ...",
        doc("revoke"),
        ["REVOKE PROXY ON 'cov_p'@'localhost' FROM 'cov_u'@'localhost'"],
        {
          cleanup: dropAll(["'cov_u'@'localhost'", "'cov_p'@'localhost'"]),
          setup: `${createUsers("'cov_u'@'localhost'", "'cov_p'@'localhost'")}\nGRANT PROXY ON 'cov_p'@'localhost' TO 'cov_u'@'localhost';`,
        },
      ),
      item(
        "REVOKE role [, role] ... FROM user_or_role [, user_or_role] ...",
        doc("revoke"),
        [
          "REVOKE 'cov_r'@'localhost' FROM 'cov_u'@'localhost'",
          "REVOKE 'cov_r'@'localhost', 'cov_s'@'localhost' FROM 'cov_u'@'localhost'",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"], ["'cov_r'@'localhost'", "'cov_s'@'localhost'"]),
          note: "Revoking a role revokes the role itself, not the privileges it represents (revoke.html); run1 proved both probes accepted. Rejection probe: a role name in the privilege list of an ON form, which the grammar refuses — refused natively in run1.",
          rejects: ["REVOKE 'cov_r'@'localhost' ON *.* FROM 'cov_u'@'localhost'"],
          setup: `${createUsers("'cov_u'@'localhost'")}\n${createRoles("'cov_r'@'localhost'", "'cov_s'@'localhost'")}\nGRANT 'cov_r'@'localhost' TO 'cov_u'@'localhost';\nGRANT 'cov_s'@'localhost' TO 'cov_u'@'localhost';`,
        },
      ),
      item(
        "REVOKE [IF EXISTS] priv_type [, priv_type] ... ON db_name.* FROM user_or_role [, user_or_role] ... [IGNORE UNKNOWN USER]",
        doc("revoke"),
        [
          "REVOKE IF EXISTS SELECT ON cov_db.* FROM 'cov_u'@'localhost'",
          "REVOKE SELECT ON cov_db.* FROM 'cov_gone'@'localhost' IGNORE UNKNOWN USER",
          "REVOKE IF EXISTS SELECT ON cov_db.* FROM 'cov_gone'@'localhost' IGNORE UNKNOWN USER",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "IF EXISTS demotes the no-such-grant error to a warning only when the target exists (setup creates 'cov_u'@'localhost' with no grant); IGNORE UNKNOWN USER warns for a missing target; together REVOKE never raises for these cases (revoke.html).",
          setup: createUsers("'cov_u'@'localhost'"),
        },
      ),
      item(
        "REVOKE [IF EXISTS] role [, role] ... FROM user_or_role [, user_or_role] ... [IGNORE UNKNOWN USER]",
        doc("revoke"),
        [
          "REVOKE IF EXISTS 'cov_r'@'localhost' FROM 'cov_u'@'localhost'",
          "REVOKE 'cov_r'@'localhost' FROM 'cov_gone'@'localhost' IGNORE UNKNOWN USER",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"], ["'cov_r'@'localhost'"]),
          note: "The same IF EXISTS and IGNORE UNKNOWN USER semantics apply to role revokes (revoke.html); setup creates the role and the account but grants nothing.",
          setup: `${createUsers("'cov_u'@'localhost'")}\n${createRoles("'cov_r'@'localhost'")}`,
        },
      ),
    ],
    title: "REVOKE",
  },
  {
    items: [
      item(
        "SET PASSWORD FOR user = 'auth_string' [RETAIN CURRENT PASSWORD]",
        doc("set-password"),
        [
          "SET PASSWORD FOR 'cov_u'@'localhost' = 'cov_pw'",
          "SET PASSWORD FOR 'cov_u'@'localhost' = 'cov_pw' RETAIN CURRENT PASSWORD",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "RETAIN CURRENT PASSWORD keeps the current password as the secondary one (set-password.html); root holds CREATE USER, which permits manipulating another account's secondary password.",
          setup: createUsers("'cov_u'@'localhost' IDENTIFIED BY 'cov_old'"),
        },
      ),
      item(
        "SET PASSWORD FOR user TO RANDOM [RETAIN CURRENT PASSWORD]",
        doc("set-password"),
        [
          "SET PASSWORD FOR 'cov_u'@'localhost' TO RANDOM",
          "SET PASSWORD FOR 'cov_u'@'localhost' TO RANDOM RETAIN CURRENT PASSWORD",
        ],
        {
          cleanup: dropAll(["'cov_u'@'localhost'"]),
          note: "TO RANDOM returns the generated cleartext password as a result set (set-password.html).",
          setup: createUsers("'cov_u'@'localhost' IDENTIFIED BY 'cov_old'"),
        },
      ),
      item(
        "SET PASSWORD = 'auth_string' | TO RANDOM (no FOR: the current account)",
        doc("set-password"),
        ["SET PASSWORD = 'cov_pw'", "SET PASSWORD TO RANDOM"],
        {
          note: "With no FOR clause the statement sets the password of the current account (set-password.html) — any client connected with a nonanonymous account can change its own password — so on the disposable copy both probes mutate 'root'@'localhost'; the FOR items above cover the same auth_option grammar on a disposable account. TO RANDOM returns the generated cleartext password as a result set (set-password.html). Both probes leave root's credential non-empty ('cov_pw', then a random value), so their post-probe reconnections use the parent's ownReadiness fix (reusing the still-authenticated ownAdmin when a fresh root/empty-password connection is refused); run6 proved both accepted with zero engine failures.",
          ownServer: `with no FOR clause the statement sets the current account's password (set-password.html), so the probes mutate the current account; ${currentAccountPassword}`,
        },
      ),
      item(
        "SET PASSWORD [FOR user] {= 'auth_string' | TO RANDOM} REPLACE 'current_auth_string'",
        doc("set-password"),
        [
          "SET PASSWORD FOR 'root'@'localhost' = 'cov_pw' REPLACE 'cov_old'",
          "SET PASSWORD FOR 'root'@'localhost' TO RANDOM REPLACE 'cov_old'",
        ],
        {
          note: "REPLACE is permitted only when changing the current user's own password (set-password.html), so the probes target the current account literally: every probe session runs as 'root'@'localhost', and setup first sets that account's password to 'cov_old' on the disposable copy so REPLACE 'cov_old' verifies it. TO RANDOM returns the generated cleartext password as a result set (set-password.html). Both probes leave root's credential non-empty, so their post-probe reconnections use the parent's ownReadiness fix (reusing the still-authenticated ownAdmin when a fresh root/empty-password connection is refused); run6 proved both accepted with zero engine failures.",
          ownServer: `REPLACE is permitted only when changing the current user's own password (set-password.html), so the probes must target the current account literally; ${currentAccountPassword}; setup first sets that account's password to 'cov_old' so REPLACE 'cov_old' verifies it`,
          setup: "SET PASSWORD FOR 'root'@'localhost' = 'cov_old'",
        },
      ),
    ],
    title: "SET PASSWORD",
  },
];
