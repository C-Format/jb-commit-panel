// Integration test for src/git.ts against a throwaway repository.
// Run: npm test   (bundles this file with esbuild and runs it in Node)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Git, type LogQuery, parseStatus } from '../src/git';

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
