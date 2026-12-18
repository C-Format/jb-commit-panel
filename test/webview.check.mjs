// Behaviour checks for the webviews: drives the preview pages (test/preview.ts) in headless Chrome
// over the DevTools protocol and checks clicks, keys and the messages posted to the extension.
// Run: npm run test:webview   (macOS, needs Google Chrome)
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const dir = path.resolve(process.argv[2] ?? 'out/preview');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.resolve('out/chrome-profile-'));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--allow-file-access-from-files', '--window-size=1400,900', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
let id = 0;
const pending = new Map();
function send(method, params = {}) {
  const msgId = ++id;
  ws.send(JSON.stringify({ id: msgId, method, params }));
  return new Promise((resolve, reject) => pending.set(msgId, { resolve, reject }));
}
async function evaluate(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ''}`);
  return r.result.value;
}
async function open(name, width = 1400, height = 900) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `file://${dir}/preview-${name}.html` });
  await sleep(900);
}

let failures = 0;
function check(label, cond, detail) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}${!cond && detail !== undefined ? `  → ${JSON.stringify(detail)}` : ''}`);
  if (!cond) failures++;
}

// JS helpers injected into each page.
const helpers = `
  window.key = (el, init) => el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  window.sent = (type) => window.__sent.filter((m) => m.type === type);
  window.reply = (m) => window.postMessage(m, '*');
  window.wait = (ms) => new Promise((r) => setTimeout(r, ms));
