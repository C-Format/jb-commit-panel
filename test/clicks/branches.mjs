// The Git Branches popup and Update Project with real input: the Branches icon of the panel's title → the
// popup (actions, Local, Remote, Tags) → "feature" typed, Enter → its actions → Checkout; the same to get back
// to main; ⌘T in the panel → the Update Project form (Merge chosen) → Enter → the remote's new commit is in.
// Run: npm run build && node test/clicks/branches.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { launch, META, sleep } from './harness.mjs';

let fromElsewhere = '';
const t = await launch({
  maximize: false,
  setup: ({ ws, git, write }) => {
    const remote = path.join(ws, '..', 'remote.git');
    const elsewhere = path.join(ws, '..', 'elsewhere');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    write('m.txt', 'm\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('remote', 'add', 'origin', remote);
    git('push', '-q', '-u', 'origin', 'main');
    git('checkout', '-qb', 'feature');
    write('f.txt', 'f\n');
    git('add', '-A');
    git('commit', '-qm', 'feature work');
    git('checkout', '-q', 'main');
    git('tag', 'v1');
    execFileSync('git', ['clone', '-q', remote, elsewhere]);
    const there = (...args) => execFileSync('git', args, { cwd: elsewhere, encoding: 'utf8' });
    there('config', 'user.email', 't@example.com');
    there('config', 'user.name', 'T');
    fs.writeFileSync(path.join(elsewhere, 'e.txt'), 'e\n');
    there('add', '-A');
    there('commit', '-qm', 'from elsewhere');
    there('push', '-q', 'origin', 'main');
    fromElsewhere = there('rev-parse', 'HEAD').trim();
  },
});

/** The rows of the open quick pick, as shown (rows are reused: hidden separator labels of a list before stay in them). */
const rows = () => t.workbench(`[...document.querySelectorAll('.quick-input-widget .monaco-list-row')]
  .filter((r) => r.getBoundingClientRect().height > 0).map((r) => r.innerText.replace(/\\s+/g, ' ').trim())`);
const pickTitle = () => t.workbench(`document.querySelector('.quick-input-widget .quick-input-title')?.textContent ?? ''`);

try {
  const panel = await t.webview('#diffPane');
  const icon = await t.workbench(`(() => { const b = document.querySelector('.action-label[aria-label="Branches…"]');
    if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  t.check('the panel has the Branches icon in its title', !!icon, icon);
  await t.mouse(icon.x, icon.y);
  await sleep(1500);
  const first = await rows();
  t.check('the popup: actions on top, then the branches and tags', first[0]?.startsWith('Update Project…')
    && ['main', 'feature', 'origin/main', 'v1'].every((n) => first.some((r) => r.startsWith(n))), first);
  await t.type('feature');
  await sleep(600);
  await t.key('Enter', 'Enter', 13);
  await sleep(1200);
  const actions = await rows();
  t.check("a branch shows its actions, JetBrains' names", (await pickTitle()).includes("Branch 'feature'")
    && actions[0] === 'Checkout' && actions.includes("Merge 'feature' into 'main'") && actions.includes('Rename…'), { title: await pickTitle(), actions });
  await t.key('Enter', 'Enter', 13);
  await sleep(2500);
  t.check('…Checkout checks it out', t.git('branch', '--show-current').trim() === 'feature', t.git('branch', '--show-current'));

  await t.mouse(icon.x, icon.y);
  await sleep(1500);
  await t.type('main');
  await sleep(600);
  await t.key('Enter', 'Enter', 13);
  await sleep(1200);
  await t.key('Enter', 'Enter', 13);
  await sleep(2500);
  t.check('back to main the same way', t.git('branch', '--show-current').trim() === 'main', t.git('branch', '--show-current'));

  await panel.click(await panel.where('#tabChanges'));
  await sleep(500);
  await t.key('t', 'KeyT', 84, META);
  await sleep(2500);
  const form = await t.webview('#fFields');
  const chosen = await form.run(`[...doc.querySelectorAll('#fFields .form-radio')].map((r) => r.getAttribute('aria-checked')).join()`);
  t.check('⌘T in the panel: the Update Project form, Merge chosen', chosen === 'true,false', chosen);
  await t.key('Enter', 'Enter', 13);
  await sleep(3500);
  const inHead = spawnSync('git', ['merge-base', '--is-ancestor', fromElsewhere, 'HEAD'], { cwd: t.ws }).status === 0;
  t.check('…Enter: the remote\'s new commit is in main', inHead && t.git('log', '-1', '--format=%s').trim() === 'from elsewhere', t.git('log', '--oneline', '-3'));
  await t.finish();
} catch (e) {
  await t.finish(e);
}
