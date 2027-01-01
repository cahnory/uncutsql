const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const vscode = require("vscode");

// Polls of 50 ms before a check fails. VS Code can report file system changes more than a minute
// late; a check that holds returns at once.
const ATTEMPTS = 2400;

const folder = (name) => {
  const found = vscode.workspace.workspaceFolders.find((folder) => folder.name === name);
  assert.ok(found, `Missing workspace folder ${name}`);
  return found.uri;
};

async function waitFor(read, expected, message) {
  for (let i = 0; i < ATTEMPTS; i++) {
    const value = await read();
    if (expected(value)) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
}

const uncutDiagnostics = (uri) =>
  vscode.languages.getDiagnostics(uri).filter((d) => d.source === "UncutSQL");

async function symbols(uri) {
  await vscode.workspace.openTextDocument(uri);
  return vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", uri);
}

const hoverAt = (doc, offset) =>
  vscode.commands.executeCommand("vscode.executeHoverProvider", doc.uri, doc.positionAt(offset));

/** `path:line:character` of a location, with the path relative to its workspace folder. */
const spotOf = (location) =>
  `${vscode.workspace.asRelativePath(location.uri, false)}:${location.range.start.line}:${location.range.start.character}`;

/** `path:line:character` of `offset` in `text`, the contents of the file at `path`. */
function spot(path, text, offset) {
  const before = text.slice(0, offset).split("\n");
  return `${path}:${before.length - 1}:${before.at(-1).length}`;
}

/** Shift+F12 at `offset` lists exactly the `expected` spots, each once, as the index settles. */
async function expectReferences(doc, offset, expected) {
  const sorted = [...expected].sort();
  let found = [];
  // The index may lag a file system change by a moment: poll, then compare the last result.
  for (let i = 0; i < ATTEMPTS; i++) {
    found = (
      await vscode.commands.executeCommand(
        "vscode.executeReferenceProvider",
        doc.uri,
        doc.positionAt(offset),
      )
    )
      .map(spotOf)
      .sort();
    if (JSON.stringify(found) === JSON.stringify(sorted)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(found, sorted, `references at ${offset} in ${doc.uri.fsPath}`);
}

/** Markdown escapes are removed, so assertions compare the text the user reads. */
const hoverText = (hover) =>
  hover.contents
    .map((item) => (typeof item === "string" ? item : item.value))
    .join("\n")
    .replace(/\\(.)/g, "$1");

/** One hover at `offset` whose range is `[start, end)` and whose text contains each expected part. */
async function expectHover(doc, offset, [start, end], expected) {
  const hovers = await waitFor(
    () => hoverAt(doc, offset),
    (result) => result.length > 0,
    `Timed out waiting for a hover at ${offset} in ${doc.uri.fsPath}`,
  );
  assert.equal(hovers.length, 1, `one hover at ${offset} in ${doc.uri.fsPath}`);
  assert.ok(
    hovers[0].range.isEqual(new vscode.Range(doc.positionAt(start), doc.positionAt(end))),
    `hover range at ${offset} in ${doc.uri.fsPath}`,
  );
  const text = hoverText(hovers[0]);
  for (const part of expected) {
    assert.ok(text.includes(part), `hover at ${offset} shows ${part}; got ${text}`);
  }
  return text;
}

async function sqliteHovers(root, posts) {
  const users = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/users.uncut.sql"),
  );
  const tags = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/blog/tags.uncut.sql"),
  );
  // Cross-file: the table, then its column. The decoy outside the schema is no target.
  const fk = posts.getText().indexOf("REFERENCES users(id)") + "REFERENCES ".length;
  const table = await expectHover(
    posts,
    fk,
    [fk, fk + 5],
    ["schema/users.uncut.sql:1", "create table users ("],
  );
  assert.ok(!table.includes("decoy"), "the decoy outside the schema is not a target");
  await expectHover(
    posts,
    fk + 6,
    [fk + 6, fk + 8],
    ["schema/users.uncut.sql:2", "id INTEGER PRIMARY KEY"],
  );
  // Same file.
  const self = tags.getText().indexOf("REFERENCES tags(id)") + "REFERENCES ".length;
  await expectHover(
    tags,
    self,
    [self, self + 4],
    ["schema/blog/tags.uncut.sql:1", "CREATE TABLE tags ("],
  );
  await expectHover(
    tags,
    self + 5,
    [self + 5, self + 7],
    ["schema/blog/tags.uncut.sql:2", "id INTEGER PRIMARY KEY"],
  );
  // Declarations count the references that point to them.
  const usersName = users.getText().indexOf("users");
  await expectHover(users, usersName, [usersName, usersName + 5], ["1 foreign key reference"]);
  const tagsName = tags.getText().indexOf("tags");
  await expectHover(tags, tagsName, [tagsName, tagsName + 4], ["1 foreign key reference"]);
  const postsName = posts.getText().indexOf("posts");
  await expectHover(posts, postsName, [postsName, postsName + 5], ["0 foreign key references"]);
  // Unresolved: no hover. Checked last, after the provider is known to be active.
  const nowhere = tags.getText().indexOf("nowhere");
  assert.deepEqual(await hoverAt(tags, nowhere), []);
}

/** Mapper sections on the PostgreSQL fixture, in the non-default schema `app`. */
async function postgresqlMapperHovers(root, app) {
  // The fixture's unresolved reference makes the schema unmappable: resolve it in the buffer meanwhile.
  const tags = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/tags.uncut.sql"),
  );
  const unresolved = tags.getText().indexOf("nowhere");
  await replaceText(tags, unresolved, unresolved + "nowhere".length, "tags");
  try {
    await postgresqlMapperSections(app);
    await postgresqlMapperProblems(root, app);
  } finally {
    await replaceText(tags, unresolved, unresolved + "tags".length, "nowhere");
  }
}

/** Mapper diagnostics of the `strict` profile become problems, prefixed with the profile name. */
async function postgresqlMapperProblems(root, app) {
  const mapperProblems = (uri) =>
    vscode.languages
      .getDiagnostics(uri)
      .filter((d) => d.source === "UncutSQL" && d.message.startsWith("[strict] "));
  const configUri = vscode.Uri.joinPath(root, "uncutsql.config.json");
  // The fixture's view is unsupported by the mapper: a subject-less problem on the configuration.
  const unsupported = (d) => d.message.includes("is unsupported");
  await waitFor(
    () => mapperProblems(configUri).filter(unsupported).length,
    (count) => count === 1,
    "Timed out waiting for the unsupported view problem on the configuration file",
  );
  const own = (uri) => mapperProblems(uri).filter((d) => !unsupported(d));
  // Nothing is wrong yet: the override targets an ordinary column.
  assert.deepEqual(own(app.uri), []);
  assert.deepEqual(own(configUri), []);

  // A generated column prohibits inserts: the override on it is a problem on its declaration.
  const users = app.getText().indexOf("app.users (");
  const type = app.getText().indexOf("integer", users);
  const generated = " GENERATED ALWAYS AS (1) STORED";
  await replaceText(app, type + "integer".length, type + "integer".length, generated);
  const found = await waitFor(
    () => own(app.uri),
    (list) => list.length > 0,
    "Timed out waiting for the override problem",
  );
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, vscode.DiagnosticSeverity.Error);
  assert.ok(found[0].message.includes("prohibited write"), found[0].message);
  const id = app.getText().indexOf("id", users + "app.users (".length);
  assert.ok(found[0].range.contains(app.positionAt(id)), "on the column's declaration");
  assert.deepEqual(own(configUri), []);

  // Without its table the selector matches nothing: the problem has no declaration and lands
  // at the start of the configuration file.
  const table = app.getText().indexOf("users", users - 1);
  await replaceText(app, table, table + "users".length, "members");
  const onConfig = await waitFor(
    () => own(configUri),
    (list) => list.length > 0,
    "Timed out waiting for the problem on the configuration file",
  );
  assert.ok(onConfig[0].message.includes("matches no resolved column"), onConfig[0].message);
  assert.ok(onConfig[0].range.start.isEqual(new vscode.Position(0, 0)));
  assert.deepEqual(own(app.uri), []);

  // Parser and project diagnostics are untouched by the mapper collection.
  assert.deepEqual(
    vscode.languages
      .getDiagnostics(app.uri)
      .filter((d) => d.source === "UncutSQL" && !d.message.startsWith("[")),
    [],
  );
  await replaceText(app, table, table + "members".length, "users");
  await replaceText(app, type + "integer".length, type + "integer".length + generated.length, "");
  await waitFor(
    () => own(configUri).length + own(app.uri).length,
    (count) => count === 0,
    "Timed out waiting for the mapper problems to clear",
  );
}

async function postgresqlMapperSections(app) {
  const text = app.getText();
  const column = text.indexOf("ID integer");
  const columnText = await hoverShowing(app, column, [
    "foreign key reference",
    "application, strict (typescript)",
    "select:",
  ]);
  assert.ok(columnText.includes("insert:") && columnText.includes("update:"), columnText);
  const table = text.indexOf("app.Accounts") + "app.".length;
  await hoverShowing(app, table, ["application, strict (typescript)", "row:"]);
}

async function postgresqlHovers(root, app, pub) {
  const tags = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/tags.uncut.sql"),
  );
  // Cross-file: `public.users` skips app.users, so only the public table is a target.
  const qualified = app.getText().indexOf("public.users (id)");
  const table = qualified + "public.".length;
  const text = await expectHover(
    app,
    table,
    [qualified, qualified + "public.users".length],
    ["schema/public.uncut.sql:1", "CREATE TABLE Users ("],
  );
  assert.ok(!text.includes("app.uncut.sql"), "app.users is not a target of public.users");
  const column = app.getText().indexOf("public.users (id)") + "public.users (".length;
  await expectHover(
    app,
    column,
    [column, column + 2],
    ["schema/public.uncut.sql:2", "ID integer PRIMARY KEY"],
  );
  // Same file.
  const self = tags.getText().indexOf("REFERENCES tags (id)") + "REFERENCES ".length;
  await expectHover(
    tags,
    self,
    [self, self + 4],
    ["schema/tags.uncut.sql:1", "CREATE TABLE tags ("],
  );
  // Declarations count the references that point to them.
  const usersName = pub.getText().indexOf("Users");
  await expectHover(pub, usersName, [usersName, usersName + 5], ["1 foreign key reference"]);
  // Unresolved: no hover.
  const nowhere = tags.getText().indexOf("nowhere");
  assert.deepEqual(await hoverAt(tags, nowhere), []);
}

