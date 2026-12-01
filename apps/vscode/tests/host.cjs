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

/** Appends an incomplete statement, expects one diagnostic at EOF, then removes it. */
async function diagnosticClears(target) {
  const uri = target.uri;
  const eof = target.positionAt(target.getText().length);
  const broken = new vscode.WorkspaceEdit();
  broken.insert(uri, eof, "CREATE TABLE");
  assert.ok(await vscode.workspace.applyEdit(broken));
  const waitForDiagnostics = (count) =>
    waitFor(
      () => uncutDiagnostics(uri),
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
  await diagnosticClears(pub);
}
