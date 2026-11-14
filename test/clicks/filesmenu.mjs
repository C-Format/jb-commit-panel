// The files menu of a commit in the Log, with real clicks: right-click f.txt of "change" → the menu in
// the JetBrains order → Revert Selected Changes; g.txt → Get from Revision → Get in the dialog; two files
// → no History up to Here; f.txt → History up to Here → the History tab of f.txt from that commit back.
// Run: npm run build && node test/clicks/filesmenu.mjs
import { launch, META, sleep } from './harness.mjs';

const t = await launch({
  setup: ({ git, write }) => {
    write('f.txt', '1\n2\n3\n');
    write('g.txt', 'g\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
    write('f.txt', '1\nTWO\n3\n');
    write('g.txt', 'g2\n');
    git('commit', '-qam', 'change');
    write('h.txt', 'h\n');
    git('add', '-A');
    git('commit', '-qm', 'later');
    write('g.txt', 'local\n');
  },
});

try {
  const panel = await t.webview('#diffPane');
  await panel.click(await panel.where('#tabLog'));
  await sleep(2500);
  await panel.click(await panel.waitFor('.commit-row .c-subject', 'change'));
  await sleep(1500);
  const file = (name) => panel.waitFor('#lgFiles .row.file', name);

  await panel.click(await file('f.txt'), { button: 'right' });
  await sleep(1200);
  const items = (await t.menu()).map((i) => i.text);
  t.check('the menu of a file of a commit, in the JetBrains order', items.join('|') === [
    'Show Diff', 'Compare with Local', 'Compare Before with Local', 'Jump to Source', 'Open Repository Version',
    'Revert Selected Changes', 'Cherry-Pick Selected Changes', 'Create Patch…', 'Get from Revision', 'History up to Here',
    'Copy Path', 'Copy Absolute Path',
  ].join('|'), items);
  await t.pickMenu('Revert Selected Changes');
  await sleep(2000);
  t.check('Revert Selected Changes: f.txt as before the commit, nothing committed',
    t.read('f.txt') === '1\n2\n3\n' && t.git('log', '-1', '--format=%s').trim() === 'later', t.read('f.txt'));

  await panel.click(await file('g.txt'), { button: 'right' });
  await sleep(1200);
  await t.pickMenu('Get from Revision');
  await sleep(1200);
  const d = await t.dialog();
  t.check('Get from Revision asks first', d?.message === `Get g.txt from ${t.git('rev-parse', '--short=8', 'HEAD~1').trim()}?`, d);
  await t.pressDialog('Get');
  await sleep(1500);
  t.check('…and Get puts the version of the commit into the working tree', t.read('g.txt') === 'g2\n', t.read('g.txt'));

  await panel.click(await file('f.txt'));
  await sleep(300);
  await panel.click(await file('g.txt'), { modifiers: META });
  await sleep(400);
  await panel.click(await file('g.txt'), { button: 'right' });
  await sleep(1200);
  const two = (await t.menu()).map((i) => i.text);
  t.check('with two files selected: everything but History up to Here', !two.includes('History up to Here') && two.length === 11, two);
  await t.key('Escape', 'Escape', 27);
  await sleep(400);

  await panel.click(await file('f.txt'));
  await sleep(300);
  await panel.click(await file('f.txt'), { button: 'right' });
  await sleep(1200);
  await t.pickMenu('History up to Here');
  await sleep(2500);
  await panel.waitFor('#hsList .hist-row', 'base');
  const history = await panel.run(`({ label: doc.getElementById('tabHistoryLabel').textContent,
    rows: [...doc.querySelectorAll('#hsList .hist-row .hist-subject')].map((e) => e.textContent) })`);
  t.check('History up to Here: the History tab of f.txt from that commit back', history.label === 'History: f.txt' && history.rows.join() === 'change,base', history);
  await t.finish();
} catch (e) {
  await t.finish(e);
}