/**
 * Shift+F12 on a table and a column, from a reference and from the declaration.
 * A second referencing file is created for the check and removed after it.
 * The request includes the declaration, so each declaration must appear once.
 */
async function sqliteReferences(root) {
  const posts = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/blog/posts.uncut.sql"),
  );
  const users = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/users.uncut.sql"),
  );
  const comments = vscode.Uri.joinPath(root, "schema/blog/comments.uncut.sql");
  const commentsText =
    "CREATE TABLE comments (\n  id INTEGER PRIMARY KEY,\n  user_id INTEGER REFERENCES users(id)\n);\n";
  const postsPath = "schema/blog/posts.uncut.sql";
  const commentsPath = "schema/blog/comments.uncut.sql";
  const usersPath = "schema/users.uncut.sql";
  const postsText = posts.getText();
  const usersText = users.getText();
  const fk = postsText.indexOf("REFERENCES users(id)") + "REFERENCES ".length;
  const cut = commentsText.indexOf("users(id)");
  const table = usersText.indexOf("users");
  const column = usersText.indexOf("\n  id") + 3;
  const tableSpots = [
    spot(postsPath, postsText, fk),
    spot(commentsPath, commentsText, cut),
    spot(usersPath, usersText, table),
  ];
  const columnSpots = [
    spot(postsPath, postsText, fk + 6),
    spot(commentsPath, commentsText, cut + 6),
    spot(usersPath, usersText, column),
  ];
  await vscode.workspace.fs.writeFile(comments, new TextEncoder().encode(commentsText));
  try {
    await expectReferences(posts, fk, tableSpots);
    await expectReferences(users, table, tableSpots);
    await expectReferences(posts, fk + 6, columnSpots);
    await expectReferences(users, column, columnSpots);
  } finally {
    await vscode.workspace.fs.delete(comments).then(undefined, () => undefined);
  }
  // Once the file is gone, its references leave the list.
  await expectReferences(posts, fk, [tableSpots[0], tableSpots[2]]);
}

/** The PostgreSQL fixture: a table and a column referenced from app and from a second file. */
async function postgresqlReferences(root) {
  const app = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/app.uncut.sql"),
  );
  const pub = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/public.uncut.sql"),
  );
  const reports = vscode.Uri.joinPath(root, "schema/reports.uncut.sql");
  const reportsText =
    "CREATE TABLE reports (\n  user_id integer REFERENCES public.users (id)\n);\n";
  const appPath = "schema/app.uncut.sql";
  const pubPath = "schema/public.uncut.sql";
  const reportsPath = "schema/reports.uncut.sql";
  const appText = app.getText();
  const pubText = pub.getText();
  const fk = appText.indexOf("public.users (id)");
  const cut = reportsText.indexOf("public.users (id)");
  const tableSpots = [
    // A qualified reference spans `public.users`, so its span starts at `public`.
    spot(appPath, appText, fk),
    spot(reportsPath, reportsText, cut),
    spot(pubPath, pubText, pubText.indexOf("Users")),
  ];
  const columnSpots = [
    spot(appPath, appText, fk + "public.users (".length),
    spot(reportsPath, reportsText, cut + "public.users (".length),
    spot(pubPath, pubText, pubText.indexOf("ID integer")),
  ];
  await vscode.workspace.fs.writeFile(reports, new TextEncoder().encode(reportsText));
  try {
    await expectReferences(app, fk + "public.".length, tableSpots);
    await expectReferences(pub, pubText.indexOf("Users"), tableSpots);
    await expectReferences(app, fk + "public.users (".length, columnSpots);
    await expectReferences(pub, pubText.indexOf("ID integer"), columnSpots);
  } finally {
    await vscode.workspace.fs.delete(reports).then(undefined, () => undefined);
  }
  await expectReferences(app, fk + "public.".length, [tableSpots[0], tableSpots[2]]);
}

async function hasOutline(name) {
  const outline = await waitFor(
    () => symbols(vscode.Uri.joinPath(folder(name), "users.uncut.sql")),
    (outline) => outline?.length > 0,
    `Timed out waiting for the Outline in ${name}`,
  );
  assert.equal(outline[0].name, "users");
  assert.deepEqual(
    outline[0].children.map((column) => column.name),
    ["id", "name"],
  );
}

async function inactive() {
  const users = vscode.Uri.joinPath(folder("no-service"), "users.uncut.sql");
  const doc = await vscode.workspace.openTextDocument(users);
  const outline = await symbols(users);
  assert.ok(!outline || outline.length === 0, "no-service must have no Outline");
  const broken = new vscode.WorkspaceEdit();
  broken.insert(users, doc.positionAt(doc.getText().length), "CREATE TABLE");
  assert.ok(await vscode.workspace.applyEdit(broken));
  // Give the refresh time to run; it must never fall back to SQLite.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual(uncutDiagnostics(users), []);
  assert.ok(!(await symbols(users))?.length, "no-service must have no Outline");
}

async function standaloneDown() {
  const uri = vscode.Uri.joinPath(folder("standalone-down"), "undo.down.sql");
  const doc = await vscode.workspace.openTextDocument(uri);
  assert.ok(!(await symbols(uri))?.length, "a configured down file must have no Outline");
  const edit = new vscode.WorkspaceEdit();
  const offset = doc.getText().length;
  const incomplete = "ALTER TABLE ";
  edit.insert(uri, doc.positionAt(offset), incomplete);
  assert.ok(await vscode.workspace.applyEdit(edit));
  assert.deepEqual(await completionsAt(doc, offset + incomplete.length), []);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual(uncutDiagnostics(uri), []);
}

/**
 * A migration down is checked and completed against the schema after its up; one whose up is
 * missing is skipped, and the Project item says why.
 */
async function downAnalysis() {
  const root = folder("down-analysis");
  const uri = vscode.Uri.joinPath(root, "draft.down.sql");
  const doc = await vscode.workspace.openTextDocument(uri);
  const original = doc.getText();
  const { Error: Err } = vscode.DiagnosticSeverity;
  const undeclared = "UPDATE users SET nickname = NULL;\n";
  await replaceText(doc, original.length, original.length, undeclared);
  const [error] = await waitForMessages(uri, Err, "nickname", 1);
  assert.equal(error.range.start.line, 1, "only the undeclared column is reported");
  assert.equal(uncutDiagnostics(uri).length, 1, "the column added by the up has no diagnostic");
  await replaceText(doc, original.length, doc.getText().length, "");
  await waitForMessages(uri, Err, "", 0);
  await expectCompletion(doc, "CREATE INDEX i ON users (▮", "Field", [
    ["email", "draft.up.sql"],
    ["id", "draft.up.sql"],
  ]);

  const orphan = vscode.Uri.joinPath(root, "orphan/000001.down.sql");
  await vscode.workspace.fs.writeFile(orphan, encode("DROP TABLE users;\n"));
  try {
    await statusOf(
      orphan,
      (found) =>
        found.project.detail?.startsWith("Skipped standalone down SQL.") &&
        found.project.detail.includes("Reason: "),
      "Timed out waiting for the skip reason of a down without its up",
    );
    assert.deepEqual(uncutDiagnostics(orphan), []);
  } finally {
    await vscode.workspace.fs.delete(vscode.Uri.joinPath(root, "orphan"), { recursive: true });
  }
}

exports.run = async () => {
  const workspaceRoot = vscode.Uri.joinPath(vscode.workspace.workspaceFile, "..");
  try {
    await checks(workspaceRoot);
  } catch (error) {
    // The CLI may exit 0 on failure, so run.ts prints this record.
    await vscode.workspace.fs.writeFile(
      vscode.Uri.joinPath(workspaceRoot, "host-tests-failed"),
      new TextEncoder().encode(String(error?.stack ?? error)),
    );
    throw error;
  }
};

async function checks(workspaceRoot) {
  // Measured before any SQL document activates the extension, so this is the
  // cold one-time cost the extension pays when it loads the configured module.
  const standIn = vscode.Uri.joinPath(workspaceRoot, "node_modules/@uncutsql/sqlite/index.js");
  const started = performance.now();
  const loaded = await import(pathToFileURL(standIn.fsPath).href);
  const loadMs = performance.now() - started;
  assert.equal(typeof loaded.languageService.analyze, "function");
  // host.cjs shares the extension's API object, so this records the warnings it shows.
  const warnings = [];
  const { showWarningMessage } = vscode.window;
  vscode.window.showWarningMessage = (message, ...rest) => {
    warnings.push(message);
    return showWarningMessage(message, ...rest);
  };
  await sqliteFolder();
  await postgresqlFolder();
  await mysqlFolder(workspaceRoot);
  await scriptFolder("sqlite-script", {
    columns: { clients: ["id", "email"], drafts: ["body"] },
    tables: ["clients", "drafts", "logins", "sessions"],
  });
  await scriptFolder("postgresql-script", {
    columns: { clients: ["id", "email"] },
    tables: ["clients", "logins", "sessions"],
  });
  await mappingFolder();
  await loadOrderFolder();
  await brokenMapperFolder();
  await statusItems(workspaceRoot);
  await mappersItem(workspaceRoot);
  await versionItem(workspaceRoot);
  await hasOutline("loose");
  await hasOutline("relative");
  await inactive();
  await standaloneDown();
  await downAnalysis();
  // The no-service warning proves the recording works; the MySQL dialect raises none.
  assert.ok(
    warnings.includes("./dialect.mjs provides no UncutSQL language service"),
    `${warnings}`,
  );
  assert.deepEqual(
    warnings.filter((message) => message.includes("@uncutsql/mysql")),
    [],
  );
  await vscode.workspace.fs.writeFile(
    vscode.Uri.joinPath(workspaceRoot, "host-tests-passed"),
    new TextEncoder().encode(JSON.stringify({ loadMs })),
  );
}

// The extension's test hook; it waits for pending debounces.
async function mappingOf(uri) {
  const extension = vscode.extensions.getExtension("uncutsql.uncutsql-vscode");
  const api = await extension.activate();
  return api.mapping(uri);
}