`;

try {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        break;
      }
    } catch { /* not up yet */ }
    await sleep(200);
  }
  await new Promise((r) => ws.addEventListener('open', r));
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id).resolve(m.result ?? m);
      pending.delete(m.id);
    }
  });
  await send('Page.enable');
  await send('Runtime.enable');

  // ------------------------------------------------------------ panel, modal mode (default)
  await open('unified', 1600, 560);
  await evaluate(helpers);
  let r = await evaluate(`(() => ({
    checks: document.querySelectorAll('#tree .check').length,
    formHidden: document.getElementById('commitForm').hidden,
    rows: document.querySelectorAll('#tree .row').length,
    historyVisible: document.getElementById('tabHistory').checkVisibility({ visibilityProperty: true }),
  }))()`);
  check('panel: no checkboxes in modal mode', r.checks === 0, r);
  check('panel: commit form hidden', r.formHidden === true, r);
  check('panel: rows rendered', r.rows === 9, r);
  check('history tab: hidden before opening file history', !r.historyVisible, r);

  r = await evaluate(`(async () => {
    const leaked = [];
    window.addEventListener('keydown', (e) => leaked.push(e.key + (e.metaKey ? '+meta' : '')));
    const tree = document.getElementById('tree');
    tree.focus();
    key(tree, { key: 'k', code: 'KeyK', metaKey: true });
    key(tree, { key: 'x', code: 'KeyX' });
    await wait(50);
    return { open: sent('openCommit'), leaked };
  })()`);
  check('panel: ⌘K opens the dialog with the selected file', r.open.length === 1
    && JSON.stringify(r.open[0]) === JSON.stringify({ type: 'openCommit', paths: ['packaging/distribute_cameras.py'], push: false }), r.open);
  check('panel: ⌘K does not reach VS Code (window listener)', !r.leaked.includes('k+meta') && r.leaked.includes('x'), r.leaked);

  r = await evaluate(`(async () => {
    const tree = document.getElementById('tree');
    key(tree, { key: 'k', code: 'KeyK', metaKey: true, altKey: true });
    // select the Changes group, then the toolbar button
    tree.querySelector('.row.group').click();
    document.getElementById('tbCommit').click();
    await wait(50);
    return sent('openCommit');
  })()`);
  check('panel: ⌥⌘K opens the dialog with push', r[1]?.push === true, r);
  check('panel: toolbar Commit on the group sends its 6 files', r[2]?.paths.length === 6 && r[2]?.push === false, r[2]);

  r = await evaluate(`(async () => {
    const tree = document.getElementById('tree');
    const row = [...tree.querySelectorAll('.row.file')][0];
    const ctx = JSON.parse(row.dataset.vscodeContext);
    const group = JSON.parse(tree.querySelector('.row.group').dataset.vscodeContext);
    const unv = JSON.parse([...tree.querySelectorAll('.row.group')][1].dataset.vscodeContext);
    return { ctx, group, unv };
  })()`);
  check('panel: file row context', r.ctx.webviewSection === 'file' && r.ctx.path, r.ctx);
  check('panel: group row context (multi)', r.group.nodeKind === 'group' && r.group.multi === true, r.group);
  check('panel: single-file group context', r.unv.nodeKind === 'group' && r.unv.multi === false, r.unv);

  r = await evaluate(`(async () => {
    const tree = document.getElementById('tree');
    const row = [...tree.querySelectorAll('.row.file')].find((r) => r.querySelector('.name').textContent === 'todo.txt');
    row.click();
    tree.focus();
    key(tree, { key: 'a', code: 'KeyA', metaKey: true, altKey: true });
    [...tree.querySelectorAll('.row.file')][0].click(); // a versioned file: nothing to add
    key(tree, { key: 'a', code: 'KeyA', metaKey: true, altKey: true });
    await wait(50);
    return { add: sent('addToVcs'), ctx: JSON.parse(row.dataset.vscodeContext) };
  })()`);
  check('panel: ⌥⌘A adds the selected unversioned file only', r.add.length === 1 && r.add[0].paths.join() === 'notes/todo.txt', r.add);
  check('panel: file row context has its group (for Add to VCS)', r.ctx.group === 'unversioned', r.ctx);

  // config switch at runtime: modal → non-modal
  r = await evaluate(`(async () => {
    reply({ type: 'config', nonModalCommit: true });
    await wait(50);
    const res = { checks: document.querySelectorAll('#tree .check').length, formHidden: document.getElementById('commitForm').hidden };
    reply({ type: 'focusMessage', include: ['docs/architecture.md'] });
    await wait(50);
    res.on = [...document.querySelectorAll('#tree .row.file')].filter((r) => r.querySelector('.check.on')).map((r) => r.querySelector('.name').textContent);
    res.focused = document.activeElement.id;
    reply({ type: 'config', nonModalCommit: false });
    await wait(50);
    res.after = { checks: document.querySelectorAll('#tree .check').length, formHidden: document.getElementById('commitForm').hidden };
    return res;
  })()`);
  check('panel: non-modal at runtime shows checkboxes and form', r.checks > 0 && r.formHidden === false, r);
  check('panel: non-modal "Commit File…" checks exactly that file', JSON.stringify(r.on) === '["architecture.md"]', r.on);
  check('panel: non-modal "Commit File…" focuses the message', r.focused === 'message', r.focused);
  check('panel: back to modal hides them', r.after.checks === 0 && r.after.formHidden === true, r.after);

  // Multi-selection, like JetBrains: Shift / ⌘-click, Shift+arrows, ⌘A; actions take the whole selection.
  r = await evaluate(`(async () => {
    const tree = document.getElementById('tree');
    const row = (name) => [...tree.querySelectorAll('.row')].find((x) => x.querySelector('.name').textContent === name);
    const clickRow = (name, mods = {}) => row(name).dispatchEvent(new MouseEvent('click', { bubbles: true, ...mods }));
    const selected = () => [...tree.querySelectorAll('.row.selected .name')].map((n) => n.textContent);
    clickRow('api_camera_sync.py');
    clickRow('architecture.md', { shiftKey: true });
    const range = selected();
    clickRow('reconcile_streams.py', { metaKey: true });
    const added = selected();
    clickRow('apply_plan.py', { metaKey: true });
    const removed = selected();
    tree.focus();
    key(tree, { key: 'z', code: 'KeyZ', metaKey: true, altKey: true });
    const rollback = sent('rollback').at(-1).paths;
    key(tree, { key: 'k', code: 'KeyK', metaKey: true });
    const commit = sent('openCommit').at(-1).paths;
    row('architecture.md').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const ctx = JSON.parse(row('architecture.md').dataset.vscodeContext);
    row('todo.txt').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const outside = { selected: selected(), ctx: JSON.parse(row('todo.txt').dataset.vscodeContext) };
    clickRow('api_camera_sync.py');
    key(tree, { key: 'ArrowDown', shiftKey: true });
    key(tree, { key: 'ArrowDown', shiftKey: true });
    const shiftArrows = selected();
    key(tree, { key: 'a', code: 'KeyA', metaKey: true });
    const all = selected().length;
    key(tree, { key: 'Delete' });
    const del = sent('deleteFiles').at(-1)?.paths;
    clickRow('apply_plan.py');
    return { range, added, removed, rollback, commit, ctx, outside, shiftArrows, all, del, single: selected() };
  })()`);
  check('multi: Shift-click selects the range', JSON.stringify(r.range) === JSON.stringify(['api_camera_sync.py', 'apply_plan.py', 'architecture.md']), r.range);
  check('multi: ⌘-click adds and removes a row', r.added.length === 4 && JSON.stringify(r.removed) === JSON.stringify(['api_camera_sync.py', 'architecture.md', 'reconcile_streams.py']), r);
  check('multi: ⌥⌘Z rolls back every selected file', JSON.stringify(r.rollback) === JSON.stringify(['packaging/api_camera_sync.py', 'docs/architecture.md', 'packaging/reconcile_streams.py']), r.rollback);
  check('multi: ⌘K commits the selected files', r.commit.length === 3, r.commit);
  check('multi: right-click inside the selection hands all paths to the menu', r.ctx.paths?.length === 3 && r.ctx.multi === true && r.ctx.selection === true, r.ctx);
  check('multi: right-click outside it selects just that row', JSON.stringify(r.outside.selected) === '["todo.txt"]' && !r.outside.ctx.paths, r.outside);
  check('multi: Shift+↓ extends the selection', JSON.stringify(r.shiftArrows) === JSON.stringify(['api_camera_sync.py', 'apply_plan.py', 'architecture.md']), r.shiftArrows);
  check('multi: ⌘A selects everything, Delete deletes all its files', r.all === 9 && r.del?.length === 7, r);
  check('multi: a plain click goes back to one row', JSON.stringify(r.single) === '["apply_plan.py"]', r.single);

  // ------------------------------------------------------------ panel, non-modal page
  await open('nonmodal', 1600, 560);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    const msg = document.getElementById('message');
    msg.focus();
    key(msg, { key: 'Enter', metaKey: true });
    await wait(50);
    return sent('commit');
  })()`);
  check('non-modal panel: ⌘⏎ commits checked files', r.length === 1 && r[0].paths.length === 6 && r[0].message.startsWith('Распределение'), r);
  r = await evaluate(`(async () => {
    document.getElementById('commitOptions').click();
    await wait(20);
    return { options: sent('commitOptions').length, hints: !!document.querySelector('#commitForm .msg-hints'), commitChecks: sent('commit')[0]?.checks };
  })()`);
  check('non-modal panel: ⚙ asks for the Commit Checks; the form has message hints', r.options === 1 && r.hints && r.commitChecks === undefined, r);

  r = await evaluate(`(async () => {
    const tree = document.getElementById('tree');
    const row = (name) => [...tree.querySelectorAll('.row')].find((x) => x.querySelector('.name').textContent === name);
    row('api_camera_sync.py').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    row('apply_plan.py').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    tree.focus();
    key(tree, { key: ' ' });
    const off = ['api_camera_sync.py', 'apply_plan.py', 'architecture.md'].map((n) => row(n).querySelector('.check').className);
    key(tree, { key: ' ' });
    const on = ['api_camera_sync.py', 'apply_plan.py'].map((n) => row(n).querySelector('.check').className);
    return { off, on };
  })()`);
  check('multi: Space unchecks every selected file (and only them)', JSON.stringify(r.off) === JSON.stringify(['check off', 'check off', 'check on']), r.off);
  check('multi: Space again checks them back', r.on.every((c) => c === 'check on'), r.on);

  // ------------------------------------------------------------ commit message hints
  await open('dialog-hints', 1000, 700);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(300);
    const ta = document.getElementById('cmsg');
    const layer = document.querySelector('.msg-hints');
    const spans = [...layer.querySelectorAll('.msg-warn')].map((s) => ({ text: s.textContent, msg: s.dataset.msg }));
    const a = ta.getBoundingClientRect();
    const b = layer.getBoundingClientRect();
    const box = [a.left - b.left, a.top - b.top, a.width - b.width, a.height - b.height].map(Math.round);
    const sameLines = layer.scrollHeight === ta.scrollHeight;
    const first = layer.querySelector('.msg-warn').getClientRects()[0];
    ta.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: first.left + 3, clientY: first.top + first.height / 2 }));
    const title = ta.title;
    ta.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: a.left + 10, clientY: a.bottom - 10 }));
    const titleAway = ta.getAttribute('title');
    const margin = ta.classList.contains('with-margin') ? ta.style.getPropertyValue('--margin-col') : null;
    // Many lines: the textarea scrolls, the copy with it.
    ta.value = Array.from({ length: 40 }, (_, i) => i === 30 ? 'x'.repeat(90) : 'line ' + i).join('\\n');
    ta.dispatchEvent(new Event('input'));
    ta.scrollTop = 9999;
    ta.dispatchEvent(new Event('scroll'));
    await wait(50);
    const scrolled = { ta: ta.scrollTop, layer: layer.scrollTop, same: layer.scrollHeight === ta.scrollHeight };
    // Set from code (no input event): picked up by the timer.
    ta.value = 'Short subject\\n\\nBody.';
    await wait(400);
    const cleared = layer.querySelectorAll('.msg-warn').length;
    return { spans, box, sameLines, title, titleAway, margin, scrolled, cleared };
  })()`);
  check('hints: the part of the subject beyond 72 characters is underlined', r.spans[0]?.text === 'анных'
    && r.spans[0]?.msg === 'Subject line is longer than 72 characters', r.spans);
  check('hints: a body right below the subject is underlined (its overlong part with both reasons)', r.spans.length === 3
    && r.spans[1].msg === 'Missing blank line between subject and body' && r.spans[2].msg.split('\n').length === 2, r.spans);
  check('hints: the copy lies exactly over the textarea and wraps the same', r.box.every((v) => v === 0) && r.sameLines, r);
  check('hints: hovering an underline shows its reason, elsewhere nothing', r.title === 'Subject line is longer than 72 characters' && r.titleAway === null, r);
  check('hints: the right margin at 72 characters', r.margin === '72', r.margin);
  check('hints: the copy scrolls with the textarea', r.scrolled.ta > 0 && r.scrolled.ta === r.scrolled.layer && r.scrolled.same, r.scrolled);
  check('hints: a message set from code is checked again', r.cleared === 0, r.cleared);

  // ------------------------------------------------------------ dialog
  await open('dialog');
  await evaluate(helpers);
  r = await evaluate(`(() => ({
    layout: document.getElementById('dlg').className,
    focused: document.activeElement.id,
    legend: document.getElementById('legend').textContent,
    selected: document.querySelector('#ctree .row.selected .name')?.textContent,
    requested: sent('requestDiff').map((m) => m.path),
    button: document.getElementById('commitBtn').textContent,
  }))()`);
  check('dialog: stacked layout in a tall tab', r.layout.includes('stacked') && !r.layout.includes('beside'), r.layout);
  check('dialog: message focused on open', r.focused === 'cmsg', r.focused);
  check('dialog: legend "1 modified"', r.legend === '1 modified', r.legend);
  check('dialog: first included file selected', r.selected === 'api_camera_sync.py', r.selected);
  check('dialog: its diff requested', r.requested.at(-1) === 'packaging/api_camera_sync.py', r.requested);
  check('dialog: default button "Commit"', r.button === 'Commit', r.button);

  r = await evaluate(`(async () => {
    const msg = document.getElementById('cmsg');
    key(msg, { key: 'Enter', metaKey: true });
    await wait(30);
    const status1 = document.getElementById('cstatus').textContent;
    msg.value = 'Fix the thing'; msg.dispatchEvent(new Event('input'));
    document.getElementById('author').value = 'A B <a@b.c>';
    document.getElementById('signOpt').click();
    // include one more file by clicking its checkbox
    const row = [...document.querySelectorAll('#ctree .row.file')].find((r) => r.querySelector('.name').textContent === 'apply_plan.py');
    row.querySelector('.check').click();
    await wait(30);
    const legend = document.getElementById('legend').textContent;
    key(msg, { key: 'Enter', metaKey: true });
    await wait(30);
    return { status1, legend, commits: sent('commit'), drafts: sent('draft') };
  })()`);
  check('dialog: empty message → "Specify commit message"', r.status1 === 'Specify commit message', r.status1);
  check('dialog: legend after checking an added file', r.legend === '1 added, 1 modified', r.legend);
  const c = r.commits[0];
  check('dialog: ⌘⏎ commits checked files with options', r.commits.length === 1 && c.message === 'Fix the thing'
    && JSON.stringify(c.paths.sort()) === JSON.stringify(['packaging/api_camera_sync.py', 'packaging/apply_plan.py'])
    && c.signOff === true && c.author === 'A B <a@b.c>' && c.push === false && c.amend === false, c);
  check('dialog: draft flushed before commit', r.drafts.at(-1)?.message === 'Fix the thing', r.drafts.at(-1));

  // Commit Checks: as the extension keeps them; a click and Space toggle one, the commit takes them along.
  r = await evaluate(`(async () => {
    const opts = () => [...document.querySelectorAll('#checkOpts .opt')].map((o) => o.textContent + ':' + o.getAttribute('aria-checked'));
    const opt = (k) => document.querySelector('#checkOpts .opt[data-check="' + k + '"]');
    const before = opts();
    opt('optimizeImports').click();
    key(opt('todo'), { key: ' ' });
    await wait(20);
    const after = opts();
    const posted = sent('commitChecks').map((m) => m.checks);
    key(document.getElementById('cmsg'), { key: 'Enter', metaKey: true });
    await wait(30);
    return { before, after, posted, commit: sent('commit').at(-1) };
  })()`);
  check('dialog: Commit Checks as kept (Reformat code, Analyze code, Check TODO on)', JSON.stringify(r.before)
    === JSON.stringify(['Reformat code:true', 'Optimize imports:false', 'Cleanup:false', 'Analyze code:true', 'Check TODO:true']), r.before);
  check('dialog: a click and Space toggle a check, each change goes to the extension', r.after[1] === 'Optimize imports:true'
    && r.after[4] === 'Check TODO:false' && r.posted.length === 2 && r.posted[1].optimizeImports === true && r.posted[1].todo === false, r);
  check('dialog: the commit takes the checks along', JSON.stringify(r.commit?.checks)
    === JSON.stringify({ reformat: true, optimizeImports: true, cleanup: false, analyze: true, todo: false }), r.commit);

  r = await evaluate(`(async () => {
    document.getElementById('commitMore').click();
    await wait(30);
    const menuOpen = !document.getElementById('commitMenu').hidden;
    const item = document.getElementById('altCommit').textContent;
    key(document.activeElement, { key: 'Escape' });
    await wait(30);
    const closedByEsc = document.getElementById('commitMenu').hidden;
    const cancelsAfterMenuEsc = sent('cancel').length;
    document.getElementById('commitMore').click();
    await wait(30);
    document.getElementById('altCommit').click();
    await wait(30);
    return { menuOpen, item, closedByEsc, cancelsAfterMenuEsc, last: sent('commit').at(-1), menuHidden: document.getElementById('commitMenu').hidden };
  })()`);
  check('dialog: ∨ opens the menu with "Commit and Push…"', r.menuOpen && r.item.startsWith('Commit and Push…'), r);
  check('dialog: Esc closes the menu, not the dialog', r.closedByEsc && r.cancelsAfterMenuEsc === 0, r);
  check('dialog: menu item commits and pushes', r.last?.push === true && r.menuHidden, r.last);

  r = await evaluate(`(async () => {
    const leaked = [];
    const listen = (e) => leaked.push(e.code + (e.shiftKey ? '+shift' : ''));
    window.addEventListener('keydown', listen);
    const commits = sent('commit').length;
    key(document.getElementById('cmsg'), { key: 'K', code: 'KeyK', metaKey: true, shiftKey: true });
    window.removeEventListener('keydown', listen);
    await wait(30);
    return { leaked, commits: sent('commit').length - commits };
  })()`);
  check('dialog: ⇧⌘K (Push…) stays inside the commit dialog', r.leaked.length === 0 && r.commits === 0, r);

  r = await evaluate(`(async () => {
    const msg = document.getElementById('cmsg');
    key(msg, { key: 'k', code: 'KeyK', metaKey: true, altKey: true });
    await wait(30);
    const push = sent('commit').at(-1).push;
    // amend: check → asks for the last message → fills it; uncheck → clears it again
    msg.value = ''; msg.dispatchEvent(new Event('input'));
    document.getElementById('amendOpt').click();
    await wait(30);
    const asked = sent('amendToggled').at(-1);
    reply({ type: 'amendMessage', message: 'previous message' });
    await wait(30);
    const filled = msg.value;
    document.getElementById('amendOpt').click();
    await wait(300);
    return { push, asked, filled, cleared: msg.value, draft: sent('draft').at(-1) };
  })()`);
  check('dialog: ⌥⌘K commits and pushes', r.push === true, r.push);
  check('dialog: Amend asks for the last message', r.asked?.amend === true, r.asked);
  check('dialog: Amend fills the last message', r.filled === 'previous message', r.filled);
  check('dialog: unchecking Amend clears it', r.cleared === '', r.cleared);
  check('dialog: draft keeps no amend copy', r.draft?.message === '', r.draft);

  r = await evaluate(`(async () => {
    const before = sent('requestDiff').length;
    document.getElementById('diffTitle').click();
    await wait(30);
    const collapsed = document.getElementById('dlg').classList.contains('no-diff');
    const paneHidden = getComputedStyle(document.getElementById('cdiff')).display === 'none';
    document.getElementById('diffTitle').click();
    await wait(100);
    const expanded = !document.getElementById('dlg').classList.contains('no-diff');
    return { collapsed, paneHidden, expanded, requestedAgain: sent('requestDiff').length > before, prefs: sent('prefs').length };
  })()`);
  check('dialog: Diff section collapses', r.collapsed && r.paneHidden, r);
  check('dialog: expanding the Diff loads the diff again', r.expanded && r.requestedAgain, r);

  r = await evaluate(`(async () => {
    reply({ type: 'include', included: ['scripts/old_sync.sh'], push: true });
    await wait(50);
    return {
      legend: document.getElementById('legend').textContent,
      selected: document.querySelector('#ctree .row.selected .name')?.textContent,
      button: document.getElementById('commitBtn').textContent,
      focused: document.activeElement.id,
    };
  })()`);
  check('dialog: re-invoked "Commit File…" replaces the inclusion', r.legend === '1 deleted' && r.selected === 'old_sync.sh', r);
  check('dialog: opened via ⌥⌘K → default "Commit and Push…"', r.button === 'Commit and Push…', r.button);

  r = await evaluate(`(async () => {
    const msg = document.getElementById('cmsg');
    msg.value = 'keep me'; msg.dispatchEvent(new Event('input'));
    key(msg, { key: 'Escape' });
    await wait(30);
    return { cancel: sent('cancel').length, draft: sent('draft').at(-1) };
  })()`);
  check('dialog: Esc cancels and keeps the draft', r.cancel === 1 && r.draft?.message === 'keep me', r);

  r = await evaluate(`(async () => {
    reply({ type: 'busy', busy: true, label: 'Committing…' });
    await wait(20);
    const disabled = document.getElementById('commitBtn').disabled;
    const status = document.getElementById('cstatus').textContent;
    reply({ type: 'busy', busy: false });
    reply({ type: 'error', message: 'Commit failed: hook said no' });
    await wait(20);
    return { disabled, status, after: document.getElementById('cstatus').textContent, enabled: !document.getElementById('commitBtn').disabled };
  })()`);
  check('dialog: busy disables Commit', r.disabled && r.status === 'Committing…', r);
  check('dialog: error shown after busy ends', r.after === 'Commit failed: hook said no' && r.enabled, r);

  // ------------------------------------------------------------ partial commit: checkboxes at the changes
  await open('dialog');
  await evaluate(helpers);
  const partialHelpers = `
    window.boxes = () => [...document.querySelectorAll('#cdiff .jb-include-gutter .jb-include')]
      .filter((b) => getComputedStyle(b.parentElement).visibility !== 'hidden');
    window.states = () => boxes().map((b) => (b.classList.contains('on') ? 1 : 0)).join('');
    window.press = (b) => b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    window.fileCheck = (name) => [...document.querySelectorAll('#ctree .row.file')].find((r) => r.querySelector('.name').textContent === name).querySelector('.check');
    window.state = (name) => fileCheck(name).className.replace('check ', '');
  `;
  await evaluate(partialHelpers);
  r = await evaluate(`(async () => {
    await wait(300);
    const start = { states: states(), file: state('api_camera_sync.py') };
    press(boxes()[1]);
    await wait(80);
    const unchecked = { states: states(), file: state('api_camera_sync.py'), outlined: document.querySelectorAll('#cdiff .cm-merge-b .cm-line.jb-out').length,
      folder: [...document.querySelectorAll('#ctree .row.dir')].find((r) => r.querySelector('.name').textContent === 'packaging').querySelector('.check').className };
    const msg = document.getElementById('cmsg');
    msg.value = 'Part of it'; msg.dispatchEvent(new Event('input'));
    key(msg, { key: 'Enter', metaKey: true });
    await wait(30);
    const c = sent('commit').at(-1);
    const expected = DIFF.modified.replace('from dataclasses import dataclass\\n\\nimport requests\\n', 'from dataclasses import dataclass\\n');
    return { start, unchecked, paths: c.paths, parts: c.partial?.map((p) => p.path), same: c.partial?.[0].content === expected,
      hashes: !!c.partial?.[0].base && !!c.partial?.[0].working && c.partial[0].base !== c.partial[0].working };
  })()`);
  check('partial: every change of a modified file has a checkbox, all checked with the file', r.start.states === '1111' && r.start.file === 'on', r.start);
  check('partial: unchecking a change outlines it and makes the file (and its folder) checked in part',
    r.unchecked.states === '1011' && r.unchecked.file === 'mixed' && r.unchecked.outlined > 0 && r.unchecked.folder.includes('mixed'), r.unchecked);
  check('partial: the commit sends the file with that change reverted, and the hashes of both sides', JSON.stringify(r.paths) === '["packaging/api_camera_sync.py"]'
    && JSON.stringify(r.parts) === '["packaging/api_camera_sync.py"]' && r.same && r.hashes, r);

  r = await evaluate(`(async () => {
    fileCheck('api_camera_sync.py').click();
    await wait(80);
    const whole = { states: states(), file: state('api_camera_sync.py') };
    fileCheck('api_camera_sync.py').click();
    await wait(80);
    const off = { states: states(), file: state('api_camera_sync.py'), legend: document.getElementById('legend').textContent };
    press(boxes()[2]);
    await wait(80);
    const one = { states: states(), file: state('api_camera_sync.py'), legend: document.getElementById('legend').textContent };
    for (const i of [0, 1, 3]) {
      press(boxes()[i]);
      await wait(60);
    }
    const all = { states: states(), file: state('api_camera_sync.py') };
    key(document.getElementById('cmsg'), { key: 'Enter', metaKey: true });
    await wait(30);
    return { whole, off, one, all, last: sent('commit').at(-1) };
  })()`);
  check('partial: the file checkbox in the tree checks all of its changes again', r.whole.file === 'on' && r.whole.states === '1111', r.whole);
  check('partial: unchecking the file unchecks every change', r.off.file === 'off' && r.off.states === '0000' && r.off.legend === '', r.off);
  check('partial: checking one change of an unchecked file checks the file in part', r.one.file === 'mixed' && r.one.states === '0010' && r.one.legend === '1 modified', r.one);
  check('partial: all changes checked one by one: the whole file, committed without parts', r.all.file === 'on' && r.all.states === '1111'
    && !r.last.partial && r.last.paths.includes('packaging/api_camera_sync.py'), r);

  r = await evaluate(`(async () => {
    press(boxes()[3]);
    await wait(60);
    document.querySelector('#cdiff [data-act="unified"]').click();
    await wait(300);
    // The last change is below what the editor draws: scroll to it and back.
    const scroller = document.querySelector('#cdiff .cm-scroller');
    const top = states();
    scroller.scrollTop = 1e6;
    await wait(150);
    const bottom = states();
    scroller.scrollTop = 0;
    await wait(150);
    const unified = { top, bottom, file: state('api_camera_sync.py') };
    // Typed into the diff, then ⌘⏎ before the pause that sends edits: the edit goes first, the part has it.
    const line = [...document.querySelectorAll('#cdiff .cm-line')].find((l) => l.textContent.startsWith('LIMIT'));
    const text = document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode();
    document.querySelector('#cdiff .cm-content').focus();
    const range = document.createRange();
    range.setStart(text, 0);
    range.collapse(true);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.execCommand('insertText', false, 'Y');
    await wait(30); // the editor reads the typed text (between two key presses of a person)
    const before = window.__sent.length;
    // ⌘⏎ right in the diff's editor: it commits, without inserting a line there first.
    key(document.querySelector('#cdiff .cm-content'), { key: 'Enter', metaKey: true });
    await wait(30);
    const order = window.__sent.slice(before).map((m) => m.type).filter((t) => t === 'editWorkingFile' || t === 'commit');
    const c = sent('commit').at(-1);
    return { unified, order, typed: c.partial?.[0].content.includes('YLIMIT'),
      edit: sent('editWorkingFile').at(-1)?.content === DIFF.modified.replace('LIMIT = 48', 'YLIMIT = 48') };
  })()`);
  check('partial: the checkboxes stay when the diff switches to unified', r.unified.top.startsWith('111') && r.unified.bottom.endsWith('0')
    && r.unified.file === 'mixed', r.unified);
  check('partial: ⌘⏎ in the diff commits; text typed there goes to the file first (no extra line), the part has it',
    r.order.join() === 'editWorkingFile,commit' && r.typed && r.edit, r);

  r = await evaluate(`(async () => {
    document.querySelector('#ctree .row.file').click();
    await wait(60);
    const requests = sent('requestDiff').length;
    reply({ type: 'partialStale', path: 'packaging/api_camera_sync.py', message: 'packaging/api_camera_sync.py changed after its changes were checked. Check them again and commit.' });
    await wait(150);
    return { selected: document.querySelector('#ctree .row.selected .name')?.textContent, status: document.getElementById('cstatus').textContent,
      asked: sent('requestDiff').slice(requests).some((m) => m.path === 'packaging/api_camera_sync.py') };
  })()`);
  check('partial: a file that changed meanwhile is shown again, with the reason', r.selected === 'api_camera_sync.py' && r.asked && r.status.includes('changed after'), r);

  // ------------------------------------------------------------ dialog in a short tab
  await open('dialog', 1600, 480);
  await evaluate(helpers);
  r = await evaluate(`(() => ({ layout: document.getElementById('dlg').className }))()`);
  check('dialog: beside layout in a short tab', r.layout.includes('beside'), r.layout);
  r = await evaluate(`(async () => {
    window.dispatchEvent(new Event('resize'));
    return document.getElementById('dlg').className;
  })()`);
  check('dialog: still beside after resize event', r.includes('beside'), r);

  // default inclusion: everything in Changes, nothing unversioned
  await open('dialog-menu');
  await evaluate(helpers);
  r = await evaluate(`(() => document.getElementById('legend').textContent)()`);
  check('dialog: default inclusion = all of Changes', r === '1 added, 4 modified, 1 deleted', r);

  // ------------------------------------------------------------ Log tab
  await open('log', 1600, 520);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    return {
      tab: document.getElementById('tabLog').classList.contains('on'),
      changesHidden: document.getElementById('layout').hidden,
      rows: document.querySelectorAll('.commit-row').length,
      loads: sent('logLoad').length,
      refs: sent('logRefsRequest').length,
      branches: [...document.querySelectorAll('#lgBranchTree .branch-row .name')].map((e) => e.textContent),
      labels: [...document.querySelectorAll('.commit-row')].slice(0, 2).map((row) => row.querySelector('.c-refs')?.textContent),
      lines: document.querySelectorAll('.commit-row .gl').length,
      headRing: document.querySelectorAll('.commit-row .gh').length,
    };
  })()`);
  check('log: opens on the Log tab it was left on', r.tab && r.changesHidden, r);
  check('log: asks for refs and the first page once', r.loads === 1 && r.refs === 1, r);
  check('log: renders only the visible rows (+ buffer)', r.rows > 15 && r.rows < 43, r.rows);
  check('log: branches tree HEAD / Local / Remote (a remote without branches too) / Tags (closed)', JSON.stringify(r.branches) === JSON.stringify(
    ['HEAD (Current Branch)', 'Local', 'feature', 'log', 'master', 'Remote', 'origin', 'feature', 'log', 'master', 'upstream', 'Tags']), r.branches);
  check('log: labels "origin & feature/log", "origin & master"', r.labels[0] === 'origin & feature/log' && r.labels[1] === 'origin & master', r.labels);
  check('log: graph lines and the HEAD ring', r.lines > 20 && r.headRing === 1, r);

  r = await evaluate(`(() => ({
    filesText: document.getElementById('lgFiles').textContent,
    empty: document.getElementById('lgFilesEmpty').textContent,
    branchCtx: [...document.querySelectorAll('#lgBranchTree .branch-row')].map((row) => JSON.parse(row.dataset.vscodeContext)),
    commitCtx: [...document.querySelectorAll('.commit-row')].slice(0, 4).map((row) => JSON.parse(row.dataset.vscodeContext)),
  }))()`);
  check('log: nothing selected → only "Select commit to view changes"', r.filesText === '' && r.empty === 'Select commit to view changes', r);
  const ctxOf = (name) => r.branchCtx.find((c) => c.ref === name);
  check('log: HEAD row context', JSON.stringify(ctxOf('HEAD')) === JSON.stringify({ webviewSection: 'branch', ref: 'HEAD', branchKind: 'head', current: true, favorite: false, preventDefaultContextMenuItems: true }), ctxOf('HEAD'));
  check('log: current local branch context', ctxOf('master')?.branchKind === 'local' && ctxOf('master')?.current === true, ctxOf('master'));
  check('log: remote branch context', ctxOf('origin/feature/log')?.branchKind === 'remote' && ctxOf('origin/feature/log')?.current === false, ctxOf('origin/feature/log'));
  check('log: folders have no branch menu', r.branchCtx.filter((c) => c.webviewSection === 'branch').length === 5, r.branchCtx.length);
  check('log: commit context knows HEAD and merges', r.commitCtx[1].head === true && r.commitCtx[0].head === false && r.commitCtx[3].merge === true, r.commitCtx);

  r = await evaluate(`(async () => {
    const tree = document.getElementById('lgBranchTree');
    const row = (name, nth = 0) => [...tree.querySelectorAll('.branch-row')].filter((x) => x.querySelector('.name').textContent === name)[nth];
    row('log', 1).click(); // origin/feature/log
    await wait(50);
    document.getElementById('lgNewBranch').click();
    document.getElementById('lgUpdate').click();
    document.getElementById('lgDelete').click();
    document.getElementById('lgFetch').click();
    tree.focus();
    key(tree, { key: 'Delete' });
    row('HEAD (Current Branch)').click();
    await wait(50);
    key(tree, { key: 'Delete' }); // HEAD can't be deleted
    document.getElementById('lgDelete').click();
    return sent('logAction');
  })()`);
  check('log: toolbar New Branch from the selected branch', r[0]?.action === 'newBranch' && r[0].ref === 'origin/feature/log', r[0]);
  check('log: toolbar Update / Delete / Fetch', r[1]?.action === 'update' && r[1].branchKind === 'remote' && r[2]?.action === 'deleteBranch' && r[3]?.action === 'fetch', r.slice(1, 4));
  check('log: Delete key deletes the selected branch, never HEAD', r.length === 5 && r[4].action === 'deleteBranch' && r[4].ref === 'origin/feature/log', r);

  // Favorites (★), Tags, remotes in the Branches pane.
  r = await evaluate(`(async () => {
    const tree = document.getElementById('lgBranchTree');
    const rows = () => [...tree.querySelectorAll('.branch-row')];
    const row = (name, nth = 0) => rows().filter((x) => x.querySelector('.name').textContent === name)[nth];
    const stars = rows().filter((x) => x.querySelector('.favorite')).map((x) => JSON.parse(x.dataset.vscodeContext).ref);
    const fav = document.getElementById('lgFavorite');
    row('log', 0).click(); // feature/log, local
    await wait(30);
    const plain = { disabled: fav.disabled, title: fav.title, ctx: JSON.parse(row('log', 0).dataset.vscodeContext).favorite };
    fav.click();
    const posted = sent('logAction').at(-1);
    row('master', 1).click(); // origin/master
    await wait(30);
    const starred = { title: fav.title, icon: fav.querySelector('.codicon').className, ctx: JSON.parse(row('master', 1).dataset.vscodeContext).favorite };
    row('HEAD (Current Branch)').click();
    await wait(30);
    const headDisabled = fav.disabled;
    const closed = rows().length;
    row('Tags').querySelector('[data-action="twisty"]').click();
    await wait(30);
    const tags = rows().slice(closed).map((x) => x.querySelector('.name').textContent);
    const tagCtx = JSON.parse(row('v0.10.0').dataset.vscodeContext);
    row('v0.10.0').click();
    await wait(30);
    const tagButtons = { del: document.getElementById('lgDelete').title, favDisabled: fav.disabled };
    tree.focus();
    key(tree, { key: 'Delete' });
    const del = sent('logAction').at(-1);
    document.getElementById('lgNewBranch').click();
    const fromTag = sent('logAction').at(-1);
    const remoteCtx = JSON.parse(row('upstream').dataset.vscodeContext);
    row('Tags').querySelector('[data-action="twisty"]').click(); // closed again for the checks below
    await wait(30);
    return { stars, plain, posted, starred, headDisabled, tags, tagCtx, tagButtons, del, fromTag, remoteCtx };
  })()`);
  check('log: ★ on the favorite branches (the current one keeps its own mark)', JSON.stringify(r.stars) === '["origin/master"]', r.stars);
  check('log: ★ on the toolbar marks the selected branch as favorite', !r.plain.disabled && r.plain.title === 'Mark as Favorite' && r.plain.ctx === false
    && r.posted?.action === 'favorite' && r.posted.ref === 'feature/log' && r.posted.branchKind === 'local', r);
  check('log: …and unmarks a favorite one; nothing for HEAD', r.starred.title === 'Unmark as Favorite' && r.starred.icon.includes('star-full')
    && r.starred.ctx === true && r.headDisabled, r);
  check('log: Tags open with their twisty, in version order', JSON.stringify(r.tags) === '["v0.3.0","v0.10.0"]', r.tags);
  check('log: a tag has its own menu', JSON.stringify(r.tagCtx) === JSON.stringify({ webviewSection: 'tag', ref: 'v0.10.0', branchKind: 'tag', current: false, preventDefaultContextMenuItems: true }), r.tagCtx);
  check('log: on a tag the trash is Delete Tag (and Delete deletes it); New Branch starts from it; no ★', r.tagButtons.del === 'Delete Tag' && r.tagButtons.favDisabled
    && r.del?.action === 'deleteBranch' && r.del.ref === 'v0.10.0' && r.del.branchKind === 'tag'
    && r.fromTag?.action === 'newBranch' && r.fromTag.ref === 'v0.10.0' && r.fromTag.branchKind === 'tag', r);
  check('log: a remote has its own menu (Fetch, Edit, Remove)', r.remoteCtx.webviewSection === 'remote' && r.remoteCtx.remote === 'upstream', r.remoteCtx);

  r = await evaluate(`(async () => {
    const hashOf = (i) => document.querySelector('.commit-row[data-i="' + i + '"]').dataset.vscodeContext;
    const merge = JSON.parse(hashOf(3)).hash;
    reply({ type: 'logNavigate', hash: merge, to: 'parent' });
    await wait(120);
    const parent = sent('logSelect').at(-1).hash;
    reply({ type: 'logNavigate', hash: merge, to: 'child' });
    await wait(120);
    const child = sent('logSelect').at(-1).hash;
    return { parent, child };
  })()`);
  check('log: Go to Parent Commit (first parent of a merge)', r.parent.startsWith('c1'), r.parent);
  check('log: Go to Child Commit', r.child.startsWith('b2'), r.child);

  r = await evaluate(`(async () => {
    document.querySelector('.commit-row[data-i="3"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await wait(200);
    return {
      sel: sent('logSelect').at(-1)?.hash,
      files: document.querySelectorAll('#lgFiles .row.file').length,
      info: document.getElementById('lgInfo').textContent,
      selectedRow: document.querySelector('.commit-row.selected')?.dataset.i,
    };
  })()`);
  check('log: clicking a commit asks for its details', r.sel?.startsWith('m1') && r.selectedRow === '3', r);
  check('log: shows its files and details', r.files === 6 && r.info.includes('In 2 branches: master, origin/master') && r.info.startsWith('Merge branch'), r);

  r = await evaluate(`(async () => {
    const list = document.getElementById('lgList');
    list.focus();
    key(list, { key: 'ArrowDown' });
    await wait(150);
    const sel = sent('logSelect').at(-1).hash;
    key(list, { key: 'd', code: 'KeyD', metaKey: true });
    key(list, { key: 'Enter' });
    await wait(150);
    const file = [...document.querySelectorAll('#lgFiles .row.file')].find((f) => f.textContent.includes('apply_plan.py'));
    file.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const dt = new DataTransfer();
    list.focus();
    document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
    return { sel, diffs: sent('logShowDiff'), copied: dt.getData('text/plain') };
  })()`);
  check('log: ↓ selects the next commit', r.sel?.startsWith('f2'), r.sel);
  check('log: ⌘D and Enter open the diff window of the commit', r.diffs.length >= 2 && r.diffs[0].hash.startsWith('f2') && r.diffs[1].hash.startsWith('f2'), r.diffs);
  check('log: double-click on a changed file opens it in the diff window', r.diffs.at(-1)?.path === 'packaging/apply_plan.py', r.diffs.at(-1));
  check('log: ⌘C copies the selected hash', r.copied.startsWith('f2') && r.copied.length === 40, r.copied);

  // The files menu of a commit: rows carry the commit and the selected files (not the Local Changes
  // menu); F4 is Jump to Source.
  r = await evaluate(`(async () => {
    const sel = sent('logSelect').at(-1).hash;
    const rows = () => [...document.querySelectorAll('#lgFiles .row.file')];
    const ctxOf = (el) => JSON.parse(el.dataset.vscodeContext);
    const one = rows().find((f) => f.textContent.includes('apply_plan.py'));
    one.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    one.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const single = ctxOf(one);
    const other = rows().find((f) => f !== one);
    other.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }));
    other.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const several = ctxOf(other);
    const tree = document.getElementById('lgFiles');
    tree.focus();
    key(tree, { key: 'F4' });
    const f4 = sent('commitFiles').at(-1);
    return { sel, single, several, f4 };
  })()`);
  check('log files menu: a file row belongs to the commit and has that file', r.single.webviewSection === 'logFile' && r.single.key === r.sel
    && JSON.stringify(r.single.paths) === '["packaging/apply_plan.py"]' && r.single.multi === false && typeof r.single.deleted === 'boolean', r.single);
  check('log files menu: with several files selected the menu gets all of them', r.several.webviewSection === 'logFile' && r.several.multi === true
    && r.several.paths.length === 2 && r.several.paths.includes('packaging/apply_plan.py'), r.several);
  check('log files menu: F4 is Jump to Source for the selected files', r.f4?.action === 'open' && r.f4.key === r.sel && r.f4.paths.length === 2, r.f4);

  r = await evaluate(`(async () => {
    const input = document.getElementById('lgText');
    input.value = 'камер';
    input.dispatchEvent(new Event('input'));
    await wait(500);
    const text = sent('logLoad').at(-1);
    const dotsOnly = document.querySelectorAll('.commit-row .gl').length === 0;
    document.getElementById('lgRegex').click();
    await wait(50);
    const regex = sent('logLoad').at(-1);
    const usersAsked = sent('logUsersRequest').length;
    document.getElementById('lgf-user').click();
    await wait(30);
    const loading = document.getElementById('lgPopup')?.textContent.includes('Loading…');
    reply({ type: 'logUsers', users: ['Dev One', 'Other Dev'], me: 'Dev One' });
    await wait(30);
    const items = () => [...document.querySelectorAll('#lgPopup .item')].map((e) => e.textContent);
    const popupRows = items();
    const search = document.querySelector('#lgPopup input');
    search.value = 'other';
    search.dispatchEvent(new Event('input'));
    const matching = items();
    key(search, { key: 'Enter' });
    await wait(80);
    const pick = { asked: sent('logUsersRequest').length - usersAsked, loading, popupRows, matching, closed: !document.getElementById('lgPopup') };
    const userBtn = document.getElementById('lgf-user').textContent;
    const user = sent('logLoad').at(-1);
    document.querySelector('#lgf-user [data-clear]').click();
    await wait(50);
    const cleared = sent('logLoad').at(-1);
    input.value = '';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.dispatchEvent(new Event('input'));
    await wait(500);
    return { text, dotsOnly, regex, pick, userBtn, user, cleared, linesBack: document.querySelectorAll('.commit-row .gl').length };
  })()`);
  check('log: typing in "Text or hash" reloads with the text', r.text.filter.text === 'камер' && r.text.skip === 0, r.text);
  check('log: a text filter draws dots only (parents aren’t in the list)', r.dotsOnly, r.dotsOnly);
  check('log: .* reloads as a regex', r.regex.filter.regex === true, r.regex.filter);
  check('log: User ∨ opens a drop-down, asks for the users and shows them when they come', r.pick.asked === 1 && r.pick.loading
    && JSON.stringify(r.pick.popupRows) === JSON.stringify(['All', 'Select…', 'meDev One', 'Dev One', 'Other Dev']), r.pick);
  check('log: typing in the drop-down keeps the matching users, Enter picks the first one', JSON.stringify(r.pick.matching) === '["Other Dev"]'
    && r.pick.closed, r.pick);
  check('log: the picked user shows on the button and filters', r.userBtn === 'User: Other Dev' && JSON.stringify(r.user.filter.users) === '["Other Dev"]', r);
  check('log: × clears the filter', r.cleared.filter.users === undefined, r.cleared.filter);
  check('log: lines come back without filters', r.linesBack > 20, r.linesBack);

  r = await evaluate(`(async () => {
    const branchRow = (name, nth = 0) => [...document.querySelectorAll('#lgBranchTree .branch-row')].filter((row) => row.querySelector('.name').textContent === name)[nth];
    branchRow('master').click();
    await wait(200);
    const revealed = sent('logSelect').at(-1).hash;
    branchRow('master').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await wait(80);
    const filtered = sent('logLoad').at(-1).filter.branches;
    const branchBtn = document.getElementById('lgf-branch').textContent;
    const search = document.getElementById('lgBranchSearch');
    search.value = 'log';
    search.dispatchEvent(new Event('input'));
    const found = [...document.querySelectorAll('#lgBranchTree .branch-row .name')].map((e) => e.textContent);
    search.value = '';
    search.dispatchEvent(new Event('input'));
    const refsBefore = sent('logRefsRequest').length;
    const loadsBefore = sent('logLoad').length;
    reply({ type: 'logChanged' });
    await wait(80);
    return { revealed, filtered, branchBtn, found, refs: sent('logRefsRequest').length - refsBefore, loads: sent('logLoad').length - loadsBefore };
  })()`);
  check('log: clicking a branch goes to its commit', r.revealed?.startsWith('b1'), r.revealed);
  check('log: double-clicking a branch filters by it', JSON.stringify(r.filtered) === '["master"]' && r.branchBtn === 'Branch: master', r);
  check('log: branch search keeps matching branches and their folders', JSON.stringify(r.found) === JSON.stringify(['Local', 'feature', 'log', 'Remote', 'origin', 'feature', 'log']), r.found);
  check('log: logChanged reloads refs and commits', r.refs === 1 && r.loads === 1, r);

  r = await evaluate(`(async () => {
    await wait(300);
    const list = document.getElementById('lgList');
    const row = document.querySelector('.commit-row[data-i="2"]');
    row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    list.focus();
    key(list, { key: 'F2' });
    await wait(30);
    return { sent: sent('editMessage'), hash: JSON.parse(row.dataset.vscodeContext).hash };
  })()`);
  check('log: F2 edits the message of the selected commit', r.sent.length === 1 && r.sent[0].hash === r.hash, r);

  // Several commits: Shift / ⌘-click, Shift+arrows, ⌘A; their details, the context menu, ⌘C, Show Diff.
  r = await evaluate(`(async () => {
    const list = document.getElementById('lgList');
    const row = (i) => document.querySelector('.commit-row[data-i="' + i + '"]');
    const hashOf = (i) => JSON.parse(row(i).dataset.vscodeContext).hash;
    const [H0, H1] = [hashOf(0), hashOf(1)];
    const down = (i, init = {}) => row(i).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, ...init }));
    const selectedRows = () => [...document.querySelectorAll('.commit-row.selected')].map((e) => Number(e.dataset.i));
    down(1);
    await wait(120);
    down(3, { shiftKey: true });
    await wait(300);
    const range = {
      rows: selectedRows(), sel: sent('logSelect').at(-1),
      files: document.querySelectorAll('#lgFiles .row.file').length,
      infos: [...document.querySelectorAll('#lgInfo .ci-commit .ci-subject')].map((e) => e.textContent),
    };
    down(5, { metaKey: true });
    await wait(300);
    const added = { rows: selectedRows(), hashes: sent('logSelect').at(-1).hashes };
    row(5).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const ctx = JSON.parse(row(5).dataset.vscodeContext);
    down(3, { metaKey: true }); // ⌘-click on a selected commit takes it out
    await wait(300);
    const removed = { rows: selectedRows(), hashes: sent('logSelect').at(-1).hashes };
    // Two selected, ⌘-click on the focused one: the other one stays, alone and focused.
    down(4);
    await wait(120);
    down(6, { metaKey: true });
    await wait(300);
    down(6, { metaKey: true });
    await wait(300);
    const leadOut = { rows: selectedRows(), sel: sent('logSelect').at(-1), files: document.querySelectorAll('#lgFiles .row.file').length };
    down(1);
    await wait(120);
    down(2, { metaKey: true });
    down(5, { metaKey: true });
    await wait(300);
    list.focus();
    const dt = new DataTransfer();
    document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
    key(list, { key: 'Enter' });
    const diff = sent('logShowDiff').at(-1);
    const edits = sent('editMessage').length;
    key(list, { key: 'F2' });
    const f2 = sent('editMessage').length - edits;
    down(2);
    await wait(120);
    key(list, { key: 'ArrowDown', shiftKey: true });
    key(list, { key: 'ArrowDown', shiftKey: true });
    key(list, { key: 'ArrowUp', shiftKey: true });
    await wait(300);
    const arrows = { rows: selectedRows(), sel: sent('logSelect').at(-1) };
    row(2).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const pairCtx = JSON.parse(row(2).dataset.vscodeContext);
    key(list, { key: 'a', code: 'KeyA', metaKey: true });
    await wait(300);
    const rendered = document.querySelectorAll('.commit-row').length;
    const all = { selected: selectedRows().length, rendered, hashes: sent('logSelect').at(-1).hashes?.length, total: new Set(LOG.commits.map((c) => c.hash)).size };
    // Too many commits for their changes: details of the first ones, a notice instead of the files.
    const allKey = sent('logSelect').at(-1).hashes.join(',');
    const d = (h) => ({ hash: h, parents: [], author: 'A', email: 'a@x', time: 1, committer: 'A', committerEmail: 'a@x', committerTime: 1, message: 'subject ' + h.slice(0, 2) });
    reply({ type: 'logDetails', hash: allKey, commits: [d(H0), d(H1)], total: all.total, files: [], notice: 'Select at most 100 commits to see their changes', iconCss: '' });
    await wait(50);
    const many = { info: document.getElementById('lgInfo').textContent, files: document.getElementById('lgFilesEmpty').textContent };
    down(0);
    await wait(200);
    row(0).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const single = { rows: selectedRows(), ctx: JSON.parse(row(0).dataset.vscodeContext), sel: sent('logSelect').at(-1) };
    return {
      range, added, ctx, removed, leadOut, copied: dt.getData('text/plain'), diff, f2, arrows, pairCtx, all, many, single,
      hashes: [0, 1, 2, 3, 4, 5, 6].map(hashOf),
    };
  })()`);
  const H = r.hashes;
  check('log: Shift-click selects the range and asks for its details (newest first)', JSON.stringify(r.range.rows) === '[1,2,3]'
    && JSON.stringify(r.range.sel?.hashes) === JSON.stringify(H.slice(1, 4)) && r.range.sel?.hash === H[3], r.range);
  check('log: several commits show their files together and each one\'s details', r.range.files === 3 && r.range.infos.length === 3, r.range);
  check('log: ⌘-click adds a commit', JSON.stringify(r.added.rows) === '[1,2,3,5]' && r.added.hashes?.length === 4, r.added);
  check('log: the context menu of a selected row gets the whole selection', r.ctx.multi === true
    && JSON.stringify(r.ctx.hashes) === JSON.stringify([H[1], H[2], H[3], H[5]]) && r.ctx.merge === true && r.ctx.pair === false, r.ctx);
  check('log: exactly two selected commits are a pair for Compare Versions', r.pairCtx.pair === true && r.pairCtx.multi === true
    && JSON.stringify(r.pairCtx.hashes) === JSON.stringify([H[2], H[3]]), r.pairCtx);
  check('log: ⌘-click on a selected commit takes it out', JSON.stringify(r.removed.rows) === '[1,2,5]' && r.removed.hashes?.length === 3, r.removed);
  check('log: taking out the focused one of two leaves the other one selected and shown', JSON.stringify(r.leadOut.rows) === '[4]'
    && r.leadOut.sel?.hash === H[4] && !r.leadOut.sel?.hashes && r.leadOut.files === 6, r.leadOut);
  check('log: ⌘C copies the selected hashes', r.copied === [H[1], H[2], H[5]].join(' '), r.copied);
  check('log: Enter shows the diff of the selected commits together', JSON.stringify(r.diff?.hashes) === JSON.stringify([H[1], H[2], H[5]]), r.diff);
  check('log: F2 does nothing with several commits', r.f2 === 0, r.f2);
  check('log: Shift+arrows extend and shrink the range from the anchor', JSON.stringify(r.arrows.rows) === '[2,3]'
    && JSON.stringify(r.arrows.sel?.hashes) === JSON.stringify([H[2], H[3]]), r.arrows);
  check('log: ⌘A selects every loaded commit', r.all.selected === r.all.rendered && r.all.hashes === r.all.total, r.all);
  check('log: too many commits: the first ones\' details, "…and N more", a notice instead of the files',
    r.many.info.endsWith(`…and ${r.all.total - 2} more commits`) && r.many.info.startsWith('subject') && r.many.files === 'Select at most 100 commits to see their changes', r.many);
  check('log: a click selects one commit again (context without the selection)', JSON.stringify(r.single.rows) === '[0]'
    && !r.single.ctx.multi && !r.single.ctx.hashes && r.single.sel?.hash === H[0] && !r.single.sel?.hashes, r.single);

  r = await evaluate(`(async () => {
    const bar = document.getElementById('lgCompareBar');
    const loads = () => sent('logLoad');
    const before = loads().length;
    reply({ type: 'logCompare', base: 'master', head: 'feature/log' });
    await wait(50);
    const shown = { hidden: bar.hidden, text: document.getElementById('lgCompareText').textContent, filter: loads().at(-1).filter, focus: document.activeElement?.id };
    document.getElementById('lgCompareSwap').click();
    await wait(30);
    const swapped = { text: document.getElementById('lgCompareText').textContent, compare: loads().at(-1).filter.compare };
    document.getElementById('lgCompareClose').click();
    await wait(30);
    const closed = { hidden: bar.hidden, compare: loads().at(-1).filter.compare ?? null, branch: loads().at(-1).filter.branches ?? null };
    // The toolbar button compares the branch selected in the Branches pane.
    const row = [...document.querySelectorAll('#lgBranchTree .branch-row')].find((e) => e.textContent.trim() === 'log' && JSON.parse(e.dataset.vscodeContext).branchKind === 'local');
    row.click();
    document.getElementById('lgCompare').click();
    await wait(30);
    const action = sent('logAction').at(-1);
    // A branch picked in the Branch filter ends the comparison; "All branches" comes without the field.
    reply({ type: 'logCompare', base: 'master', head: 'feature/log' });
    await wait(30);
    reply({ type: 'logPicked', kind: 'branch', filter: { branches: ['master'] } });
    await wait(30);
    const picked = { hidden: bar.hidden, filter: loads().at(-1).filter };
    reply({ type: 'logPicked', kind: 'branch', filter: {} });
    await wait(30);
    const all = loads().at(-1).filter.branches ?? null;
    return { loads: loads().length - before, shown, swapped, closed, action, picked, all };
  })()`);
  check('log: Compare with Current Branch shows what the list is and loads that range', !r.shown.hidden && r.shown.text === 'Commits in feature/log that are not in master'
    && r.shown.filter.compare?.base === 'master' && r.shown.filter.compare?.head === 'feature/log' && r.shown.focus === 'lgList', r.shown);
  check('log: Swap compares the other way', r.swapped.text === 'Commits in master that are not in feature/log' && r.swapped.compare.base === 'feature/log', r.swapped);
  check('log: closing the comparison shows everything again', r.closed.hidden && r.closed.compare === null && r.closed.branch === null, r.closed);
  check('log: the compare button takes the selected branch', r.action?.action === 'compare' && r.action.ref === 'feature/log' && r.action.branchKind === 'local', r.action);
  check('log: a Branch filter ends the comparison', r.picked.hidden && JSON.stringify(r.picked.filter.branches) === '["master"]' && !r.picked.filter.compare, r.picked);
  check('log: "All branches" clears the Branch filter (the field arrives dropped)', r.all === null, r.all);

  r = await evaluate(`(async () => {
    const tree = document.getElementById('lgList');
    tree.focus();
    key(tree, { key: 'k', code: 'KeyK', metaKey: true });
    document.getElementById('tabChanges').click();
    await wait(50);
    return { commit: sent('openCommit').length, changesVisible: !document.getElementById('layout').hidden, logHidden: document.getElementById('logHost').hidden };
  })()`);
  check('log: ⌘K still opens the commit dialog from the Log tab', r.commit === 1, r);
  check('tabs: Local Changes tab switches back', r.changesVisible && r.logHidden, r);

  r = await evaluate(`(async () => {
    reply({ type: 'showTab', tab: 'log' });
    await wait(30);
    const log = !document.getElementById('logHost').hidden;
    reply({ type: 'showTab', tab: 'changes' });
    reply({ type: 'setMessage', message: 'undone commit message' });
    await wait(30);
    return { log, changes: !document.getElementById('layout').hidden, message: document.getElementById('message').value };
  })()`);
  check('tabs: the extension can switch tabs (conflicts → Local Changes)', r.log && r.changes, r);
  check('panel: Undo Commit message lands in the commit form', r.message === 'undone commit message', r.message);

  // ------------------------------------------------------------ Stash tab
  await open('stash', 1600, 520);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(150);
    const first = {
      tab: document.getElementById('tabStash').classList.contains('on'),
      lists: sent('stashList').length,
      filesReq: sent('stashFilesRequest').map((m) => m.hash.slice(0, 2)),
      rows: document.querySelectorAll('#stTree .row').length,
    };
    [...document.querySelectorAll('#stTree .row.file')][1].click();
    await wait(120);
    const diffReq = sent('stashDiff').at(-1);
    const stashHeader = document.querySelector('#stDiff .diff-header')?.textContent ?? '';
    const changesHeader = document.querySelector('#diffPane .diff-header')?.textContent ?? '';
    document.getElementById('stApply').click();
    document.getElementById('stPop').click();
    document.querySelectorAll('#stTree .stash-row')[1].querySelector('[data-action="twisty"]').click();
    await wait(50);
    const filesReq2 = sent('stashFilesRequest').map((m) => m.hash.slice(0, 2));
    const tree = document.getElementById('stTree');
    document.querySelectorAll('#stTree .stash-row')[1].click();
    tree.focus();
    key(tree, { key: 'Delete' });
    [...document.querySelectorAll('#stTree .row.file')][0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    document.getElementById('stCreate').click();
    reply({ type: 'stashChanged' });
    await wait(50);
    return {
      first, diffReq, stashHeader, changesHeader, filesReq2, actions: sent('stashAction'), lists: sent('stashList').length,
      ctx: JSON.parse(document.querySelector('#stTree .stash-row').dataset.vscodeContext),
      fileCtx: JSON.parse(document.querySelector('#stTree .row.file').dataset.vscodeContext),
    };
  })()`);
  check('stash: opens on the Stash tab, asks for the list once', r.first.tab && r.first.lists === 1, r.first);
  check('stash: an opened stash asks for its files', JSON.stringify(r.first.filesReq) === '["s0"]' && r.first.rows === 5, r.first);
  check('stash: a file asks for its diff in that stash', r.diffReq?.hash.startsWith('s0') && r.diffReq.path === 'docs/architecture.md', r.diffReq);
  check('stash: the diff goes to the Stash pane, not Local Changes', r.stashHeader.includes('stash@{0}') && !r.changesHeader.includes('stash@{0}'), r);
  const acts = r.actions.map((a) => `${a.action}:${a.hash?.slice(0, 2) ?? ''}${a.path ? ':' + a.path : ''}`);
  check('stash: Apply / Pop act on the stash of the selected file', acts[0] === 'apply:s0' && acts[1] === 'pop:s0', acts);
  check('stash: the twisty opens a stash and loads its files', JSON.stringify(r.filesReq2) === '["s0","s1"]', r.filesReq2);
  check('stash: Delete drops the selected stash', acts[2] === 'drop:s1', acts);
  check('stash: double-click on a file opens the diff window there', acts[3] === 'showDiff:s0:packaging/api_camera_sync.py', acts);
  check('stash: toolbar Stash Changes…', acts[4] === 'create:', acts);
  check('stash: stashChanged asks for the list again', r.lists === 2, r.lists);
  check('stash: context for the menus', r.ctx.webviewSection === 'stash' && r.ctx.hash.startsWith('s0') && r.fileCtx.webviewSection === 'stashFile' && r.fileCtx.path, r);

  // ------------------------------------------------------------ diff window of a commit
  await open('diffwin', 1200, 760);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    const files = document.querySelectorAll('#dwTree .row.file').length;
    const selected = document.querySelector('#dwTree .row.selected .name')?.textContent;
    const requested = sent('requestDiff').at(-1)?.path;
    document.getElementById('dwGroup').click();
    await wait(400);
    const prefs = sent('diffPrefs').at(-1)?.prefs;
    key(document.getElementById('dwTree'), { key: 'Escape' });
    return { files, selected, requested, prefs, cancel: sent('cancel').length, groups: document.querySelectorAll('#dwTree .row.dir').length,
      readOnly: [...document.querySelectorAll('#dwDiff .cm-content')].every((c) => c.contentEditable === 'false') && !document.querySelector('#dwDiff .jb-revert') };
  })()`);
  check('diff window: a commit is read-only, no revert arrows', r.readOnly, r.readOnly);
  check('diff window: commit files, the asked one selected and shown', r.files === 6 && r.selected === 'distribute_cameras.py' && r.requested === 'packaging/distribute_cameras.py', r);
  check('diff window: grouping toggles and is remembered', r.groups === 0 && r.prefs?.groupByDir === false, r);
  check('diff window: Esc closes it', r.cancel === 1, r.cancel);

  // ------------------------------------------------------------ Push Commits dialog
  await open('push', 900, 600);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(150);
    const foot = document.querySelector('.push-foot').getBoundingClientRect();
    return {
      branch: document.querySelector('#pList .pbranch').textContent,
      commits: [...document.querySelectorAll('#pList .pcommit')].map((e) => e.textContent.slice(0, 9)),
      selected: document.querySelector('#pList .prow.selected')?.dataset.key,
      focused: document.activeElement?.id,
      select: sent('pushSelect').map((m) => m.key),
      root: document.querySelector('#pTree .row.group')?.textContent,
      files: document.querySelectorAll('#pTree .row.file').length,
      preview: getComputedStyle(document.getElementById('pDiff')).display !== 'none',
      tags: document.getElementById('tagsCheck').classList.contains('on'),
      push: !document.getElementById('pPush').disabled,
      footVisible: foot.bottom <= innerHeight && foot.height > 20,
    };
  })()`);
  check('push: the branch row says what goes where', r.branch === 'feature/spa-parallel→origin:feature/spa-parallel', r.branch);
  check('push: the commits to push are listed', r.commits.length === 3 && r.commits[0] === 'frontend2', r.commits);
  check('push: the branch row is selected, the list has focus (Enter pushes)', r.selected === 'all' && r.focused === 'pList', r);
  check('push: the files of all commits, under a "N files" root', JSON.stringify(r.select) === '["all"]' && r.root === '10 files' && r.files === 10, r);
  check('push: no diff preview at first, Push tags from the prefs, Push enabled', !r.preview && r.tags && r.push, r);
  check('push: the buttons fit in the window', r.footVisible, r);

  r = await evaluate(`(async () => {
    const list = document.getElementById('pList');
    document.querySelectorAll('#pList .pcommit')[2].click();
    await wait(60);
    const third = { key: sent('pushSelect').at(-1).key, files: document.querySelectorAll('#pTree .row.file').length };
    list.focus();
    key(list, { key: 'ArrowUp' });
    await wait(60);
    const merge = { key: sent('pushSelect').at(-1).key, placeholder: document.querySelector('#pTree .placeholder')?.textContent };
    key(list, { key: 'Home' });
    await wait(60);
    key(list, { key: 'd', code: 'KeyD', metaKey: true });
    await wait(150);
    const diff = sent('pushDiff').at(-1);
    const preview = getComputedStyle(document.getElementById('pDiff')).display !== 'none';
    const header = document.querySelector('#pDiff .diff-header')?.textContent;
    await wait(350);
    const prefs = sent('pushPrefs').at(-1)?.prefs;
    document.getElementById('pPreview').click();
    await wait(30);
    return { third, merge, diff, preview, header, prefs, hidden: getComputedStyle(document.getElementById('pDiff')).display === 'none' };
  })()`);
  check('push: a commit shows its own files', r.third.key.startsWith('p1') && r.third.files === 8, r.third);
  check('push: arrows walk the list; a merge without own changes says so', r.merge.key.startsWith('p2') && r.merge.placeholder === 'No changed files', r.merge);
  check('push: ⌘D turns the diff preview on and shows the selected file', r.preview && r.diff?.key === 'all' && r.diff.path === 'backend/spa2/views.py' && r.header.includes('views.py'), r);
  check('push: the preview is remembered and toggles off', r.prefs?.preview === true && r.hidden, r);

  r = await evaluate(`(async () => {
    document.querySelector('#pList [data-act="target"]').click();
    await wait(30);
    const input = document.getElementById('pTargetInput');
    const editing = { focused: document.activeElement === input, value: input.value, options: document.querySelectorAll('#pTargets option').length };
    input.value = 'scratch';
    key(input, { key: 'Escape' });
    await wait(30);
    const afterEsc = { input: !!document.getElementById('pTargetInput'), targets: sent('pushTarget').length, cancel: sent('cancel').length };
    document.querySelector('#pList [data-act="target"]').click();
    await wait(30);
    document.getElementById('pTargetInput').value = 'feature/new-name';
    key(document.getElementById('pTargetInput'), { key: 'Enter' });
    await wait(30);
    const waiting = { target: sent('pushTarget').at(-1)?.target, push: document.getElementById('pPush').disabled, status: document.getElementById('pStatus').textContent, runs: sent('pushRun').length };
    reply({ type: 'pushInfo', info: { repoName: 'submarine', branch: 'feature/spa-parallel', remotes: ['origin'], remote: 'origin', target: 'feature/new-name', isNew: true,
      commits: [], more: false, remoteBranches: ['main'] } });
    await wait(60);
    return { editing, afterEsc, waiting, row: document.querySelector('#pList .pbranch').textContent, note: document.querySelector('#pList .pnote')?.textContent,
      push: !document.getElementById('pPush').disabled };
  })()`);
  check('push: clicking the target edits it in place, with the remote branches offered', r.editing.focused && r.editing.value === 'feature/spa-parallel' && r.editing.options === 3, r.editing);
  check('push: Esc in the field keeps the target and the dialog', !r.afterEsc.input && r.afterEsc.targets === 0 && r.afterEsc.cancel === 0, r.afterEsc);
  check('push: Enter sends the new target, Push waits for its commits', r.waiting.target === 'feature/new-name' && r.waiting.push && r.waiting.status === 'Loading…' && r.waiting.runs === 0, r.waiting);
  check('push: a branch new on the remote is marked New and can be pushed', r.row.endsWith('feature/new-nameNew') && r.note?.startsWith('No new commits') && r.push, r);

  r = await evaluate(`(async () => {
    reply({ type: 'pushInfo', info: { repoName: 'submarine', branch: 'main', remotes: ['origin'], remote: 'origin', target: 'main', isNew: false, commits: [], more: false, remoteBranches: [] } });
    await wait(30);
    const withTags = !document.getElementById('pPush').disabled;
    document.getElementById('tagsOpt').click();
    await wait(30);
    const nothing = { push: document.getElementById('pPush').disabled, note: document.querySelector('#pList .pnote')?.textContent, select: document.getElementById('tagsMode').disabled };
    reply({ type: 'pushInfo', info: { repoName: 'submarine', branch: 'main', remotes: [], remote: null, target: 'main', isNew: false, commits: [], more: false, remoteBranches: [] } });
    await wait(30);
    const noRemote = { link: document.querySelector('#pList [data-act="remote"]').textContent, push: document.getElementById('pPush').disabled, force: document.getElementById('pForce').disabled };
    document.querySelector('#pList [data-act="remote"]').click();
    await wait(30);
    return { withTags, nothing, noRemote, remote: sent('pushRemote').length };
  })()`);
  check('push: nothing to push, but tags: Push still pushes the tags', r.withTags, r);
  check('push: nothing to push and no tags: Push is off', r.nothing.push && r.nothing.note === 'Nothing to push' && r.nothing.select, r.nothing);
  check('push: no remote: "Define remote", no Push', r.noRemote.link === 'Define remote' && r.noRemote.push && r.noRemote.force, r.noRemote);
  check('push: clicking the remote asks the extension (QuickPick)', r.remote === 1, r.remote);

  await open('push', 900, 600);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(150);
    const list = document.getElementById('pList');
    document.getElementById('pPush').click();
    document.getElementById('tagsOpt').click();
    document.getElementById('tagsOpt').click();
    document.getElementById('tagsMode').value = 'current';
    document.getElementById('tagsMode').dispatchEvent(new Event('change'));
    key(list, { key: 'Enter' });
    document.getElementById('tagsOpt').click();
    key(list, { key: 'Enter', metaKey: true });
    document.getElementById('pMore').click();
    await wait(30);
    const menu = !document.getElementById('pushMenu').hidden;
    key(document.getElementById('pForce'), { key: 'Escape' });
    await wait(30);
    const menuClosedByEsc = document.getElementById('pushMenu').hidden && sent('cancel').length === 0;
    document.getElementById('pMore').click();
    await wait(30);
    document.getElementById('pForce').click();
    await wait(30);
    const tree = document.getElementById('pTree');
    tree.querySelectorAll('.row.file')[1].click();
    tree.focus();
    key(tree, { key: 'F4' });
    key(list, { key: 'Escape' });
    await wait(30);
    return { runs: sent('pushRun').map((m) => (m.force ? 'force:' : '') + m.tags), menu, menuClosedByEsc, open: sent('open').map((m) => m.path), cancel: sent('cancel').length };
  })()`);
  check('push: Push, Enter in the list and ⌘⏎ push, with the chosen tags', JSON.stringify(r.runs.slice(0, 3)) === '["all","current","none"]', r.runs);
  check('push: Push ∨ → Force Push (Esc closes only the menu)', r.menu && r.menuClosedByEsc && r.runs[3] === 'force:none', r);
  check('push: F4 on a file jumps to its source', JSON.stringify(r.open) === '["backend/urls.py"]', r.open);
  check('push: Esc cancels', r.cancel === 1, r.cancel);

  // ------------------------------------------------------------ editable working-tree diff, revert arrows
  await open('unified', 1600, 560);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(300);
    const pane = document.getElementById('diffPane');
    const count = () => pane.querySelector('.diff-count').textContent;
    const edits = () => sent('editWorkingFile');
    pane.querySelector('.cm-editor').__kept = true;
    // The gutter's first element is an invisible spacer that sets its width.
    const arrows = [...pane.querySelectorAll('.jb-revert-gutter .jb-revert')].filter((a) => getComputedStyle(a.parentElement).visibility !== 'hidden');
    const before = { editable: pane.querySelector('.cm-content').contentEditable, arrows: arrows.length, count: count() };
    arrows[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await wait(20);
    const reverted = { count: count(), sentYet: edits().length };
    await wait(450);
    const e1 = edits().at(-1);
    const revert = { ...reverted, sent: edits().length, path: e1?.path, old: e1?.content.includes('Проверяешь глазами'), stillNew: e1?.content.includes('Без --apply') };
    // Typing: the LIMIT line gets an X in front.
    const line = [...pane.querySelectorAll('.cm-line')].find((l) => l.textContent.startsWith('LIMIT'));
    const text = document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode();
    pane.querySelector('.cm-content').focus();
    const range = document.createRange();
    range.setStart(text, 0);
    range.collapse(true);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.execCommand('insertText', false, 'X');
    await wait(450);
    const typed = edits().at(-1)?.content.includes('XLIMIT = 48');
    const leaked = [];
    const listen = (e) => leaked.push(e.code);
    window.addEventListener('keydown', listen);
    key(pane.querySelector('.cm-content'), { key: 'z', code: 'KeyZ', metaKey: true });
    window.removeEventListener('keydown', listen);
    await wait(450);
    const undone = !edits().at(-1)?.content.includes('XLIMIT');
    return { before, revert, typed, undone, leaked, kept: pane.querySelector('.cm-editor').__kept === true };
  })()`);
  check('editable diff: the working-tree side is editable, with a revert arrow at each change', r.before.editable === 'true' && r.before.arrows >= 2 && r.before.count === '4 differences', r.before);
  check('editable diff: no checkboxes at the changes outside the commit dialog', await evaluate(`!document.querySelector('#diffPane .jb-include')`), null);
  check('editable diff: the arrow reverts its change at once, the file gets it after a pause', r.revert.count === '3 differences' && r.revert.sentYet === 0
    && r.revert.sent === 1 && r.revert.path === 'packaging/distribute_cameras.py' && r.revert.old && !r.revert.stillNew, r.revert);
  check('editable diff: typing goes to the file', r.typed === true, r.typed);
  check('editable diff: ⌘Z undoes in the diff and stays out of VS Code', r.undone && !r.leaked.includes('KeyZ'), r);
  check('editable diff: the file coming back does not redraw the editor', r.kept, r.kept);

  await open('split', 1600, 560);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(300);
    const pane = document.getElementById('diffPane');
    const arrows = pane.querySelectorAll('.cm-merge-revert .jb-revert');
    const editable = [...pane.querySelectorAll('.cm-content')].map((c) => c.contentEditable);
    arrows[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await wait(450);
    const e = sent('editWorkingFile').at(-1);
    return { arrows: arrows.length, editable, count: pane.querySelector('.diff-count').textContent, old: e?.content.includes('Проверяешь глазами'), stillNew: e?.content.includes('Без --apply') };
  })()`);
  check('editable diff, side-by-side: » between the sides, only the right side editable', r.arrows >= 2 && r.editable.join() === 'false,true', r);
  check('editable diff, side-by-side: » reverts the change into the file', r.count === '3 differences' && r.old && !r.stillNew, r);

  // ------------------------------------------------------------ a stopped rebase / merge in Local Changes
  await open('rebasing', 1400, 420);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    const bar = document.getElementById('opBar');
    const visible = (b) => !b.hidden;
    const buttons = () => [...bar.querySelectorAll('[data-op]')].filter(visible).map((b) => b.dataset.op);
    const continueClass = () => bar.querySelector('[data-op="continue"]').className;
    const rebase = { hidden: bar.hidden, what: bar.querySelector('.op-what').textContent, hint: bar.querySelector('.op-hint').textContent, buttons: buttons(), continueClass: continueClass() };
    bar.querySelector('[data-op="resolve"]').click();
    bar.querySelector('[data-op="continue"]').click();
    bar.querySelector('[data-op="skip"]').click();
    bar.querySelector('[data-op="abort"]').click();
    reply({ ...STATE, operation: { kind: 'merge', branch: 'master', target: 'feature/log' } });
    await wait(30);
    const merge = { what: bar.querySelector('.op-what').textContent, hint: bar.querySelector('.op-hint').textContent, buttons: buttons() };
    // "Merge Conflicts N files Resolve": the link opens the Conflicts dialog, as in JetBrains.
    const link = document.querySelector('#tree .row.group .group-link');
    const linkText = link?.textContent;
    link?.click();
    reply({ ...STATE, files: STATE.files.filter((f) => f.kind !== 'conflict'), operation: { kind: 'cherry-pick', target: 'a1b2c3d4', subject: 'fix' } });
    await wait(30);
    const pick = { what: bar.querySelector('.op-what').textContent, hint: bar.querySelector('.op-hint').textContent, buttons: buttons(), continueClass: continueClass() };
    const linkAfter = !!document.querySelector('#tree .group-link');
    const files = STATE.files.filter((f) => f.kind !== 'conflict');
    const op = { kind: 'rebase', branch: 'feature/log', target: 'master', step: 2, total: 5, edit: { hash: 'e1'.padEnd(40, '0'), subject: 'Фильтры камер', current: true } };
    reply({ ...STATE, files, operation: op });
    await wait(30);
    const edit = { what: bar.querySelector('.op-what').textContent, hint: bar.querySelector('.op-hint').textContent, buttons: buttons(), continueClass: continueClass() };
    reply({ ...STATE, files, operation: { ...op, edit: { ...op.edit, current: false } } });
    await wait(30);
    const amended = bar.querySelector('.op-hint').textContent;
    reply({ ...STATE, operation: null });
    await wait(30);
    return { rebase, merge, pick, edit, amended, sent: sent('operation').map((m) => m.action), resolves: sent('resolveConflicts').length, linkText, linkAfter, hiddenAfter: bar.hidden };
  })()`);
  check('operation bar: a stopped rebase with its progress and what to do, Resolve… first while there are conflicts', !r.rebase.hidden
    && r.rebase.what === 'Rebasing feature/log onto master (2/5)' && r.rebase.hint === 'resolve the conflicts, then Continue'
    && r.rebase.buttons.join() === 'resolve,continue,skip,abort' && r.rebase.continueClass === 'btn secondary', r.rebase);
  check('operation bar: the buttons ask the extension', r.sent.join() === 'continue,skip,abort', r.sent);
  check('operation bar: a merge is finished by a commit (Resolve… and Abort)', r.merge.what === 'Merging feature/log into master'
    && r.merge.hint === 'resolve the conflicts and commit' && r.merge.buttons.join() === 'resolve,abort', r.merge);
  check('operation bar: cherry-pick without conflicts left: Continue (the main button), Abort', r.pick.what === 'Cherry-picking a1b2c3d4 fix'
    && r.pick.hint === 'Continue when ready' && r.pick.buttons.join() === 'continue,abort' && r.pick.continueClass === 'btn primary', r.pick);
  check('Resolve… of the bar and the "Resolve" link of the Merge Conflicts group open the Conflicts dialog', r.resolves === 2
    && r.linkText === 'Resolve' && !r.linkAfter, r);
  check('operation bar: a rebase stopped to edit a commit says so, Continue first', r.edit.what === 'Rebasing feature/log onto master (2/5): stopped to edit e1000000 Фильтры камер'
    && r.edit.hint === 'change the files, then Continue: the changes go into this commit' && r.edit.buttons.join() === 'continue,skip,abort'
    && r.edit.continueClass === 'btn primary', r.edit);
  check('operation bar: once that commit was amended (or undone), just Continue when ready', r.amended === 'Continue when ready', r.amended);
  check('operation bar: gone when nothing is in progress', r.hiddenAfter, r.hiddenAfter);

  // ------------------------------------------------------------ Edit Commit Message dialog
  await open('message', 640, 420);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    const text = document.getElementById('mText');
    const init = { hint: document.getElementById('mHint').textContent, focused: document.activeElement === text, value: text.value };
    text.value = '  ';
    document.getElementById('mOk').click();
    const empty = { sent: sent('messageOk').length, status: document.getElementById('mStatus').textContent };
    text.value = 'New subject\\n\\nNew body';
    key(text, { key: 'Enter', metaKey: true });
    key(text, { key: 'Escape' });
    await wait(30);
    return { init, empty, ok: sent('messageOk').map((m) => m.message), cancel: sent('cancel').length };
  })()`);
  check('message dialog: the commit and its message, ready to edit', r.init.hint.startsWith('b2000000') && r.init.focused && r.init.value.endsWith('Тело сообщения.'), r.init);
  check('message dialog: an empty message is not accepted', r.empty.sent === 0 && r.empty.status === 'Specify commit message', r.empty);
  check('message dialog: ⌘⏎ is OK, Esc is Cancel', r.ok.length === 1 && r.ok[0] === 'New subject\n\nNew body' && r.cancel === 1, r);

  // ------------------------------------------------------------ Interactive Rebase dialog
  await open('rebase', 900, 600);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    const list = document.getElementById('rbList');
    const rows = () => [...list.querySelectorAll('.rb-row')];
    const state = () => rows().map((e) => e.className.match(/act-(\\w+)/)[1] + ':' + e.dataset.hash.slice(0, 2));
    const status = () => document.getElementById('rbStatus').textContent;
    const start = () => document.getElementById('rbStart');
    const init = { rows: rows().length, selected: list.querySelector('.rb-row.selected')?.dataset.hash.slice(0, 2), focused: document.activeElement === list,
      status: status(), title: document.getElementById('rbMsgTitle').textContent, readOnly: document.getElementById('rbMsg').readOnly };
    key(list, { key: 's', code: 'KeyS' });
    const oldestSquash = { status: status(), disabled: start().disabled };
    key(list, { key: 'p', code: 'KeyP' });
    key(list, { key: 'ArrowUp' });
    key(list, { key: 's', code: 'KeyS' });
    const msg = document.getElementById('rbMsg');
    const squash = { title: document.getElementById('rbMsgTitle').textContent, readOnly: msg.readOnly, value: msg.value, disabled: start().disabled };
    msg.value = 'Combined message';
    msg.dispatchEvent(new Event('input'));
    list.focus();
    key(list, { key: 'ArrowUp' });
    key(list, { key: 'ArrowUp', altKey: true });
    key(list, { key: 'ArrowUp' });
    key(list, { key: 'Delete' });
    const order = state();
    document.getElementById('rbStart').click();
    await wait(30);
    return { init, oldestSquash, squash, order, steps: sent('rebaseStart').at(-1)?.steps };
  })()`);
  check('rebase dialog: the commits newest first, the starting one selected', r.init.rows === 5 && r.init.selected === 'c1' && r.init.focused, r.init);
  check('rebase dialog: pushed commits are pointed out', r.init.status.startsWith('2 of these commits are already pushed'), r.init.status);
  check('rebase dialog: a pick shows its message read-only', r.init.title === 'Commit Message' && r.init.readOnly, r.init);
  check('rebase dialog: the oldest commit has nothing to squash into', r.oldestSquash.disabled && r.oldestSquash.status.includes('no kept commit below it'), r.oldestSquash);
  check('rebase dialog: squash shows the combined message to edit', r.squash.title === 'Message of the squashed commit (2 commits)' && !r.squash.readOnly
    && r.squash.value.startsWith('Вопросы об узлах') && r.squash.value.includes('\n\nДоступ тенанта') && !r.squash.disabled, r.squash);
  check('rebase dialog: ⌥↑ moves, Delete drops', r.order.join() === 'drop:b2,pick:f2,pick:m1,squash:f1,pick:c1', r.order);
  check('rebase dialog: Start sends the todo oldest first, the new message on the kept commit',
    JSON.stringify(r.steps) === JSON.stringify([
      { hash: r.steps?.[0]?.hash, action: 'pick', message: 'Combined message' }, { hash: r.steps?.[1]?.hash, action: 'squash' },
      { hash: r.steps?.[2]?.hash, action: 'pick' }, { hash: r.steps?.[3]?.hash, action: 'pick' }, { hash: r.steps?.[4]?.hash, action: 'drop' },
    ]) && r.steps.map((s) => s.hash.slice(0, 2)).join() === 'c1,f1,m1,f2,b2', r.steps);

  // Commit message hints: none in a message only shown, there as soon as it is written.
  r = await evaluate(`(async () => {
    const ta = document.getElementById('rbMsg');
    const was = { readOnly: ta.readOnly, value: ta.value };
    ta.readOnly = true;
    ta.value = 'x'.repeat(100);
    await wait(400);
    const shown = document.querySelectorAll('.msg-hints .msg-warn').length;
    ta.readOnly = false;
    await wait(400);
    const written = document.querySelectorAll('.msg-hints .msg-warn').length;
    ta.readOnly = was.readOnly;
    ta.value = was.value;
    await wait(400);
    return { shown, written };
  })()`);
  check('rebase dialog: no message hints while only shown, hints when written', r.shown === 0 && r.written === 1, r);

  // Edit (E): the rebase stops after the commit; it is kept, so it takes squashes and fixups too.
  r = await evaluate(`(async () => {
    const list = document.getElementById('rbList');
    const rows = () => [...list.querySelectorAll('.rb-row')];
    const state = () => rows().map((e) => e.className.match(/act-(\\w+)/)[1] + ':' + e.dataset.hash.slice(0, 2));
    document.getElementById('rbReset').click();
    rows()[4].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    list.focus();
    key(list, { key: 'e', code: 'KeyE' });
    const title = document.getElementById('rbMsgTitle').textContent;
    const readOnly = document.getElementById('rbMsg').readOnly;
    key(list, { key: 'ArrowUp' });
    key(list, { key: 'f', code: 'KeyF' });
    const plan = state();
    const button = !!document.querySelector('.rb-toolbar [data-action="edit"]');
    document.getElementById('rbStart').click();
    await wait(30);
    return { title, readOnly, plan, button, steps: sent('rebaseStart').at(-1)?.steps };
  })()`);
  check('rebase dialog: E marks a commit to stop at for editing (a toolbar button too)', r.button && r.plan[4].startsWith('edit:') && r.readOnly
    && r.title === 'Commit Message (the rebase stops after this commit to edit it)', r);
  check('rebase dialog: an edited commit takes a fixup; Start sends edit, then the fixup', r.plan[3].startsWith('fixup:')
    && r.steps?.[0]?.action === 'edit' && r.steps?.[1]?.action === 'fixup', r);

  r = await evaluate(`(async () => {
    const list = document.getElementById('rbList');
    const rows = () => [...list.querySelectorAll('.rb-row')];
    const state = () => rows().map((e) => e.className.match(/act-(\\w+)/)[1] + ':' + e.dataset.hash.slice(0, 2));
    document.getElementById('rbReset').click();
    const reset = state();
    rows()[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    list.focus();
    key(list, { key: 'ArrowDown', shiftKey: true });
    key(list, { key: 'ArrowDown', shiftKey: true });
    key(list, { key: 'f', code: 'KeyF' });
    const fixup = state();
    rows()[4].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    key(list, { key: 'r', code: 'KeyR' });
    const msg = document.getElementById('rbMsg');
    const reword = { focused: document.activeElement === msg, title: document.getElementById('rbMsgTitle').textContent };
    msg.value = 'Reworded subject\\n\\nbody';
    msg.dispatchEvent(new Event('input'));
    const subject = rows()[4].querySelector('.rb-subject');
    const shown = { text: subject.textContent, changed: subject.classList.contains('changed') };
    key(msg, { key: 'Enter', metaKey: true });
    key(list, { key: 'Escape' });
    await wait(30);
    return { reset, fixup, reword, shown, steps: sent('rebaseStart').at(-1).steps, cancel: sent('cancel').length };
  })()`);
  check('rebase dialog: Reset puts everything back', r.reset.join() === 'pick:b2,pick:m1,pick:f2,pick:f1,pick:c1', r.reset);
  check('rebase dialog: fixup on several commits goes into the oldest of them', r.fixup.join() === 'fixup:b2,fixup:m1,pick:f2,pick:f1,pick:c1', r.fixup);
  check('rebase dialog: Reword edits the message below and the row shows the new subject', r.reword.focused && r.reword.title === 'New Commit Message'
    && r.shown.text === 'Reworded subject' && r.shown.changed, r);
  check('rebase dialog: ⌘⏎ starts, Esc cancels', r.steps[0].action === 'reword' && r.steps[0].message === 'Reworded subject\n\nbody' && r.cancel === 1, r);

  // Commit and Rebase… after Fixup… / Squash Into…: the dialog starts from the autosquash plan.
  await open('rebase-plan', 900, 600);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    const list = document.getElementById('rbList');
    const rows = () => [...list.querySelectorAll('.rb-row')];
    const state = () => rows().map((e) => e.className.match(/act-(\\w+)/)[1] + ':' + e.dataset.hash.slice(0, 2));
    const first = { order: state(), selected: list.querySelector('.rb-row.selected')?.dataset.hash.slice(0, 2), title: document.getElementById('rbMsgTitle').textContent };
    rows().find((e) => e.dataset.hash.startsWith('y1')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    const squash = { title: document.getElementById('rbMsgTitle').textContent, value: document.getElementById('rbMsg').value };
    document.getElementById('rbStart').click();
    await wait(30);
    const steps = sent('rebaseStart').at(-1)?.steps;
    document.getElementById('rbReset').click();
    return { first, squash, steps, reset: state(), subjects: Object.fromEntries(rows().map((e) => [e.dataset.hash.slice(0, 2), e.querySelector('.rb-subject').textContent])) };
  })()`);
  check('rebase dialog with a plan: fixup! and squash! commits start under their targets, the fixup selected',
    r.first.order.join() === 'pick:b2,pick:m1,fixup:x1,pick:f2,pick:f1,squash:y1,pick:c1' && r.first.selected === 'x1'
    && r.first.title === `Fixed up into: ${r.subjects.f2}`, r.first);
  check('rebase dialog with a plan: the squash! subject stays out of the combined message', r.squash.title === 'Message of the squashed commit (2 commits)'
    && r.squash.value === `${r.subjects.c1}\n\nДобавка к сообщению.`, r.squash);
  check('rebase dialog with a plan: Start sends it', r.steps?.map((s) => `${s.action}:${s.hash.slice(0, 2)}`).join() === 'pick:c1,squash:y1,pick:f1,pick:f2,fixup:x1,pick:m1,pick:b2'
    && r.steps?.[0].message === `${r.subjects.c1}\n\nДобавка к сообщению.`, r.steps);
  check('rebase dialog with a plan: Reset picks everything in the original order', r.reset.join() === 'pick:y1,pick:x1,pick:b2,pick:m1,pick:f2,pick:f1,pick:c1', r.reset);

  // ------------------------------------------------------------ Commit Changes dialog for Fixup… / Squash Into…
  await open('dialog-fixup', 1400, 900);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(150);
    const msg = document.getElementById('cmsg');
    const first = {
      message: msg.value, button: document.getElementById('commitBtn').textContent,
      alt: document.getElementById('altCommit').textContent, menuOpen: !document.getElementById('commitMenu').hidden,
      amendDisabled: document.getElementById('amendOpt').classList.contains('disabled'),
    };
    document.getElementById('amendOpt').click();
    const amend = { checked: document.getElementById('amendCheck').classList.contains('on'), asked: sent('amendToggled').length };
    document.getElementById('altCommit').click();
    await wait(20);
    const plain = sent('commit').at(-1);
    key(msg, { key: 'Enter', metaKey: true });
    const enter = sent('commit').at(-1);
    key(msg, { key: 'k', code: 'KeyK', metaKey: true, altKey: true });
    const altKey = sent('commit').at(-1);
    document.getElementById('commitBtn').click();
    const button = sent('commit').at(-1);
    reply({ type: 'include', included: null, push: false, fixup: null, message: 'the draft of a normal commit' });
    await wait(30);
    const back = {
      message: msg.value, button: document.getElementById('commitBtn').textContent, alt: document.getElementById('altCommit').textContent,
      amendDisabled: document.getElementById('amendOpt').classList.contains('disabled'),
    };
    return { first, amend, plain, enter, altKey, button, commits: sent('commit').length, back };
  })()`);
  check('fixup dialog: "fixup! <subject>", Commit and Rebase… the main button, plain Commit in the ∨ menu', r.first.message.startsWith('fixup! ')
    && r.first.button === 'Commit and Rebase…' && r.first.alt === 'Commit' && r.first.menuOpen, r.first);
  check('fixup dialog: no Amend for a fixup commit', r.first.amendDisabled && !r.amend.checked && r.amend.asked === 0, r);
  check('fixup dialog: ⌘⏎, ⌥⌘K and the main button commit with the rebase after it',
    [r.enter, r.altKey, r.button].every((c) => c?.rebase === true && c.push === false), [r.enter, r.altKey, r.button]);
  check('fixup dialog: Commit in the ∨ menu just commits', r.plain?.rebase === false && r.plain.push === false && r.commits === 4, r.plain);
  check('fixup dialog: a normal Commit… afterwards gets its draft, Commit and Commit and Push… back', r.back.message === 'the draft of a normal commit'
    && r.back.button === 'Commit' && r.back.alt.startsWith('Commit and Push…') && !r.back.amendDisabled, r.back);

  // ------------------------------------------------------------ History tab (Show History)
  await open('history', 1500, 460);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(200);
    const list = document.getElementById('hsList');
    const rows = () => [...list.querySelectorAll('.hist-row')];
    const tab = document.getElementById('tabHistory');
    const first = {
      tab: tab.checkVisibility({ visibilityProperty: true }) && tab.classList.contains('on'), label: document.getElementById('tabHistoryLabel').textContent,
      load: sent('fileHistoryLoad').at(-1)?.target, rows: rows().length, selected: rows().findIndex((e) => e.classList.contains('selected')),
      at: rows().map((e) => e.querySelector('.hist-at')?.textContent ?? ''),
      diff: sent('fileHistoryDiff').at(-1), details: document.getElementById('hsDetails').textContent,
      ctx: JSON.parse(rows()[2].dataset.vscodeContext),
    };
    list.focus();
    key(list, { key: 'ArrowDown' });
    key(list, { key: 'ArrowDown' });
    await wait(80);
    const moved = { selected: rows().findIndex((e) => e.classList.contains('selected')), diff: sent('fileHistoryDiff').at(-1), select: sent('fileHistorySelect').at(-1) };
    key(list, { key: 'Enter' });
    const enter = sent('fileHistoryAction').at(-1);
    document.getElementById('hsCompare').click();
    const compare = sent('fileHistoryAction').at(-1);
    key(list, { key: 'F4' });
    const f4 = sent('open').at(-1);
    // Show History of another file (or lines): the tab follows.
    reply({ type: 'fileHistoryShow', target: { path: 'packaging/plan.py', lines: [3, 7] } });
    await wait(80);
    const other = { label: document.getElementById('tabHistoryLabel').textContent, load: sent('fileHistoryLoad').at(-1)?.target, head: document.getElementById('hsHead').textContent };
    document.getElementById('tabHistoryClose').click();
    await wait(30);
    const closed = { visible: tab.checkVisibility({ visibilityProperty: true }), log: document.getElementById('tabLog').classList.contains('on') };
    return { first, moved, enter, compare, f4, other, closed, hashes: HISTORY.map((c) => c.hash) };
  })()`);
  const HH = r.hashes;
  check('history tab: "History: cameras.py" opens and asks for the history of the file', r.first.tab && r.first.label === 'History: cameras.py'
    && r.first.load?.path === 'backend/api/cameras.py' && r.first.rows === 4, r.first);
  check('history tab: the newest commit selected, its diff and message shown', r.first.selected === 0 && r.first.diff?.hash === HH[0]
    && r.first.diff.path === 'backend/api/cameras.py' && r.first.details.includes('Подробности изменения.'), r.first);
  check('history tab: commits before the rename say the old name', r.first.at.join() === ',,old_cameras.py,old_cameras.py', r.first.at);
  check('history tab: a commit row gets the files menu for the file as it was then', r.first.ctx.webviewSection === 'logFile' && r.first.ctx.key === HH[2]
    && JSON.stringify(r.first.ctx.paths) === '["backend/api/old_cameras.py"]' && r.first.ctx.history === true, r.first.ctx);
  check('history tab: ↓ selects the next commit, its diff with the path it had', r.moved.selected === 2 && r.moved.diff?.hash === HH[2]
    && r.moved.diff.path === 'backend/api/old_cameras.py' && r.moved.select?.hash === HH[2], r.moved);
  check('history tab: Enter is Show Diff, the toolbar Compare with Local, F4 opens the file as it is now', r.enter?.action === 'showDiff' && r.enter.hash === HH[2]
    && r.compare?.action === 'compareLocal' && r.f4?.path === 'backend/api/cameras.py', [r.enter, r.compare, r.f4]);
  check('history tab: Show History for Selection of another file takes the tab over', r.other.label === 'History: plan.py:3-7'
    && JSON.stringify(r.other.load) === '{"path":"packaging/plan.py","lines":[3,7]}' && r.other.head.includes('lines 3–7'), r.other);
  check('history tab: × hides it, the Log takes its place', !r.closed.visible && r.closed.log, r.closed);

  // ------------------------------------------------------------ a small form dialog (Unstash Changes)
  await open('form', 560, 270);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    const input = document.querySelector('#fFields input');
    const opt = (id) => document.querySelector('#fFields .opt[data-id="' + id + '"]');
    const init = {
      hint: document.getElementById('fHint').textContent, ok: document.getElementById('fOk').textContent, focused: document.activeElement === input,
      pop: opt('pop').getAttribute('aria-checked'), index: opt('index').getAttribute('aria-checked'),
    };
    opt('pop').click();
    key(opt('pop'), { key: ' ' });
    opt('pop').click();
    input.value = 'feature/x';
    input.dispatchEvent(new Event('input'));
    const disabled = [opt('pop').classList.contains('disabled'), opt('index').classList.contains('disabled')];
    opt('index').click(); // nothing while it doesn't apply
    key(input, { key: 'Enter' });
    const withBranch = sent('formOk').at(-1)?.values;
    input.value = '';
    input.dispatchEvent(new Event('input'));
    key(document.getElementById('fOk'), { key: 'Enter', metaKey: true });
    const without = sent('formOk').at(-1)?.values;
    reply({ type: 'formInit', fields: [{ kind: 'text', id: 'name', label: 'Name:', required: 'Specify the name' }], ok: 'OK', error: 'Remote x already exists' });
    await wait(30);
    const error = document.getElementById('fStatus').textContent;
    key(document.querySelector('#fFields input'), { key: 'Enter' });
    const required = { status: document.getElementById('fStatus').textContent, oks: sent('formOk').length, hintHidden: document.getElementById('fHint').hidden };
    reply({ type: 'formInit', fields: [{ kind: 'check', id: 'keep', label: 'Keep index' }], ok: 'Create Stash' });
    await wait(30);
    const box = document.querySelector('#fFields .opt');
    box.click();
    key(box, { key: 'Enter' });
    const fromCheck = sent('formOk').at(-1)?.values;
    key(document.getElementById('fCancel'), { key: 'Enter' });
    const oksAfterButton = sent('formOk').length;
    key(document.body, { key: 'Escape' });
    return { init, disabled, withBranch, without, error, required, fromCheck, oksAfterButton, cancel: sent('cancel').length };
  })()`);
  check('form: hint, OK title, first field focused, checkboxes as given', r.init.hint.startsWith('stash@{0}') && r.init.ok === 'Unstash'
    && r.init.focused && r.init.pop === 'false' && r.init.index === 'true', r.init);
  check('form: a branch name turns Pop stash and Reinstate index off', r.disabled.every(Boolean), r.disabled);
  check('form: Enter in a field is OK; checkboxes that are off count as unchecked', JSON.stringify(r.withBranch) === JSON.stringify({ branch: 'feature/x', pop: false, index: false }), r.withBranch);
  check('form: ⌘⏎ is OK too, with the checkboxes as set (click, Space)', JSON.stringify(r.without) === JSON.stringify({ branch: '', pop: true, index: true }), r.without);
  check('form: the extension\'s reason comes back in the status line; an empty required field stops OK', r.error === 'Remote x already exists'
    && r.required.status === 'Specify the name' && r.required.oks === 2 && r.required.hintHidden, r);
  check('form: Enter on a checkbox is OK too (as in a JetBrains dialog), but not on a button', JSON.stringify(r.fromCheck) === '{"keep":true}'
    && r.oksAfterButton === 3, r);
  check('form: Esc cancels', r.cancel === 1, r.cancel);

  // ------------------------------------------------------------ form dialogs: Update Project (radio buttons), Pull (a list, options that exclude each other)
  await open('form-update', 560, 270);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    const radios = () => [...document.querySelectorAll('#fFields .form-radio')];
    const states = () => radios().map((x) => x.getAttribute('aria-checked')).join();
    const init = { group: document.querySelector('#fFields .form-group')?.textContent, states: states(), focused: document.activeElement === radios()[0] };
    radios()[1].click();
    const clicked = states();
    key(radios()[1], { key: 'ArrowUp' });
    const arrowed = { states: states(), focused: document.activeElement === radios()[0] };
    key(radios()[0], { key: 'ArrowDown' });
    key(document.activeElement, { key: 'Enter' });
    return { init, clicked, arrowed, values: sent('formOk').at(-1)?.values };
  })()`);
  check('form: a choice shows its title and the chosen option, focused', r.init.group === 'Update Type' && r.init.states === 'true,false' && r.init.focused, r.init);
  check('form: a click chooses another option, the arrows move the choice', r.clicked === 'false,true' && r.arrowed.states === 'true,false' && r.arrowed.focused, r);
  check('form: OK gives the chosen value', JSON.stringify(r.values) === '{"mode":"rebase"}', r.values);

  await open('form-pull', 620, 330);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(100);
    const opt = (id) => document.querySelector('#fFields .form-check[data-id="' + id + '"]');
    const on = (id) => opt(id).getAttribute('aria-checked') === 'true';
    const off = (id) => opt(id).classList.contains('disabled');
    const select = document.querySelector('#fFields select');
    const init = { value: select.value, options: select.options.length, focused: document.activeElement === select };
    opt('noFf').click();
    const noFf = { ffOnly: off('ffOnly'), squash: off('squash'), rebase: off('rebase'), noCommit: off('noCommit') };
    opt('noFf').click();
    opt('rebase').click();
    const rebase = { noFf: off('noFf'), noCommit: off('noCommit'), ffOnly: off('ffOnly') };
    opt('noCommit').click(); // off: nothing happens
    const ignored = on('noCommit');
    opt('rebase').click();
    opt('squash').click();
    opt('noCommit').click();
    select.value = 'origin/feature/log';
    select.dispatchEvent(new Event('change'));
    key(document.getElementById('fOk'), { key: 'Enter', metaKey: true });
    return { init, noFf, rebase, ignored, values: sent('formOk').at(-1)?.values };
  })()`);
  check('form: a list with its value chosen, focused first', r.init.value === 'origin/master' && r.init.options === 2 && r.init.focused, r.init);
  check('form: --no-ff turns off the options it doesn\'t go with, but not --no-commit', r.noFf.ffOnly && r.noFf.squash && r.noFf.rebase && !r.noFf.noCommit, r.noFf);
  check('form: --rebase turns off the merge options; a click on one of them does nothing', r.rebase.noFf && r.rebase.noCommit && r.rebase.ffOnly && !r.ignored, r);
  check('form: OK gives the list\'s value and the options as set', JSON.stringify(r.values)
    === JSON.stringify({ from: 'origin/feature/log', rebase: false, ffOnly: false, noFf: false, squash: true, noCommit: true }), r.values);

  // ------------------------------------------------------------ Conflicts dialog
  await open('conflicts', 800, 460);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(150);
    const list = document.getElementById('cfList');
    const rows = () => [...list.querySelectorAll('.cf-row')];
    const row = (p) => rows().find((e) => e.dataset.path === p);
    const down = (p, init = {}) => row(p).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, ...init }));
    const selected = () => rows().filter((e) => e.classList.contains('selected')).map((e) => e.dataset.path);
    const disabled = (id) => document.getElementById(id).disabled;
    const first = {
      desc: document.getElementById('cfDesc').textContent,
      heads: [...document.querySelectorAll('.cf-head .cf-side')].map((e) => e.textContent),
      rows: rows().map((e) => [...e.querySelectorAll('.name, .cf-side')].map((x) => x.textContent).join('|')),
      selected: selected(), merge: !disabled('cfMerge'), focused: document.activeElement === list,
    };
    down('backend/settings.py');
    const deleted = { merge: !disabled('cfMerge'), status: document.getElementById('cfStatus').textContent };
    key(list, { key: 'Enter' });
    const enterOnDeleted = sent('conflictsMerge').length;
    down('packaging/plan.py', { shiftKey: true });
    const range = { selected: selected(), merge: !disabled('cfMerge'), accept: !disabled('cfYours') && !disabled('cfTheirs') };
    document.getElementById('cfTheirs').click();
    const accepted = sent('conflictsAccept').at(-1);
    const busy = disabled('cfYours') && disabled('cfTheirs') && disabled('cfMerge');
    document.getElementById('cfYours').click();
    const whileBusy = sent('conflictsAccept').length;
    // The extension resolved them: the file that took the place of the focused one gets selected.
    const left = INIT.files.filter((f) => !accepted.paths.includes(f.path));
    reply({ ...INIT, files: left });
    await wait(30);
    const after = { rows: rows().map((e) => e.dataset.path), selected: selected(), accept: !disabled('cfYours') };
    key(list, { key: 'ArrowUp' });
    key(list, { key: 'Enter' });
    const merged = sent('conflictsMerge').at(-1);
    reply({ ...INIT, files: left });
    await wait(30);
    key(list, { key: 'a', code: 'KeyA', metaKey: true });
    document.getElementById('cfYours').click();
    const all = sent('conflictsAccept').at(-1);
    reply({ ...INIT, files: left, select: ['README.md'] });
    await wait(30);
    const asked = selected();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { first, deleted, enterOnDeleted, range, accepted, busy, whileBusy, after, merged, all, asked, cancel: sent('cancel').length };
  })()`);
  check('conflicts dialog: what stopped, "Yours (branch)" / "Theirs (branch)" and what each side did', r.first.desc === 'Merging feature/log into master'
    && r.first.heads.join() === 'Yours (master),Theirs (feature/log)'
    && r.first.rows.join(';') === 'cameras.py|Modified|Modified;settings.py|Deleted|Modified;logo.png|Modified|Modified;plan.py|Added|Added;README.md|Modified|Deleted', r.first);
  check('conflicts dialog: the first file selected, Merge… for it, the list focused', r.first.selected.join() === 'backend/api/cameras.py' && r.first.merge && r.first.focused, r.first);
  check('conflicts dialog: no Merge… for a file deleted on one side (and why), Enter does nothing', !r.deleted.merge
    && r.deleted.status === 'Deleted on one side: accept the side you want' && r.enterOnDeleted === 0, r.deleted);
  check('conflicts dialog: Shift-click selects a range; Accept for all of them, Merge… only one at a time', r.range.selected.length === 3 && !r.range.merge && r.range.accept, r.range);
  check('conflicts dialog: Accept Theirs sends the selected files, then waits for the extension',
    JSON.stringify(r.accepted) === JSON.stringify({ type: 'conflictsAccept', paths: ['backend/settings.py', 'docs/logo.png', 'packaging/plan.py'], side: 'theirs' })
    && r.busy && r.whileBusy === 1, [r.accepted, r.busy, r.whileBusy]);
  check('conflicts dialog: resolved files go, the next one gets selected', r.after.rows.join() === 'backend/api/cameras.py,README.md'
    && r.after.selected.join() === 'README.md' && r.after.accept, r.after);
  check('conflicts dialog: Enter is Merge… of the focused file', r.merged?.path === 'backend/api/cameras.py', r.merged);
  check('conflicts dialog: ⌘A and Accept Yours take every file', r.all?.side === 'yours' && r.all.paths.length === 2, r.all);
  check('conflicts dialog: the extension can ask to select files; Esc closes it', r.asked.join() === 'README.md' && r.cancel === 1, r);

  // ------------------------------------------------------------ ⚙ of the diff (JB style ignore and highlighting)
  await open('unified', 1600, 560);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(300);
    const pane = document.getElementById('diffPane');
    const count = () => pane.querySelector('.diff-count').textContent;
    const gear = pane.querySelector('[data-act="settings"]');
    const popup = () => document.getElementById('diffSettings');
    const choose = async (label) => {
      gear.click();
      await wait(20);
      [...popup().querySelectorAll('.item')].find((e) => e.textContent === label).click();
      await wait(120);
    };
    gear.click();
    await wait(20);
    const menu = {
      headers: [...popup().querySelectorAll('.popup-header')].map((e) => e.textContent),
      items: [...popup().querySelectorAll('.item')].map((e) => e.textContent),
      checked: [...popup().querySelectorAll('.item[aria-checked="true"]')].map((e) => e.textContent),
    };
    // The keyboard: ↓ moves, Esc closes and gives the focus back to ⚙.
    const active0 = popup().querySelector('.item.active')?.textContent;
    key(popup(), { key: 'ArrowDown' });
    const active1 = popup().querySelector('.item.active')?.textContent;
    key(popup(), { key: 'Escape' });
    await wait(20);
    const esc = { closed: !popup(), focus: document.activeElement === gear, active0, active1 };
    // Indent a line far from the other changes (all lines shown): one more difference, none with whitespace trimmed.
    pane.querySelector('[data-act="collapse"]').click();
    await wait(100);
    const line = [...pane.querySelectorAll('.cm-line')].find((l) => l.textContent.startsWith('  - серверы'));
    const text = document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode();
    pane.querySelector('.cm-content').focus();
    const range = document.createRange();
    range.setStart(text, 0);
    range.collapse(true);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.execCommand('insertText', false, '  ');
    await wait(200);
    const indented = count();
    await choose('Trim Whitespaces');
    const trimmed = { count: count(), closed: !popup(), indentKept: pane.querySelector('.cm-content').textContent.includes('    - серверы') };
    // Marked words: in Highlight Lines the changed lines show without them, the differences stay the same.
    const marks = () => [...pane.querySelectorAll('.cm-changedText, .cm-deletedText')].filter((e) => getComputedStyle(e).backgroundColor !== 'rgba(0, 0, 0, 0)').length;
    const words = marks();
    await choose('Highlight Lines');
    const lines = marks();
    const linesCount = count();
    await choose('Show Whitespaces');
    const spaces = pane.querySelectorAll('.cm-highlightSpace').length;
    await choose('Show Line Numbers');
    const numbers = pane.querySelectorAll('.cm-lineNumbers').length;
    await choose('Use Soft Wraps');
    const wraps = !!pane.querySelector('.cm-content.cm-lineWrapping');
    gear.click();
    await wait(20);
    const checkedNow = [...popup().querySelectorAll('.item[aria-checked="true"]')].map((e) => e.textContent);
    key(popup(), { key: 'Escape' });
    return { menu, esc, indented, trimmed, words, lines, linesCount, spaces, numbers, wraps, checkedNow };
  })()`);
  check('diff ⚙: Ignore and Highlighting choices and the view toggles, the current ones checked', r.menu.headers.join() === 'Ignore,Highlighting'
    && r.menu.items.join('|') === 'Do Not Ignore|Trim Whitespaces|Ignore Whitespaces|Ignore Whitespaces and Empty Lines|Highlight Words|Highlight Lines|Show Whitespaces|Show Line Numbers|Use Soft Wraps'
    && r.menu.checked.join() === 'Do Not Ignore,Highlight Words,Show Line Numbers', r.menu);
  check('diff ⚙: ↓ moves in the popup, Esc closes it and gives the focus back', r.esc.closed && r.esc.focus && r.esc.active0 === 'Do Not Ignore'
    && r.esc.active1 === 'Trim Whitespaces', r.esc);
  check('diff ⚙: Trim Whitespaces leaves an indented line out of the differences (the text stays)', r.indented === '5 differences'
    && r.trimmed.count === '4 differences' && r.trimmed.closed && r.trimmed.indentKept, r);
  check('diff ⚙: Highlight Lines marks the changed lines as a whole (the same differences)', r.words > 0 && r.lines === 0 && r.linesCount === '4 differences', r);
  check('diff ⚙: Show Whitespaces, line numbers off, soft wraps', r.spaces > 0 && r.numbers === 0 && r.wraps, r);
  check('diff ⚙: the choices are kept', r.checkedNow.join() === 'Trim Whitespaces,Highlight Lines,Show Whitespaces,Use Soft Wraps', r.checkedNow);

  // The commit dialog: Esc in the popup doesn't cancel the dialog; with whitespace ignored the changes lose
  // their checkboxes (they belong to the full diff's blocks) and a note says why; the settings are saved.
  await open('dialog');
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(400);
    const pane = document.getElementById('cdiff');
    const gear = pane.querySelector('[data-act="settings"]');
    const boxes = () => pane.querySelectorAll('.jb-include').length;
    const note = () => { const n = pane.querySelector('.diff-note'); return n.hidden ? '' : n.textContent; };
    const before = { boxes: boxes(), note: note() };
    gear.click();
    await wait(20);
    key(document.getElementById('diffSettings'), { key: 'Escape' });
    await wait(20);
    const cancelled = sent('cancel').length;
    gear.click();
    await wait(20);
    [...document.querySelectorAll('#diffSettings .item')].find((e) => e.textContent === 'Ignore Whitespaces').click();
    await wait(450);
    const ignoring = { boxes: boxes(), note: note(), prefs: sent('prefs').at(-1)?.prefs.settings };
    gear.click();
    await wait(20);
    [...document.querySelectorAll('#diffSettings .item')].find((e) => e.textContent === 'Do Not Ignore').click();
    await wait(150);
    return { before, cancelled, ignoring, after: { boxes: boxes(), note: note() } };
  })()`);
  check('commit dialog ⚙: Esc closes the popup, not the dialog', r.cancelled === 0, r.cancelled);
  check('commit dialog ⚙: whitespace ignored, no checkboxes at the changes and a note why; saved with the dialog prefs',
    r.before.boxes > 0 && !r.before.note && r.ignoring.boxes === 0 && r.ignoring.note.startsWith('Whitespaces are ignored')
    && r.ignoring.prefs?.ignore === 'whitespace', r);
  check('commit dialog ⚙: Do Not Ignore brings the checkboxes back', r.after.boxes === r.before.boxes && !r.after.note, r.after);

  // ------------------------------------------------------------ Log: filter drop-downs, Graph Options, loading up to a commit
  await open('log', 1600, 520);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(400);
    const loads = () => sent('logLoad');
    const popup = () => document.getElementById('lgPopup');
    const items = () => [...popup().querySelectorAll('.item')].map((e) => e.textContent);
    const btn = (kind) => document.getElementById('lgf-' + kind);
    btn('branch').click();
    await wait(20);
    const branch = { headers: [...popup().querySelectorAll('.popup-header')].map((e) => e.textContent), first: items().slice(0, 3),
      checked: [...popup().querySelectorAll('.item[aria-checked="true"]')].map((e) => e.textContent) };
    const search = popup().querySelector('input');
    search.value = 'origin/feature';
    search.dispatchEvent(new Event('input'));
    const matching = items();
    key(search, { key: 'Enter' });
    await wait(60);
    const picked = { filter: loads().at(-1).filter.branches, button: btn('branch').textContent };
    btn('branch').click();
    await wait(20);
    const recent = { headers: [...popup().querySelectorAll('.popup-header')].map((e) => e.textContent),
      checked: [...popup().querySelectorAll('.item[aria-checked="true"]')].map((e) => e.textContent) };
    [...popup().querySelectorAll('.item')].find((e) => e.textContent === 'Select…').click();
    await wait(20);
    const select = sent('logPick').at(-1);
    btn('branch').click();
    await wait(20);
    [...popup().querySelectorAll('.item')].find((e) => e.textContent === 'All').click();
    await wait(60);
    const all = loads().at(-1).filter.branches ?? null;
    // Date: a preset, Select… asks the extension.
    btn('date').click();
    await wait(20);
    const dates = items();
    [...popup().querySelectorAll('.item')].find((e) => e.textContent === 'Last 7 days').click();
    await wait(60);
    const date = { since: loads().at(-1).filter.since, button: btn('date').textContent };
    btn('date').click();
    await wait(20);
    [...popup().querySelectorAll('.item')].find((e) => e.textContent === 'All').click();
    await wait(60);
    // Paths: Select… asks the extension, what it picked goes to Recent.
    btn('paths').click();
    await wait(20);
    [...popup().querySelectorAll('.item')].find((e) => e.textContent === 'Select…').click();
    await wait(20);
    const pathsPick = sent('logPick').at(-1);
    reply({ type: 'logPicked', kind: 'paths', filter: { paths: ['packaging/apply_plan.py', 'backend'] } });
    await wait(60);
    const paths = { filter: loads().at(-1).filter.paths, button: btn('paths').textContent };
    btn('paths').click();
    await wait(20);
    const pathsRecent = [...popup().querySelectorAll('.item[aria-checked="true"]')].map((e) => e.textContent);
    [...popup().querySelectorAll('.item')].find((e) => e.textContent === 'All').click();
    await wait(60);
    return { branch, matching, picked, recent, select, all, dates, date, pathsPick, paths, pathsRecent, pathsCleared: loads().at(-1).filter.paths ?? null };
  })()`);
  check('log Branch ∨: All, Select…, HEAD, then Favorites / Local / Remote / Tags, All checked', r.branch.first.join('|') === 'All|Select…|HEAD (Current Branch)master'
    && r.branch.headers.join() === 'Favorites,Local,Remote,Tags' && r.branch.checked.join() === 'All', r.branch);
  check('log Branch ∨: typing keeps the matching branches, Enter filters by the first', JSON.stringify(r.matching) === '["origin/feature/log"]'
    && JSON.stringify(r.picked.filter) === '["origin/feature/log"]' && r.picked.button === 'Branch: origin/feature/log', r);
  check('log Branch ∨: the branch is in Recent and checked', r.recent.headers[0] === 'Recent' && r.recent.checked.join() === 'origin/feature/log,origin/feature/log', r.recent);
  check('log Branch ∨: Select… asks the extension for several branches; All clears', r.select?.kind === 'branch' && r.all === null, r);
  check('log Date ∨: presets, Select…; a preset filters and shows on the button', r.dates.join('|') === 'All|Select…|Last 24 hours|Last 7 days|Last 30 days|Last year'
    && r.date.since === '7 days ago' && r.date.button === 'Date: Last 7 days', r);
  check('log Paths ∨: Select… asks the extension; the paths show as "first + N" and go to Recent', r.pathsPick?.kind === 'paths'
    && JSON.stringify(r.paths.filter) === '["packaging/apply_plan.py","backend"]' && r.paths.button === 'Paths: …aging/apply_plan.py + 1'
    && r.pathsRecent.length === 1 && r.pathsCleared === null, r);

  r = await evaluate(`(async () => {
    const loads = () => sent('logLoad');
    const popup = () => document.getElementById('lgPopup');
    const choose = async (label) => {
      document.getElementById('lgGraphOptions').click();
      await wait(20);
      [...popup().querySelectorAll('.item')].find((e) => e.textContent === label).click();
      await wait(80);
    };
    document.getElementById('lgGraphOptions').click();
    await wait(20);
    const menu = { headers: [...popup().querySelectorAll('.popup-header')].map((e) => e.textContent),
      checked: [...popup().querySelectorAll('.item[aria-checked="true"]')].map((e) => e.textContent) };
    key(popup(), { key: 'Escape' });
    await choose('Topologically');
    const topo = { order: loads().at(-1).filter.order, on: document.getElementById('lgGraphOptions').classList.contains('on') };
    await choose('No Merges');
    const noMerges = { flag: loads().at(-1).filter.noMerges, dots: document.querySelectorAll('.commit-row .gl').length === 0 };
    await choose('No Merges');
    await choose('First Parent');
    const firstParent = loads().at(-1).filter.firstParent;
    await choose('First Parent');
    await choose('By Commit Date');
    const back = { order: loads().at(-1).filter.order ?? null, on: document.getElementById('lgGraphOptions').classList.contains('on') };
    return { menu, topo, noMerges, firstParent, back };
  })()`);
  check('log Graph Options: Sort (By Commit Date checked) and Options', r.menu.headers.join() === 'Sort,Options' && r.menu.checked.join() === 'By Commit Date', r.menu);
  check('log Graph Options: Topologically reloads in that order and marks the button', r.topo.order === 'topo' && r.topo.on, r.topo);
  check('log Graph Options: No Merges (dots only), First Parent', r.noMerges.flag === true && r.noMerges.dots && r.firstParent === true, r);
  check('log Graph Options: back to by commit date', r.back.order === null && !r.back.on, r.back);

  // Loading up to a commit further down than loaded (a long log): where it is, then the pages up to it.
  r = await evaluate(`(async () => {
    window.__holdLog = true;
    const fake = (i) => ({ hash: 'f' + String(i).padStart(39, '0'), parents: ['f' + String(i + 1).padStart(39, '0')], author: 'Dev', email: 'd@x',
      time: 1700000000 - i * 60, refs: [], subject: 'commit ' + i });
    document.getElementById('lgRefresh').click();
    await wait(30);
    const first = sent('logLoad').at(-1);
    reply({ type: 'logCommits', requestId: first.requestId, skip: 0, commits: Array.from({ length: 300 }, (_, i) => fake(i)), hasMore: true });
    await wait(80);
    const target = fake(450).hash;
    const loadsBefore = sent('logLoad').length;
    reply({ type: 'logNavigate', hash: target, to: 'self', label: 'feature/far' });
    await wait(30);
    const locate = sent('logLocate').at(-1);
    reply({ type: 'logLocated', requestId: locate.requestId, hash: target, index: 450 });
    await wait(30);
    const more = sent('logLoad').at(-1);
    reply({ type: 'logCommits', requestId: more.requestId, skip: 300, commits: Array.from({ length: more.count }, (_, i) => fake(300 + i)), hasMore: false });
    await wait(150);
    const selected = sent('logSelect').at(-1)?.hash;
    const scrolled = document.getElementById('lgList').scrollTop;
    // Not in the log as filtered: nothing loads, nothing is selected (the extension says why).
    reply({ type: 'logNavigate', hash: 'e'.repeat(40), to: 'self', label: 'gone' });
    await wait(30);
    const missing = sent('logLocate').at(-1);
    const loadsMissing = sent('logLoad').length;
    reply({ type: 'logLocated', requestId: missing.requestId, hash: missing.hash, index: -1 });
    await wait(30);
    // ⌘F and the toolbar's magnifier: Go To Hash/Branch/Tag.
    const list = document.getElementById('lgList');
    list.focus();
    key(list, { key: 'f', code: 'KeyF', metaKey: true });
    document.getElementById('lgGoTo').click();
    window.__holdLog = false;
    return { locate: { hash: locate.hash, label: locate.label }, more: { skip: more.skip, count: more.count, extra: sent('logLoad').length - loadsBefore },
      selected, target, scrolled, missing: missing.hash, noLoad: sent('logLoad').length === loadsMissing, goTo: sent('logGoTo').length };
  })()`);
  check('log: a commit further down than loaded asks where it is, then loads up to it and selects it', r.locate.label === 'feature/far'
    && r.more.skip === 300 && r.more.count === 251 && r.more.extra === 1 && r.selected === r.target && r.scrolled > 300 * 24, r);
  check('log: a commit the filters leave out loads nothing', r.missing === 'e'.repeat(40) && r.noLoad, r);
  check('log: ⌘F and the magnifier ask for Go To Hash/Branch/Tag', r.goTo === 2, r.goTo);

  r = await evaluate(`(async () => {
    const loads = () => sent('logLoad');
    reply({ type: 'logPicked', kind: 'user', filter: { users: ['Nobody'] } });
    await wait(80);
    const target = LOG.commits[5].hash;
    reply({ type: 'logResetFilters', hash: target, label: 'master' });
    await wait(200);
    return { filter: loads().at(-1).filter, selected: sent('logSelect').at(-1)?.hash, target };
  })()`);
  check('log: Reset Filters (the commit didn’t match them) clears them and shows the commit', !r.filter.users && !r.filter.branches && r.filter.text === ''
    && r.selected === r.target, r);

  // A date of the small form (Select Period).
  await open('form', 560, 270);
  await evaluate(helpers);
  r = await evaluate(`(async () => {
    await wait(300);
    reply({ type: 'formInit', hint: 'Commits made in this period', fields: [
      { kind: 'date', id: 'since', label: 'From:', value: '2026-11-01' }, { kind: 'date', id: 'until', label: 'To:', value: '' }], ok: 'OK' });
    await wait(50);
    const inputs = [...document.querySelectorAll('#fFields input')].map((i) => i.type + '=' + i.value);
    const until = document.querySelector('#fFields input[data-id="until"]');
    until.value = '2026-11-15';
    until.dispatchEvent(new Event('input'));
    key(until, { key: 'Enter' });
    await wait(30);
    return { inputs, ok: sent('formOk').at(-1)?.values };
  })()`);
  check('form: date fields with the browser picker, their values on OK', r.inputs.join() === 'date=2026-11-01,date='
    && r.ok?.since === '2026-11-01' && r.ok?.until === '2026-11-15', r);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  ws?.close();
  const exited = new Promise((r) => chrome.once('exit', r));
  chrome.kill();
  await exited;
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
