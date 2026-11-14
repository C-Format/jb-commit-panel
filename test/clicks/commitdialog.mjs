// The first click into the Commit Changes dialog: ⌘K in the Git panel opens it, a click on Sign-off
// commit must toggle it. With VS Code's frosted-glass modal background (workbench.modernUIFrostedGlass,
// on by default in VS Code 1.146) Chromium sometimes sends clicks to the iframe element around a modal
// webview instead of into it; NO_GLASS=1 turns that background off for comparison.
// Run: npm run build && node test/clicks/commitdialog.mjs
import { launch, META, sleep } from './harness.mjs';

const t = await launch({
  settings: process.env.NO_GLASS ? { 'workbench.modernUIFrostedGlass': false, 'workbench.experimental.modernUIFrostedGlass': false } : {},
  setup: ({ git, write }) => {
    git('add', '-A');
    git('commit', '-qm', 'init');
    write('a.txt', 'a\nchanged\n');
  },
});

try {
  const panel = await t.webview('#diffPane');
  await panel.click(await panel.waitFor('#tree .row.file', 'a.txt'));
  await sleep(500);
  await t.key('k', 'KeyK', 75, META);
  await sleep(3000);
  const dialog = await t.webview('#cmsg');
  await sleep(1200);
  await dialog.run(`(window.__ev = [], doc.addEventListener('pointerdown', (e) => window.__ev.push(e.target.id || e.target.className), true), 1)`);
  await t.workbench(`(window.__wb = [], document.addEventListener('pointerdown', (e) => window.__wb.push(e.target.tagName + ' in ' + e.target.parentElement?.className), true), 1)`);
  const before = await dialog.run(`doc.getElementById('signOpt').getAttribute('aria-checked') ?? doc.getElementById('signOpt').className`);
  await dialog.click(await dialog.where('#signOpt'));
  await sleep(800);
  const after = await dialog.run(`doc.getElementById('signOpt').getAttribute('aria-checked') ?? doc.getElementById('signOpt').className`);
  t.check('the first click into the commit dialog toggles Sign-off', before !== after,
    { before, after, dialog: await dialog.run('window.__ev'), workbench: await t.workbench('window.__wb') });
  await t.finish();
} catch (e) {
  await t.finish(e);
}