/** The hover text at `offset` once it contains every part; fails with the last text otherwise. */
async function hoverShowing(doc, offset, parts) {
  let text = "";
  try {
    await waitFor(
      async () => {
        const hovers = await hoverAt(doc, offset);
        text = hovers.map(hoverText).join("\n");
        return parts.every((part) => text.includes(part));
      },
      Boolean,
      `Timed out waiting for hover at ${offset} in ${doc.uri.fsPath} to show ${parts.join(" | ")}`,
    );
  } catch (error) {
    error.message += `; last hover: ${JSON.stringify(text)}`;
    throw error;
  }
  return text;
}

/** Mapper sections of hovers on the SQLite codegen demo (profiles `application` and `plain`). */
async function mapperHovers() {
  const accounts = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(folder("codegen"), "schema/accounts.uncut.sql"),
  );
  const orders = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(folder("codegen"), "schema/orders.uncut.sql"),
  );
  const section = (text, header) => {
    const start = text.indexOf(header);
    assert.ok(start >= 0, `missing section ${header} in ${text}`);
    const end = text.indexOf("---", start);
    return text.slice(start, end < 0 ? undefined : end);
  };
  // Both profiles describe the key, differently (a brand against a plain number).
  const id = accounts.getText().indexOf("id INTEGER");
  const idText = await hoverShowing(accounts, id, [
    "foreign key reference",
    "application (typescript)",
    "plain (typescript)",
  ]);
  assert.ok(
    idText.indexOf("foreign key reference") < idText.indexOf("application (typescript)"),
    "the current content comes first",
  );
  assert.ok(
    idText.indexOf("application (typescript)") < idText.indexOf("plain (typescript)"),
    "configuration order",
  );
  assert.ok(section(idText, "plain (typescript)").includes("select: number"), idText);
  assert.ok(!section(idText, "application (typescript)").includes("select: number"), idText);
  // The brand reads as the column it names, after a blank line, with no import or export.
  const application = section(idText, "application (typescript)");
  assert.match(
    application,
    /update: [^\n]*\n\ntype \w+ = Brand<number, "main\.accounts\.id">;/,
    idText,
  );
  assert.ok(!/\b(import|export)\b/.test(application), idText);
  // The same description for both profiles is one section.
  const email = accounts.getText().indexOf("email TEXT");
  const emailText = await hoverShowing(accounts, email, ["application, plain (typescript)"]);
  assert.ok(emailText.includes("select: string"), emailText);
  assert.equal(emailText.split("(typescript)").length - 1, 1, emailText);
  // A table shows each profile's row type.
  const table = accounts.getText().indexOf("accounts");
  const tableText = await hoverShowing(accounts, table, [
    "application (typescript)",
    "plain (typescript)",
    "row:",
  ]);
  assert.ok(!tableText.includes("application, plain"), tableText);
  // A column in a REFERENCES clause shows the referenced column's types.
  const reference = orders.getText().indexOf("accounts(id)") + "accounts(".length;
  const referenceText = await hoverShowing(orders, reference, [
    "application (typescript)",
    "plain (typescript)",
  ]);
  assert.ok(section(referenceText, "plain (typescript)").includes("select: number"), referenceText);
  // A table in a REFERENCES clause shows the referenced table's row types.
  const referenced = orders.getText().indexOf("accounts(id)");
  await hoverShowing(orders, referenced, ["application (typescript)", "row:"]);

  // `uncutsql.hover.mappers` filters and orders the profiles, and is read at hover time.
  const setting = vscode.workspace.getConfiguration("uncutsql");
  try {
    await setting.update("hover.mappers", ["plain"], vscode.ConfigurationTarget.Workspace);
    const only = await hoverShowing(accounts, id, ["plain (typescript)"]);
    assert.ok(!only.includes("application"), only);
    await setting.update(
      "hover.mappers",
      ["plain", "application"],
      vscode.ConfigurationTarget.Workspace,
    );
    const reordered = await hoverShowing(accounts, id, [
      "plain (typescript)",
      "application (typescript)",
    ]);
    assert.ok(
      reordered.indexOf("plain (typescript)") < reordered.indexOf("application (typescript)"),
      reordered,
    );
  } finally {
    await setting.update("hover.mappers", undefined, vscode.ConfigurationTarget.Workspace);
  }
  await hoverShowing(accounts, id, ["application (typescript)", "plain (typescript)"]);
}

/** Editing an unsaved buffer remaps; an error keeps the previous mapping, stale; fixing clears it. */
async function mappingFolder() {
  const uri = vscode.Uri.joinPath(folder("codegen"), "schema/accounts.uncut.sql");
  const doc = await vscode.workspace.openTextDocument(uri);
  const names = (found) => found.profiles.map((profile) => profile.name);
  const first = await waitFor(
    () => mappingOf(uri),
    (found) => found !== undefined,
    "Timed out waiting for the first mapping of codegen",
  );
  assert.deepEqual(names(first), ["application", "plain"]);
  assert.ok(first.profiles.every((profile) => profile.ok));
  assert.equal(first.stale, false);
  await mapperHovers();

  const original = doc.getText();
  const column = "  note TEXT,\n";
  await replaceText(doc, original.indexOf("  email"), original.indexOf("  email"), column);
  assert.ok(doc.isDirty);
  const edited = await waitFor(
    () => mappingOf(uri),
    (found) => found?.version > first.version,
    "Timed out waiting for the mapping to follow an unsaved edit",
  );
  assert.equal(edited.stale, false);

  // A syntax error keeps the previous mapping, marked stale.
  const at = doc.getText().indexOf("note TEXT");
  await replaceText(doc, at, at + "note TEXT".length, "note (");
  const stale = await waitFor(
    () => mappingOf(uri),
    (found) => found?.stale === true,
    "Timed out waiting for a stale mapping",
  );
  assert.equal(stale.version, edited.version);
  assert.deepEqual(names(stale), ["application", "plain"]);
  const orders = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(folder("codegen"), "schema/orders.uncut.sql"),
  );
  const staleText = await hoverShowing(orders, orders.getText().indexOf("id INTEGER"), [
    "application (typescript) (stale)",
  ]);
  assert.ok(staleText.includes("plain (typescript) (stale)"), staleText);

  await replaceText(doc, at, at + "note (".length, "note TEXT");
  const fixed = await waitFor(
    () => mappingOf(uri),
    (found) => found?.stale === false,
    "Timed out waiting for the mapping to recover",
  );
  assert.ok(fixed.version > edited.version);
  await replaceText(
    doc,
    original.indexOf("  email"),
    original.indexOf("  email") + column.length,
    "",
  );
  assert.equal(doc.getText(), original);
}

/** A child that sorts before its parent maps in load order; a cycle keeps the last mapping, stale. */
async function loadOrderFolder() {
  const child = vscode.Uri.joinPath(folder("postgresql-order"), "schema/a_child.uncut.sql");
  const parent = vscode.Uri.joinPath(folder("postgresql-order"), "schema/z_parent.uncut.sql");
  const first = await waitFor(
    () => mappingOf(child),
    (found) => found !== undefined,
    "Timed out waiting for the mapping of postgresql-order",
  );
  assert.equal(first.stale, false);
  assert.ok(first.profiles.every((profile) => profile.ok));

  // The parent now inherits from the child: a cycle, refused; the last mapping is kept.
  const doc = await vscode.workspace.openTextDocument(parent);
  const original = doc.getText();
  await replaceText(doc, original.indexOf(";"), original.indexOf(";"), " INHERITS (a_child)");
  const stale = await waitFor(
    () => mappingOf(child),
    (found) => found?.stale === true,
    "Timed out waiting for the cycle to keep a stale mapping",
  );
  assert.equal(stale.version, first.version);

  await replaceText(doc, 0, doc.getText().length, original);
  const fixed = await waitFor(
    () => mappingOf(child),
    (found) => found?.stale === false,
    "Timed out waiting for the mapping to recover from the cycle",
  );
  assert.ok(fixed.version > first.version);
  assert.equal(doc.getText(), original);
}

/** A mapper that cannot load disables mapping only: navigation and completion keep working. */
async function brokenMapperFolder() {
  const uri = vscode.Uri.joinPath(folder("broken-mapper"), "users.uncut.sql");
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.extensions.getExtension("uncutsql.uncutsql-vscode").activate();
  assert.equal(await mappingOf(uri), undefined);
  const text = doc.getText();
  const fk = text.indexOf("REFERENCES users(id)") + "REFERENCES ".length;
  const result = await waitFor(
    () =>
      vscode.commands.executeCommand("vscode.executeDefinitionProvider", uri, doc.positionAt(fk)),
    (found) => found?.length === 1,
    "Timed out waiting for navigation in broken-mapper",
  );
  assert.equal(result[0].uri.fsPath, uri.fsPath);
  assert.equal(result[0].range.start.line, 0);
  const typed = "CREATE INDEX i ON ";
  const end = doc.getText().length;
  await replaceText(doc, end, end, typed);
  const items = await waitFor(
    () => completionsAt(doc, end + typed.length),
    (found) => found.length > 0,
    "Timed out waiting for completion in broken-mapper",
  );
  assert.ok(items.some((item) => (item.label.label ?? item.label) === "users"));
  await replaceText(doc, end, end + typed.length, "");
  assert.equal(await mappingOf(uri), undefined);
}

