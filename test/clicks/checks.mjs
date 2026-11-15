// Commit Checks and message hints with real input: ⌘K opens the commit dialog for notes.md (a new TODO in
// it); a click turns Check TODO on; a long subject gets its underline; ⌘⏎ → VS Code's dialog "Found 1 TODO
// item…" → Review → the item in a quick pick → Enter opens notes.md at it, nothing committed. Commit… again
// (Check TODO still on) → ⌘⏎ → Commit Anyway commits.
// Run: npm run build && node test/clicks/checks.mjs
import { launch, META, sleep } from './harness.mjs';

const t = await launch({
  maximize: false,
  setup: ({ git, write }) => {
    write('notes.md', '# Notes\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
    write('notes.md', '# Notes\n- TODO: write the docs\n');
  },
});

try {
  const panel = await t.webview('#diffPane');
  await panel.click(await panel.waitFor('#tree .row.file', 'notes.md'));
  await sleep(500);
  await t.key('k', 'KeyK', 75, META);
  await sleep(3000);
  const dialog = await t.webview('#cmsg');
  const todoState = () => dialog.run(`doc.querySelector('#checkOpts .opt[data-check="todo"]').getAttribute('aria-checked')`);
  const before = await todoState();
  await dialog.click(await dialog.where('#checkOpts .opt', 'Check TODO'));
  await sleep(400);
  t.check('a click turns Check TODO on', before === 'false' && (await todoState()) === 'true', { before, after: await todoState() });

  await dialog.click(await dialog.where('#cmsg'));
  const long = 'Docs: notes about what is still to be written, for the next release of the tool';
  await t.type(long);
  await sleep(800);
  const hints = await dialog.run(`[...doc.querySelectorAll('.msg-hints .msg-warn')].map((s) => s.textContent)`);
  t.check('a subject over 72 characters gets its end underlined', hints?.join() === long.slice(72), hints);
  // (⌘A of the menu doesn't come with a key sent this way: the text is selected by the page.)
  await dialog.run(`doc.getElementById('cmsg').select()`);
  await t.type('Docs: notes');
  await sleep(600);
  const short = await dialog.run(`({ value: doc.getElementById('cmsg').value, hints: doc.querySelectorAll('.msg-hints .msg-warn').length })`);
  t.check('…and a short one nothing', short?.value === 'Docs: notes' && short.hints === 0, short);

  const head = t.git('rev-parse', 'HEAD').trim();
  await t.key('Enter', 'Enter', 13, META);
  let d = null;
  for (let i = 0; i < 40 && !d; i++) {
    await sleep(250);
    d = await t.dialog();
  }
  t.check('⌘⏎ asks: the TODO item found, Review or Commit Anyway', d?.message === 'Found 1 TODO item in the changed lines.'
    && ['Review', 'Commit Anyway'].every((b) => d.buttons.some((x) => x.text === b)), d);
  await t.pressDialog('Review');
  await sleep(1500);
  const pick = await t.workbench(`[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].filter((r) => r.getBoundingClientRect().height > 0).map((r) => r.textContent)`);
  t.check('Review lists the item with its place', pick?.length === 1 && pick[0].includes('TODO: write the docs') && pick[0].includes('notes.md:2'), pick);
  await t.key('Enter', 'Enter', 13);
  await sleep(2000);
  const active = await t.workbench(`document.querySelector('.tabs-container .tab.active .label-name')?.textContent`);
  t.check('Enter opens notes.md at it; nothing was committed', active === 'notes.md' && t.git('rev-parse', 'HEAD').trim() === head, { active });

  await t.command('jbCommitPanel.commit');
  await sleep(2500);
  const again = await t.webview('#cmsg');
  const state = await again.run(`({ todo: doc.querySelector('#checkOpts .opt[data-check="todo"]').getAttribute('aria-checked'), message: doc.getElementById('cmsg').value })`);
  t.check('Commit… again: Check TODO still on, the message kept', state?.todo === 'true' && state.message === 'Docs: notes', state);
  await t.key('Enter', 'Enter', 13, META);
  d = null;
  for (let i = 0; i < 40 && !d; i++) {
    await sleep(250);
    d = await t.dialog();
  }
  await t.pressDialog('Commit Anyway');
  await sleep(2500);
  t.check('Commit Anyway commits it', t.git('log', '-1', '--format=%s').trim() === 'Docs: notes' && t.git('status', '--porcelain') === '',
    { subject: t.git('log', '-1', '--format=%s').trim(), status: t.git('status', '--porcelain') });
  await t.finish();
} catch (e) {
  await t.finish(e);
}
