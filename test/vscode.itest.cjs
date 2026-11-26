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

    // Stash: made with git, then Apply, Show Diff and Pop through the Stash tab's commands.
    const aText = () => fs.readFileSync(path.join(ws, 'a.txt'), 'utf8');
    git('stash', 'push', '-m', 'itest stash', '--', 'a.txt');
    const stashHash = git('rev-parse', 'stash@{0}').trim();
    const stashCount = () => git('stash', 'list').split('\n').filter(Boolean).length;
    await vscode.commands.executeCommand('jbCommitPanel.stash.apply', { hash: stashHash });
    check('Apply Stash brings the changes back and keeps the stash', aText() === 'a\nb\n' && stashCount() === 1, [aText(), stashCount()]);
    git('checkout', '--', 'a.txt');
    await vscode.commands.executeCommand('jbCommitPanel.stash.showDiff', { hash: stashHash });
    await sleep(2000);
    const stashTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter((t) => t.label === 'stash@{0}  On main: itest stash'));
    check('Stash → Show Diff opens the diff window of the stash', stashTabs.length === 1, vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)));
    if (modal) await vscode.commands.executeCommand('workbench.action.closeModalEditor');
    await vscode.commands.executeCommand('jbCommitPanel.stash.pop', { hash: stashHash });
    check('Pop Stash applies it and removes it', aText() === 'a\nb\n' && stashCount() === 0, [aText(), stashCount()]);

    // Push… (⇧⌘K): the Push Commits dialog; its Push sends the branch to the remote (a bare repository).
    git('commit', '-q', '-m', 'itest push', '--', 'a.txt');
    const remoteDir = git('remote', 'get-url', 'origin').trim();
    const remoteRev = (ref) => {
      try {
        return cp.execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: remoteDir, encoding: 'utf8' }).trim();
      } catch {
        return '';
      }
    };
    const pushTabs = () => vscode.window.tabGroups.all.flatMap((g) =>
      g.tabs.filter((t) => t.label.startsWith('Push Commits to ')).map(() => g.viewColumn));
    await vscode.commands.executeCommand('jbCommitPanel.push');
    await sleep(2500);
    tabs = pushTabs();
    check('Push… opens the Push Commits dialog', tabs.length === 1, vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)));
    if (modal) check('…as a modal window', tabs[0] !== 1, tabs);
    const pushed = await vscode.commands.executeCommand('jbCommitPanel.pushDialog.push', {});
    await sleep(500);
    check('Push sends the branch to the remote and closes the dialog',
      pushed === true && remoteRev('main') === git('rev-parse', 'HEAD').trim() && pushTabs().length === 0, [pushed, remoteRev('main'), pushTabs()]);

    // Branches pane → Push… on a branch without an upstream: a new branch on the remote that it then
    // tracks; Push tags "All" takes the tags along.
    git('branch', 'itest-new', 'feat');
    git('tag', 'itest-tag', 'feat');
    await vscode.commands.executeCommand('jbCommitPanel.branch.push', { ref: 'itest-new', branchKind: 'local', current: false });
    await sleep(2000);
    check('Push… of another branch opens the dialog for it', pushTabs().length === 1, vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)));
    await vscode.commands.executeCommand('jbCommitPanel.pushDialog.push', { tags: 'all' });
    let upstream = '';
    try {
      upstream = git('rev-parse', '--abbrev-ref', 'itest-new@{upstream}').trim();
    } catch { /* none */ }
    check('A new branch is pushed and then tracks it', remoteRev('itest-new') === git('rev-parse', 'feat').trim() && upstream === 'origin/itest-new', [remoteRev('itest-new'), upstream]);
    check('Push tags: All pushes the tags', remoteRev('refs/tags/itest-tag') !== '', remoteRev('refs/tags/itest-tag'));

    // Log → Push All up to Here… on a branch the remote doesn't have: only up to that commit, then the
    // branch tracks the remote one. Not for a commit outside the current branch.
    git('checkout', '-q', '-b', 'itest-upto');
    git('commit', '-q', '--allow-empty', '-m', 'itest up to 1');
    const upTo = git('rev-parse', 'HEAD').trim();
    git('commit', '-q', '--allow-empty', '-m', 'itest up to 2');
    const outside = git('commit-tree', 'HEAD^{tree}', '-m', 'itest outside').trim();
    await vscode.commands.executeCommand('jbCommitPanel.log.pushUpTo', { hash: outside });
    await sleep(1000);
    check('Push All up to Here… on a commit outside the current branch opens nothing', pushTabs().length === 0, vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)));
    await vscode.commands.executeCommand('jbCommitPanel.log.pushUpTo', { hash: upTo });
    await sleep(2000);
    check('Push All up to Here… opens the Push dialog', pushTabs().length === 1, vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)));
    await vscode.commands.executeCommand('jbCommitPanel.pushDialog.push', {});
    await sleep(500);
    upstream = '';
    try {
      upstream = git('rev-parse', '--abbrev-ref', 'itest-upto@{upstream}').trim();
    } catch { /* none */ }
    check('Push All up to Here… pushes only up to that commit, then the branch tracks it',
      remoteRev('itest-upto') === upTo && upstream === 'origin/itest-upto' && pushTabs().length === 0, [remoteRev('itest-upto'), upTo, upstream]);
    git('checkout', '-q', 'main');

    // Show Diff with Working Tree (a branch) and Compare with Local (a commit): the diff window.
    const diffWindow = (title) => vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter((t) => t.label === title).map(() => g.viewColumn));
    fs.writeFileSync(path.join(ws, 'a.txt'), 'changed for the working-tree diff\n');
    await vscode.commands.executeCommand('jbCommitPanel.branch.diffWorkingTree', { ref: 'feat', branchKind: 'local', current: false });
    await sleep(2000);
    tabs = diffWindow('feat ↔ Working Tree');
    check('Show Diff with Working Tree opens the diff window', tabs.length === 1 && (!modal || tabs[0] !== 1), vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)));
    const firstHash = git('rev-list', '--max-parents=0', 'HEAD').trim();
    await vscode.commands.executeCommand('jbCommitPanel.log.compareLocal', { hash: firstHash });
    await sleep(1500);
    check('Compare with Local opens it for the commit', diffWindow(`${firstHash.slice(0, 8)} ↔ Working Tree`).length === 1, vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)));
    if (modal) await vscode.commands.executeCommand('workbench.action.closeModalEditor');
    git('checkout', '--', 'a.txt');

    // History edits from the Log, on a branch of their own (main has merges a rebase would flatten).
    const histBase = git('rev-parse', 'HEAD').trim();
    git('checkout', '-q', '-b', 'hist');
    const commitFile = (file, message) => {
      fs.writeFileSync(path.join(ws, file), `${file}\n`);
      git('add', file);
      git('commit', '-q', '-m', message);
      return git('rev-parse', 'HEAD').trim();
    };
    const h1 = commitFile('h1.txt', 'h1');
    const h2 = commitFile('h2.txt', 'h2');
    commitFile('h3.txt', 'h3');
    const subjects = (n) => git('log', `-${n}`, '--format=%s').trim().split('\n');
    const labels = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => `${g.viewColumn}:${t.label}`));
    const dialogTab = (name) => labels().find((t) => t.slice(t.indexOf(':') + 1).startsWith(name));

    let pending = vscode.commands.executeCommand('jbCommitPanel.log.editMessage', { hash: h2 });
    await sleep(2000);
    const messageTab = dialogTab('Edit Commit Message');
    check('Edit Commit Message… opens its dialog', messageTab && (!modal || !messageTab.startsWith('1:')), labels());
    await vscode.commands.executeCommand('jbCommitPanel.messageDialog.ok', 'h2 reworded\n\nwith a body');
    await pending;
    check('…and an older commit gets the new message (a rebase)', subjects(3).join() === 'h3,h2 reworded,h1' && !dialogTab('Edit Commit Message'), [subjects(3), labels()]);

    const [, h2b, h3b] = git('rev-list', '--reverse', `${h1}^..HEAD`).trim().split('\n');
    pending = vscode.commands.executeCommand('jbCommitPanel.log.interactiveRebase', { hash: h1 });
    await sleep(2000);
    const rebaseTab = dialogTab('Interactive Rebase from');
    check('Interactively Rebase from Here… opens its dialog', rebaseTab && (!modal || !rebaseTab.startsWith('1:')), labels());
    await vscode.commands.executeCommand('jbCommitPanel.rebaseDialog.start', [
      { hash: h1, action: 'pick', message: 'h1 and h2' }, { hash: h2b, action: 'squash' }, { hash: h3b, action: 'drop' },
    ]);
    await pending;
    check('…and its rebase squashes with a new message and drops',
      subjects(1)[0] === 'h1 and h2' && git('rev-parse', 'HEAD~1').trim() === histBase
      && fs.existsSync(path.join(ws, 'h2.txt')) && !fs.existsSync(path.join(ws, 'h3.txt')), [subjects(2)]);

    // Rebase Current Branch onto Selected stops on a conflict; Continue marks the resolved file and goes on.
    git('checkout', '-q', '-b', 'hist-base', histBase);
    fs.writeFileSync(path.join(ws, 'h1.txt'), 'theirs\n');
    git('add', 'h1.txt');
    git('commit', '-q', '-m', 'hist-base change');
    git('checkout', '-q', 'hist');
    await vscode.commands.executeCommand('jbCommitPanel.branch.rebaseOnto', { ref: 'hist-base', branchKind: 'local', current: false });
    await sleep(1500);
    const conflicted = git('diff', '--name-only', '--diff-filter=U').trim();
    check('Rebase onto a branch stops on the conflict', fs.existsSync(path.join(ws, '.git', 'rebase-merge')) && conflicted === 'h1.txt', conflicted);
    const conflictsTab = dialogTab('Conflicts');
    check('…and the Conflicts dialog opens by itself', conflictsTab && (!modal || !conflictsTab.startsWith('1:')), labels());
    fs.writeFileSync(path.join(ws, 'h1.txt'), 'resolved\n');
    await vscode.commands.executeCommand('jbCommitPanel.continueOperation');
    await sleep(1500);
    check('Continue finishes the rebase; the Conflicts dialog goes with the conflicts', !fs.existsSync(path.join(ws, '.git', 'rebase-merge'))
      && git('rev-parse', 'HEAD~1').trim() === git('rev-parse', 'hist-base').trim() && subjects(1)[0] === 'h1 and h2' && !dialogTab('Conflicts'),
    [subjects(3), labels()]);

    // Several commits selected in the Log: the menu gets their hashes, newest first like the Log.
    ['s1', 's2', 's3'].forEach((n) => commitFile(`${n}.txt`, n));
    const [s3, , s1] = git('rev-list', '-3', 'HEAD').trim().split('\n');
    await vscode.commands.executeCommand('jbCommitPanel.log.showDiff', { hash: s3, hashes: [s3, s1] });
    await sleep(2000);
    tabs = diffWindow('Changes in 2 commits');
    check('Show Diff of several commits opens their changes together', tabs.length === 1 && (!modal || tabs[0] !== 1), labels());
    if (modal) await vscode.commands.executeCommand('workbench.action.closeModalEditor');
    await vscode.commands.executeCommand('jbCommitPanel.log.compareVersions', { hash: s3, hashes: [s3, s1] });
    await sleep(2000);
    tabs = diffWindow(`${s1.slice(0, 8)} ↔ ${s3.slice(0, 8)}`);
    check('Compare Versions of two commits opens the diff from the lower one to the upper one', tabs.length === 1 && (!modal || tabs[0] !== 1), labels());
    if (modal) await vscode.commands.executeCommand('workbench.action.closeModalEditor');
    pending = vscode.commands.executeCommand('jbCommitPanel.log.squashCommits', { hash: s3, hashes: [s3, s1] });
    await sleep(2000);
    const squashTab = dialogTab('Squash Commits');
    check('Squash Commits… asks for the message in its dialog', squashTab && (!modal || !squashTab.startsWith('1:')), labels());
    await vscode.commands.executeCommand('jbCommitPanel.messageDialog.ok', 's1 and s3');
    await pending;
    check('…and makes one commit of them at the place of the oldest', subjects(3).join() === 's2,s1 and s3,h1 and h2'
      && git('show', '--name-only', '--format=', 'HEAD~1').trim().split('\n').join() === 's1.txt,s3.txt', subjects(3));
    const [t2, t13] = git('rev-list', '-2', 'HEAD').trim().split('\n');
    git('checkout', '-q', '-b', 'picked', 'hist-base');
    await vscode.commands.executeCommand('jbCommitPanel.log.cherryPick', { hash: t2, hashes: [t2, t13], merge: false });
    check('Cherry-Pick of several commits picks them oldest first', subjects(2).join() === 's2,s1 and s3', subjects(3));
    const [p2, p13] = git('rev-list', '-2', 'HEAD').trim().split('\n');
    await vscode.commands.executeCommand('jbCommitPanel.log.revertCommits', { hash: p2, hashes: [p2, p13], merge: false });
    check('Revert Commits reverts each of them, newest first', subjects(2).join() === 'Revert "s1 and s3",Revert "s2"'
      && !['s1.txt', 's2.txt', 's3.txt'].some((f) => fs.existsSync(path.join(ws, f))), subjects(4));

    // Fixup… on an older commit, then Commit and Rebase…: the change ends up in that commit.
    const fxBase = commitFile('fx1.txt', 'fx base');
    const fxOther = commitFile('fx2.txt', 'fx other');
    fs.writeFileSync(path.join(ws, 'fx1.txt'), 'fx1 fixed\n');
    await sleep(1500); // for the watcher
    await vscode.commands.executeCommand('jbCommitPanel.log.fixup', { hash: fxBase });
    await sleep(2000);
    check('Fixup… opens the commit dialog', dialogTabs().length === 1, labels());
    pending = vscode.commands.executeCommand('jbCommitPanel.commitDialog.commit', { message: 'fixup! fx base', paths: ['fx1.txt'], rebase: true });
    await sleep(2500);
    const fixupHash = git('rev-parse', 'HEAD').trim();
    const fixupRebaseTab = dialogTab('Interactive Rebase from');
    check('…its Commit and Rebase… commits "fixup! <subject>", then opens Interactive Rebase', subjects(1)[0] === 'fixup! fx base'
      && fixupRebaseTab && (!modal || !fixupRebaseTab.startsWith('1:')) && dialogTabs().length === 0, [subjects(3), labels()]);
    await vscode.commands.executeCommand('jbCommitPanel.rebaseDialog.start', [
      { hash: fxBase, action: 'pick' }, { hash: fixupHash, action: 'fixup' }, { hash: fxOther, action: 'pick' },
    ]);
    await pending;
    check('…and the rebase puts the change into the old commit', subjects(2).join() === 'fx other,fx base'
      && git('show', 'HEAD~1:fx1.txt') === 'fx1 fixed\n', subjects(3));

    // Merge into Current with conflicts: the Conflicts dialog by itself; Accept Theirs; Merge… in VS Code's
    // merge editor, which brings the dialog back when it closes; Accept Yours of the last one closes it.
    const text = (f) => fs.readFileSync(path.join(ws, f), 'utf8');
    const unresolved = () => git('diff', '--name-only', '--diff-filter=U').trim().split('\n').filter(Boolean).join();
    const edit = (f, t) => fs.writeFileSync(path.join(ws, f), t);
    edit('cf1.txt', 'one\n');
    edit('cf2.txt', 'two\n');
    git('add', 'cf1.txt', 'cf2.txt');
    git('commit', '-q', '-m', 'cf base');
    git('checkout', '-q', '-b', 'cf-theirs');
    edit('cf1.txt', 'theirs 1\n');
    edit('cf2.txt', 'theirs 2\n');
    git('commit', '-q', '-am', 'cf theirs');
    git('checkout', '-q', '-');
    edit('cf1.txt', 'ours 1\n');
    edit('cf2.txt', 'ours 2\n');
    git('commit', '-q', '-am', 'cf ours');
    await vscode.commands.executeCommand('jbCommitPanel.branch.merge', { ref: 'cf-theirs', branchKind: 'local', current: false });
    await sleep(1500);
    const mergeConflicts = dialogTab('Conflicts');
    check('Merge into Current with conflicts opens the Conflicts dialog', mergeConflicts && (!modal || !mergeConflicts.startsWith('1:'))
      && unresolved() === 'cf1.txt,cf2.txt', [labels(), unresolved()]);
    await vscode.commands.executeCommand('jbCommitPanel.conflictsDialog.accept', ['cf1.txt'], 'theirs');
    check('Accept Theirs takes their file and marks it resolved', text('cf1.txt') === 'theirs 1\n' && unresolved() === 'cf2.txt' && !!dialogTab('Conflicts'),
      [text('cf1.txt'), unresolved(), labels()]);
    await vscode.commands.executeCommand('jbCommitPanel.conflictsDialog.merge', 'cf2.txt');
    await sleep(2000);
    const isMergeTab = (t) => !!t.input && typeof t.input === 'object' && !!t.input.input1 && !!t.input.input2 && t.input.result?.fsPath === path.join(ws, 'cf2.txt');
    const mergeTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter(isMergeTab));
    check('Merge… opens the merge editor in place of the dialog', mergeTabs().length === 1 && !dialogTab('Conflicts'), labels());
    for (const t of mergeTabs()) await vscode.window.tabGroups.close(t);
    await sleep(2000);
    check('Closing the merge editor brings the dialog back, the file still in conflict', !!dialogTab('Conflicts') && unresolved() === 'cf2.txt', [labels(), unresolved()]);
    await vscode.commands.executeCommand('jbCommitPanel.conflictsDialog.accept', ['cf2.txt'], 'yours');
    await sleep(500);
    check('Accept Yours of the last file closes the dialog; the merge waits for its commit', text('cf2.txt') === 'ours 2\n' && unresolved() === ''
      && !dialogTab('Conflicts') && fs.existsSync(path.join(ws, '.git', 'MERGE_HEAD')), [text('cf2.txt'), unresolved(), labels()]);
    git('commit', '-q', '--no-edit');

    // The files menu of a commit in the Log: Compare with Local, Open Repository Version, Revert and
    // Cherry-Pick Selected Changes (into the working tree, nothing committed), Copy Path.
    edit('m1.txt', 'one\n');
    git('add', 'm1.txt');
    git('commit', '-q', '-m', 'm base');
    edit('m1.txt', 'two\n');
    git('commit', '-q', '-am', 'm change');
    const mChange = git('rev-parse', 'HEAD').trim();
    const mCtx = { key: mChange, paths: ['m1.txt'] };
    edit('m1.txt', 'local\n');
    await vscode.commands.executeCommand('jbCommitPanel.logFile.compareLocal', mCtx);
    await sleep(2000);
    tabs = diffWindow(`m1.txt: ${mChange.slice(0, 8)} ↔ Working Tree`);
    check('Compare with Local of a file of a commit opens the diff window against the working tree', tabs.length === 1 && (!modal || tabs[0] !== 1), labels());
    if (modal) await vscode.commands.executeCommand('workbench.action.closeModalEditor');
    edit('m1.txt', 'two\n');
    await vscode.commands.executeCommand('jbCommitPanel.logFile.openRevision', mCtx);
    await sleep(1000);
    const revDoc = vscode.window.activeTextEditor?.document;
    check('Open Repository Version opens the file as the commit has it', revDoc?.uri.scheme === 'jbcp-rev' && revDoc.getText() === 'two\n'
      && revDoc.uri.path.endsWith(`m1 (${mChange.slice(0, 8)}).txt`), [revDoc?.uri.toString(), revDoc?.getText()]);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await vscode.commands.executeCommand('jbCommitPanel.logFile.revert', mCtx);
    check('Revert Selected Changes undoes the change in the working tree, nothing is committed',
      text('m1.txt') === 'one\n' && git('rev-parse', 'HEAD').trim() === mChange, text('m1.txt'));
    git('checkout', '--', 'm1.txt');
    git('checkout', '-q', '-b', 'm-side', 'HEAD~1');
    await vscode.commands.executeCommand('jbCommitPanel.logFile.cherryPick', mCtx);
    check('Cherry-Pick Selected Changes makes the change on another branch, nothing is committed',
      text('m1.txt') === 'two\n' && git('rev-parse', 'HEAD').trim() !== mChange, text('m1.txt'));
    git('checkout', '--', 'm1.txt');
    git('checkout', '-q', '-');
    await vscode.commands.executeCommand('jbCommitPanel.logFile.copyPath', { key: mChange, paths: ['m1.txt', 'cf1.txt'] });
    const copied = await vscode.env.clipboard.readText();
    check('Copy Path copies the paths of the selected files', copied === 'm1.txt\ncf1.txt', copied);

    // Show History of a file, Compare with Branch… and Compare with Revision… (the first item of their pick).
    const aUri = vscode.Uri.file(path.join(ws, 'a.txt'));
    let historyError = '';
    await vscode.commands.executeCommand('jbCommitPanel.showHistory', aUri).then(undefined, (e) => (historyError = String(e)));
    check('Show History of a file runs', !historyError, historyError);
    const pickFirst = async (command) => {
      const before = new Set(labels());
      const pending = vscode.commands.executeCommand(command, aUri);
      // A new diff tab (one of the step before may still be open as a tab).
      const opened = () => labels().find((l) => !before.has(l) && / ↔ Working Tree$/.test(l) && l.includes('a.txt: '));
      // The pick shows once its list is ready (slower on a busy machine): accept until the diff window is there.
      for (let i = 0; i < 16 && !opened(); i++) {
        await sleep(500);
        await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
        await sleep(300);
      }
      await pending;
      await sleep(1000);
      return opened();
    };
    const byBranch = await pickFirst('jbCommitPanel.compareWithBranch');
    check('Compare with Branch… opens the diff window of the file against the working tree', !!byBranch && (!modal || !byBranch.startsWith('1:')), labels());
    if (modal) await vscode.commands.executeCommand('workbench.action.closeModalEditor');
    const byRevision = await pickFirst('jbCommitPanel.compareWithRevision');
    const lastA = git('log', '-1', '--format=%h', '--abbrev=8', '--', 'a.txt').trim();
    check('Compare with Revision… opens it for a commit of the file\'s history', !!byRevision && byRevision.endsWith(`a.txt: ${lastA} ↔ Working Tree`), [byRevision, lastA, labels()]);
    if (modal) await vscode.commands.executeCommand('workbench.action.closeModalEditor');

    // Commit Checks on TypeScript (built into VS Code). Optimize imports and Reformat code: the unused import
    // goes, the added line is formatted, an old line stays as it was. Check TODO and Analyze code stop a commit
    // (their question can't show in a test: no answer, no commit); with nothing to find they let it through.
    const none = { reformat: false, optimizeImports: false, cleanup: false, analyze: false, todo: false };
    const ts = 'checks.ts';
    const tsUri = vscode.Uri.file(path.join(ws, ts));
    const base = 'export const kept   =   1;\n\nexport function f(a: number) {\n  return a;\n}\n';
    fs.writeFileSync(path.join(ws, ts), base);
    git('add', ts);
    git('commit', '-q', '-m', 'checks base');
    /** Commits checks.ts from the dialog; `asked`: the question the checks asked (in a test VS Code refuses to show it). */
    const commitWith = async (message, checks) => {
      await sleep(1500); // for the watcher
      await vscode.commands.executeCommand('jbCommitPanel.commit');
      await sleep(1500);
      const head = git('rev-parse', 'HEAD').trim();
      let asked = '';
      await vscode.commands.executeCommand('jbCommitPanel.commitDialog.commit', { message, paths: [ts], checks })
        .then(undefined, (e) => (asked = String(e?.message ?? e)));
      await sleep(500);
      if (dialogTabs().length) await vscode.commands.executeCommand(modal ? 'workbench.action.closeModalEditor' : 'workbench.action.closeActiveEditor');
      return { committed: git('rev-parse', 'HEAD').trim() !== head, asked };
    };
    fs.writeFileSync(path.join(ws, ts), `import { join } from 'node:path';\n${base}export const added={x:1,y:2};\n`);
    const formatted = await commitWith('checks', { ...none, reformat: true, optimizeImports: true });
    const committed = git('show', `HEAD:${ts}`);
    check('Optimize imports and Reformat code change only what the commit adds (TypeScript not started before)', formatted.committed
      && !committed.includes('import ') && committed.includes('export const added = { x: 1, y: 2 };') && committed.includes('export const kept   =   1;'),
      [committed, formatted.asked]);

    fs.writeFileSync(path.join(ws, ts), `${committed}// TODO: later\n`);
    const todo = await commitWith('todo', { ...none, todo: true });
    check('Check TODO stops a commit that adds a TODO, asking first', !todo.committed && todo.asked.includes('Found 1 TODO item in the changed lines'), todo);

    fs.writeFileSync(path.join(ws, ts), `${committed}export const bad: number = 'x';\n`);
    // TypeScript reports the problems of files open in editors only.
    await vscode.window.showTextDocument(tsUri);
    for (let i = 0; i < 60 && !vscode.languages.getDiagnostics(tsUri).length; i++) await sleep(250);
    const bad = await commitWith('bad', { ...none, analyze: true });
    check('Analyze code stops a commit with an error in the file, asking first', !bad.committed && bad.asked.includes('Code analysis found 1 error'),
      [bad, vscode.languages.getDiagnostics(tsUri).map((d) => d.message)]);

    fs.writeFileSync(path.join(ws, ts), `${committed}export const good = 2;\n`);
    const good = await commitWith('good', { ...none, reformat: true, optimizeImports: true, analyze: true, todo: true });
    check('…and with nothing to find, all of them let the commit through', good.committed && !good.asked,
      [good, subjects(2), vscode.languages.getDiagnostics(tsUri).map((d) => d.message)]);

    // The small things. Forms answer through jbCommitPanel.formDialog.ok (as their OK would).
    /** Runs a command that asks in a form, answers it; returns the form's tab as it was open. */
    const withForm = async (command, arg, title, values) => {
      const formPending = vscode.commands.executeCommand(command, ...(arg === undefined ? [] : [arg]));
      await sleep(1500);
      const tab = dialogTab(title);
      await vscode.commands.executeCommand('jbCommitPanel.formDialog.ok', values);
      await formPending;
      await sleep(500);
      return tab;
    };
    git('reset', '-q', '--hard');
    git('clean', '-qfd');
    fs.writeFileSync(path.join(ws, 'ki.txt'), 'staged\n');
    git('add', 'ki.txt');
    fs.writeFileSync(path.join(ws, 'ki.txt'), 'staged\nand not\n');
    await sleep(1500); // for the watcher
    const stashForm = await withForm('jbCommitPanel.stashChanges', undefined, 'Stash Changes', { message: 'itest keep', keepIndex: true });
    check('Stash Changes… asks in its form; Keep index leaves the staged change staged', !!stashForm && (!modal || !stashForm.startsWith('1:'))
      && git('stash', 'list').includes('itest keep') && git('diff', '--cached', '--name-only').trim() === 'ki.txt' && text('ki.txt') === 'staged\n',
      [stashForm, labels(), git('stash', 'list'), git('status', '--porcelain')]);
    git('reset', '-q', '--hard');
    await sleep(1500);
    const unstashForm = await withForm('jbCommitPanel.stash.branch', { hash: git('rev-parse', 'stash@{0}').trim() }, 'Unstash Changes',
      { branch: '', pop: true, index: true });
    check('Unstash As… with Pop stash and Reinstate index: staged again, the rest in the file, the stash gone', !!unstashForm
      && git('diff', '--cached', '--name-only').trim() === 'ki.txt' && text('ki.txt') === 'staged\nand not\n' && !git('stash', 'list').includes('itest keep'),
      [unstashForm, git('status', '--porcelain'), git('stash', 'list')]);
    git('reset', '-q', '--hard');

    git('tag', 'itest-push-tag');
    await vscode.commands.executeCommand('jbCommitPanel.tag.push', { ref: 'itest-push-tag', branchKind: 'tag' });
    check('Push Tag… sends the tag to the only remote', remoteRev('refs/tags/itest-push-tag') === git('rev-parse', 'itest-push-tag').trim(),
      remoteRev('refs/tags/itest-push-tag'));

    const originUrl = git('remote', 'get-url', 'origin').trim();
    const editForm = await withForm('jbCommitPanel.remote.edit', { remote: 'origin' }, 'Edit Remote', { name: 'itest-origin', url: originUrl });
    const renamedRemote = git('remote').trim();
    await withForm('jbCommitPanel.remote.edit', { remote: 'itest-origin' }, 'Edit Remote', { name: 'origin', url: originUrl });
    check('Edit Remote… renames a remote in its form (and back)', !!editForm && renamedRemote === 'itest-origin' && git('remote').trim() === 'origin',
      [editForm, renamedRemote, git('remote')]);

    fs.writeFileSync(path.join(ws, 'a.txt'), 'patched\n');
    fs.writeFileSync(path.join(ws, 'patch-new.txt'), 'new in the patch\n');
    await sleep(1500); // for the watcher
    await vscode.commands.executeCommand('jbCommitPanel.ctx.copyPatch', { webviewSection: 'file', path: 'a.txt', paths: ['a.txt', 'patch-new.txt'] });
    const copiedPatch = await vscode.env.clipboard.readText();
    check('Copy as Patch to Clipboard: the changes of the selected files, a new one as new', copiedPatch.includes('diff --git a/a.txt b/a.txt')
      && copiedPatch.includes('+patched') && copiedPatch.includes('new file mode') && copiedPatch.includes('+new in the patch'), copiedPatch.slice(0, 400));
    git('checkout', '-q', '--', 'a.txt');
    fs.rmSync(path.join(ws, 'patch-new.txt'));
    let applyAsked = '';
    await vscode.commands.executeCommand('jbCommitPanel.applyPatchFromClipboard').then(undefined, (e) => (applyAsked = String(e?.message ?? e)));
    check('Apply Patch from Clipboard… asks first (the question can\'t show in a test)', applyAsked.includes('Apply the patch from the clipboard?'), applyAsked);

    const aFile = vscode.Uri.file(path.join(ws, 'a.txt'));
    const blameOn = () => vscode.workspace.getConfiguration('git').get('blame.editorDecoration.enabled');
    const blameBefore = blameOn();
    await vscode.commands.executeCommand('jbCommitPanel.annotate', aFile);
    await sleep(500);
    const blameAfter = blameOn();
    await vscode.commands.executeCommand('jbCommitPanel.annotate', aFile);
    await sleep(500);
    check('Annotate with Git Blame shows the file and turns VS Code\'s blame on (and off again)', blameAfter !== blameBefore && blameOn() === blameBefore
      && vscode.window.activeTextEditor?.document.uri.fsPath === aFile.fsPath, [blameBefore, blameAfter, blameOn()]);
    let localHistoryError = '';
    await vscode.commands.executeCommand('jbCommitPanel.localHistory.show', aFile).then(undefined, (e) => (localHistoryError = String(e)));
    check('Local History › Show History runs', !localHistoryError, localHistoryError);

    // Edit in Interactive Rebase: the rebase stops after that commit (HEAD is it), Continue goes on.
    git('reset', '-q', '--hard');
    const e1 = commitFile('e1.txt', 'e1');
    const e2 = commitFile('e2.txt', 'e2');
    const editPending = vscode.commands.executeCommand('jbCommitPanel.log.interactiveRebase', { hash: e1 });
    await sleep(2500);
    await vscode.commands.executeCommand('jbCommitPanel.rebaseDialog.start', [{ hash: e1, action: 'edit' }, { hash: e2, action: 'pick' }]);
    await editPending;
    await sleep(1000);
    const amendFile = path.join(ws, '.git', 'rebase-merge', 'amend');
    const stopped = fs.existsSync(amendFile) && fs.readFileSync(amendFile, 'utf8').trim() === git('rev-parse', 'HEAD').trim()
      && subjects(1)[0] === 'e1';
    check('Edit in Interactive Rebase stops the rebase after that commit', stopped, [subjects(2), fs.existsSync(amendFile)]);
    await vscode.commands.executeCommand('jbCommitPanel.continueOperation');
    await sleep(1000);
    check('…and Continue (nothing changed) finishes it', !fs.existsSync(path.join(ws, '.git', 'rebase-merge')) && subjects(2).join() === 'e2,e1',
      subjects(3));

    // Update Project…, Pull…, Merge… (their forms) and the Git Branches popup. New commits reach the remote
    // from another clone.
    git('checkout', '-q', 'main');
    git('reset', '-q', '--hard');
    const elsewhere = `${ws}-elsewhere`;
    cp.execFileSync('git', ['clone', '-q', remoteDir, elsewhere]);
    const there = (...args) => cp.execFileSync('git', args, { cwd: elsewhere, encoding: 'utf8' });
    there('config', 'user.email', 'itest@example.com');
    there('config', 'user.name', 'Itest');
    there('config', 'commit.gpgsign', 'false');
    const pushThere = (file) => {
      fs.writeFileSync(path.join(elsewhere, file), `${file}\n`);
      there('add', '-A');
      there('commit', '-q', '-m', `elsewhere ${file}`);
      there('push', '-q', 'origin', 'HEAD:main');
      return there('rev-parse', 'HEAD').trim();
    };
    const inHead = (hash) => cp.spawnSync('git', ['merge-base', '--is-ancestor', hash, 'HEAD'], { cwd: ws }).status === 0;
    const parents = () => git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length - 1;
    const up1 = pushThere('up1.txt');
    await sleep(500);
    const updateForm = await withForm('jbCommitPanel.updateProject', undefined, 'Update Project', { mode: 'merge' });
    check('Update Project… asks Merge or Rebase in its form; Merge brings the new commits of the upstream', !!updateForm && inHead(up1),
      [updateForm, subjects(3)]);
    const up2 = pushThere('up2.txt');
    const pullForm = await withForm('jbCommitPanel.pull', undefined, 'Pull to main',
      { from: 'origin/main', rebase: true, ffOnly: false, noFf: false, squash: false, noCommit: false });
    check('Pull… with --rebase puts the local commits on top of the pulled ones', !!pullForm && inHead(up2) && parents() === 1, [pullForm, subjects(3)]);
    git('checkout', '-q', '-b', 'mg');
    commitFile('mg.txt', 'mg work');
    git('checkout', '-q', 'main');
    await sleep(1000);
    const mergeForm = await withForm('jbCommitPanel.merge', undefined, 'Merge into main',
      { branch: 'mg', ffOnly: false, noFf: true, squash: false, noCommit: false, unrelated: false, message: 'Merge mg in' });
    check('Merge… with --no-ff and a message makes that merge commit', !!mergeForm && subjects(1)[0] === 'Merge mg in' && parents() === 2,
      [mergeForm, subjects(2), parents()]);
    const popup = vscode.commands.executeCommand('jbCommitPanel.branches');
    await sleep(1500);
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem'); // the first item: Update Project…
    await sleep(1500);
    const fromPopup = dialogTab('Update Project');
    await vscode.commands.executeCommand('jbCommitPanel.formDialog.ok', { mode: 'merge' });
    await popup;
    check('The Git Branches popup starts with Update Project…', !!fromPopup, labels());

    // Log: where a commit is (the Log loads up to it), the users of the User filter, Go To Hash/Branch/Tag
    // and Select Period, as the Log's webview asks for them.
    const logMsg = (m) => vscode.commands.executeCommand('jbCommitPanel.log.message', m);
    const noFilter = { text: '', regex: false, matchCase: false };
    const order = git('log', '--date-order', '--format=%H', '--branches', '--remotes', '--tags', 'HEAD', '--').trim().split('\n');
    const rootCommit = git('rev-list', '--max-parents=0', 'HEAD').trim().split('\n')[0];
    let out = await logMsg({ type: 'logLocate', requestId: 7, filter: noFilter, hash: rootCommit, label: 'root' });
    check('Log: where a commit is in the log, by commit date as JB sorts it', out[0]?.type === 'logLocated' && out[0].requestId === 7
      && out[0].index === order.indexOf(rootCommit) && out[0].index > 0, [out, order.length]);
    out = await logMsg({ type: 'logLocate', requestId: 8, filter: { ...noFilter, users: ['Nobody At All'] }, hash: rootCommit, label: 'root' });
    check('…−1 when the filters leave it out (no waiting for the notification)', out[0]?.index === -1, out);
    out = await logMsg({ type: 'logUsersRequest' });
    check('Log: the users for the User filter, "me" among them', out[0]?.type === 'logUsers' && out[0].me === git('config', 'user.name').trim()
      && out[0].users.includes(out[0].me), out);
    const goTo = logMsg({ type: 'logGoTo' });
    await sleep(1200);
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    out = await goTo;
    check('Log: Go To Hash/Branch/Tag takes a branch from the list to its commit', out[0]?.type === 'logNavigate' && out[0].to === 'self'
      && out[0].hash === git('rev-parse', `${out[0].label}^{commit}`).trim(), out);
    const period = logMsg({ type: 'logPick', kind: 'date', filter: noFilter });
    await sleep(1500);
    const periodTab = dialogTab('Select Period');
    await vscode.commands.executeCommand('jbCommitPanel.formDialog.ok', { since: '', until: '' });
    await sleep(1200);
    const askedAgain = dialogTab('Select Period');
    await vscode.commands.executeCommand('jbCommitPanel.formDialog.ok', { since: '2026-01-01', until: '' });
    out = await period;
    check('Log: Select Period asks for the dates again without any, then filters since the one given', !!periodTab && !!askedAgain
      && out[0]?.type === 'logPicked' && out[0].filter.since === '2026-01-01' && !out[0].filter.until && out[0].filter.dateLabel === 'Since 2026-01-01',
    [periodTab, askedAgain, out]);
  } catch (e) {
    check('no exceptions', false, String(e?.stack ?? e));
  } finally {
    git('reset', '-q');
    fs.writeFileSync(process.env.JBCP_ITEST_OUT, JSON.stringify(checks, null, 1));
  }
};