async function sqliteFolder() {
  const root = folder("sqlite");
  const file = (path) => vscode.Uri.joinPath(root, path);
  const users = file("schema/users.uncut.sql");
  const posts = await vscode.workspace.openTextDocument(file("schema/blog/posts.uncut.sql"));
  await vscode.extensions.getExtension("uncutsql.uncutsql-vscode").activate();
  const fk = posts.getText().indexOf("REFERENCES users(id)") + "REFERENCES ".length;
  async function navigate(displacement) {
    for (const [offset, line, start, end] of [
      [fk, 0, 13, 18],
      [fk + 6, 1, 2, 4],
    ]) {
      const result = await vscode.commands.executeCommand(
        "vscode.executeDefinitionProvider",
        posts.uri,
        posts.positionAt(offset),
      );
      assert.equal(result.length, 1);
      assert.equal(result[0].uri.fsPath, users.fsPath);
      assert.ok(
        result[0].range.isEqual(
          new vscode.Range(line + displacement, start, line + displacement, end),
        ),
      );
    }
  }
  await navigate(0);
  assert.ok(!vscode.workspace.textDocuments.some((doc) => doc.uri.fsPath === users.fsPath));
  await sqliteHovers(root, posts);
  await sqliteReferences(root);
  const tags = await vscode.workspace.openTextDocument(file("schema/blog/tags.uncut.sql"));
  const usersDoc = await vscode.workspace.openTextDocument(users);
  await projectChecks({
    broken: posts,
    column: {
      doc: posts,
      from: "REFERENCES users(id)",
      name: "missing",
      to: "REFERENCES users(missing)",
    },
    duplicate: {
      doc: usersDoc,
      name: "users",
      text: "CREATE TABLE users (id INTEGER);\n",
      uri: file("schema/dup.uncut.sql"),
    },
    unresolved: { doc: tags, name: "nowhere" },
  });
  const target = await vscode.workspace.openTextDocument(users);
  const insert = new vscode.WorkspaceEdit();
  insert.insert(users, new vscode.Position(0, 0), "-- unsaved\n\n");
  assert.ok(await vscode.workspace.applyEdit(insert));
  assert.ok(target.isDirty);
  await navigate(2);
  const outline = await vscode.commands.executeCommand(
    "vscode.executeDocumentSymbolProvider",
    users,
  );
  assert.equal(outline[0].name, "users");
  assert.deepEqual(
    outline[0].children.map((column) => column.name),
    ["id", "name", "status"],
  );
  await diagnosticClears(target);
  await closedFileLifecycle(root);
  await sqliteRename(root);
  await sqliteCompletion(root);
}

/** This extension's completion items at `offset`; word and snippet suggestions are other kinds. */
async function completionsAt(doc, offset) {
  const list = await vscode.commands.executeCommand(
    "vscode.executeCompletionItemProvider",
    doc.uri,
    doc.positionAt(offset),
  );
  const { Field, Struct } = vscode.CompletionItemKind;
  return (list?.items ?? []).filter((item) => item.kind === Struct || item.kind === Field);
}

/**
 * Appends `statement` (with the cursor at `▮`) to `doc`, polls until completion offers exactly
 * `expected` (`[inserted text, declaring file]`) with the `kind`, then restores the document.
 * `typed` is the prefix before the cursor that every item must replace.
 */
async function expectCompletion(doc, statement, kind, expected, typed = "") {
  const original = doc.getText();
  const [before, after] = statement.split("▮");
  await replaceText(doc, original.length, original.length, "\n" + before + after);
  const offset = original.length + 1 + before.length;
  const sorted = expected.map((entry) => entry.join(" @ ")).sort();
  try {
    let items = [];
    let found = [];
    for (let i = 0; i < ATTEMPTS; i++) {
      items = await completionsAt(doc, offset);
      found = items.map((item) => `${item.label.label} @ ${item.label.description}`).sort();
      if (JSON.stringify(found) === JSON.stringify(sorted)) {
        break;
      }
      await sleep(50);
    }
    assert.deepEqual(found, sorted, `completion of ${statement}`);
    const span = new vscode.Range(doc.positionAt(offset - typed.length), doc.positionAt(offset));
    for (const item of items) {
      assert.equal(item.kind, vscode.CompletionItemKind[kind], `kind of ${item.label.label}`);
      assert.equal(item.insertText, item.label.label);
      assert.equal(item.filterText, item.label.label);
      const replaced = item.range.replacing ?? item.range;
      assert.ok(replaced.isEqual(span), `range of ${item.label.label} in ${statement}`);
    }
  } finally {
    await replaceText(doc, original.length, doc.getText().length, "");
  }
}

/**
 * A file that does not parse while typing still offers the other files and its own last good
 * analysis, an open broken file keeps contributing, and a closed broken file contributes nothing.
 */
async function staleCompletion({ closed, doc, other, probe, tables }) {
  const eof = other.getText().length;
  const extra = [...tables, ["extra", relativePath(closed)]];
  await vscode.workspace.fs.writeFile(closed, encode("CREATE TABLE extra (id integer);\n"));
  try {
    const length = doc.getText().length;
    await replaceText(doc, length, length, "\nCREATE TABLE");
    await replaceText(other, eof, eof, "\nCREATE TABLE");
    await waitForMessages(doc.uri, vscode.DiagnosticSeverity.Error, "", 1);
    await waitForMessages(other.uri, vscode.DiagnosticSeverity.Error, "", 1);
    // The broken statement is closed off, so the probe starts after it.
    await expectCompletion(doc, `;\n${probe}`, "Struct", extra);
    await vscode.workspace.fs.writeFile(
      closed,
      encode("CREATE TABLE extra (id integer);\nCREATE TABLE"),
    );
    await expectCompletion(doc, `;\n${probe}`, "Struct", tables);
    await replaceText(doc, length, doc.getText().length, "");
  } finally {
    await replaceText(other, eof, other.getText().length, "");
    await vscode.workspace.fs.delete(closed).then(undefined, () => undefined);
  }
}

async function sqliteCompletion(root) {
  const open = (path) => vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, path));
  const posts = await open("schema/blog/posts.uncut.sql");
  const tags = await open("schema/blog/tags.uncut.sql");
  const postsPath = "schema/blog/posts.uncut.sql";
  const tagsPath = "schema/blog/tags.uncut.sql";
  const usersPath = "schema/users.uncut.sql";
  const tables = [
    ["posts", postsPath],
    ["tags", tagsPath],
    ["users", usersPath],
  ];
  const userColumns = ["id", "name", "status"].map((name) => [name, usersPath]);
  // The statement being typed declares `c`, which its own REFERENCES can name.
  await expectCompletion(posts, "CREATE TABLE c (\n  u INTEGER REFERENCES ▮", "Struct", [
    ...tables,
    ["c", postsPath],
  ]);
  await expectCompletion(
    posts,
    "CREATE TABLE c (\n  u INTEGER REFERENCES us▮",
    "Struct",
    [...tables, ["c", postsPath]],
    "us",
  );
  await expectCompletion(posts, "CREATE TABLE c (\n  u INTEGER REFERENCES users(▮", "Field", [
    ...userColumns,
  ]);
  await expectCompletion(
    posts,
    "CREATE TABLE c (\n  a INTEGER,\n  b INTEGER,\n  UNIQUE (▮",
    "Field",
    [
      ["a", postsPath],
      ["b", postsPath],
    ],
  );
  await expectCompletion(posts, "CREATE INDEX i ON ▮", "Struct", tables);
  await expectCompletion(posts, "CREATE INDEX i ON users (▮", "Field", userColumns);
  await expectCompletion(posts, "CREATE TABLE c (\n  a ▮", "Field", []);
  await staleCompletion({
    closed: vscode.Uri.joinPath(root, "schema/closed.uncut.sql"),
    doc: posts,
    other: tags,
    probe: "CREATE INDEX i ON ▮",
    tables,
  });
}

async function postgresqlCompletion(root) {
  const open = (path) => vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, path));
  const app = await open("schema/app.uncut.sql");
  const pub = await open("schema/public.uncut.sql");
  const appPath = "schema/app.uncut.sql";
  const authPath = "schema/auth.uncut.sql";
  const pubPath = "schema/public.uncut.sql";
  const tagsPath = "schema/tags.uncut.sql";
  const appTables = ["accounts", "posts", "users"];
  // Unqualified sites resolve in public: other schemas insert qualified text.
  const tables = [
    ...appTables.map((name) => [`app.${name}`, appPath]),
    ["auth.identities", authPath],
    ["tags", tagsPath],
    ["users", pubPath],
  ];
  const identityColumns = [
    ["email", authPath],
    ["id", authPath],
  ];
  const own = [...tables, ["c", pubPath]];
  await expectCompletion(pub, "CREATE TABLE c (\n  u integer REFERENCES ▮", "Struct", own);
  await expectCompletion(
    pub,
    "CREATE TABLE c (\n  u integer REFERENCES app.▮",
    "Struct",
    appTables.map((name) => [name, appPath]),
  );
  await expectCompletion(pub, "CREATE TABLE c (\n  u integer REFERENCES app.accounts (▮", "Field", [
    ["id", appPath],
    ['"Name"', appPath],
  ]);
  await expectCompletion(
    pub,
    "CREATE TABLE c (\n  u integer REFERENCES auth.identities (▮",
    "Field",
    identityColumns,
  );
  await expectCompletion(
    pub,
    "CREATE TABLE c (\n  a integer,\n  b integer,\n  UNIQUE (▮",
    "Field",
    [
      ["a", pubPath],
      ["b", pubPath],
    ],
  );
  await expectCompletion(pub, "CREATE INDEX i ON ▮", "Struct", tables);
  await expectCompletion(pub, "CREATE INDEX i ON users (▮", "Field", [
    ["account", pubPath],
    ["id", pubPath],
  ]);
  await expectCompletion(pub, "ALTER TABLE ▮", "Struct", tables);
  await expectCompletion(pub, "ALTER TABLE app.posts ALTER COLUMN ▮", "Field", [
    ["author", appPath],
    ["id", appPath],
  ]);
  await expectCompletion(pub, "CREATE TABLE c (\n  a ▮", "Field", []);
  await expectCompletion(pub, "CREATE VIEW v AS SELECT * FROM ▮", "Struct", []);
  await staleCompletion({
    closed: vscode.Uri.joinPath(root, "schema/closed.uncut.sql"),
    doc: pub,
    other: app,
    probe: "CREATE INDEX i ON ▮",
    tables,
  });
}

