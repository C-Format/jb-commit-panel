// The drop-downs of 0.24 with real input. Local Changes: a.txt only re-indented → ⚙ of the diff → Trim
// Whitespaces → "Only whitespace differences"; ⚙ again, Esc closes just the popup. Log: Branch ∨ → "feat"
// typed → Enter → only the feature branch's commits; User ∨ → a click on Other Dev → only theirs; Graph
// Options → Topologically → the button marked; × on both filters → everything again; ⌘F → Go To
// Hash/Branch/Tag → "feature" → Enter → its commit selected.
// Run: npm run build && node test/clicks/dropdowns.mjs
import { launch, META, sleep } from './harness.mjs';

const t = await launch({
  maximize: false,
  setup: ({ git, write }) => {
    // An hour apart: the log by commit date is c2, f1, c1 for sure.
    const at = (hour) => {
      process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = `2026-11-01T${hour}:00:00Z`;
    };
    at(10);
    write('a.txt', 'one\ntwo\nthree\n');
    git('add', '-A');
    git('commit', '-qm', 'c1');
    git('checkout', '-qb', 'feature');
    write('f.txt', 'f\n');
    git('add', '-A');
    at(11);
    git('commit', '-qm', 'f1', '--author', 'Other Dev <o@example.com>');
    git('checkout', '-q', 'main');
    write('b.txt', 'b\n');
    git('add', '-A');
    at(12);
    git('commit', '-qm', 'c2');
    delete process.env.GIT_AUTHOR_DATE;
    delete process.env.GIT_COMMITTER_DATE;
    write('a.txt', '  one\ntwo\nthree\n');
  },
});

try {
  const panel = await t.webview('#diffPane');
  await panel.click(await panel.waitFor('#tree .row.file', 'a.txt'));
  await sleep(1500);
  const count = () => panel.run(`doc.querySelector('#diffPane .diff-count').textContent`);
  const before = await count();
  await panel.click(await panel.where('#diffPane [data-act="settings"]'));
  await sleep(400);
  await panel.click(await panel.waitFor('#diffSettings .item', 'Trim Whitespaces'));
  await sleep(800);
  t.check('⚙ → Trim Whitespaces: a line only re-indented is no difference', before === '1 difference' && await count() === 'Only whitespace differences',
    { before, after: await count() });
  await panel.click(await panel.where('#diffPane [data-act="settings"]'));
  await sleep(400);
  const open = await panel.run(`!!doc.getElementById('diffSettings')`);
  await t.key('Escape', 'Escape', 27);
  await sleep(400);
  const closed = await panel.run(`({ popup: !!doc.getElementById('diffSettings'), tab: doc.querySelector('.tab.on')?.id })`);
  t.check('…⚙ again, Esc closes just the popup', open && !closed.popup && closed.tab === 'tabChanges', { open, closed });

  await panel.click(await panel.where('#tabLog'));
  await sleep(2500);
  const subjects = () => panel.run(`[...doc.querySelectorAll('.commit-row .c-subject')].map((e) => e.textContent).join()`);
  const all = await subjects();
  await panel.click(await panel.where('#lgf-branch'));
  await sleep(400);
  await t.type('feat');
  await sleep(300);
  await t.key('Enter', 'Enter', 13);
  await sleep(2000);
  const onFeature = await subjects();
  t.check('Branch ∨ → "feat" typed → Enter: the feature branch only', all === 'c2,f1,c1' && onFeature === 'f1,c1'
    && (await panel.run(`doc.getElementById('lgf-branch').textContent`)) === 'Branch: feature', { all, onFeature });
  await panel.click(await panel.where('#lgf-user'));
  await panel.click(await panel.waitFor('#lgPopup .item', 'Other Dev'));
  await sleep(2000);
  t.check('User ∨ → Other Dev: only their commits', await subjects() === 'f1', await subjects());
  await panel.click(await panel.where('#lgGraphOptions'));
  await panel.click(await panel.waitFor('#lgPopup .item', 'Topologically'));
  await sleep(1500);
  t.check('Graph Options → Topologically: the button shows it', await panel.run(`doc.getElementById('lgGraphOptions').classList.contains('on')`), null);
  await panel.click(await panel.where('#lgf-user .clear'));
  await sleep(1200);
  await panel.click(await panel.where('#lgf-branch .clear'));
  await sleep(2000);
  t.check('× on both filters: everything again', await subjects() === 'c2,f1,c1', await subjects());

  await panel.click(await panel.where('.commit-row .c-subject', 'c2'));
  await sleep(300);
  await t.key('f', 'KeyF', 70, META);
  await sleep(1500);
  await t.type('feature');
  await sleep(500);
  await t.key('Enter', 'Enter', 13);
  await sleep(2000);
  const selected = await panel.run(`doc.querySelector('.commit-row.selected .c-subject')?.textContent`);
  t.check('⌘F → Go To Hash/Branch/Tag → "feature" → Enter: its commit selected', selected === 'f1', selected);
  await t.finish();
} catch (e) {
  await t.finish(e);
}
