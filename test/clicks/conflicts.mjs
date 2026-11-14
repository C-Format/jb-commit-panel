// The Conflicts dialog with real clicks: Log → right-click branch "other" → Merge into Current Branch →
// the dialog by itself → Accept Theirs → Merge… (VS Code's merge editor) → ⌘W → the dialog again →
// Accept Yours → the notification's Commit… → the commit dialog with "Merge branch 'other'" → ⌘⏎.
// The first clicks into the dialog once got lost when it opened during the refresh after the merge:
// run it a few times (RUNS=4) when touching how it opens.
// Run: npm run build && node test/clicks/conflicts.mjs
import { launch, META, sleep } from './harness.mjs';

const t = await launch({
  settings: process.env.NO_GLASS ? { 'workbench.modernUIFrostedGlass': false, 'workbench.experimental.modernUIFrostedGlass': false } : {},
  setup: ({ git, write }) => {
    write('one.txt', 'one\n');
    write('two.txt', 'two\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('checkout', '-q', '-b', 'other');
    write('one.txt', 'theirs one\n');
    write('two.txt', 'theirs two\n');
    git('commit', '-qam', 'theirs');
    git('checkout', '-q', 'main');
    write('one.txt', 'ours one\n');
    write('two.txt', 'ours two\n');
    git('commit', '-qam', 'ours');
  },
});

try {
  const panel = await t.webview('#diffPane');
  await panel.click(await panel.where('#tabLog'));
  await sleep(2500);
  await panel.click(await panel.waitFor('#lgBranchTree .branch-row', 'other'), { button: 'right' });
  await sleep(1200);
  await t.pickMenu('Merge into Current Branch');
  await sleep(3000);
  let dialog = await t.webview('#cfList');
  if (process.env.STATUS) await t.command('status:Conflicts');
  await sleep(1200);
  const rows = (d) => d.run(`[...doc.querySelectorAll('.cf-row:not(.cf-head)')].map((e) => e.dataset.path + (e.classList.contains('selected') ? '*' : ''))`);
  const head = await dialog.run(`({ desc: doc.getElementById('cfDesc').textContent, heads: [...doc.querySelectorAll('.cf-head .cf-side')].map((e) => e.textContent) })`);
  t.check('the merge opens the Conflicts dialog by itself', head.desc === 'Merging other into main' && head.heads.join() === 'Yours (main),Theirs (other)'
    && (await rows(dialog)).join() === 'one.txt*,two.txt', head);
  // Where a lost click goes: into the dialog, or to the iframe element in the workbench around it.
  await dialog.run(`(window.__ev = [], doc.addEventListener('pointerdown', (e) => window.__ev.push(e.target.id || e.target.className), true), 1)`);
  await t.workbench(`(window.__wb = [], document.addEventListener('pointerdown', (e) => window.__wb.push(e.target.tagName + ' in ' + e.target.parentElement?.className), true), 1)`);
  await dialog.click(await dialog.where('#cfTheirs'));
  await sleep(1500);
  const firstClick = { dialog: await dialog.run('window.__ev'), workbench: await t.workbench('window.__wb') };
  t.check('Accept Theirs (the first click) resolves one.txt with their text; two.txt is selected next',
    (await rows(dialog)).join() === 'two.txt*' && t.read('one.txt') === 'theirs one\n', { rows: await rows(dialog), firstClick });
  await dialog.click(await dialog.where('#cfMerge'));
  await sleep(3000);
  t.check("Merge… opens VS Code's merge editor", await t.workbench(`!!document.querySelector('.merge-editor')`),
    await t.workbench(`[...document.querySelectorAll('.tab .label-name')].map((e) => e.textContent)`));
  // Closing it unresolved, VS Code asks to save the merge result: Don't Save, as someone changing their mind.
  await t.key('w', 'KeyW', 87, META);
  await sleep(1200);
  const asked = await t.dialog();
  t.check('closing the merge editor unresolved asks about saving (VS Code)', /save the changes you made to two\.txt/.test(asked?.message ?? ''), asked);
  await t.pressDialog("Don't Save");
  await sleep(2500);
  dialog = await t.webview('#cfList');
  await sleep(1200);
  t.check('closing the merge editor brings the dialog back with two.txt', (await rows(dialog)).join() === 'two.txt*', await rows(dialog));
  await dialog.click(await dialog.where('#cfYours'));
  await sleep(2500);
  const toast = await t.workbench(`(() => {
    const n = [...document.querySelectorAll('.notification-toast, .notification-list-item')].find((e) => e.textContent.includes('All conflicts are resolved'));
    const b = n && [...n.querySelectorAll('.monaco-button')].find((e) => e.textContent.trim() === 'Commit…');
    const r = b?.getBoundingClientRect();
    return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  })()`);
  t.check('Accept Yours of the last file closes the dialog; a notification offers Commit…', !!toast && t.read('two.txt') === 'ours two\n', toast);
  await t.mouse(toast.x, toast.y);
  await sleep(2500);
  const commit = await t.webview('#cmsg');
  t.check('Commit… opens the commit dialog with the message git prepared', (await commit.run(`doc.getElementById('cmsg').value`)) === "Merge branch 'other'",
    await commit.run(`doc.getElementById('cmsg').value`));
  await commit.click(await commit.where('#cmsg'));
  await sleep(300);
  await t.key('Enter', 'Enter', 13, META);
  await sleep(2500);
  const last = t.git('log', '-1', '--format=%P%n%s').trim().split('\n');
  t.check('⌘⏎ makes the merge commit', last[0].split(' ').length === 2 && last[1] === "Merge branch 'other'" && t.git('status', '--porcelain').trim() === '', last);
  await t.finish();
} catch (e) {
  await t.finish(e);
}