/** The MySQL fixture: one check per feature of the dialect's language service and mapping. */
async function mysqlFolder(workspaceRoot) {
  const root = folder("mysql");
  const file = (path) => vscode.Uri.joinPath(root, path);
  const open = (path) => vscode.workspace.openTextDocument(file(path));
  const accountsPath = "schema/accounts.uncut.sql";
  const ordersPath = "schema/orders.uncut.sql";
  const tagsPath = "schema/tags.uncut.sql";
  // `nickname` is added to `accounts` by another file, and referenced by a third one.
  const nicknamePath = "schema/accounts-nickname.uncut.sql";
  const badgesPath = "schema/badges.uncut.sql";
  const accounts = await open(accountsPath);
  const orders = await open(ordersPath);
  const tags = await open(tagsPath);
  const nickname = await open(nicknamePath);
  const badges = await open(badgesPath);
  const accountsText = accounts.getText();
  const ordersText = orders.getText();

  // Outline.
  const outline = await waitFor(
    () => symbols(accounts.uri),
    (found) => found?.length > 0,
    "Timed out waiting for the MySQL Outline",
  );
  assert.deepEqual(
    outline.map((symbol) => [symbol.name, symbol.children.map((column) => column.name)]),
    [["accounts", ["id", "email"]]],
  );
  const version = await standInVersion(workspaceRoot, "@uncutsql/mysql");
  const { items } = await statusOf(
    accounts.uri,
    (found) => found.dialect.text.startsWith(`mysql ${version}`),
    "Timed out waiting for the Dialect item of mysql",
  );
  assert.equal(items.dialect.severity, "information");

  // Go to definition, hover and references of the foreign key, across files.
  const fk = ordersText.indexOf("REFERENCES accounts (id)") + "REFERENCES ".length;
  const column = fk + "accounts (".length;
  const table = accountsText.indexOf("accounts");
  const id = accountsText.indexOf("id int");
  for (const [offset, declaration] of [
    [fk, table],
    [column, id],
  ]) {
    const found = await vscode.commands.executeCommand(
      "vscode.executeDefinitionProvider",
      orders.uri,
      orders.positionAt(offset),
    );
    assert.deepEqual(found.map(spotOf), [spot(accountsPath, accountsText, declaration)]);
  }
  await expectHover(
    orders,
    fk,
    [fk, fk + "accounts".length],
    [`${accountsPath}:1`, "CREATE TABLE accounts ("],
  );
  await expectHover(
    orders,
    column,
    [column, column + 2],
    [`${accountsPath}:2`, "id int NOT NULL PRIMARY KEY"],
  );
  const badgesText = badges.getText();
  await expectReferences(orders, fk, [
    spot(badgesPath, badgesText, badgesText.indexOf("accounts")),
    spot(ordersPath, ordersText, fk),
    spot(accountsPath, accountsText, table),
  ]);
  await expectReferences(accounts, id, [
    spot(ordersPath, ordersText, column),
    spot(accountsPath, accountsText, id),
  ]);

  // The mapper type, with the unresolved reference resolved in the buffer: it prevents mapping.
  const unresolved = tags.getText().indexOf("nowhere");
  await replaceText(tags, unresolved, unresolved + "nowhere".length, "accounts");
  try {
    const text = await hoverShowing(accounts, accountsText.indexOf("email"), [
      "application (typescript)",
      "select: string",
    ]);
    assert.ok(text.includes("insert:") && text.includes("update:"), text);
  } finally {
    await replaceText(tags, unresolved, unresolved + "accounts".length, "nowhere");
  }

  // Duplicate and unresolved findings.
  await projectChecks({
    broken: accounts,
    column: {
      doc: orders,
      from: "REFERENCES accounts (id)",
      name: "missing",
      to: "REFERENCES accounts (missing)",
    },
    duplicate: {
      doc: accounts,
      name: "accounts",
      text: "CREATE TABLE accounts (id int);\n",
      uri: file("schema/dup.uncut.sql"),
    },
    unresolved: { doc: tags, name: "nowhere" },
  });

  // A statement that cannot apply.
  const failing = "ALTER TABLE accounts ADD COLUMN email text;";
  await replaceText(accounts, accountsText.length, accountsText.length, failing);
  const [error] = await waitForMessages(accounts.uri, vscode.DiagnosticSeverity.Error, "", 1);
  assert.ok(error.message.includes("email"), error.message);
  assert.ok(
    error.range.isEqual(
      new vscode.Range(
        accounts.positionAt(accountsText.length),
        accounts.positionAt(accounts.getText().length),
      ),
    ),
    "the diagnostic spans the failing statement",
  );
  await replaceText(accounts, accountsText.length, accounts.getText().length, "");
  await waitForMessages(accounts.uri, vscode.DiagnosticSeverity.Error, "", 0);

  // Completion of a table and of a column.
  const tables = [
    ["accounts", accountsPath],
    ["badges", badgesPath],
    ["orders", ordersPath],
    ["tags", tagsPath],
  ];
  await expectCompletion(orders, "CREATE INDEX i ON ▮", "Struct", tables);
  await expectCompletion(orders, "CREATE INDEX i ON accounts (▮", "Field", [
    ["email", accountsPath],
    ["id", accountsPath],
    ["nickname", nicknamePath],
  ]);

  // The column another file adds: its foreign key resolves, and its rename edits both files.
  assert.deepEqual(severityOf(badges.uri, vscode.DiagnosticSeverity.Warning), []);
  await renameRoundTrip({
    at: nickname.getText().indexOf("nickname"),
    back: "nickname",
    doc: nickname,
    expected: { [nicknamePath]: 2, [badgesPath]: 1 },
    name: "handle",
    resolves: { token: "handle)", uri: badges.uri },
    text: "handle",
  });

  // Rename of a table, then of a column, across files.
  await renameRoundTrip({
    at: table,
    back: "accounts",
    doc: accounts,
    // In path order, as the extension emits the files.
    expected: { [nicknamePath]: 1, [accountsPath]: 1, [badgesPath]: 1, [ordersPath]: 1 },
    name: "members",
    resolves: { token: "members (id)", uri: orders.uri },
    text: "members",
  });
  await renameRoundTrip({
    at: id,
    back: "id",
    doc: accounts,
    expected: { [accountsPath]: 1, [ordersPath]: 1 },
    name: "member_id",
    resolves: { token: "member_id)", uri: orders.uri },
    text: "member_id",
  });

  // The view reads `orders.total`, so neither name can be renamed.
  await expectRefusal(orders, ordersText.indexOf("orders"), "purchases", [ordersPath, "view"]);
  await expectRefusal(orders, ordersText.indexOf("total"), "amount", [ordersPath, "view"]);
}

/**
 * Script semantics inside one file (ADR 0036 Decision 6). Both fixtures add `accounts.email`, drop
 * a `legacy` column (PostgreSQL) or the table that had it (SQLite), then rename `accounts` to
 * `clients`. `tables` and `columns` are what the end of the script offers.
 */
async function scriptFolder(name, { columns, tables }) {
  const path = "schema/script.uncut.sql";
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder(name), path));
  const source = doc.getText();
  const offsetOf = (text, shift = 0) => {
    const at = source.indexOf(text);
    assert.ok(at >= 0, `Missing ${text} in ${name}`);
    return at + shift;
  };
  const created = offsetOf("CREATE TABLE accounts", "CREATE TABLE ".length);
  const early = offsetOf("REFERENCES accounts", "REFERENCES ".length);
  const renamedTo = offsetOf("RENAME TO clients", "RENAME TO ".length);
  const late = offsetOf("REFERENCES clients", "REFERENCES ".length);
  const lineOf = (offset) => doc.positionAt(offset).line + 1;
  // Go to definition and hover follow the name that each reference uses.
  for (const [use, token, declaration, line] of [
    [early, "accounts", created, "CREATE TABLE accounts ("],
    [late, "clients", renamedTo, "ALTER TABLE accounts RENAME TO clients"],
  ]) {
    await expectHover(
      doc,
      use,
      [use, use + token.length],
      [`${path}:${lineOf(declaration)}`, line],
    );
    const found = await vscode.commands.executeCommand(
      "vscode.executeDefinitionProvider",
      doc.uri,
      doc.positionAt(use),
    );
    assert.deepEqual(found.map(spotOf), [spot(path, source, declaration)], `F12 on ${token}`);
  }
  assert.deepEqual(severityOf(doc.uri, vscode.DiagnosticSeverity.Error), []);
  // A failed precondition is reported at its statement, and clears with it.
  const failing = "ALTER TABLE clients ADD COLUMN email text;";
  await replaceText(doc, source.length, source.length, failing);
  const [error] = await waitForMessages(doc.uri, vscode.DiagnosticSeverity.Error, "", 1);
  assert.ok(error.message.startsWith("ALTER TABLE"), error.message);
  assert.ok(
    error.range.isEqual(
      new vscode.Range(doc.positionAt(source.length), doc.positionAt(doc.getText().length)),
    ),
    `the diagnostic spans the failing statement in ${name}`,
  );
  await replaceText(doc, source.length, doc.getText().length, "");
  await waitForMessages(doc.uri, vscode.DiagnosticSeverity.Error, "", 0);
  // Completion: the added column and the new name are offered; dropped columns and the old name are not.
  const offered = (names) => names.map((item) => [item, path]);
  await expectCompletion(doc, "CREATE INDEX probe ON ▮", "Struct", offered(tables));
  for (const [table, names] of Object.entries(columns)) {
    await expectCompletion(doc, `CREATE INDEX probe ON ${table} (▮`, "Field", offered(names));
  }
  // Rename edits one lifetime: the name before the in-script rename, or the one after it.
  for (const [at, edited] of [
    [late, [renamedTo, late]],
    [
      created,
      [
        created,
        early,
        offsetOf("ALTER TABLE accounts ADD", "ALTER TABLE ".length),
        ...(source.includes("DROP COLUMN")
          ? [offsetOf("ALTER TABLE accounts DROP", "ALTER TABLE ".length)]
          : []),
        offsetOf("ON accounts", "ON ".length),
        offsetOf("ALTER TABLE accounts RENAME", "ALTER TABLE ".length),
      ],
    ],
  ]) {
    const old = at === late ? "clients" : "accounts";
    const edit = await plannedRename(doc, at, "members", "members", { [path]: edited.length });
    assert.ok(await vscode.workspace.applyEdit(edit));
    const expected = edited
      .toSorted((a, b) => b - a)
      .reduce(
        (text, from) => text.slice(0, from) + "members" + text.slice(from + old.length),
        source,
      );
    assert.equal(doc.getText(), expected, `rename of ${old} in ${name}`);
    await replaceText(doc, 0, doc.getText().length, source);
  }
}

