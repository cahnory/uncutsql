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
  // Measured before any SQL document activates the extension, so this is the
  // cold one-time cost the extension pays when it loads the configured module.
  const workspaceRoot = vscode.Uri.joinPath(vscode.workspace.workspaceFile, "..");
  const standIn = vscode.Uri.joinPath(workspaceRoot, "node_modules/@uncutsql/sqlite/index.js");
  const started = performance.now();
  const loaded = await import(pathToFileURL(standIn.fsPath).href);
  const loadMs = performance.now() - started;
  assert.equal(typeof loaded.languageService.analyze, "function");
  await sqliteFolder();
  await hasOutline("loose");
  await hasOutline("relative");
  await inactive();
  await vscode.workspace.fs.writeFile(
    vscode.Uri.joinPath(workspaceRoot, "host-tests-passed"),
    new TextEncoder().encode(JSON.stringify({ loadMs })),
  );
};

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
  const eof = target.positionAt(target.getText().length);
  const broken = new vscode.WorkspaceEdit();
  broken.insert(users, eof, "CREATE TABLE");
  assert.ok(await vscode.workspace.applyEdit(broken));
  const waitForDiagnostics = (count) =>
    waitFor(
      () => uncutDiagnostics(users),
      (diagnostics) => diagnostics.length === count,
      "Timed out waiting for diagnostics",
    );
  const [error] = await waitForDiagnostics(1);
  assert.ok(error.range.start.isEqual(target.positionAt(target.getText().length)));
  const repair = new vscode.WorkspaceEdit();
  repair.delete(users, new vscode.Range(eof, target.positionAt(target.getText().length)));
  assert.ok(await vscode.workspace.applyEdit(repair));
  await waitForDiagnostics(0);
}
