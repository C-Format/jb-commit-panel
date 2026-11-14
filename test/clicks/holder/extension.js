// A helper extension inside the isolated VS Code of test/clicks: activates JB Commit Panel, opens a.txt
// and the Git panel (maximized for room) and says "ready". It is a plain development extension and not
// --extensionTestsPath: in an extension test run VS Code refuses to show modal dialogs ("refused to show
// dialog in tests"), and the scenarios click those too. The driver can ask for a VS Code command through
// cmd.json ({ command, args }), the result (or error) goes to cmd.out.json; { config } asks for a setting
// (inspect()), { open } opens a file of the workspace in the editor. VS Code stays open until the driver
// writes "done" (or kills it).
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.activate = () => {
  void run();
};

async function run() {
  const dir = process.env.CLICKS_DIR;
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
  await vscode.extensions.getExtension('DrFormat.jb-commit-panel').activate();
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(ws, 'a.txt')));
  await vscode.commands.executeCommand('jbCommitPanel.localChanges.focus');
  if (process.env.CLICKS_MAXIMIZE) await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
  await sleep(2500);
  fs.writeFileSync(path.join(dir, 'ready'), '1');
  const until = Date.now() + 10 * 60_000;
  while (Date.now() < until && !fs.existsSync(path.join(dir, 'done'))) {
    const request = path.join(dir, 'cmd.json');
    if (fs.existsSync(request)) {
      const { command, args = [], config, status, open } = JSON.parse(fs.readFileSync(request, 'utf8'));
      fs.unlinkSync(request);
      let result;
      try {
        if (status) vscode.window.setStatusBarMessage(status, 1500);
        if (open) await vscode.window.showTextDocument(vscode.Uri.file(path.join(ws, open)), { preview: false });
        result = { value: status || open ? null : config ? vscode.workspace.getConfiguration().inspect(config) ?? null : await vscode.commands.executeCommand(command, ...args) ?? null };
      } catch (e) {
        result = { error: String(e && e.message || e) };
      }
      fs.writeFileSync(path.join(dir, 'cmd.out.json'), JSON.stringify(result));
    }
    await sleep(200);
  }
}