/** A closed schema file created, edited, then deleted on disk is reflected by F12. */
async function closedFileLifecycle(root) {
  const encode = (text) => new TextEncoder().encode(text);
  const extra = vscode.Uri.joinPath(root, "schema/extra.uncut.sql");
  const ref = vscode.Uri.joinPath(root, "schema/ref.uncut.sql");
  const refText = "CREATE TABLE ref (\n  extra_id INTEGER REFERENCES extra(id)\n);\n";
  await vscode.workspace.fs.writeFile(ref, encode(refText));
  const doc = await vscode.workspace.openTextDocument(ref);
  const at = doc.positionAt(refText.indexOf("extra(id)"));
  const definitions = () =>
    vscode.commands.executeCommand("vscode.executeDefinitionProvider", ref, at);
  const waitForLine = (line, message) =>
    waitFor(
      definitions,
      (result) =>
        result.length === 1 &&
        result[0].uri.fsPath === extra.fsPath &&
        result[0].range.start.line === line &&
        result[0].range.start.character === 13,
      message,
    );
  assert.deepEqual(await definitions(), []);
  try {
    const declaration = "CREATE TABLE extra (id INTEGER);\n";
    await vscode.workspace.fs.writeFile(extra, encode(declaration));
    await waitForLine(0, "Timed out waiting for a created file to resolve");
    assert.ok(!vscode.workspace.textDocuments.some((d) => d.uri.fsPath === extra.fsPath));
    await vscode.workspace.fs.writeFile(extra, encode("-- moved\n\n" + declaration));
    await waitForLine(2, "Timed out waiting for an edited file to move the declaration");
    await vscode.workspace.fs.delete(extra);
    await waitFor(
      definitions,
      (result) => result.length === 0,
      "Timed out waiting for a deleted file to disappear",
    );
  } finally {
    await vscode.workspace.fs.delete(extra).then(undefined, () => undefined);
    await vscode.workspace.fs.delete(ref).then(undefined, () => undefined);
  }
}

const severityOf = (uri, severity) => uncutDiagnostics(uri).filter((d) => d.severity === severity);

/** Waits until the diagnostics of `severity` on `uri` whose message contains `part` number `count`. */
const waitForMessages = (uri, severity, part, count) =>
  waitFor(
    () => severityOf(uri, severity).filter((d) => d.message.includes(part)),
    (found) => found.length === count,
    `Timed out waiting for ${count} diagnostics of severity ${severity} containing ${part} in ${uri.fsPath}`,
  );

const replaceText = async (doc, from, to, text) => {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(doc.positionAt(from), doc.positionAt(to)), text);
  assert.ok(await vscode.workspace.applyEdit(edit));
};

/**
 * Project diagnostics: an unresolved table (already in `unresolved`), an unresolved column,
 * a duplicate across two files, then the suspension while a file has errors.
 * Each is fixed and the finding must disappear.
 */
async function projectChecks({ broken, column, duplicate, unresolved }) {
  const { Error: Err, Information, Warning } = vscode.DiagnosticSeverity;
  // Unresolved table: named in the message, a warning, not an error.
  const [table] = await waitForMessages(unresolved.doc.uri, Warning, unresolved.name, 1);
  assert.equal(table.source, "UncutSQL");
  assert.deepEqual(severityOf(unresolved.doc.uri, Err), []);
  // Unresolved column, then recovery.
  const text = column.doc.getText();
  const at = text.indexOf(column.from);
  assert.ok(at >= 0, `Missing ${column.from}`);
  await waitForMessages(column.doc.uri, Warning, column.name, 0);
  await replaceText(column.doc, at, at + column.from.length, column.to);
  await waitForMessages(column.doc.uri, Warning, column.name, 1);
  await replaceText(column.doc, at, at + column.to.length, column.from);
  await waitForMessages(column.doc.uri, Warning, column.name, 0);
  // Duplicate across two files, with related information, then recovery.
  const target = duplicate.doc;
  await waitForMessages(target.uri, Err, duplicate.name, 0);
  await vscode.workspace.fs.writeFile(duplicate.uri, new TextEncoder().encode(duplicate.text));
  try {
    const [error] = await waitForMessages(target.uri, Err, duplicate.name, 1);
    assert.ok(
      error.relatedInformation.some((info) => info.location.uri.fsPath === duplicate.uri.fsPath),
      "the duplicate points to the other declaration",
    );
    const opened = await vscode.workspace.openTextDocument(duplicate.uri);
    const [back] = await waitForMessages(opened.uri, Err, duplicate.name, 1);
    assert.ok(
      back.relatedInformation.some((info) => info.location.uri.fsPath === target.uri.fsPath),
      "the other declaration points back",
    );
  } finally {
    await vscode.workspace.fs.delete(duplicate.uri).then(undefined, () => undefined);
  }
  await waitForMessages(target.uri, Err, duplicate.name, 0);
  // Suspension: a parser error elsewhere removes every project finding and says why.
  const eof = broken.getText().length;
  await replaceText(broken, eof, eof, "CREATE TABLE");
  const relative = vscode.workspace.asRelativePath(broken.uri, false);
  await waitForMessages(unresolved.doc.uri, Information, relative, 1);
  assert.deepEqual(severityOf(unresolved.doc.uri, Warning), []);
  assert.deepEqual(severityOf(unresolved.doc.uri, Err), []);
  // The parser error is still reported; each file is published on its own, so `broken` may lag.
  await waitForMessages(broken.uri, Err, "", 1);
  await replaceText(broken, eof, eof + "CREATE TABLE".length, "");
  await waitForMessages(unresolved.doc.uri, Information, relative, 0);
  await waitForMessages(unresolved.doc.uri, Warning, unresolved.name, 1);
  await waitForMessages(broken.uri, Err, "", 0);
}

/** Appends an incomplete statement, expects one diagnostic at EOF, then removes it. */
async function diagnosticClears(target) {
  const uri = target.uri;
  const eof = target.positionAt(target.getText().length);
  const broken = new vscode.WorkspaceEdit();
  broken.insert(uri, eof, "CREATE TABLE");
  assert.ok(await vscode.workspace.applyEdit(broken));
  // Parser errors only: other documents may carry project notices.
  const waitForDiagnostics = (count) =>
    waitFor(
      () => severityOf(uri, vscode.DiagnosticSeverity.Error),
      (diagnostics) => diagnostics.length === count,
      `Timed out waiting for ${count} diagnostics in ${uri.fsPath}`,
    );
  const [error] = await waitForDiagnostics(1);
  assert.ok(error.range.start.isEqual(target.positionAt(target.getText().length)));
  const repair = new vscode.WorkspaceEdit();
  repair.delete(uri, new vscode.Range(eof, target.positionAt(target.getText().length)));
  assert.ok(await vscode.workspace.applyEdit(repair));
  await waitForDiagnostics(0);
}

async function postgresqlFolder() {
  const root = folder("postgresql");
  const app = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/app.uncut.sql"),
  );
  const pub = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/public.uncut.sql"),
  );
  const outline = await waitFor(
    () => symbols(app.uri),
    (outline) => outline?.length > 0,
    "Timed out waiting for the PostgreSQL Outline",
  );
  const { SymbolKind } = vscode;
  assert.deepEqual(
    outline.map((symbol) => [
      symbol.kind,
      symbol.name,
      symbol.children.map((column) => [column.kind, column.name]),
    ]),
    [
      [SymbolKind.Namespace, "app", []],
      [
        SymbolKind.Struct,
        "accounts",
        [
          [SymbolKind.Field, "id"],
          [SymbolKind.Field, "Name"],
        ],
      ],
      [SymbolKind.Key, "accounts_name", []],
      [SymbolKind.Interface, "account_names", []],
      [SymbolKind.Struct, "users", [[SymbolKind.Field, "id"]]],
      [
        SymbolKind.Struct,
        "posts",
        [
          [SymbolKind.Field, "id"],
          [SymbolKind.Field, "author"],
        ],
      ],
    ],
  );
  /** F12 at `token` in `from` must land only on `declaration` in `to`. */
  async function navigate(from, token, to, declaration) {
    const offset = from.getText().indexOf(token);
    assert.ok(offset >= 0, `Missing ${token}`);
    const result = await vscode.commands.executeCommand(
      "vscode.executeDefinitionProvider",
      from.uri,
      from.positionAt(offset),
    );
    assert.equal(result.length, 1, `F12 on ${token}`);
    assert.equal(result[0].uri.fsPath, to.uri.fsPath);
    const start = to.getText().indexOf(declaration);
    const expected = new vscode.Range(
      to.positionAt(start),
      to.positionAt(start + declaration.length),
    );
    assert.ok(result[0].range.isEqual(expected), `F12 on ${token} selects ${declaration}`);
  }
  // Bare names fold across files; `public.users` skips app.users.
  await navigate(pub, "APP.ACCOUNTS", app, "Accounts");
  await navigate(pub, "Id)", app, "ID");
  await navigate(app, "public.users", pub, "Users");
  await navigate(app, "id)", pub, "ID");
  await postgresqlHovers(root, app, pub);
  await postgresqlMapperHovers(root, app);
  await postgresqlReferences(root);
  const tags = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "schema/tags.uncut.sql"),
  );
  await projectChecks({
    broken: app,
    column: {
      doc: app,
      from: "public.users (id)",
      name: "missing",
      to: "public.users (missing)",
    },
    duplicate: {
      doc: pub,
      name: "Users",
      text: "CREATE TABLE Users (ID integer);\n",
      uri: vscode.Uri.joinPath(root, "schema/dup.uncut.sql"),
    },
    unresolved: { doc: tags, name: "nowhere" },
  });
  await diagnosticClears(pub);
  await postgresqlRename(root);
  await postgresqlCompletion(root);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const encode = (text) => new TextEncoder().encode(text);
const relativePath = (uri) => vscode.workspace.asRelativePath(uri, false);

/** The current text of a file: the open buffer when there is one, else the disk. */
async function textOf(uri) {
  const open = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === uri.fsPath);
  return open ? open.getText() : new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
}

const renameAt = (doc, offset, name) =>
  vscode.commands.executeCommand(
    "vscode.executeDocumentRenameProvider",
    doc.uri,
    doc.positionAt(offset),
    name,
  );

/** Edit counts per project file, asserting every edit writes `text`. */
function summarize(edit, text) {
  const counts = {};
  for (const [uri, edits] of edit.entries()) {
    counts[relativePath(uri)] = edits.length;
    for (const item of edits) {
      assert.equal(item.newText, text, `an edit in ${relativePath(uri)} writes ${text}`);
    }
  }
  return counts;
}

