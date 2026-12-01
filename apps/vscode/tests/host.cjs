const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const vscode = require("vscode");

const folder = (name) => {
  const found = vscode.workspace.workspaceFolders.find((folder) => folder.name === name);
  assert.ok(found, `Missing workspace folder ${name}`);
  return found.uri;
};

async function waitFor(read, expected, message) {
  for (let i = 0; i < 100; i++) {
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
  for (let i = 0; i < 100; i++) {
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
  await sqliteFolder();
  await postgresqlFolder();
  await hasOutline("loose");
  await hasOutline("relative");
  await inactive();
  await vscode.workspace.fs.writeFile(
    vscode.Uri.joinPath(workspaceRoot, "host-tests-passed"),
    new TextEncoder().encode(JSON.stringify({ loadMs })),
  );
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
 * a duplicate across two files, then the suspension while a file fails to parse.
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
  assert.equal(severityOf(broken.uri, Err).length, 1, "the parser error is still reported");
  await replaceText(broken, eof, eof + "CREATE TABLE".length, "");
  await waitForMessages(unresolved.doc.uri, Information, relative, 0);
  await waitForMessages(unresolved.doc.uri, Warning, unresolved.name, 1);
  assert.deepEqual(severityOf(broken.uri, Err), []);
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
}
