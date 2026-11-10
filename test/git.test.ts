// Integration test for src/git.ts against a throwaway repository.
// Run: npm test   (bundles this file with esbuild and runs it in Node)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { filesWithConflictMarkers, Git, type LogQuery, parseStatus, rebaseTodo } from '../src/git';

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
    assert.deepEqual(await subjects({ author: 'Other Person' }), ['signed']);
    const mine = all.find((c) => c.subject === 'mine')!;
    assert.deepEqual(await subjects({ text: mine.hash.slice(0, 8) }), ['mine'], 'hash prefix');
    assert.deepEqual(await subjects({ ref: 'other' }), ['other', 'signed', 'message only', 'init']);
    assert.deepEqual(await subjects({ paths: ['dir/c.txt'] }), ['signed', 'message only', 'init']);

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
    await git.cherryPick(root, topicHash);
    assert.equal(sh(root, 'log', '-1', '--format=%s').trim(), 'topic work');
    await git.revert(root, sh(root, 'rev-parse', 'HEAD').trim(), false);
    assert.equal(fs.existsSync(path.join(root, 'topic.txt')), false, 'revert removed the file');
    await git.revert(root, all[0].hash, true); // the merge commit, against its first parent
    assert.match(sh(root, 'log', '-1', '--format=%s').trim(), /^Revert "merge"/);
    await git.merge(root, 'topic2');
    assert.equal(fs.readFileSync(path.join(root, 'topic.txt'), 'utf8'), 'topic\n');
    await git.deleteBranch(root, 'topic2', false);
    await git.createTag(root, 'v2', 'HEAD');
    assert.equal(sh(root, 'rev-parse', 'v2').trim(), sh(root, 'rev-parse', 'HEAD').trim());
    assert.match((await git.formatPatch(root, 'HEAD')).toString(), /^From [0-9a-f]{40} /);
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
      await assert.rejects(git.cherryPick(hist, otherHash));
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

    // Parser edge cases.
    assert.deepEqual(parseStatus(''), []);
    assert.deepEqual(parseStatus('AD x\0'), []);

    console.log('git tests passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