/** Polls until the rename at `offset` edits exactly the `expected` files (the index may lag disk). */
async function plannedRename(doc, offset, name, text, expected) {
  let last;
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      const edit = await renameAt(doc, offset, name);
      last = summarize(edit, text);
      if (JSON.stringify(last) === JSON.stringify(expected)) {
        return edit;
      }
    } catch (error) {
      last = String(error?.message ?? error);
    }
    await sleep(50);
  }
  assert.deepEqual(last, expected, `rename at ${offset} in ${doc.uri.fsPath}`);
}

/** The rename at `offset` is refused with a message containing every part. */
async function expectRefusal(doc, offset, name, parts) {
  let last = "not refused";
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      await renameAt(doc, offset, name);
      last = "not refused";
    } catch (error) {
      last = String(error?.message ?? error);
      if (parts.every((part) => last.includes(part))) {
        return last;
      }
    }
    await sleep(50);
  }
  assert.fail(
    `rename at ${offset} in ${doc.uri.fsPath} must be refused with ${parts}; got ${last}`,
  );
}

/**
 * Renames the name at `at` in `doc` to `name` (written as `text`), checks the edited files, applies it,
 * checks that `resolves` still reaches a declaration, then renames back and checks every file is restored.
 */
async function renameRoundTrip({ at, back, doc, expected, name, resolves, semantic, text }) {
  const before = {};
  for (const path of Object.keys(expected)) {
    const uri = vscode.Uri.joinPath(vscode.workspace.getWorkspaceFolder(doc.uri).uri, path);
    before[path] = [uri, await textOf(uri)];
  }
  const prepared = await vscode.commands.executeCommand(
    "vscode.prepareRename",
    doc.uri,
    doc.positionAt(at),
  );
  assert.ok(prepared.range.start.isEqual(doc.positionAt(at)), "prepareRename returns the name");
  const original = prepared.placeholder;
  assert.ok(await vscode.workspace.applyEdit(await plannedRename(doc, at, name, text, expected)));
  assert.ok(doc.getText().startsWith(text, at), `${text} replaces the name`);
  if (resolves.text) {
    assert.ok((await textOf(resolves.uri)).includes(resolves.text), `Missing ${resolves.text}`);
    resolves = undefined;
  }
  if (resolves) {
    const target = await vscode.workspace.openTextDocument(resolves.uri);
    const reference = target.getText().indexOf(resolves.token);
    assert.ok(reference >= 0, `Missing ${resolves.token}`);
    await waitFor(
      () =>
        vscode.commands.executeCommand(
          "vscode.executeDefinitionProvider",
          target.uri,
          target.positionAt(reference),
        ),
      (found) => found.length === 1,
      `Timed out waiting for ${resolves.token} to resolve after the rename`,
    );
    assert.deepEqual(severityOf(target.uri, vscode.DiagnosticSeverity.Warning), []);
  }
  assert.ok(
    await vscode.workspace.applyEdit(await plannedRename(doc, at, back, original, expected)),
  );
  for (const [uri, text] of Object.values(before)) {
    if (semantic) {
      // Folded names are written as typed, so the original casing of each use is not restored.
      const open = await vscode.workspace.openTextDocument(uri);
      await replaceText(open, 0, open.getText().length, text);
    }
    assert.equal(await textOf(uri), text, `${relativePath(uri)} is restored`);
  }
}

async function sqliteRename(root) {
  const file = (path) => vscode.Uri.joinPath(root, path);
  const users = await vscode.workspace.openTextDocument(file("schema/users.uncut.sql"));
  const posts = await vscode.workspace.openTextDocument(file("schema/blog/posts.uncut.sql"));
  const notes = file("schema/blog/notes.uncut.sql");
  const view = file("schema/blog/view.uncut.sql");
  const usersPath = "schema/users.uncut.sql";
  const postsPath = "schema/blog/posts.uncut.sql";
  const notesPath = "schema/blog/notes.uncut.sql";
  const notesText =
    "CREATE TABLE notes (\n  user_id INTEGER REFERENCES users(id),\n  UNIQUE (user_id)\n);\nCREATE INDEX notes_user ON notes (user_id);\n";
  await vscode.workspace.fs.writeFile(notes, encode(notesText));
  try {
    const table = users.getText().indexOf("users");
    const id = users.getText().indexOf("\n  id") + 3;
    // A table, then its key column, across the declaring file and two referencing files.
    await renameRoundTrip({
      at: table,
      back: "users",
      doc: users,
      expected: { [notesPath]: 1, [postsPath]: 1, [usersPath]: 1 },
      name: "members",
      resolves: { token: "members(id)", uri: posts.uri },
      text: "members",
    });
    await renameRoundTrip({
      at: id,
      back: "id",
      doc: users,
      expected: { [notesPath]: 1, [postsPath]: 1, [usersPath]: 1 },
      name: "order",
      resolves: { token: 'users("order")', uri: posts.uri },
      text: '"order"',
    });
    // Local key, foreign key and index columns follow a column and a table declared in one file.
    const notesDoc = await vscode.workspace.openTextDocument(notes);
    const owner = notesText.indexOf("user_id");
    await renameRoundTrip({
      at: owner,
      back: "user_id",
      doc: notesDoc,
      expected: { [notesPath]: 3 },
      name: "owner",
      resolves: { text: "UNIQUE (owner)", uri: notes },
      text: "owner",
    });
    await renameRoundTrip({
      at: notesText.indexOf("notes"),
      back: "notes",
      doc: notesDoc,
      expected: { [notesPath]: 2 },
      name: "memos",
      resolves: { text: "ON memos (user_id)", uri: notes },
      text: "memos",
    });
    // Refusals: a qualifier-free non-site, an invalid name, a CHECK, a parse error and a view.
    await expectRefusal(users, users.getText().indexOf("create"), "x", ["table or column"]);
    await expectRefusal(users, table, "", ["is not a valid name"]);
    const column = users.getText().indexOf("name TEXT");
    await expectRefusal(users, column, "title", [usersPath, "CHECK"]);
    const eof = notesDoc.getText().length;
    await replaceText(notesDoc, eof, eof, "CREATE TABLE");
    await expectRefusal(users, table, "members", [notesPath, "has errors"]);
    await replaceText(notesDoc, eof, eof + "CREATE TABLE".length, "");
    await vscode.workspace.fs.writeFile(
      view,
      encode("CREATE VIEW member_ids AS SELECT id FROM users;\n"),
    );
    await expectRefusal(users, table, "members", ["schema/blog/view.uncut.sql", "view"]);
    await expectRefusal(users, id, "key", ["view.uncut.sql", "view"]);
    // Once the view is gone the same rename succeeds.
    await vscode.workspace.fs.delete(view);
    await plannedRename(users, table, "members", "members", {
      [notesPath]: 1,
      [postsPath]: 1,
      [usersPath]: 1,
    });
  } finally {
    await vscode.workspace.fs.delete(view).then(undefined, () => undefined);
    await vscode.workspace.fs.delete(notes).then(undefined, () => undefined);
  }
}

async function postgresqlRename(root) {
  const file = (path) => vscode.Uri.joinPath(root, path);
  const app = await vscode.workspace.openTextDocument(file("schema/app.uncut.sql"));
  const pub = await vscode.workspace.openTextDocument(file("schema/public.uncut.sql"));
  const reports = file("schema/reports.uncut.sql");
  const appPath = "schema/app.uncut.sql";
  const pubPath = "schema/public.uncut.sql";
  const reportsPath = "schema/reports.uncut.sql";
  await vscode.workspace.fs.writeFile(
    reports,
    encode("CREATE TABLE reports (\n  user_id integer REFERENCES public.users (id)\n);\n"),
  );
  try {
    const pubText = pub.getText();
    const table = pubText.indexOf("Users");
    const column = pubText.indexOf("ID integer");
    // The qualifier is kept; a table rename edits the name token only.
    await renameRoundTrip({
      at: table,
      back: "Users",
      doc: pub,
      expected: { [appPath]: 1, [pubPath]: 1, [reportsPath]: 1 },
      name: "members",
      resolves: { token: "public.members (id)", uri: app.uri },
      semantic: true,
      text: "members",
    });
    await renameRoundTrip({
      at: column,
      back: "ID",
      doc: pub,
      expected: { [appPath]: 1, [pubPath]: 1, [reportsPath]: 1 },
      name: "order",
      resolves: { token: 'public.users ("order")', uri: app.uri },
      semantic: true,
      text: '"order"',
    });
    // A view reads app.accounts and its "Name" column: both are refused, naming the file.
    const accounts = app.getText().indexOf("Accounts");
    await expectRefusal(app, accounts, "clients", [appPath, "view"]);
    await expectRefusal(app, app.getText().indexOf('"Name"'), "title", [appPath, "view"]);
    await expectRefusal(pub, table, "x".repeat(64), ["is not a valid name"]);
    await expectRefusal(pub, pubText.indexOf("CREATE"), "x", ["table or column"]);
    const eof = app.getText().length;
    await replaceText(app, eof, eof, "CREATE TABLE");
    await expectRefusal(pub, table, "members", [appPath, "has errors"]);
    await replaceText(app, eof, eof + "CREATE TABLE".length, "");
    await plannedRename(pub, table, "members", "members", {
      [appPath]: 1,
      [pubPath]: 1,
      [reportsPath]: 1,
    });
  } finally {
    await vscode.workspace.fs.delete(reports).then(undefined, () => undefined);
  }
}

/** The status items of the focused document, once `expected` holds for them. */
async function statusOf(uri, expected, message) {
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  const api = await vscode.extensions.getExtension("uncutsql.uncutsql-vscode").activate();
  return { doc, items: await waitFor(() => api.status(), expected, message) };
}

const standInVersion = async (workspaceRoot, name) =>
  JSON.parse(
    new TextDecoder().decode(
      await vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(workspaceRoot, "node_modules", name, "package.json"),
      ),
    ),
  ).version;

