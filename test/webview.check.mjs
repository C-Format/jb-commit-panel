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
  }))()`);
  check('panel: no checkboxes in modal mode', r.checks === 0, r);
  check('panel: commit form hidden', r.formHidden === true, r);
  check('panel: rows rendered', r.rows === 9, r);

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
