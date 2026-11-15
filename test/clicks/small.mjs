// The bundle of small things with real input. Stash tab → Stash Changes… (toolbar) → the form: a message
// typed into the focused field, a click on Keep index, Enter → stashed, the staged change still staged. The
// stash's menu → Unstash As… → clicks on Pop stash and Reinstate index, a click on Unstash → the change back,
// staged as it was, the stash gone. Local Changes: s.txt's menu → Local History › Show History → s.txt in
// the editor (the submenu passes the row on).
// Run: npm run build && node test/clicks/small.mjs
import { launch, sleep } from './harness.mjs';

const t = await launch({
  maximize: false,
  setup: ({ git, write }) => {
    write('s.txt', 's\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
    write('s.txt', 'staged\n');
    git('add', 's.txt');
    write('s.txt', 'staged\nand not\n');
  },
});

/** The form's webview, once a form with this field is open. */
const form = async (field) => {
  const f = await t.webview('#fFields');
  await f.waitFor(`#fFields [data-id="${field}"]`);
  return f;
};

try {
  const panel = await t.webview('#diffPane');
  await panel.click(await panel.where('#tabStash'));
  await sleep(1200);
  await panel.click(await panel.waitFor('#stCreate'));
  await sleep(2000);
  let f = await form('message');
  const focused = await f.run(`doc.activeElement?.dataset.id`);
  await t.type('itest keep');
  await f.click(await f.where('#fFields .opt', 'Keep index'));
  await sleep(300);
  const keep = await f.run(`doc.querySelector('#fFields .opt[data-id="keepIndex"]').getAttribute('aria-checked')`);
  await t.key('Enter', 'Enter', 13);
  await sleep(2500);
  t.check('Stash Changes… asks in its form: the message typed, Keep index clicked, Enter', focused === 'message' && keep === 'true'
    && t.git('stash', 'list').includes('itest keep'), { focused, keep, stashes: t.git('stash', 'list') });
  t.check('…the staged change stays staged and in the file', t.git('diff', '--cached', '--name-only').trim() === 's.txt' && t.read('s.txt') === 'staged\n',
    { status: t.git('status', '--porcelain'), file: t.read('s.txt') });

  t.git('reset', '-q', '--hard');
  await sleep(1500);
  await panel.click(await panel.waitFor('#stTree .stash-row', 'itest keep'), { button: 'right' });
  await sleep(1200);
  await t.pickMenu('Unstash As…');
  await sleep(2000);
  f = await form('pop');
  await f.click(await f.where('#fFields .opt', 'Pop stash'));
  await f.click(await f.where('#fFields .opt', 'Reinstate index'));
  await sleep(300);
  const checks = await f.run(`[...doc.querySelectorAll('#fFields .opt')].map((o) => o.getAttribute('aria-checked')).join()`);
  await f.click(await f.where('#fOk'));
  await sleep(2500);
  t.check('Unstash As…: Pop stash and Reinstate index clicked, Unstash', checks === 'true,true' && t.git('stash', 'list') === '', { checks, stashes: t.git('stash', 'list') });
  t.check('…the change is back, staged as it was', t.git('diff', '--cached').includes('+staged') && t.read('s.txt') === 'staged\nand not\n',
    { status: t.git('status', '--porcelain'), file: t.read('s.txt') });

  await panel.click(await panel.where('#tabChanges'));
  await sleep(1000);
  await panel.click(await panel.waitFor('#tree .row.file', 's.txt'), { button: 'right' });
  await sleep(1200);
  await t.pickMenu('Local History');
  await sleep(1000);
  // "Show History" is in the menu itself too (the Git one): the submenu's is the one further right.
  const items = (await t.menu()).filter((i) => i.text === 'Show History').sort((a, b) => b.x - a.x);
  t.check('the file menu has Local History › Show History', items.length === 2, await t.menu());
  if (items[0]) await t.mouse(items[0].x, items[0].y);
  await sleep(2000);
  const active = await t.workbench(`document.querySelector('.tabs-container .tab.active .label-name')?.textContent`);
  t.check('…which shows that file in the editor (and its Timeline)', active === 's.txt', active);
  await t.finish();
} catch (e) {
  await t.finish(e);
}