/** Project and Dialect items: schema documents only, versions, errors and the Project command. */
async function statusItems(workspaceRoot) {
  const api = await vscode.extensions.getExtension("uncutsql.uncutsql-vscode").activate();
  const sqliteVersion = await standInVersion(workspaceRoot, "@uncutsql/sqlite");
  const pgVersion = await standInVersion(workspaceRoot, "@uncutsql/postgresql");

  const sqlite = folder("sqlite");
  const schema = vscode.Uri.joinPath(sqlite, "schema/users.uncut.sql");
  const { doc, items } = await statusOf(
    schema,
    (found) => found.dialect.text === `sqlite ${sqliteVersion}`,
    "Timed out waiting for the Dialect item of sqlite",
  );
  assert.equal(items.project.text, "UncutSQL");
  assert.equal(items.project.detail, "uncutsql.config.json");
  assert.equal(items.project.severity, "information");
  assert.equal(items.dialect.severity, "information");
  assert.equal(items.dialect.detail, "");
  assert.equal(items.dialect.command.command, "vscode.open");
  assert.equal(
    items.dialect.command.arguments[0].fsPath.endsWith(
      "node_modules/@uncutsql/sqlite/package.json",
    ),
    true,
  );
  // The Project item opens the configuration.
  assert.equal(items.project.command.command, "vscode.open");
  await vscode.commands.executeCommand(
    items.project.command.command,
    ...items.project.command.arguments,
  );
  assert.equal(
    vscode.window.activeTextEditor.document.uri.fsPath,
    vscode.Uri.joinPath(sqlite, "uncutsql.config.json").fsPath,
  );
  // A schema document matches; a down file and an unrelated SQL file do not.
  assert.ok(vscode.languages.match(items.project.selector, doc) > 0);
  assert.ok(vscode.languages.match(items.dialect.selector, doc) > 0);
  const write = (name, text) =>
    vscode.workspace.fs.writeFile(vscode.Uri.joinPath(sqlite, name), encode(text));
  await write("schema/users.down.sql", "DROP TABLE users;\n");
  await write("notes.sql", "SELECT 1;\n");
  try {
    for (const name of ["schema/users.down.sql", "notes.sql"]) {
      const other = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(sqlite, name));
      assert.equal(other.languageId, "sql");
      assert.equal(vscode.languages.match(items.project.selector, other), 0, name);
      assert.equal(vscode.languages.match(items.dialect.selector, other), 0, name);
    }
  } finally {
    await vscode.workspace.fs.delete(vscode.Uri.joinPath(sqlite, "schema/users.down.sql"));
    await vscode.workspace.fs.delete(vscode.Uri.joinPath(sqlite, "notes.sql"));
  }

  const pg = await statusOf(
    vscode.Uri.joinPath(folder("postgresql"), "schema/public.uncut.sql"),
    (found) => found.dialect.text === `postgresql ${pgVersion}`,
    "Timed out waiting for the Dialect item of postgresql",
  );
  assert.equal(pg.items.dialect.severity, "information");

  // A relative dialect module shows its path and has no command.
  const relative = await statusOf(
    vscode.Uri.joinPath(folder("relative"), "users.uncut.sql"),
    (found) => found.dialect.text.endsWith("dialect.mjs"),
    "Timed out waiting for the Dialect item of relative",
  );
  assert.equal(relative.items.dialect.command, undefined);

  // A dialect that fails validation shows an error with the specifier and the reason.
  const broken = await statusOf(
    vscode.Uri.joinPath(folder("no-service"), "users.uncut.sql"),
    (found) => found.dialect.severity === "error",
    "Timed out waiting for the Error Dialect item of no-service",
  );
  assert.equal(broken.items.dialect.text, "./dialect.mjs");
  assert.ok(broken.items.dialect.detail.length > 0);
  assert.equal(broken.items.dialect.command, undefined);

  // Without a configuration: the bundled dialect.
  const loose = await statusOf(
    vscode.Uri.joinPath(folder("loose"), "users.uncut.sql"),
    (found) => found.project.detail === "No configuration: SQLite defaults",
    "Timed out waiting for the Project item of loose",
  );
  assert.match(loose.items.dialect.text, /^sqlite \d+\.\d+\.\d+/);
  assert.equal(loose.items.dialect.command, undefined);
  assert.equal(loose.items.project.command, undefined);

  // A configuration's single schema file with another name becomes a match.
  const single = vscode.Uri.joinPath(folder("single-file"), "tables.sql");
  const { doc: tables } = await statusOf(
    single,
    (found) => found.project.detail === "uncutsql.config.json",
    "Timed out waiting for the Project item of single-file",
  );
  await waitFor(
    () => api.status().project.selector,
    (selector) => vscode.languages.match(selector, tables) > 0,
    "Timed out waiting for the single schema file to match",
  );
}

/** The Mappers item: profile count, plugin versions, and the configuration opened at `mappers`. */
async function mappersItem(workspaceRoot) {
  const typescriptVersion = await standInVersion(workspaceRoot, "@uncutsql/typescript");
  const codegen = folder("codegen");
  const { items } = await statusOf(
    vscode.Uri.joinPath(codegen, "schema/accounts.uncut.sql"),
    (found) => found.mappers.text === "2 mappers",
    "Timed out waiting for the Mappers item of codegen",
  );
  assert.equal(items.mappers.severity, "information");
  assert.equal(
    items.mappers.detail,
    `application: @uncutsql/typescript ${typescriptVersion}\n` +
      `plain: @uncutsql/typescript ${typescriptVersion}`,
  );
  // The item opens the configuration with the selection on its `mappers` key.
  assert.equal(items.mappers.command.command, "vscode.open");
  const config = vscode.Uri.joinPath(codegen, "uncutsql.config.json");
  const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(config));
  await vscode.commands.executeCommand(
    items.mappers.command.command,
    ...items.mappers.command.arguments,
  );
  assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, config.fsPath);
  assert.equal(
    vscode.window.activeTextEditor.selection.start.line,
    text.slice(0, text.indexOf('"mappers"')).split("\n").length - 1,
  );

  // A local mapper file shows its relative path; the profile count is singular for one.
  const broken = await statusOf(
    vscode.Uri.joinPath(folder("broken-mapper"), "users.uncut.sql"),
    (found) => found.mappers.text === "1 mapper",
    "Timed out waiting for the Mappers item of broken-mapper",
  );
  assert.equal(broken.items.mappers.detail, "broken: mapper.mjs");

  // Without a configuration: no mappers and no command.
  const loose = await statusOf(
    vscode.Uri.joinPath(folder("loose"), "users.uncut.sql"),
    (found) => found.mappers.text === "0 mappers",
    "Timed out waiting for the Mappers item of loose",
  );
  assert.equal(loose.items.mappers.detail, "");
  assert.equal(loose.items.mappers.command, undefined);
}

/** The Version item and the Select Version command, with an in-range and an out-of-range workspace cli. */
async function versionItem(workspaceRoot) {
  const api = await vscode.extensions.getExtension("uncutsql.uncutsql-vscode").activate();
  const sqliteVersion = await standInVersion(workspaceRoot, "@uncutsql/sqlite");
  const settingOf = (name) => vscode.workspace.getConfiguration("uncutsql", folder(name));
  const setSdk = (name, value) =>
    settingOf(name).update("sdk", value, vscode.ConfigurationTarget.WorkspaceFolder);

  const good = vscode.Uri.joinPath(folder("workspace-cli"), "users.uncut.sql");
  const version = await standInVersion(folder("workspace-cli"), "@uncutsql/cli");
  const bundled = await statusOf(
    good,
    (found) => found.version.text.startsWith("bundled "),
    "Timed out waiting for the Version item of workspace-cli",
  );
  const bundledText = bundled.items.version.text;
  assert.equal(bundled.items.version.severity, "information", "same version: no warning");
  assert.equal(bundled.items.version.command.command, "uncutsql.selectVersion");

  // A setting that was never accepted is not honored.
  await setSdk("workspace-cli", "node_modules/@uncutsql/cli");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(api.status().version.text, bundledText);
  assert.deepEqual(api.refusals(), []);

  // Choosing the workspace version accepts it; features keep working through it.
  await vscode.commands.executeCommand("uncutsql.selectVersion", "workspace");
  const { items } = await statusOf(
    good,
    (found) => found.version.text === `workspace ${version}`,
    "Timed out waiting for the workspace Version item",
  );
  assert.equal(items.version.severity, "information");
  assert.equal(
    settingOf("workspace-cli").inspect("sdk").workspaceFolderValue,
    "node_modules/@uncutsql/cli",
    "the linked path, not pnpm's versioned real path",
  );
  await waitFor(
    () => api.status().dialect.text,
    (text) => text === `sqlite ${sqliteVersion}`,
    "Timed out waiting for the Dialect item through the workspace installation",
  );
  const outline = await symbols(good);
  assert.ok(
    outline.some((symbol) => symbol.name === "users"),
    "Outline through the workspace installation",
  );

  // Back to the bundled copy: the setting is removed.
  await vscode.commands.executeCommand("uncutsql.selectVersion", "bundled");
  await waitFor(
    () => api.status().version.text,
    (text) => text === bundledText,
    "Timed out waiting for the bundled Version item",
  );
  assert.equal(settingOf("workspace-cli").inspect("sdk").workspaceFolderValue, undefined);

  // An out-of-range installation is refused with both versions named; the bundled copy serves.
  const old = vscode.Uri.joinPath(folder("outdated-cli"), "users.uncut.sql");
  const outdatedVersion = await standInVersion(folder("outdated-cli"), "@uncutsql/cli");
  const outdated = await statusOf(
    old,
    (found) => found.version.severity === "warning",
    "Timed out waiting for the mismatch warning of outdated-cli",
  );
  assert.equal(outdated.items.version.text, bundledText);
  assert.ok(outdated.items.version.detail.includes(outdatedVersion));
  await vscode.commands.executeCommand("uncutsql.selectVersion", "workspace");
  const refusals = await waitFor(
    () => api.refusals(),
    (found) => found.length > 0,
    "Timed out waiting for the refusal of the out-of-range installation",
  );
  assert.equal(refusals.length, 1);
  assert.ok(refusals[0].includes(outdatedVersion), refusals[0]);
  assert.ok(refusals[0].includes(version), refusals[0]);
  assert.equal(api.status().version.text, bundledText);
  const fallback = await symbols(old);
  assert.ok(
    fallback.some((symbol) => symbol.name === "users"),
    "Outline through the bundled copy",
  );
  await vscode.commands.executeCommand("uncutsql.selectVersion", "bundled");
}
