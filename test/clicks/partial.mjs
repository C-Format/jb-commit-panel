// Partial commit with real input: a.txt has two changes; ⌘K opens the commit dialog with it, a click on the
// second change's checkbox leaves that change out (the file "checked in part"), b.txt is checked whole.
// a.txt then changes on disk while b.txt is shown: ⌘⏎ commits nothing and shows a.txt again; ⌘⏎ once more
// commits the first and the new change of a.txt and all of b.txt, the left-out change stays in the file.
// Run: npm run build && node test/clicks/partial.mjs
import { launch, META, sleep } from './harness.mjs';

const lines = (n, edit = {}) => Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';

const t = await launch({
  maximize: false,
  setup: ({ git, write }) => {
    write('a.txt', lines(14));
    write('b.txt', 'b\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
    write('a.txt', lines(14, { 2: 'TWO', 11: 'ELEVEN' }));
    write('b.txt', 'B\n');
  },
});

try {
  const panel = await t.webview('#diffPane');
  await panel.click(await panel.waitFor('#tree .row.file', 'a.txt'));
  await sleep(500);
  await t.key('k', 'KeyK', 75, META);
  await sleep(3000);
  const dialog = await t.webview('#cmsg');
  const boxes = `[...doc.querySelectorAll('#cdiff .jb-include-gutter .jb-include')].filter((b) => getComputedStyle(b.parentElement).visibility !== 'hidden')`;
  const box = (i) => dialog.run(`(() => { const b = ${boxes}[${i}]; if (!b) return null; const r = b.getBoundingClientRect(); return { x: ir.x + r.x + r.width / 2, y: ir.y + r.y + r.height / 2 }; })()`);
  const states = () => dialog.run(`${boxes}.map((b) => (b.classList.contains('on') ? 1 : 0)).join('')`);
  const fileState = (name) => dialog.run(`[...doc.querySelectorAll('#ctree .row.file')].find((r) => r.querySelector('.name').textContent === ${JSON.stringify(name)})?.querySelector('.check').className`);
  for (let i = 0; i < 40 && (await states()) !== '11'; i++) await sleep(250);
  t.check('the commit dialog shows a checkbox at each change of a.txt, both checked', (await states()) === '11', await states());

  await dialog.click(await box(1));
  await sleep(600);
  t.check('a click on the second one unchecks it: a.txt is checked in part', (await states()) === '10' && (await fileState('a.txt')) === 'check mixed',
    { states: await states(), file: await fileState('a.txt') });

  // b.txt: checked whole, and shown.
  const bCheck = await dialog.run(`(() => { const r = [...doc.querySelectorAll('#ctree .row.file')].find((x) => x.querySelector('.name').textContent === 'b.txt'); const c = r.querySelector('.check').getBoundingClientRect(); return { x: ir.x + c.x + c.width / 2, y: ir.y + c.y + c.height / 2 }; })()`);
  await dialog.click(bCheck);
  await sleep(300);
  await dialog.click(await dialog.where('#ctree .row.file .name', 'b.txt'));
  await sleep(800);
  t.check('b.txt checked, a.txt still in part', (await fileState('b.txt')) === 'check on' && (await fileState('a.txt')) === 'check mixed',
    { a: await fileState('a.txt'), b: await fileState('b.txt') });

  // a.txt changes on disk meanwhile (a third change, at the end).
  t.write('a.txt', lines(14, { 2: 'TWO', 11: 'ELEVEN', 14: 'FOURTEEN' }));
  await sleep(1500);
  t.info('after the change on disk', { a: await fileState('a.txt'), b: await fileState('b.txt') });
  const head = t.git('rev-parse', 'HEAD').trim();
  await dialog.click(await dialog.where('#cmsg'));
  await t.type('part of a, all of b');
  await t.key('Enter', 'Enter', 13, META);
  await sleep(2500);
  const stale = { head: t.git('rev-parse', 'HEAD').trim() === head, status: await dialog.run(`doc.getElementById('cstatus').textContent`),
    shown: await dialog.run(`doc.querySelector('#ctree .row.selected .name')?.textContent`) };
  t.check('a.txt changed after its changes were checked: nothing committed, it is shown again with the reason',
    stale.head && stale.status.includes('changed after') && stale.shown === 'a.txt', stale);
  for (let i = 0; i < 20 && (await states()).length !== 3; i++) await sleep(250);
  t.check('its new change comes checked, the left-out one stays unchecked', (await states()) === '101', await states());
  t.info('before the second ⌘⏎', { a: await fileState('a.txt'), b: await fileState('b.txt'), focus: await dialog.run('doc.activeElement.id || doc.activeElement.className') });

  await t.key('Enter', 'Enter', 13, META);
  await sleep(3000);
  const done = {
    commits: t.git('rev-list', '--count', 'HEAD').trim(),
    a: t.git('show', 'HEAD:a.txt'),
    b: t.git('show', 'HEAD:b.txt'),
    working: t.read('a.txt'),
    status: t.git('status', '--porcelain'),
  };
  t.check('⌘⏎ commits the checked changes of a.txt and the whole b.txt', done.commits === '2' && done.a === lines(14, { 2: 'TWO', 14: 'FOURTEEN' })
    && done.b === 'B\n', done);
  t.check('the left-out change stays in the working file, unstaged', done.working === lines(14, { 2: 'TWO', 11: 'ELEVEN', 14: 'FOURTEEN' })
    && done.status === ' M a.txt\n', done);
  await t.finish();
} catch (e) {
  await t.finish(e);
}
