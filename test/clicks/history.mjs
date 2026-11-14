// Show History with real input: f.txt in the editor → right-click in it → Git → Show History → the History
// tab (the old name before the rename) → a commit → its menu (the files menu, no History up to Here) →
// Show All Affected Files → the Log at that commit; × closes the tab; line 2 selected → Git → Show History
// for Selection → "History: f.txt:2".
// Run: npm run build && node test/clicks/history.mjs
import { launch, META, sleep } from './harness.mjs';

const t = await launch({
  maximize: false,
  setup: ({ git, write }) => {
    write('old.txt', 'one\ntwo\nthree\n');
    git('add', '-A');
    git('commit', '-qm', 'add');
    write('old.txt', 'one\nTWO\nthree\n');
    git('commit', '-qam', 'edit');
    git('mv', 'old.txt', 'f.txt');
    git('commit', '-qm', 'rename');
    write('f.txt', 'ONE\nTWO\nthree\n');
    git('commit', '-qam', 'later');
  },
});

/** Right-click on a line of the editor (from 1), then Git → item. */
async function editorMenu(line, item) {
  const at = await t.workbench(`(() => {
    const lines = [...document.querySelectorAll('.editor-group-container.active .monaco-editor .view-line')]
      .map((e) => e.getBoundingClientRect()).filter((r) => r.height > 0).sort((a, b) => a.y - b.y);
    const r = lines[${line - 1}];
    return r ? { x: r.x + 20, y: r.y + r.height / 2 } : null;
  })()`);
  await t.mouse(at.x, at.y, { button: 'right' });
  await sleep(800);
  await t.pickMenu('Git');
  await sleep(600);
  await t.pickMenu(item);
}

try {
  await t.command('open:f.txt');
  await sleep(1500);
  await editorMenu(1, 'Show History');
  await sleep(2500);
  const panel = await t.webview('#diffPane');
  await panel.waitFor('#hsList .hist-row', 'add');
  const tab = await panel.run(`({ shown: !doc.getElementById('tabHistory').hidden, label: doc.getElementById('tabHistoryLabel').textContent,
    rows: [...doc.querySelectorAll('#hsList .hist-row')].map((e) => e.querySelector('.hist-subject').textContent + (e.querySelector('.hist-at') ? ' @' + e.querySelector('.hist-at').textContent : '')) })`);
  t.check('Git → Show History opens "History: f.txt" with its commits, the old name before the rename', tab.shown && tab.label === 'History: f.txt'
    && tab.rows.join() === 'later,rename,edit @old.txt,add @old.txt', tab);

  await panel.click(await panel.where('#hsList .hist-row', 'edit'));
  await sleep(1500);
  const shown = await panel.run(`doc.querySelector('#hsDiff')?.textContent.includes('old.txt')`);
  t.check('a commit before the rename shows its diff of old.txt', shown, shown);
  await panel.click(await panel.where('#hsList .hist-row', 'edit'), { button: 'right' });
  await sleep(1200);
  const items = (await t.menu()).map((i) => i.text);
  t.check('its menu: the files menu without History up to Here, with Show All Affected Files', !items.includes('History up to Here')
    && ['Show Diff', 'Compare with Local', 'Revert Selected Changes', 'Get from Revision', 'Show All Affected Files', 'Copy Revision Number']
      .every((i) => items.includes(i)), items);
  await t.pickMenu('Show All Affected Files');
  await sleep(3000);
  const log = await panel.run(`({ on: doc.getElementById('tabLog').classList.contains('on'),
    selected: doc.querySelector('.commit-row.selected .c-subject')?.textContent })`);
  t.check('Show All Affected Files: the Log at that commit', log.on && log.selected === 'edit', log);

  await panel.click(await panel.where('#tabHistoryClose'));
  await sleep(500);
  t.check('× closes the History tab', await panel.run(`doc.getElementById('tabHistory').hidden`), null);

  // Line 2, selected whole (⌘L), then Show History for Selection.
  const line2 = await t.workbench(`(() => {
    const r = [...document.querySelectorAll('.editor-group-container.active .monaco-editor .view-line')]
      .map((e) => e.getBoundingClientRect()).filter((r) => r.height > 0).sort((a, b) => a.y - b.y)[1];
    return { x: r.x + 10, y: r.y + r.height / 2 };
  })()`);
  await t.mouse(line2.x, line2.y);
  await sleep(300);
  await t.key('l', 'KeyL', 76, META);
  await sleep(300);
  await editorMenu(2, 'Show History for Selection');
  await sleep(2500);
  await panel.waitFor('#hsList .hist-row', 'add');
  const lines = await panel.run(`({ label: doc.getElementById('tabHistoryLabel').textContent,
    rows: [...doc.querySelectorAll('#hsList .hist-row .hist-subject')].map((e) => e.textContent) })`);
  t.check('Show History for Selection: "History: f.txt:2", the commits that changed line 2', lines.label === 'History: f.txt:2' && lines.rows.join() === 'edit,add', lines);
  await t.finish();
} catch (e) {
  await t.finish(e);
}
