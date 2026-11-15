// Edit in Interactive Rebase with real input: Log → c2's menu → Interactively Rebase from Here… → E on c2 →
// ⌘⏎ → Local Changes with the bar "…stopped to edit c2" → f2.txt changed → Continue in the bar → VS Code's
// dialog "Amend the local changes into … c2 …?" → Amend and Continue → the change is in c2, the rebase done.
// Run: npm run build && node test/clicks/rebaseedit.mjs
import { launch, META, sleep } from './harness.mjs';

const t = await launch({
  maximize: false,
  setup: ({ git, write }) => {
    for (const n of [1, 2, 3]) {
      write(`f${n}.txt`, `${n}\n`);
      git('add', '-A');
      git('commit', '-qm', `c${n}`);
    }
  },
});

try {
  const panel = await t.webview('#diffPane');
  await panel.click(await panel.where('#tabLog'));
  await sleep(2500);
  await panel.click(await panel.waitFor('.commit-row .c-subject', 'c2'), { button: 'right' });
  await sleep(1200);
  await t.pickMenu('Interactively Rebase from Here…');
  await sleep(2500);
  const dialog = await t.webview('#rbList');
  const lead = await dialog.run(`doc.querySelector('#rbList .rb-row.lead .rb-subject')?.textContent`);
  await t.key('e', 'KeyE', 69);
  await sleep(300);
  const plan = await dialog.run(`[...doc.querySelectorAll('#rbList .rb-row')].map((e) => e.className.match(/act-(\\w+)/)[1]).join()`);
  t.check('E on c2 (selected as the start) marks it Edit', lead === 'c2' && plan === 'pick,edit', { lead, plan });
  await t.key('Enter', 'Enter', 13, META);
  await sleep(3500);
  const bar = await panel.run(`({ hidden: doc.getElementById('opBar').hidden, what: doc.querySelector('#opBar .op-what')?.textContent,
    hint: doc.querySelector('#opBar .op-hint')?.textContent, changes: !doc.getElementById('layout').hidden })`);
  t.check('the rebase stops at c2: Local Changes, the bar says so', !bar?.hidden && /stopped to edit [0-9a-f]{8} c2$/.test(bar.what ?? '')
    && bar.hint === 'change the files, then Continue: the changes go into this commit' && bar.changes, bar);

  t.write('f2.txt', '2 edited\n');
  await sleep(2000);
  await panel.click(await panel.waitFor('#opBar [data-op="continue"]'));
  let d = null;
  for (let i = 0; i < 40 && !d; i++) {
    await sleep(250);
    d = await t.dialog();
  }
  t.check('Continue asks to amend the change into c2', /^Amend the local changes into [0-9a-f]{8} c2 and continue the rebase\?$/.test(d?.message ?? '')
    && d.buttons.some((b) => b.text === 'Amend and Continue'), d);
  await t.pressDialog('Amend and Continue');
  await sleep(3000);
  const result = {
    rebasing: t.git('status').includes('rebase'),
    subjects: t.git('log', '--format=%s', '-3').trim().split('\n').join(),
    c2: t.git('show', 'HEAD~1:f2.txt'),
    status: t.git('status', '--porcelain'),
  };
  t.check('…Amend and Continue: the change is in c2, the rebase is done', !result.rebasing && result.subjects === 'c3,c2,c1'
    && result.c2 === '2 edited\n' && result.status === '', result);
  await t.finish();
} catch (e) {
  await t.finish(e);
}
