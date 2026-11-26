// Integration test for src/git.ts against a throwaway repository.
// Run: npm test   (bundles this file with esbuild and runs it in Node)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  autosquashSteps, combineChanges, filesWithConflictMarkers, Git, type LogQuery, parseLineHistory, parseStatus, rebaseTodo, squashSteps,
} from '../src/git';
import { findTodos, formatBlocks, guessIndentation, linesNotIn } from '../src/checkText';
import { messageProblems, messageRules, squashMessage } from '../src/shared/messages';
import type { FileEntry } from '../src/shared/protocol';

const git = new Git('git');
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

async function main() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-test-')));
  try {
    sh(root, 'init', '-q', '-b', 'main');
    sh(root, 'config', 'user.email', 'test@example.com');
    sh(root, 'config', 'user.name', 'Test');
    sh(root, 'config', 'commit.gpgsign', 'false');
    write(root, 'a.txt', 'a1\n');
    write(root, 'b.txt', 'b1\n');
    write(root, 'dir/c.txt', 'c1\n');
    write(root, 'gone.txt', 'gone\n');
    write(root, 'old name.txt', 'rename me\n');
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', 'init');
    const gitDir = await git.gitDir(root);

    // Before the change set: head info.
    const head = await git.head(root);
    assert.equal(head.branch, 'main');
    assert.match(head.short ?? '', /^[0-9a-f]{7,}$/);

    // Working tree changes of every kind.
    write(root, 'a.txt', 'a2\n');                 // modified, unstaged
    write(root, 'b.txt', 'b2\n'); sh(root, 'add', 'b.txt'); // modified, staged
    fs.unlinkSync(path.join(root, 'gone.txt'));     // deleted, unstaged
    sh(root, 'mv', 'old name.txt', 'new name.txt');  // renamed (staged), name with space
    write(root, 'new[1].txt', 'glob chars\n');       // unversioned, glob characters
    write(root, 'dir/c.txt', 'c2\n');               // modified, not selected

    let files = await git.status(root);
    const byPath = new Map(files.map((f) => [f.path, f]));
    assert.equal(byPath.get('a.txt')?.kind, 'modified');
    assert.equal(byPath.get('b.txt')?.kind, 'modified');
    assert.equal(byPath.get('gone.txt')?.kind, 'deleted');
    assert.equal(byPath.get('new name.txt')?.kind, 'renamed');
    assert.equal(byPath.get('new name.txt')?.origPath, 'old name.txt');
    assert.equal(byPath.get('new[1].txt')?.kind, 'unversioned');
    assert.equal(byPath.get('new[1].txt')?.group, 'unversioned');

    // HEAD content lookup.
    assert.equal((await git.showHead(root, 'a.txt', 1e6))?.toString(), 'a1\n');
    assert.equal(await git.showHead(root, 'nope.txt', 1e6), null);

    // Commit a selection; dir/c.txt and the staged b.txt must stay uncommitted.
    const pick = ['a.txt', 'gone.txt', 'new name.txt', 'new[1].txt'].map((p) => byPath.get(p)!);
    await git.commit(root, gitDir, { message: 'partial', amend: false, files: pick });
    const committed = sh(root, 'show', '--name-status', '--format=', 'HEAD').trim().split('\n').sort();
    assert.deepEqual(committed, ['A\tnew[1].txt', 'D\tgone.txt', 'M\ta.txt', 'R100\told name.txt\tnew name.txt']);
    files = await git.status(root);
    assert.deepEqual(files.map((f) => `${f.kind}:${f.path}`), ['modified:b.txt', 'modified:dir/c.txt']);
    assert.equal(sh(root, 'diff', '--cached', '--name-only').trim(), 'b.txt', 'b.txt is still staged');

    // Amend: add dir/c.txt to the last commit, new message.
    await git.commit(root, gitDir, { message: 'partial (amended)', amend: true, files: [files[1]] });
    assert.equal(sh(root, 'log', '-1', '--format=%s').trim(), 'partial (amended)');
    assert.equal(sh(root, 'rev-list', '--count', 'HEAD').trim(), '2');
    assert.equal(await git.lastCommitMessage(root), 'partial (amended)');

    // Amend message only (no files).
    await git.commit(root, gitDir, { message: 'message only', amend: true, files: [] });
    assert.equal(sh(root, 'log', '-1', '--format=%s').trim(), 'message only');
    assert.ok(sh(root, 'show', '--name-only', '--format=', 'HEAD').includes('dir/c.txt'));
    assert.equal(sh(root, 'diff', '--cached', '--name-only').trim(), 'b.txt', 'staged b.txt untouched by amend');

    // Commit dialog options: sign-off and another author.
    write(root, 'dir/c.txt', 'c3\n');
    files = await git.status(root);
    await git.commit(root, gitDir, {
      message: 'signed',
      amend: false,
      files: files.filter((f) => f.path === 'dir/c.txt'),
      signOff: true,
      author: 'Other Person <other@example.com>',
    });
    assert.equal(sh(root, 'log', '-1', '--format=%an <%ae>').trim(), 'Other Person <other@example.com>');
    assert.match(sh(root, 'log', '-1', '--format=%B'), /^Signed-off-by: Test <test@example.com>$/m);
    assert.equal(sh(root, 'diff', '--cached', '--name-only').trim(), 'b.txt', 'staged b.txt still not committed');
    assert.deepEqual((await git.recentMessages(root, 2)).map((m) => m.split('\n')[0]), ['signed', 'message only']);

    // Add to VCS: an unversioned file becomes added (moves to Changes); glob characters are literal.
    write(root, 'later[1].txt', 'later\n');
    write(root, 'later1.txt', 'not me\n');
    await git.add(root, ['later[1].txt']);
    files = await git.status(root);
    assert.equal(files.find((f) => f.path === 'later[1].txt')?.kind, 'added');
    assert.equal(files.find((f) => f.path === 'later[1].txt')?.group, 'changes');
    assert.equal(files.find((f) => f.path === 'later1.txt')?.kind, 'unversioned');
    fs.unlinkSync(path.join(root, 'later1.txt'));
    sh(root, 'rm', '-q', '--cached', 'later[1].txt');
    fs.unlinkSync(path.join(root, 'later[1].txt'));

    // Rollback: modified (staged), added, deleted.
    write(root, 'added.txt', 'x\n'); sh(root, 'add', 'added.txt');
    fs.unlinkSync(path.join(root, 'a.txt'));
    files = await git.status(root);
    await git.rollback(root, files);
    files = await git.status(root);
    assert.deepEqual(files.map((f) => `${f.kind}:${f.path}`), ['unversioned:added.txt']);
    assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'b1\n');
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'a2\n');

    // Merge conflict shows up in its own group.
    sh(root, 'checkout', '-q', '-b', 'other');
    write(root, 'a.txt', 'other\n'); sh(root, 'commit', '-q', '-am', 'other');
    sh(root, 'checkout', '-q', 'main');
    write(root, 'a.txt', 'mine\n'); sh(root, 'commit', '-q', '-am', 'mine');
    try { sh(root, 'merge', '-q', 'other'); } catch { /* conflict expected */ }
    files = await git.status(root);
    assert.equal(files.find((f) => f.path === 'a.txt')?.group, 'conflicts');
    write(root, 'a.txt', 'resolved\n');
    await git.commit(root, gitDir, { message: 'merge', amend: false, files: files.filter((f) => f.path === 'a.txt') });
    assert.equal(sh(root, 'rev-list', '--parents', '-n1', 'HEAD').trim().split(' ').length, 3, 'merge commit');

    // Log. History now: init → "message only" → "signed" → ("other" | "mine") → "merge".
    sh(root, 'tag', '-a', 'v1', '-m', 'release 1');
    const refs = await git.refs(root);
    assert.equal(refs.head.branch, 'main');
    assert.deepEqual(refs.local.map((b) => b.name).sort(), ['main', 'other']);
    assert.equal(refs.tags.find((t) => t.name === 'v1')?.hash, refs.head.hash, 'annotated tag peeled to its commit');

    const all = (await git.log(root, { count: 100 })).commits;
    assert.deepEqual(all.map((c) => c.subject).filter((s) => s !== 'mine' && s !== 'other'), ['merge', 'signed', 'message only', 'init']);
    assert.equal(all.length, 6);
    const pos = new Map(all.map((c, i) => [c.hash, i]));
    for (const c of all) for (const p of c.parents) assert.ok(pos.get(p)! > pos.get(c.hash)!, 'children before parents');
    assert.equal(all[0].parents.length, 2);
    assert.ok(all[0].refs.includes('HEAD -> main') && all[0].refs.includes('tag: v1'), all[0].refs.join());
    assert.equal(all.find((c) => c.subject === 'signed')?.author, 'Other Person');

    const page1 = await git.log(root, { count: 3 });
    const page2 = await git.log(root, { count: 3, skip: 3 });
    assert.ok(page1.hasMore && !page2.hasMore);
    assert.deepEqual([...page1.commits, ...page2.commits].map((c) => c.hash), all.map((c) => c.hash), 'pages');

    const subjects = async (q: Partial<LogQuery>) => (await git.log(root, { count: 100, ...q })).commits.map((c) => c.subject);
    assert.deepEqual(await subjects({ text: 'SIGNED' }), ['signed']);
    assert.deepEqual(await subjects({ text: 'SIGNED', matchCase: true }), []);
    assert.deepEqual(await subjects({ text: 'm.ne', regex: true }), ['mine']);
    assert.deepEqual(await subjects({ text: 'm.ne' }), [], 'not a regex unless asked');
    assert.deepEqual(await subjects({ authors: ['Other Person'] }), ['signed']);
    assert.equal((await subjects({ authors: ['Other Person', 'Test'] })).length, 6, 'several users: commits of any of them');
    const mine = all.find((c) => c.subject === 'mine')!;
    assert.deepEqual(await subjects({ text: mine.hash.slice(0, 8) }), ['mine'], 'hash prefix');
    assert.deepEqual(await subjects({ refs: ['other'] }), ['other', 'signed', 'message only', 'init']);
    assert.equal((await subjects({ refs: ['other', 'main'] })).length, 6, 'several branches');
    assert.deepEqual(await subjects({ paths: ['dir/c.txt'] }), ['signed', 'message only', 'init']);
    // Graph Options: by commit date (default) the merge's first parent comes first, the newer one; topologically
    // the merged branch comes right below the merge (JB style "incoming commits first").
    assert.deepEqual(await subjects({ refs: ['main'] }), ['merge', 'mine', 'other', 'signed', 'message only', 'init']);
    assert.deepEqual(await subjects({ refs: ['main'], order: 'topo' }), ['merge', 'other', 'mine', 'signed', 'message only', 'init']);
    assert.deepEqual(await subjects({ refs: ['main'], firstParent: true }), ['merge', 'mine', 'signed', 'message only', 'init']);
    assert.ok(!(await subjects({ noMerges: true })).includes('merge'), 'no merges');
    // Where a commit is in the log as filtered (the Log loads up to it), −1 when the filters leave it out.
    assert.equal(await git.logIndex(root, {}, mine.hash), all.findIndex((c) => c.hash === mine.hash));
    assert.equal(await git.logIndex(root, { refs: ['main'], order: 'topo' }, mine.hash), 2);
    assert.equal(await git.logIndex(root, { refs: ['other'] }, mine.hash), -1, 'not on that branch');
    assert.equal(await git.logIndex(root, { authors: ['Other Person'] }, mine.hash), -1, 'not that user');

    const signed = all.find((c) => c.subject === 'signed')!;
    const details = await git.commitDetails(root, all[0].hash);
    assert.equal(details.message, 'merge');
    assert.equal(details.parents.length, 2);
    assert.deepEqual(await git.commitChanges(root, signed.hash, signed.parents[0]), [{ path: 'dir/c.txt', kind: 'modified', group: 'changes' }]);
    const initial = all.at(-1)!;
    assert.deepEqual((await git.commitChanges(root, initial.hash, undefined)).map((f) => `${f.kind}:${f.path}`),
      ['added:a.txt', 'added:b.txt', 'added:dir/c.txt', 'added:gone.txt', 'added:old name.txt']);
    const messageOnly = all.find((c) => c.subject === 'message only')!;
    const renamed = (await git.commitChanges(root, messageOnly.hash, initial.hash)).find((f) => f.kind === 'renamed');
    assert.deepEqual(renamed, { path: 'new name.txt', origPath: 'old name.txt', kind: 'renamed', group: 'changes' });
    assert.deepEqual((await git.branchesContaining(root, signed.hash)).sort(), ['main', 'other']);
    assert.deepEqual((await git.authors(root)).sort(), ['Other Person', 'Test']);
    assert.equal((await git.showFile(root, 'v1', 'a.txt', 1e6))?.toString(), 'resolved\n');

    // Branch and commit actions of the Log.
    assert.equal(await git.isValidBranchName(root, 'feature/x'), true);
    assert.equal(await git.isValidBranchName(root, 'bad name'), false);
    assert.equal(await git.isValidBranchName(root, '-x'), false);
    await git.createBranch(root, 'topic', signed.hash, false);
    assert.equal(sh(root, 'rev-parse', 'topic').trim(), signed.hash);
    assert.equal((await git.refs(root)).head.branch, 'main', 'created without checkout');
    await git.renameBranch(root, 'topic', 'topic2');
    await git.checkout(root, 'topic2');
    assert.equal((await git.refs(root)).head.branch, 'topic2');
    write(root, 'topic.txt', 'topic\n');
    sh(root, 'add', 'topic.txt');
    sh(root, 'commit', '-q', '-m', 'topic work');
    const topicHash = sh(root, 'rev-parse', 'HEAD').trim();
    await git.checkout(root, 'main');
    await assert.rejects(git.deleteBranch(root, 'topic2', false), 'not merged: refused');
    await git.cherryPick(root, [topicHash]);
    assert.equal(sh(root, 'log', '-1', '--format=%s').trim(), 'topic work');
    await git.revert(root, [sh(root, 'rev-parse', 'HEAD').trim()]);
    assert.equal(fs.existsSync(path.join(root, 'topic.txt')), false, 'revert removed the file');
    await git.revert(root, [all[0].hash], true); // the merge commit, against its first parent
    assert.match(sh(root, 'log', '-1', '--format=%s').trim(), /^Revert "merge"/);
    await git.merge(root, 'topic2');
    assert.equal(fs.readFileSync(path.join(root, 'topic.txt'), 'utf8'), 'topic\n');
    await git.deleteBranch(root, 'topic2', false);
    await git.createTag(root, 'v2', 'HEAD');
    assert.equal(sh(root, 'rev-parse', 'v2').trim(), sh(root, 'rev-parse', 'HEAD').trim());
    assert.match((await git.formatPatch(root, ['HEAD'])).toString(), /^From [0-9a-f]{40} /);
    const before = sh(root, 'rev-parse', 'HEAD~1').trim();
    await git.reset(root, before, 'soft');
    assert.equal(sh(root, 'rev-parse', 'HEAD').trim(), before);
    assert.ok(sh(root, 'diff', '--cached', '--name-only').trim().length > 0, 'soft reset keeps the changes staged');
    sh(root, 'commit', '-q', '-m', 'again');
    await git.checkoutDetached(root, before);
    assert.equal((await git.refs(root)).head.branch, null, 'detached');
    await git.checkout(root, 'main');
    assert.equal(await git.aheadOfUpstream(root, 'main'), null, 'no upstream');
    assert.equal(await git.isPushed(root, before), false);
    assert.deepEqual(await git.conflicts(root), []);

    // Stash.
    write(root, 'a.txt', 'stash me\n');
    write(root, 'b.txt', 'keep me\n');
    write(root, 'loose.txt', 'untracked\n');
    assert.deepEqual(await git.stashList(root), []);
    await git.stashPush(root, { message: 'only a', paths: ['a.txt'] });
    let stashes = await git.stashList(root);
    assert.equal(stashes.length, 1);
    assert.equal(stashes[0].ref, 'stash@{0}');
    assert.match(stashes[0].message, /^On main: only a$/);
    assert.deepEqual((await git.stashFiles(root, stashes[0])).map((f) => `${f.kind}:${f.path}`), ['modified:a.txt']);
    assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'keep me\n', 'other files untouched');
    assert.notEqual(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'stash me\n', 'a.txt stashed away');
    await git.stashPush(root, { message: 'with untracked', paths: ['b.txt', 'loose.txt'], includeUntracked: true });
    stashes = await git.stashList(root);
    assert.equal(stashes.length, 2);
    assert.equal(stashes[0].parents.length, 3, 'untracked commit');
    assert.deepEqual((await git.stashFiles(root, stashes[0])).map((f) => `${f.kind}:${f.path}`), ['modified:b.txt', 'unversioned:loose.txt']);
    assert.equal(fs.existsSync(path.join(root, 'loose.txt')), false);
    await git.stashApply(root, 'stash@{0}', false);
    assert.equal(fs.readFileSync(path.join(root, 'loose.txt'), 'utf8'), 'untracked\n');
    assert.equal((await git.stashList(root)).length, 2, 'apply keeps the stash');
    await git.stashDrop(root, 'stash@{0}');
    await git.stashApply(root, 'stash@{0}', true);
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'stash me\n');
    assert.equal((await git.stashList(root)).length, 0, 'pop removes it');
    await git.stashPush(root, { message: 'to a branch' });
    await git.stashBranch(root, 'from-stash', 'stash@{0}');
    assert.equal((await git.refs(root)).head.branch, 'from-stash');
    assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'keep me\n');
    await git.stashPush(root, { includeUntracked: true });
    await git.stashClear(root);
    assert.deepEqual(await git.stashList(root), []);

    // Push: what a branch would send to a remote (a bare repository), then pushing it.
    sh(root, 'checkout', '-q', 'main');
    const remoteDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-remote-')));
    const cloneDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-clone-')));
    try {
      sh(remoteDir, 'init', '-q', '--bare');
      assert.deepEqual(await git.remotes(root), []);
      await git.addRemote(root, 'origin', remoteDir);
      assert.deepEqual(await git.remotes(root), ['origin']);
      assert.equal(await git.upstreamOf(root, 'main'), null);

      // Nothing on the remote yet: every commit goes, the branch is new there.
      let out = await git.outgoing(root, 'main', 'origin', 'main');
      const mainHash = sh(root, 'rev-parse', 'main').trim();
      assert.equal(out.isNew, true);
      assert.equal(out.tip, mainHash);
      assert.equal(out.commits[0].hash, mainHash);
      assert.equal(out.commits.at(-1)!.parents.length, 0, 'down to the first commit');
      assert.equal(out.base, null);
      assert.ok((await git.rangeChanges(root, null, mainHash)).every((f) => f.kind === 'added'), 'from an empty tree');

      await git.push(root, 'origin', 'refs/heads/main:refs/heads/main', { setUpstream: true });
      assert.deepEqual(await git.upstreamOf(root, 'main'), { remote: 'origin', branch: 'main' });
      assert.deepEqual(await git.remoteBranches(root, 'origin'), ['main']);
      out = await git.outgoing(root, 'main', 'origin', 'main');
      assert.equal(out.isNew, false);
      assert.deepEqual(out.commits, []);

      // Two new commits: newest first, and the files of both together.
      write(root, 'push1.txt', 'one\n');
      sh(root, 'add', 'push1.txt');
      sh(root, 'commit', '-q', '-m', 'push one');
      write(root, 'a.txt', 'pushed\n');
      sh(root, 'commit', '-q', '-a', '-m', 'push two');
      out = await git.outgoing(root, 'main', 'origin', 'main');
      assert.deepEqual(out.commits.map((c) => c.subject), ['push two', 'push one']);
      assert.equal(out.base, sh(root, 'rev-parse', 'origin/main').trim());
      assert.deepEqual((await git.rangeChanges(root, out.base, out.tip)).map((f) => `${f.kind}:${f.path}`).sort(),
        ['added:push1.txt', 'modified:a.txt']);

      // Push tags "Current Branch": the annotated tags on the pushed commits.
      sh(root, 'tag', '-a', 'v-push', '-m', 'release', 'HEAD~1');
      sh(root, 'tag', 'light', 'HEAD');
      assert.deepEqual(await git.annotatedTagsAt(root, new Set(out.commits.map((c) => c.hash))), ['v-push']);

      // Another branch name on the remote: new there, only what no remote branch has yet.
      out = await git.outgoing(root, 'main', 'origin', 'renamed');
      assert.equal(out.isNew, true);
      assert.deepEqual(out.commits.map((c) => c.subject), ['push two', 'push one']);
      assert.equal(out.base, sh(root, 'rev-parse', 'origin/main').trim());

      // The remote went its own way: only our side counts; after a rebase onto it the push goes through.
      sh(cloneDir, 'clone', '-q', remoteDir, '.');
      sh(cloneDir, 'config', 'user.email', 'other@example.com');
      sh(cloneDir, 'config', 'user.name', 'Other');
      sh(cloneDir, 'config', 'commit.gpgsign', 'false');
      write(cloneDir, 'theirs.txt', 'theirs\n');
      sh(cloneDir, 'add', 'theirs.txt');
      sh(cloneDir, 'commit', '-q', '-m', 'theirs');
      sh(cloneDir, 'push', '-q', 'origin', 'main');
      sh(root, 'fetch', '-q', 'origin');
      out = await git.outgoing(root, 'main', 'origin', 'main');
      assert.deepEqual(out.commits.map((c) => c.subject), ['push two', 'push one']);
      assert.ok(!(await git.rangeChanges(root, out.base, out.tip)).some((f) => f.path === 'theirs.txt'), 'not their changes');
      await assert.rejects(git.push(root, 'origin', 'refs/heads/main:refs/heads/main'), /rejected|fetch first|non-fast-forward/);
      write(root, 'dirty.txt', 'local change\n');
      sh(root, 'add', 'dirty.txt');
      await git.rebase(root, 'refs/remotes/origin/main');
      assert.equal(fs.readFileSync(path.join(root, 'dirty.txt'), 'utf8'), 'local change\n', 'autostash keeps local changes');
      sh(root, 'reset', '-q', '--', 'dirty.txt');
      fs.unlinkSync(path.join(root, 'dirty.txt'));
      out = await git.outgoing(root, 'main', 'origin', 'main');
      assert.deepEqual(out.commits.map((c) => c.subject), ['push two', 'push one']);
      assert.equal(out.base, sh(root, 'rev-parse', 'origin/main').trim(), 'on top of theirs now');
      await git.push(root, 'origin', 'refs/heads/main:refs/heads/main');
      assert.equal(sh(remoteDir, 'rev-parse', 'main').trim(), sh(root, 'rev-parse', 'main').trim());

      // Force push with lease: refused while our idea of the remote is stale.
      sh(cloneDir, 'pull', '-q', '--rebase', 'origin', 'main');
      write(cloneDir, 'theirs.txt', 'theirs 2\n');
      sh(cloneDir, 'commit', '-q', '-a', '-m', 'theirs 2');
      sh(cloneDir, 'push', '-q', 'origin', 'main');
      sh(root, 'commit', '-q', '--amend', '-m', 'push two (amended)');
      await assert.rejects(git.push(root, 'origin', 'refs/heads/main:refs/heads/main', { forceWithLease: true }), /stale info|rejected/);

      // Push All up to Here: a branch new on the remote goes only up to its older commit, then tracks it
      // (push -u does nothing for a hash as the source).
      sh(root, 'checkout', '-q', '--no-track', '-b', 'partial', 'origin/main');
      write(root, 'partial1.txt', '1\n');
      sh(root, 'add', 'partial1.txt');
      sh(root, 'commit', '-q', '-m', 'partial one');
      const partialOne = sh(root, 'rev-parse', 'HEAD').trim();
      write(root, 'partial2.txt', '2\n');
      sh(root, 'add', 'partial2.txt');
      sh(root, 'commit', '-q', '-m', 'partial two');
      out = await git.outgoing(root, 'partial', 'origin', 'partial', 1000, partialOne);
      assert.equal(out.isNew, true);
      assert.equal(out.tip, partialOne);
      assert.deepEqual(out.commits.map((c) => c.subject), ['partial one']);
      assert.equal(out.base, sh(root, 'rev-parse', 'origin/main').trim());
      assert.deepEqual((await git.rangeChanges(root, out.base, out.tip)).map((f) => `${f.kind}:${f.path}`), ['added:partial1.txt']);
      await git.push(root, 'origin', `${partialOne}:refs/heads/partial`, { setUpstream: true });
      assert.equal(sh(remoteDir, 'rev-parse', 'partial').trim(), partialOne, 'only up to that commit');
      assert.equal(await git.upstreamOf(root, 'partial'), null, 'push -u of a hash sets no upstream');
      await git.setUpstream(root, 'partial', 'origin', 'partial');
      assert.deepEqual(await git.upstreamOf(root, 'partial'), { remote: 'origin', branch: 'partial' });
      out = await git.outgoing(root, 'partial', 'origin', 'partial');
      assert.deepEqual(out.commits.map((c) => c.subject), ['partial two'], 'the rest is still to push');
      out = await git.outgoing(root, 'partial', 'origin', 'partial', 1000, partialOne);
      assert.deepEqual(out.commits, [], 'nothing up to a pushed commit');
      sh(root, 'checkout', '-q', 'main');
    } finally {
      fs.rmSync(remoteDir, { recursive: true, force: true });
      fs.rmSync(cloneDir, { recursive: true, force: true });
    }

    // History edits: the range from a commit, the rebase todo, interactive rebase without an editor,
    // rewording HEAD, and rebases / merges / cherry-picks that stop on conflicts.
    const hist = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-hist-')));
    try {
      const h = (...args: string[]) => sh(hist, ...args);
      h('init', '-q', '-b', 'main');
      h('config', 'user.email', 'test@example.com');
      h('config', 'user.name', 'Test');
      h('config', 'commit.gpgsign', 'false');
      const commit = (file: string, text: string, message: string) => {
        write(hist, file, text);
        h('add', file);
        h('commit', '-q', '-m', message);
        return h('rev-parse', 'HEAD').trim();
      };
      const subjects = () => h('log', '--format=%s').trim().split('\n');
      const histDir = await git.gitDir(hist);
      const c1 = commit('a.txt', 'a1\n', 'one');
      const c2 = commit('b.txt', 'b1\n', 'two');
      const c3 = commit('c.txt', 'c1\n', 'three\n\nbody of three');
      const c4 = commit('a.txt', 'a2\n', 'four');

      let range = await git.historyFrom(hist, c2);
      assert.ok(range);
      assert.equal(range.base, c1);
      assert.deepEqual(range.commits.map((c) => c.hash), [c2, c3, c4], 'oldest first');
      assert.equal(range.messages[c3], 'three\n\nbody of three');
      assert.deepEqual(range.pushed, []);
      assert.equal(range.hasMerges, false);
      assert.equal((await git.historyFrom(hist, c1))?.base, null, 'from the first commit');
      h('branch', 'elsewhere', c1);
      h('checkout', '-q', 'elsewhere');
      commit('x.txt', 'x\n', 'not on main');
      const notOnMain = h('rev-parse', 'HEAD').trim();
      h('checkout', '-q', 'main');
      assert.equal(await git.historyFrom(hist, notOnMain), null, 'not in the history of HEAD');

      const saved: string[] = [];
      assert.deepEqual(rebaseTodo([
        { hash: 'A', action: 'pick' }, { hash: 'B', action: 'reword', message: 'B2' }, { hash: 'C', action: 'squash' },
        { hash: 'D', action: 'drop' }, { hash: 'E', action: 'fixup' }, { hash: 'F', action: 'pick' },
      ], (m) => {
        saved.push(m);
        return `/tmp/it's ${saved.length}`;
      }), ['pick A', 'pick B', 'fixup C', 'drop D', 'fixup E', `exec git commit --amend --only --allow-empty -F '/tmp/it'\\''s 1'`, 'pick F']);
      assert.deepEqual(saved, ['B2']);
      assert.throws(() => rebaseTodo([{ hash: 'A', action: 'squash' }], () => ''), /nothing before it/);

      // Reword an older commit; local changes survive (autostash).
      write(hist, 'b.txt', 'local change\n');
      await git.rewriteHistory(hist, histDir, c1, [
        { hash: c2, action: 'reword', message: 'two (reworded)\n\nwith a body' }, { hash: c3, action: 'pick' }, { hash: c4, action: 'pick' },
      ]);
      assert.deepEqual(subjects(), ['four', 'three', 'two (reworded)', 'one']);
      assert.equal(h('log', '-1', '--format=%B', 'HEAD~2').trim(), 'two (reworded)\n\nwith a body');
      assert.equal(fs.readFileSync(path.join(hist, 'b.txt'), 'utf8'), 'local change\n');
      assert.equal(await git.operationState(hist, histDir), null);
      h('checkout', '-q', '--', 'b.txt');

      // Reorder, squash with a new message, drop.
      range = (await git.historyFrom(hist, h('rev-parse', 'HEAD~2').trim()))!;
      const [t2, t3, t4] = range.commits.map((c) => c.hash);
      await git.rewriteHistory(hist, histDir, range.base, [
        { hash: t3, action: 'pick', message: 'three and two' }, { hash: t2, action: 'squash' }, { hash: t4, action: 'drop' },
      ]);
      assert.deepEqual(subjects(), ['three and two', 'one']);
      assert.equal(fs.readFileSync(path.join(hist, 'a.txt'), 'utf8'), 'a1\n', 'four is dropped');
      assert.ok(fs.existsSync(path.join(hist, 'b.txt')) && fs.existsSync(path.join(hist, 'c.txt')), 'the squashed changes stay');

      // Reword HEAD: what is staged stays staged.
      write(hist, 'staged.txt', 's\n');
      h('add', 'staged.txt');
      await git.rewordHead(hist, 'three + two');
      assert.equal(subjects()[0], 'three + two');
      assert.match(h('status', '--porcelain'), /^A {2}staged\.txt$/m);
      h('reset', '-q');
      fs.unlinkSync(path.join(hist, 'staged.txt'));

      // A rebase that stops on a conflict: its state, then Continue after resolving.
      h('checkout', '-q', '-b', 'side', 'HEAD~1');
      commit('a.txt', 'side\n', 'side change');
      h('checkout', '-q', 'main');
      commit('a.txt', 'main\n', 'main change');
      await assert.rejects(git.rebase(hist, 'side'));
      let op = await git.operationState(hist, histDir);
      assert.deepEqual([op?.kind, op?.branch, op?.target, op?.step, op?.total], ['rebase', 'main', 'side', 2, 2]);
      assert.deepEqual(await git.conflicts(hist), ['a.txt']);
      assert.deepEqual(await filesWithConflictMarkers(hist, ['a.txt']), ['a.txt']);
      write(hist, 'a.txt', 'resolved\n');
      assert.deepEqual(await filesWithConflictMarkers(hist, ['a.txt']), []);
      await git.add(hist, ['a.txt']);
      await git.continueOperation(hist, 'rebase');
      assert.equal(await git.operationState(hist, histDir), null);
      assert.deepEqual(subjects(), ['main change', 'three + two', 'side change', 'one']);

      // Merge and cherry-pick conflicts: their state, then Abort.
      h('checkout', '-q', '-b', 'other', 'HEAD~2');
      const otherHash = commit('a.txt', 'other\n', 'other change');
      h('checkout', '-q', 'main');
      await assert.rejects(git.merge(hist, 'other'));
      op = await git.operationState(hist, histDir);
      assert.deepEqual([op?.kind, op?.branch, op?.target], ['merge', 'main', 'other']);
      await git.abortOperation(hist, 'merge');
      assert.equal(await git.operationState(hist, histDir), null);
      await assert.rejects(git.cherryPick(hist, [otherHash]));
      op = await git.operationState(hist, histDir);
      assert.deepEqual([op?.kind, op?.target, op?.subject], ['cherry-pick', otherHash.slice(0, 8), 'other change']);
      await git.abortOperation(hist, 'cherry-pick');
      assert.equal(await git.operationState(hist, histDir), null);

      // Skip: a rebase of "other" onto main stops on its only commit; skipping it finishes the rebase.
      await assert.rejects(git.rebase(hist, 'main', 'other'));
      assert.equal((await git.operationState(hist, histDir))?.branch, 'other');
      await git.skipRebaseCommit(hist);
      assert.equal(await git.operationState(hist, histDir), null);
      assert.equal(h('rev-parse', 'other').trim(), h('rev-parse', 'main').trim());

      // Show Diff with Working Tree: the tracked files that differ from a revision, staged or not.
      write(hist, 'a.txt', 'working\n');
      write(hist, 'staged-new.txt', 'n\n');
      h('add', 'staged-new.txt');
      write(hist, 'untracked.txt', 'u\n');
      assert.deepEqual((await git.workingTreeChanges(hist, 'side')).map((f) => `${f.kind}:${f.path}`).sort(),
        ['added:b.txt', 'added:c.txt', 'added:staged-new.txt', 'modified:a.txt']);
    } finally {
      fs.rmSync(hist, { recursive: true, force: true });
    }

    await severalCommits();
    await conflictsDialog();
    await commitFilesMenu();
    await fileHistory();
    await partialCommit();
    await commitChecks();
    messageHints();
    await smallThings();
    await rebaseEdit();
    await branchTracking();

    // Parser edge cases.
    assert.deepEqual(parseStatus(''), []);
    assert.deepEqual(parseStatus('AD x\0'), []);

    console.log('git tests passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Several commits selected in the Log: details, their changes together, cherry-pick, revert, drop, squash. */
async function severalCommits(): Promise<void> {
  // The changes of commits together, case by case (no repository needed).
  const F = (kind: FileEntry['kind'], p: string, origPath?: string): FileEntry => ({ path: p, kind, group: 'changes', ...(origPath ? { origPath } : {}) });
  const zipped = combineChanges([
    { hash: 'c1', parent: 'p', files: [F('deleted', 'x'), F('added', 'a'), F('renamed', 'r2', 'r1'), F('modified', 'm')] },
    { hash: 'c2', parent: 'c1', files: [F('added', 'x'), F('renamed', 'a2', 'a'), F('deleted', 'r2'), F('deleted', 'd')] },
    { hash: 'c3', parent: 'c2', files: [F('renamed', 'd', 'm')] },
  ]);
  assert.deepEqual(zipped.files.map((f) => `${f.kind}:${f.origPath ? `${f.origPath}→` : ''}${f.path}`),
    ['added:a2', 'modified:d', 'deleted:m', 'deleted:r1', 'modified:x']);
  assert.deepEqual(zipped.revs, {
    a2: { rev: 'c2' }, // added, then moved
    d: { parent: 'c1', rev: 'c3' }, // deleted, then another file moved onto it
    m: { parent: 'p', rev: 'c3' }, // changed, then moved away
    r1: { parent: 'p', rev: 'c2' }, // moved, then deleted
    x: { parent: 'p', rev: 'c2' }, // deleted, then back
  });
  // Autosquash, like git: after the commit with that subject (or hash, or a subject it starts),
  // after its earlier fixups; repeated prefixes point at the first commit; no target: stays.
  const auto = autosquashSteps([
    { hash: 'a1', subject: 'Add feature' }, { hash: 'b2', subject: 'Other' }, { hash: 'c3', subject: 'fixup! Add feature' },
    { hash: 'd4d4d4d4', subject: 'Third' }, { hash: 'e5', subject: 'squash! Other' }, { hash: 'f6', subject: 'fixup! fixup! Add feature' },
    { hash: 'a7', subject: 'fixup! d4d4' }, { hash: 'b8', subject: 'squash! Nothing like it' }, { hash: 'c9', subject: 'fixup! Thi' },
  ]);
  assert.deepEqual(auto.map((st) => `${st.action} ${st.hash}`),
    ['pick a1', 'fixup c3', 'fixup f6', 'pick b2', 'squash e5', 'pick d4d4d4d4', 'fixup a7', 'fixup c9', 'pick b8']);
  assert.equal(squashMessage(['Add feature\n\nbody', 'squash! Add feature\n\nmore', 'fixup! Add feature', 'Add feature\n\nbody', 'Other']),
    'Add feature\n\nbody\n\nmore\n\nOther', 'autosquash subjects out, repeats once');

  assert.deepEqual(squashSteps(['A', 'B', 'C', 'D', 'E'], new Set(['E', 'B', 'D']), 'B+D+E'), [
    { hash: 'A', action: 'pick' }, { hash: 'B', action: 'pick', message: 'B+D+E' },
    { hash: 'D', action: 'fixup' }, { hash: 'E', action: 'fixup' }, { hash: 'C', action: 'pick' },
  ], 'into the oldest; the commit between them goes after it');

  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-multi-')));
  try {
    const m = (...args: string[]) => sh(repo, ...args);
    m('init', '-q', '-b', 'main');
    m('config', 'user.email', 'test@example.com');
    m('config', 'user.name', 'Test');
    m('config', 'commit.gpgsign', 'false');
    const commit = (files: Record<string, string | null>, message: string) => {
      for (const [file, text] of Object.entries(files)) {
        if (text === null) fs.rmSync(path.join(repo, file));
        else write(repo, file, text);
      }
      m('add', '-A');
      m('commit', '-q', '-m', message);
      return m('rev-parse', 'HEAD').trim();
    };
    const subjects = () => m('log', '--format=%s').trim().split('\n');
    const gitDir = await git.gitDir(repo);
    const k1 = commit({ 'keep.txt': 'k\n', 'old.txt': 'old file, long enough to be seen as moved\n', 'mod.txt': 'm1\n', 'tmp.txt': 't\n' }, 'base');
    const k2 = commit({ 'new.txt': 'n1\n', 'mod.txt': 'm2\n' }, 'add new, change mod');
    m('mv', 'old.txt', 'moved.txt');
    const k3 = commit({ 'new.txt': 'n2\n', 'tmp.txt': null }, 'move old, change new, delete tmp');
    const k4 = commit({ 'gone.txt': 'g\n' }, 'add gone');
    const k5 = commit({ 'gone.txt': null, 'moved.txt': 'old file, long enough to be seen as moved\nand changed\n' }, 'delete gone, change moved');

    const details = await git.commitsDetails(repo, [k5, k3, k2]);
    assert.deepEqual(details.map((d) => d.hash), [k5, k3, k2], 'in the order asked');
    assert.equal(details[1].message, 'move old, change new, delete tmp');
    assert.deepEqual(details[0].parents, [k4]);

    const all = await git.combinedChanges(repo, await git.commitsDetails(repo, [k2, k3, k4, k5]));
    assert.deepEqual(all.files.map((f) => `${f.kind}:${f.origPath ? `${f.origPath}→` : ''}${f.path}`),
      ['modified:mod.txt', 'renamed:old.txt→moved.txt', 'added:new.txt', 'deleted:tmp.txt'], 'gone.txt came and went');
    assert.deepEqual(all.revs['moved.txt'], { parent: k2, rev: k5 });
    assert.deepEqual(all.revs['new.txt'], { rev: k3 });
    assert.deepEqual(all.revs['mod.txt'], { parent: k1, rev: k2 });
    const apart = await git.combinedChanges(repo, await git.commitsDetails(repo, [k2, k4]));
    assert.deepEqual(apart.files.map((f) => `${f.kind}:${f.path}`), ['added:gone.txt', 'modified:mod.txt', 'added:new.txt'], 'not one after another');

    // Cherry-pick several commits, oldest first; a conflict stops it, Continue picks the rest.
    m('checkout', '-q', '-b', 'pick', k1);
    commit({ 'mod.txt': 'X\n' }, 'conflicting');
    await assert.rejects(git.cherryPick(repo, [k2, k4]));
    let op = await git.operationState(repo, gitDir);
    assert.deepEqual([op?.kind, op?.target], ['cherry-pick', k2.slice(0, 8)]);
    write(repo, 'mod.txt', 'resolved\n');
    await git.add(repo, ['mod.txt']);
    await git.continueOperation(repo, 'cherry-pick');
    assert.equal(await git.operationState(repo, gitDir), null);
    assert.deepEqual(subjects(), ['add gone', 'add new, change mod', 'conflicting', 'base'], 'the rest picked after Continue');

    // Revert several commits, newest first, a merge among them (-m 1 is fine for the others).
    m('checkout', '-q', 'main');
    m('checkout', '-q', '-b', 'side', k5);
    commit({ 'side.txt': 's\n' }, 'side file');
    m('checkout', '-q', 'main');
    const mainFile = commit({ 'main.txt': 'm\n' }, 'main file');
    m('merge', '-q', '--no-ff', '--no-edit', 'side');
    const merge = m('rev-parse', 'HEAD').trim();
    await git.revert(repo, [merge, mainFile], true);
    assert.deepEqual(subjects().slice(0, 2), ['Revert "main file"', `Revert "Merge branch 'side'"`]);
    assert.ok(!fs.existsSync(path.join(repo, 'side.txt')) && !fs.existsSync(path.join(repo, 'main.txt')));

    // Drop and squash commits that aren't next to each other (what Drop Commits / Squash Commits run).
    m('reset', '-q', '--hard', k5);
    const [l1, l2, l3, l4] = ['l1', 'l2', 'l3', 'l4'].map((n) => commit({ [`${n}.txt`]: `${n}\n` }, n));
    await git.rewriteHistory(repo, gitDir, k5, [
      { hash: l1, action: 'drop' }, { hash: l2, action: 'pick' }, { hash: l3, action: 'drop' }, { hash: l4, action: 'pick' },
    ]);
    assert.deepEqual(subjects().slice(0, 3), ['l4', 'l2', 'delete gone, change moved']);
    assert.ok(!fs.existsSync(path.join(repo, 'l1.txt')) && !fs.existsSync(path.join(repo, 'l3.txt')));
    commit({ 'l5.txt': 'l5\n' }, 'l5');
    const range = (await git.historyFrom(repo, m('rev-parse', 'HEAD~2').trim()))!;
    assert.deepEqual(range.commits.map((c) => c.subject), ['l2', 'l4', 'l5']);
    const [n2, , n5] = range.commits.map((c) => c.hash);
    await git.rewriteHistory(repo, gitDir, range.base, squashSteps(range.commits.map((c) => c.hash), new Set([n5, n2]), 'l2 and l5\n\nsquashed'));
    assert.deepEqual(subjects().slice(0, 3), ['l4', 'l2 and l5', 'delete gone, change moved']);
    assert.equal(m('log', '-1', '--format=%B', 'HEAD~1').trim(), 'l2 and l5\n\nsquashed');
    assert.deepEqual(m('show', '--name-only', '--format=', 'HEAD~1').trim().split('\n'), ['l2.txt', 'l5.txt']);

    // Fixup… then Commit and Rebase…: the fixup! commit goes under its target and into it.
    write(repo, 'l2.txt', 'l2 fixed\n');
    const fixupHash = commit({}, 'fixup! l2 and l5');
    const fromTarget = (await git.historyFrom(repo, m('rev-parse', 'HEAD~2').trim()))!;
    const plan = autosquashSteps(fromTarget.commits);
    assert.deepEqual(plan.map((st) => `${st.action} ${fromTarget.commits.find((c) => c.hash === st.hash)!.subject}`),
      ['pick l2 and l5', 'fixup fixup! l2 and l5', 'pick l4']);
    assert.equal(plan[1].hash, fixupHash);
    await git.rewriteHistory(repo, gitDir, fromTarget.base, plan);
    assert.deepEqual(subjects().slice(0, 3), ['l4', 'l2 and l5', 'delete gone, change moved']);
    assert.equal(m('show', 'HEAD~1:l2.txt'), 'l2 fixed\n', 'the change is in the old commit now');
    assert.equal(m('log', '-1', '--format=%B', 'HEAD~1').trim(), 'l2 and l5\n\nsquashed', 'its message stays');
    assert.equal(await git.autosquashByDefault(repo), false);
    m('config', 'rebase.autoSquash', 'true');
    assert.equal(await git.autosquashByDefault(repo), true);
    assert.equal(await git.isInHead(repo, k3), true);
    assert.equal(await git.isInHead(repo, m('rev-parse', 'pick').trim()), false);

    // Several commits as one patch file, oldest first.
    const patch = (await git.formatPatch(repo, [k2, k4])).toString();
    assert.ok(patch.indexOf('add new, change mod') < patch.indexOf('add gone') && (patch.match(/^From [0-9a-f]{40} /gm) ?? []).length === 2, patch.slice(0, 200));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/** Conflicts dialog: what each side of a conflict has, and accepting one side (kept or deleted). */
async function conflictsDialog(): Promise<void> {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-conflicts-')));
  try {
    const c = (...args: string[]) => sh(repo, ...args);
    /** A git command that stops on conflicts, without its advice in the test output. */
    const stops = (...args: string[]) => assert.throws(() => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }), args.join(' '));
    c('init', '-q', '-b', 'main');
    c('config', 'user.email', 'test@example.com');
    c('config', 'user.name', 'Test');
    c('config', 'commit.gpgsign', 'false');
    const read = (rel: string) => (fs.existsSync(path.join(repo, rel)) ? fs.readFileSync(path.join(repo, rel)) : null);
    const bin = (n: number) => Buffer.from([0, 1, 2, n, 0, 255]);
    write(repo, 'both.txt', 'base\n');
    write(repo, 'del-ours.txt', 'x\n');
    write(repo, 'del-theirs.txt', 'y\n');
    fs.writeFileSync(path.join(repo, 'pic.bin'), bin(0));
    c('add', '-A');
    c('commit', '-q', '-m', 'base');
    c('checkout', '-q', '-b', 'other');
    write(repo, 'both.txt', 'theirs\n');
    write(repo, 'del-ours.txt', 'x theirs\n');
    fs.unlinkSync(path.join(repo, 'del-theirs.txt'));
    fs.writeFileSync(path.join(repo, 'pic.bin'), bin(3));
    write(repo, 'new.txt', 'theirs new\n');
    c('add', '-A');
    c('commit', '-q', '-m', 'theirs');
    c('checkout', '-q', 'main');
    write(repo, 'both.txt', 'ours\n');
    fs.unlinkSync(path.join(repo, 'del-ours.txt'));
    write(repo, 'del-theirs.txt', 'y ours\n');
    fs.writeFileSync(path.join(repo, 'pic.bin'), bin(2));
    write(repo, 'new.txt', 'ours new\n');
    c('add', '-A');
    c('commit', '-q', '-m', 'ours');
    stops('merge', '-q', 'other');

    const files = await git.conflictFiles(repo);
    const flags = (f: { base: boolean; ours: boolean; theirs: boolean; binary: boolean }) =>
      `${f.base ? 'B' : '-'}${f.ours ? 'O' : '-'}${f.theirs ? 'T' : '-'}${f.binary ? ' binary' : ''}`;
    assert.deepEqual(files.map((f) => `${f.path} ${flags(f)}`), [
      'both.txt BOT', 'del-ours.txt B-T', 'del-theirs.txt BO-', 'new.txt -OT', 'pic.bin BOT binary',
    ]);
    const op = await git.operationState(repo, path.join(repo, '.git'));
    assert.equal(op?.kind, 'merge');
    assert.equal(op?.message, "Merge branch 'other'", 'the merge message without its "# Conflicts" lines');

    const pick = (...names: string[]) => files.filter((f) => names.includes(f.path));
    await git.acceptConflicts(repo, pick('both.txt', 'new.txt'), 'theirs');
    assert.equal(read('both.txt')?.toString(), 'theirs\n');
    assert.equal(read('new.txt')?.toString(), 'theirs new\n');
    await git.acceptConflicts(repo, pick('del-ours.txt', 'del-theirs.txt', 'pic.bin'), 'ours');
    assert.equal(read('del-ours.txt'), null, 'ours deleted it: it goes');
    assert.equal(read('del-theirs.txt')?.toString(), 'y ours\n', 'ours kept it: it stays');
    assert.deepEqual(read('pic.bin'), bin(2));
    assert.deepEqual(await git.conflictFiles(repo), [], 'all resolved');
    assert.equal((await git.operationState(repo, path.join(repo, '.git')))?.kind, 'merge', 'the merge waits for its commit');
    c('commit', '-q', '--no-edit');

    // A rebase: git's "theirs" (stage 3) is the commit being rebased, the branch's own change.
    c('checkout', '-q', '-b', 'feat');
    write(repo, 'both.txt', 'feat\n');
    c('commit', '-q', '-a', '-m', 'feat');
    c('checkout', '-q', 'main');
    write(repo, 'both.txt', 'main\n');
    c('commit', '-q', '-a', '-m', 'main');
    c('checkout', '-q', 'feat');
    stops('rebase', '-q', 'main');
    const rebasing = await git.conflictFiles(repo);
    assert.deepEqual(rebasing.map((f) => `${f.path} ${flags(f)}`), ['both.txt BOT']);
    await git.acceptConflicts(repo, rebasing, 'theirs');
    assert.equal(read('both.txt')?.toString(), 'feat\n', 'stage 3 of a rebase: the rebased commit');
    await git.continueOperation(repo, 'rebase');
    assert.equal(c('log', '-2', '--format=%s').trim().split('\n').join(), 'feat,main');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/** The files menu of a commit in the Log: its changes as a patch, reverted or applied; Get from Revision. */
async function commitFilesMenu(): Promise<void> {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-files-')));
  try {
    const c = (...args: string[]) => sh(repo, ...args);
    c('init', '-q', '-b', 'main');
    c('config', 'user.email', 'test@example.com');
    c('config', 'user.name', 'Test');
    c('config', 'commit.gpgsign', 'false');
    c('config', 'diff.noprefix', 'true'); // a user's setting that would break plain patches
    const read = (rel: string) => (fs.existsSync(path.join(repo, rel)) ? fs.readFileSync(path.join(repo, rel)) : null);
    const text = (rel: string) => read(rel)?.toString() ?? null;
    const bin = (n: number) => Buffer.from([0, 1, n, 0, 200, 255]);
    write(repo, 'a.txt', '1\n2\n3\n');
    write(repo, 'old.txt', 'the same text\nin a moved file\n');
    fs.writeFileSync(path.join(repo, 'b.bin'), bin(1));
    c('add', '-A');
    c('commit', '-q', '-m', 'base');
    const base = c('rev-parse', 'HEAD').trim();
    write(repo, 'a.txt', '1\nTWO\n3\n');
    fs.writeFileSync(path.join(repo, 'b.bin'), bin(2));
    c('mv', 'old.txt', 'new.txt');
    write(repo, 'n.txt', 'n\n');
    c('add', '-A');
    c('commit', '-q', '-m', 'change');
    const change = c('rev-parse', 'HEAD').trim();
    const files = await git.commitChanges(repo, change, base);
    const items = files.map((f) => ({ path: f.path, origPath: f.origPath, parent: base, rev: change }));
    const paths = files.flatMap((f) => (f.origPath ? [f.origPath, f.path] : [f.path]));
    const patch = await git.revisionsPatch(repo, items);
    assert.ok(patch.includes('rename from old.txt') && patch.includes('GIT binary patch'), 'a rename and a binary file in the patch');

    // Revert Selected Changes: the working tree goes back, nothing is committed.
    assert.equal(await git.applyPatch(repo, patch, true, paths), 'applied');
    assert.equal(text('a.txt'), '1\n2\n3\n');
    assert.deepEqual(read('b.bin'), bin(1));
    assert.ok(read('old.txt') && !read('new.txt') && !read('n.txt'), 'the rename undone, the added file gone');
    assert.equal(c('rev-parse', 'HEAD').trim(), change, 'no commit');
    c('reset', '-q', '--hard');
    c('clean', '-qfd');

    // Cherry-Pick Selected Changes onto another branch.
    c('checkout', '-q', '-b', 'side', base);
    assert.equal(await git.applyPatch(repo, patch, false, paths), 'applied');
    assert.equal(text('a.txt'), '1\nTWO\n3\n');
    assert.deepEqual(read('b.bin'), bin(2));
    assert.ok(!read('old.txt') && read('new.txt') && text('n.txt') === 'n\n');
    c('reset', '-q', '--hard');
    c('clean', '-qfd');
    c('checkout', '-q', 'main');

    // A later commit changed the same line: a three-way merge leaves a conflict to resolve.
    write(repo, 'a.txt', '1\ndeux\n3\n');
    c('commit', '-q', '-am', 'later');
    const aOnly = await git.revisionsPatch(repo, [{ path: 'a.txt', parent: base, rev: change }]);
    assert.equal(await git.applyPatch(repo, aOnly, true, ['a.txt']), 'conflicts');
    assert.deepEqual((await git.conflictFiles(repo)).map((f) => f.path), ['a.txt']);
    c('reset', '-q', '--hard');

    // Local changes in the way: an error that says so, the file untouched.
    write(repo, 'a.txt', '1\nlocal\n3\n');
    await assert.rejects(git.applyPatch(repo, aOnly, true, ['a.txt']), /local changes in the way/);
    assert.equal(text('a.txt'), '1\nlocal\n3\n');
    assert.deepEqual(await git.conflicts(repo), []);

    // Get from Revision: the files as a revision has them (gone where it hasn't), the index as it was.
    await git.restoreFrom(repo, base, ['a.txt', 'n.txt']);
    assert.equal(text('a.txt'), '1\n2\n3\n');
    assert.equal(read('n.txt'), null, 'not in that revision: deleted');
    assert.equal(c('diff', '--cached', '--name-only').trim(), '', 'nothing staged');
    assert.deepEqual((await git.workingTreeChanges(repo, base, ['a.txt'])).map((f) => f.path), []);
    assert.deepEqual((await git.workingTreeChanges(repo, change, ['a.txt'])).map((f) => `${f.kind}:${f.path}`), ['modified:a.txt']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/** Show History: a file's commits through a rename, from a commit back, and the history of some lines. */
async function fileHistory(): Promise<void> {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-history-')));
  try {
    const c = (...args: string[]) => sh(repo, ...args);
    c('init', '-q', '-b', 'main');
    c('config', 'user.email', 'test@example.com');
    c('config', 'user.name', 'Test');
    c('config', 'commit.gpgsign', 'false');
    write(repo, 'old.txt', 'a\nb\nc\nd\ne\n');
    write(repo, 'other.txt', 'x\n');
    c('add', '-A');
    c('commit', '-q', '-m', 'add');
    write(repo, 'old.txt', 'a\nB\nc\nd\ne\n');
    c('commit', '-q', '-am', 'edit');
    write(repo, 'other.txt', 'y\n');
    c('commit', '-q', '-am', 'not this file');
    c('mv', 'old.txt', 'new.txt');
    c('commit', '-q', '-m', 'rename');
    const rename = c('rev-parse', 'HEAD').trim();
    write(repo, 'new.txt', 'a\nB\nc\nD\ne\n');
    c('commit', '-q', '-am', 'later');

    const all = await git.fileHistory(repo, 'new.txt');
    assert.deepEqual(all.commits.map((h) => `${h.subject} ${h.file?.kind}:${h.file?.origPath ? `${h.file.origPath}→` : ''}${h.file?.path}`), [
      'later modified:new.txt', 'rename renamed:old.txt→new.txt', 'edit modified:old.txt', 'add added:old.txt',
    ], 'the commits of the file through its rename, each with its path then');
    assert.equal(all.more, false);
    const upTo = await git.fileHistory(repo, 'new.txt', { rev: rename });
    assert.deepEqual(upTo.commits.map((h) => h.subject), ['rename', 'edit', 'add'], 'History up to Here');
    const capped = await git.fileHistory(repo, 'new.txt', { max: 2 });
    assert.ok(capped.commits.length === 2 && capped.more);

    const line4 = await git.lineHistory(repo, 'new.txt', [4, 4]);
    assert.deepEqual(line4.commits.map((h) => `${h.subject} ${h.file?.kind}:${h.file?.path}`), ['later modified:new.txt', 'add added:old.txt'],
      'the commits that changed line 4, back through the rename');
    const line2 = await git.lineHistory(repo, 'new.txt', [2, 2]);
    assert.deepEqual(line2.commits.map((h) => `${h.subject} ${h.file?.kind}:${h.file?.path}`), ['edit modified:old.txt', 'add added:old.txt']);
    await assert.rejects(git.lineHistory(repo, 'new.txt', [40, 41]), /lines|line/i, 'lines past the end: git says so');

    // Names git quotes in patch headers.
    const fields = ['f'.repeat(40), '', 'A', 'a@x', '1', '', 'subject'].join('\x1f');
    const quoted = parseLineHistory(`\x1e${fields}\0\ndiff --git "a/d\\303\\251j\\303\\240 vu.txt" "b/d\\303\\251j\\303\\240 vu.txt"\n`
      + `--- "a/d\\303\\251j\\303\\240 vu.txt"\n+++ "b/d\\303\\251j\\303\\240 vu.txt"\n@@ -1 +1 @@\n`);
    assert.equal(quoted[0].file?.path, 'déjà vu.txt');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/**
 * Partial commit (changes unchecked in the commit dialog's diff): exactly the given content goes in, from a
 * temporary index; the working tree, other staged files and the left-out changes stay as they were.
 */
async function partialCommit(): Promise<void> {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-partial-')));
  try {
    const c = (...args: string[]) => sh(repo, ...args);
    c('init', '-q', '-b', 'main');
    c('config', 'user.email', 'test@example.com');
    c('config', 'user.name', 'Test');
    c('config', 'commit.gpgsign', 'false');
    write(repo, 'f.txt', '1\n2\n3\n4\n5\n6\n7\n8\n9\n');
    write(repo, 'staged.txt', 's\n');
    write(repo, 'old.txt', 'a\nb\nc\nd\ne\nf\ng\n');
    // Racy git: same.txt changes within the second the index was last written, to the same size, so only
    // its content tells; the commit comes a second later, when a copy of the index is newer than that
    // (and nothing writes the real index in between: no unversioned file to add first).
    await new Promise((r) => setTimeout(r, 1020 - (Date.now() % 1000)));
    write(repo, 'same.txt', 'x\n');
    c('add', '-A');
    c('commit', '-q', '-m', 'init');
    write(repo, 'staged.txt', 'S\n');
    write(repo, 'new.txt', 'n\n');
    c('add', 'staged.txt', 'new.txt'); // staged.txt staged, but not checked: stays staged; new.txt added
    write(repo, 'same.txt', 'X\n');
    const gitDir = await git.gitDir(repo);
    await new Promise((r) => setTimeout(r, 1100));

    write(repo, 'f.txt', '1\nTWO\n3\n4\n5\n6\n7\nEIGHT\n9\n');
    let files = await git.status(repo);
    await git.commit(repo, gitDir, {
      message: 'part', amend: false, files: files.filter((f) => ['f.txt', 'new.txt', 'same.txt'].includes(f.path)),
      partial: [{ path: 'f.txt', content: Buffer.from('1\nTWO\n3\n4\n5\n6\n7\n8\n9\n') }],
    });
    assert.equal(c('show', 'HEAD:f.txt'), '1\nTWO\n3\n4\n5\n6\n7\n8\n9\n', 'only the checked change is committed');
    assert.equal(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8'), '1\nTWO\n3\n4\n5\n6\n7\nEIGHT\n9\n', 'the working file stays');
    assert.equal(c('show', 'HEAD:same.txt'), 'X\n', 'a whole file changed in the same second as the index is committed too');
    assert.deepEqual(c('show', '--name-status', '--format=', 'HEAD').trim().split('\n').sort(), ['A\tnew.txt', 'M\tf.txt', 'M\tsame.txt']);
    assert.equal(c('status', '--porcelain'), ' M f.txt\nM  staged.txt\n', 'the left-out change unstaged, staged.txt still staged');
    assert.ok(!fs.readdirSync(gitDir).some((n) => n.startsWith('jbcp-index')), 'the temporary index is gone');

    // Amend with a part of a renamed file whose working copy has CRLF (autocrlf): git's line ends go in.
    c('config', 'core.autocrlf', 'true');
    write(repo, 'old.txt', 'A\r\nb\r\nc\r\nd\r\ne\r\nf\r\nG\r\n');
    c('mv', 'old.txt', 'renamed.txt');
    files = await git.status(repo);
    const renamed = files.find((f) => f.path === 'renamed.txt');
    assert.equal(renamed?.kind, 'renamed');
    await git.commit(repo, gitDir, {
      message: 'part (amended)', amend: true, files: [renamed!],
      partial: [{ path: 'renamed.txt', content: Buffer.from('A\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\n') }],
    });
    assert.equal(c('rev-list', '--count', 'HEAD').trim(), '2', 'amended');
    assert.equal(c('show', 'HEAD:renamed.txt'), 'A\nb\nc\nd\ne\nf\ng\n', 'the checked change, LF in the commit');
    assert.equal(c('show', 'HEAD:f.txt'), '1\nTWO\n3\n4\n5\n6\n7\n8\n9\n', 'the earlier part is still there');
    assert.ok(!c('ls-tree', '--name-only', 'HEAD').split('\n').includes('old.txt'), 'the old name is gone');
    assert.equal(c('status', '--porcelain'), ' M f.txt\n M renamed.txt\nM  staged.txt\n');
    assert.equal(c('diff', 'renamed.txt').split('\n').filter((l) => /^[-+][^-+]/.test(l)).join('|'), '-g|+G', 'only the left-out change remains');

    // During a merge a commit takes the whole index: a part is refused.
    fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), `${c('rev-parse', 'HEAD').trim()}\n`);
    await assert.rejects(git.commit(repo, gitDir, {
      message: 'no', amend: false, files: files.filter((f) => f.path === 'f.txt'), partial: [{ path: 'f.txt', content: Buffer.from('x\n') }],
    }), /merge/);
    fs.unlinkSync(path.join(gitDir, 'MERGE_HEAD'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/** Commit Checks: what a commit adds (git diff -U0), TODO items, format blocks, indentation. */
async function commitChecks(): Promise<void> {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-checks-')));
  try {
    const c = (...args: string[]) => sh(repo, ...args);
    c('init', '-q', '-b', 'main');
    c('config', 'user.email', 'test@example.com');
    c('config', 'user.name', 'Test');
    c('config', 'commit.gpgsign', 'false');
    c('config', 'diff.noprefix', 'true'); // the a/ b/ prefixes are asked for explicitly
    const ten = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
    write(repo, 'a.py', `${ten.join('\n')}\n`);
    write(repo, 'gone.txt', 'x\ny\nz\n');
    write(repo, 'old.txt', `${ten.join('\n')}\n`);
    write(repo, 'файл "q".txt', 'one\n');
    fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
    c('add', '-A');
    c('commit', '-q', '-m', 'init');

    const edited = [...ten];
    edited[1] = 'LINE 2  # TODO: name it';
    edited.splice(5, 0, '++ starts like a header', '-- and like a removed one');
    edited[9] = 'line 8 changed';
    write(repo, 'a.py', `${edited.join('\n')}\n`);
    write(repo, 'gone.txt', 'x\nz\n'); // only a line removed
    const old = [...ten];
    old[0] = 'first';
    write(repo, 'old.txt', `${old.join('\n')}\n`);
    c('mv', 'old.txt', 'new.txt');
    write(repo, 'файл "q".txt', 'one\ntwo\n');
    fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 4]));
    const files = await git.status(repo);
    const changed = await git.changedLines(repo, files);
    assert.ok(changed);
    assert.deepEqual(changed!.get('a.py')?.ranges, [[2, 2], [6, 7], [10, 10]], 'blocks of the working file, from 1');
    assert.deepEqual(changed!.get('a.py')?.added.map((l) => l.line), [2, 6, 7, 10]);
    assert.equal(changed!.get('a.py')?.added[1].text, '++ starts like a header', 'a hunk line like a header is a line');
    assert.equal(changed!.get('a.py')?.added[2].text, '-- and like a removed one');
    assert.deepEqual(changed!.get('new.txt')?.ranges, [[1, 1]], 'a renamed file: what changed, under its new name');
    assert.deepEqual(changed!.get('файл "q".txt')?.added, [{ line: 2, text: 'two' }], 'a C-quoted name');
    assert.ok(!changed!.has('gone.txt'), 'only removed lines: nothing added');
    assert.ok(!changed!.has('bin.dat'), 'binary: no lines');
    const fresh = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-nohead-')));
    sh(fresh, 'init', '-q');
    write(fresh, 'x.txt', 'x\n');
    assert.equal(await git.changedLines(fresh, await git.status(fresh)), null, 'no HEAD yet');
    fs.rmSync(fresh, { recursive: true, force: true });

    // TODO items: in comments of code, anywhere in text files.
    const todos = findTodos('a.py', changed!.get('a.py')!.added);
    assert.deepEqual(todos, [{ line: 2, text: 'TODO: name it' }]);
    assert.deepEqual(findTodos('x.ts', [
      { line: 1, text: 'const todo = Todo.load(); // fixme: cache it */' },
      { line: 2, text: 'todoList.push(1);' },
      { line: 3, text: ' * TODO in a block comment' },
      { line: 4, text: 'x = "TODO"' },
      { line: 5, text: '<!-- todo: alt text -->' },
    ]), [{ line: 1, text: 'fixme: cache it' }, { line: 3, text: 'TODO in a block comment' }, { line: 5, text: 'todo: alt text' }]);
    assert.deepEqual(findTodos('notes.md', [{ line: 4, text: '- TODO write the docs' }]), [{ line: 4, text: 'TODO write the docs' }]);
    assert.deepEqual(linesNotIn('a\nb\nb\nc\n', 'b\na\nb\nb\nd\n'), [{ line: 4, text: 'b' }, { line: 5, text: 'd' }]);

    assert.deepEqual(formatBlocks([[10, 12], [1, 2], [3, 4], [13, 13], [20, 20]]), [[1, 4], [10, 13], [20, 20]], 'touching blocks joined');
    assert.deepEqual(formatBlocks([[1, 1], [3, 3], [5, 5]], 2), [[1, 5]], 'too many: one block');

    assert.deepEqual(guessIndentation('a\n  b\n    c\n  d\n', 4, true), { tabSize: 2, insertSpaces: true });
    assert.deepEqual(guessIndentation('def f():\n    if x:\n        y\n', 2, true), { tabSize: 4, insertSpaces: true });
    assert.deepEqual(guessIndentation('a\n\tb\n\t\tc\n', 4, true), { tabSize: 4, insertSpaces: false });
    assert.deepEqual(guessIndentation('/**\n * doc\n */\nx\n', 3, false), { tabSize: 3, insertSpaces: false }, 'nothing to tell: the settings');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/** Commit message hints (JetBrains' commit message inspections). */
function messageHints(): void {
  const rules = messageRules({});
  assert.deepEqual(rules, { subject: 72, body: 72, blankLine: true });
  assert.deepEqual(messageRules({ subject: 50, body: -1, blankLine: 'no' }), { subject: 50, body: 72, blankLine: true }, 'bad values: defaults');
  const subject = `${'s'.repeat(72)}TOO LONG`;
  assert.deepEqual(messageProblems(subject, rules), [{ from: 72, to: 80, message: 'Subject line is longer than 72 characters' }]);
  assert.deepEqual(messageProblems('Subject\nbody right below', rules), [{ from: 8, to: 24, message: 'Missing blank line between subject and body' }]);
  assert.deepEqual(messageProblems('Subject\n   \nbody', rules), [], 'a line of spaces is blank');
  const body = `Subject\n\n${'b'.repeat(73)}`;
  assert.deepEqual(messageProblems(body, rules), [{ from: 9 + 72, to: 9 + 73, message: 'Body line is longer than 72 characters' }]);
  assert.deepEqual(messageProblems(body, { ...rules, body: 0 }), [], 'a limit of 0 is off');
  // Characters, not UTF-16 units: 72 emoji are within the limit, the 73rd is not.
  const emoji = '😀'.repeat(73);
  assert.deepEqual(messageProblems(emoji, rules), [{ from: 144, to: 146, message: 'Subject line is longer than 72 characters' }]);
  assert.deepEqual(messageProblems('Subject\nalso\n', { subject: 72, body: 72, blankLine: false }), []);
}

/** The bundle of small things: local-changes patches, tags deleted and restored, remotes, stash options. */
async function smallThings(): Promise<void> {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-small-')));
  const clone = `${repo}-clone`;
  try {
    const c = (...args: string[]) => sh(repo, ...args);
    c('init', '-q', '-b', 'main');
    c('config', 'user.email', 'test@example.com');
    c('config', 'user.name', 'Test');
    c('config', 'commit.gpgsign', 'false');
    c('config', 'diff.noprefix', 'true'); // the patch sets its a/ b/ prefixes itself
    write(repo, 'mod.txt', 'one\ntwo\n');
    write(repo, 'gone.txt', 'bye\n');
    write(repo, 'old name.txt', 'moved\n');
    fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
    c('add', '-A');
    c('commit', '-q', '-m', 'base');

    // Create Patch of local changes: modified, deleted, renamed (staged), binary, unversioned.
    write(repo, 'mod.txt', 'one\nTWO\n');
    fs.unlinkSync(path.join(repo, 'gone.txt'));
    c('mv', 'old name.txt', 'new name.txt');
    fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 4]));
    write(repo, 'dir/new.txt', 'brand new\n');
    write(repo, 'staged.txt', 'staged\n');
    c('add', 'staged.txt');
    const before = c('status', '--porcelain');
    const gitDir = await git.gitDir(repo);
    const files = (await git.status(repo)).filter((f) => f.path !== 'staged.txt');
    const patch = await git.localChangesPatch(repo, gitDir, files);
    assert.equal(c('status', '--porcelain'), before, 'the real index stays as it was');
    assert.ok(!fs.readdirSync(gitDir).some((n) => n.startsWith('jbcp-patch-index')), 'the temporary index is gone');
    const text = patch.toString('utf8');
    assert.ok(text.includes('diff --git a/dir/new.txt b/dir/new.txt\nnew file mode'), 'an unversioned file goes in as a new one');
    assert.ok(/rename from old name\.txt\nrename to new name\.txt/.test(text), 'a rename');
    assert.ok(text.includes('deleted file mode') && text.includes('GIT binary patch'), 'a deleted and a binary file');
    assert.ok(!text.includes('staged.txt'), 'only the files asked for');
    assert.deepEqual((await git.patchFiles(repo, patch)).sort(),
      ['bin.dat', 'dir/new.txt', 'gone.txt', 'mod.txt', 'new name.txt', 'old name.txt'], 'the files of a patch, both names of a rename');
    await assert.rejects(git.patchFiles(repo, Buffer.from('not a patch\n')), /patch/i, 'no patch in it');

    // Apply Patch: in a clone at the same commit, the working tree ends up as here.
    execFileSync('git', ['clone', '-q', repo, clone]);
    assert.equal(await git.applyPatch(clone, patch, false, await git.patchFiles(clone, patch)), 'applied');
    for (const f of ['mod.txt', 'new name.txt', 'dir/new.txt', 'bin.dat']) {
      assert.ok(fs.readFileSync(path.join(clone, f)).equals(fs.readFileSync(path.join(repo, f))), `${f} as in the patch`);
    }
    assert.ok(!fs.existsSync(path.join(clone, 'gone.txt')) && !fs.existsSync(path.join(clone, 'old name.txt')), 'deleted and renamed away');
    assert.equal(sh(clone, 'diff', '--cached', '--name-only'), '', 'nothing staged by applying');

    // Delete Tag, then Restore: an annotated tag comes back as the same tag object.
    c('tag', '-a', 'v1', '-m', 'release one');
    c('tag', 'light');
    const object = c('rev-parse', 'refs/tags/v1').trim();
    const target = await git.deleteTag(repo, 'v1');
    assert.equal(target, object, 'the tag object of an annotated tag');
    assert.equal(c('tag', '--list', 'v1'), '', 'deleted');
    await git.restoreTag(repo, 'v1', target);
    assert.equal(c('rev-parse', 'refs/tags/v1').trim(), object, 'restored exactly');
    assert.equal(c('cat-file', '-t', 'v1').trim(), 'tag', 'still annotated');
    await assert.rejects(git.restoreTag(repo, 'light', target), /./, 'not over an existing tag');

    // Remotes: add, rename (its branches follow), new URL, remove.
    await git.addRemote(repo, 'origin', 'https://example.com/a.git');
    await git.addRemote(repo, 'up.stream', 'git@example.com:b.git');
    c('update-ref', 'refs/remotes/origin/main', 'HEAD');
    assert.deepEqual(await git.remoteUrls(repo), [
      { name: 'origin', url: 'https://example.com/a.git' }, { name: 'up.stream', url: 'git@example.com:b.git' },
    ], 'remotes with their URLs, a dot in a name too');
    await git.renameRemote(repo, 'origin', 'first');
    await git.setRemoteUrl(repo, 'first', 'https://example.com/c.git');
    assert.deepEqual((await git.remoteUrls(repo))[0], { name: 'first', url: 'https://example.com/c.git' });
    assert.ok(c('for-each-ref', '--format=%(refname)', 'refs/remotes').includes('refs/remotes/first/main'), 'its branches renamed too');
    await git.removeRemote(repo, 'up.stream');
    assert.deepEqual((await git.remoteUrls(repo)).map((r) => r.name), ['first']);

    // Stash with Keep index, Unstash with Reinstate index.
    c('reset', '-q', '--hard');
    c('clean', '-qfd');
    write(repo, 'mod.txt', 'staged change\n');
    c('add', 'mod.txt');
    write(repo, 'mod.txt', 'staged change\nand more\n');
    await git.stashPush(repo, { message: 'keep', keepIndex: true });
    assert.equal(c('diff', '--cached', '--name-only').trim(), 'mod.txt', 'Keep index: the staged change stays staged');
    assert.equal(fs.readFileSync(path.join(repo, 'mod.txt'), 'utf8'), 'staged change\n', '…and in the file, the rest is stashed');
    c('reset', '-q', '--hard');
    await git.stashApply(repo, 'stash@{0}', true, true);
    assert.equal(c('diff', '--cached').includes('+staged change'), true, 'Reinstate index: staged again');
    assert.equal(fs.readFileSync(path.join(repo, 'mod.txt'), 'utf8'), 'staged change\nand more\n', 'the rest in the file');
    assert.equal(c('stash', 'list'), '', 'popped');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(clone, { recursive: true, force: true });
  }
}

/** Edit in Interactive Rebase: the rebase stops after the commit, Continue amends what was staged into it. */
async function rebaseEdit(): Promise<void> {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-edit-')));
  try {
    const c = (...args: string[]) => sh(repo, ...args);
    c('init', '-q', '-b', 'main');
    c('config', 'user.email', 'test@example.com');
    c('config', 'user.name', 'Test');
    c('config', 'commit.gpgsign', 'false');
    const hashes: string[] = [];
    for (const n of [1, 2, 3]) {
      write(repo, `f${n}.txt`, `${n}\n`);
      c('add', '-A');
      c('commit', '-q', '-m', `c${n}`);
      hashes.push(c('rev-parse', 'HEAD').trim());
    }
    const gitDir = await git.gitDir(repo);
    const range = await git.historyFrom(repo, hashes[1]);
    assert.ok(range);
    await git.rewriteHistory(repo, gitDir, range!.base, [{ hash: hashes[1], action: 'edit' }, { hash: hashes[2], action: 'pick' }]);
    let op = await git.operationState(repo, gitDir);
    assert.deepEqual(op?.edit, { hash: hashes[1], subject: 'c2', current: true }, 'stopped to edit c2, HEAD is it');
    assert.equal(op?.kind, 'rebase');
    // What Continue does after asking: the tracked changes staged; git amends them into the commit.
    write(repo, 'f2.txt', '2 changed\n');
    c('add', '-u');
    await git.continueOperation(repo, 'rebase');
    assert.equal(await git.operationState(repo, gitDir), null, 'the rebase is done');
    assert.equal(c('show', 'HEAD~1:f2.txt'), '2 changed\n', 'the change went into c2');
    assert.equal(c('log', '--format=%s', '-3'), 'c3\nc2\nc1\n', 'the messages stay');

    // Amended by hand at the stop: no longer "current".
    const again = (await git.historyFrom(repo, c('rev-parse', 'HEAD~1').trim()))!;
    await git.rewriteHistory(repo, gitDir, again.base, [{ hash: again.commits[0].hash, action: 'edit' }, { hash: again.commits[1].hash, action: 'pick' }]);
    c('commit', '-q', '--amend', '-m', 'c2 again');
    op = await git.operationState(repo, gitDir);
    assert.equal(op?.edit?.current, false, 'HEAD moved on');
    await git.continueOperation(repo, 'rebase');
    assert.equal(c('log', '--format=%s', '-2'), 'c3\nc2 again\n');

    // An edit in a squash group: it stops after its own commit, the fixups and the message come after Continue.
    assert.deepEqual(rebaseTodo([{ hash: 'A', action: 'edit', message: 'm' }, { hash: 'B', action: 'fixup' }], () => '/tmp/m'),
      ['edit A', 'fixup B', `exec git commit --amend --only --allow-empty -F '/tmp/m'`]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/** The branches popup's ↑ ↓: what a local branch has to push and to pull. */
async function branchTracking(): Promise<void> {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-track-')));
  try {
    const remote = path.join(base, 'remote.git');
    const repo = path.join(base, 'repo');
    const other = path.join(base, 'other');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    fs.mkdirSync(repo);
    const c = (...args: string[]) => sh(repo, ...args);
    c('init', '-q', '-b', 'main');
    c('config', 'user.email', 'test@example.com');
    c('config', 'user.name', 'Test');
    c('config', 'commit.gpgsign', 'false');
    write(repo, 'a.txt', 'a\n');
    c('add', '-A');
    c('commit', '-q', '-m', 'base');
    c('remote', 'add', 'origin', remote);
    c('push', '-q', '-u', 'origin', 'main');
    execFileSync('git', ['clone', '-q', remote, other]);
    sh(other, 'config', 'user.email', 'test@example.com');
    sh(other, 'config', 'user.name', 'Test');
    sh(other, 'config', 'commit.gpgsign', 'false');
    write(other, 'b.txt', 'b\n');
    sh(other, 'add', '-A');
    sh(other, 'commit', '-q', '-m', 'theirs');
    sh(other, 'push', '-q', 'origin', 'main');
    write(repo, 'c.txt', 'c\n');
    c('add', '-A');
    c('commit', '-q', '-m', 'ours one');
    write(repo, 'd.txt', 'd\n');
    c('add', '-A');
    c('commit', '-q', '-m', 'ours two');
    c('fetch', '-q', 'origin');
    c('branch', '-q', 'plain');
    const refs = await git.refs(repo);
    const main = refs.local.find((b) => b.name === 'main');
    assert.deepEqual({ ahead: main?.ahead, behind: main?.behind, upstream: main?.upstream }, { ahead: 2, behind: 1, upstream: 'origin/main' }, '↑2 ↓1');
    const plain = refs.local.find((b) => b.name === 'plain');
    assert.ok(plain && plain.ahead === undefined && plain.behind === undefined && !plain.upstream, 'no upstream: nothing');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
