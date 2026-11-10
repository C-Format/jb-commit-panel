// Runs inside an isolated VS Code started by test/vscode.run.mjs (--extensionTestsPath).
// Drives the real extension through its commands and writes the results to JBCP_ITEST_OUT.
const vscode = require('vscode');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async () => {
  const modal = process.env.JBCP_ITEST_MODE === 'modal';
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const checks = [];
  const check = (label, ok, detail) => checks.push({ label, ok: !!ok, detail });
  const dialogTabs = () => vscode.window.tabGroups.all.flatMap((g) =>
    g.tabs.filter((t) => t.label === 'Commit Changes').map(() => g.viewColumn));
  const git = (...args) => cp.execFileSync('git', args, { cwd: ws, encoding: 'utf8' });

  try {
    await vscode.extensions.getExtension('DrFormat.jb-commit-panel').activate();
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(ws, 'a.txt')));
    await vscode.commands.executeCommand('jbCommitPanel.localChanges.focus');
    await sleep(3000);

    await vscode.commands.executeCommand('jbCommitPanel.commit');
    await sleep(2500);
    let tabs = dialogTabs();
    check('Commit… opens one Commit Changes editor', tabs.length === 1, tabs);
    if (modal) check('…in its own (modal) group, not over a.txt', tabs[0] !== 1, tabs);
    else check('…as a tab of the active group (useModal off)', tabs[0] === 1, tabs);

    await vscode.commands.executeCommand('jbCommitPanel.ctx.commitFile', { webviewSection: 'file', path: 'a.txt', group: 'changes' });
    await sleep(1500);
    tabs = dialogTabs();
    check('Commit File… again reuses the open dialog', tabs.length === 1, tabs);

    await vscode.commands.executeCommand('jbCommitPanel.ctx.addToVcs', { webviewSection: 'file', path: 'new.txt', group: 'unversioned' });
    await sleep(1500);
    const status = git('status', '--porcelain');
    check('Add to VCS stages the unversioned file', /^A {2}new\.txt$/m.test(status), status);
    check('Add to VCS leaves the dialog open', dialogTabs().length === 1, dialogTabs());

    await vscode.commands.executeCommand('workbench.action.closeModalEditor');
    await sleep(800);
    tabs = dialogTabs();
    if (modal) check('closeModalEditor closes it (it really is modal)', tabs.length === 0, tabs);
    else check('closeModalEditor leaves the tab alone', tabs.length === 1, tabs);

    // Log → Show Diff: the diff window of a commit, titled "<hash> <subject>".
    const head = git('rev-parse', 'HEAD').trim();
    const diffTabs = () => vscode.window.tabGroups.all.flatMap((g) =>
      g.tabs.filter((t) => t.label === `${head.slice(0, 8)}  init`).map(() => g.viewColumn));
    await vscode.commands.executeCommand('jbCommitPanel.log.showDiff', { hash: head });
    await sleep(2500);
    tabs = diffTabs();
    check('Log → Show Diff opens the diff window of the commit', tabs.length === 1, vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)));
    if (modal) {
      check('…as a modal window', tabs[0] !== 1, tabs);
      await vscode.commands.executeCommand('workbench.action.closeModalEditor');
      await sleep(800);
      check('…that closes like one', diffTabs().length === 0, diffTabs());
    }

    // Several selected rows: the menu gets all their paths.
    await vscode.commands.executeCommand('jbCommitPanel.ctx.addToVcs', {
      webviewSection: 'file', path: 'm1.txt', group: 'unversioned', paths: ['m1.txt', 'm2.txt'], multi: true, selection: true,
    });
    const multiStatus = git('status', '--porcelain');
    check('A menu action on a multi-selection takes every selected file', /^A {2}m1\.txt$/m.test(multiStatus) && /^A {2}m2\.txt$/m.test(multiStatus), multiStatus);

    // Log actions that need no confirmation, through their context-menu commands. Revert and
    // cherry-pick refuse to run over staged changes, and Add to VCS above staged new.txt.
    git('reset', '-q');
    const branch = () => git('symbolic-ref', '--short', 'HEAD').trim();
    const subject = () => git('log', '-1', '--format=%s').trim();
    const featHash = git('rev-parse', 'feat').trim();
    await vscode.commands.executeCommand('jbCommitPanel.branch.checkout', { ref: 'feat', branchKind: 'local', current: false });
    check('Checkout switches to the branch (local changes kept)', branch() === 'feat' && fs.readFileSync(path.join(ws, 'a.txt'), 'utf8') === 'a\nb\n', branch());
    await vscode.commands.executeCommand('jbCommitPanel.branch.checkout', { ref: 'main', branchKind: 'local', current: false });
    await vscode.commands.executeCommand('jbCommitPanel.branch.merge', { ref: 'feat', branchKind: 'local', current: false });
    check('Merge into Current Branch', branch() === 'main' && fs.existsSync(path.join(ws, 'feat.txt')), subject());
    await vscode.commands.executeCommand('jbCommitPanel.log.revert', { hash: featHash, merge: false });
    check('Revert Commit', subject() === 'Revert "feat work"' && !fs.existsSync(path.join(ws, 'feat.txt')), subject());
    await vscode.commands.executeCommand('jbCommitPanel.log.cherryPick', { hash: featHash });
    check('Cherry-Pick', subject() === 'feat work' && fs.existsSync(path.join(ws, 'feat.txt')), subject());
    await vscode.commands.executeCommand('jbCommitPanel.ctx.addToGitignore', { webviewSection: 'file', path: 'junk.log', group: 'unversioned' });
    const ignore = fs.existsSync(path.join(ws, '.gitignore')) ? fs.readFileSync(path.join(ws, '.gitignore'), 'utf8') : '';
    check('Add to .gitignore', ignore === '/junk.log\n' && !/junk\.log/.test(git('status', '--porcelain')), ignore);
  } catch (e) {
    check('no exceptions', false, String(e?.stack ?? e));
  } finally {
    git('reset', '-q');
    fs.writeFileSync(process.env.JBCP_ITEST_OUT, JSON.stringify(checks, null, 1));
  }
};
