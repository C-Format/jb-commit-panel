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
  check('log: branches tree HEAD / Local / Remote', JSON.stringify(r.branches) === JSON.stringify(
    ['HEAD (Current Branch)', 'Local', 'feature', 'log', 'master', 'Remote', 'origin', 'feature', 'log', 'master']), r.branches);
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
  check('log: HEAD row context', JSON.stringify(ctxOf('HEAD')) === JSON.stringify({ webviewSection: 'branch', ref: 'HEAD', branchKind: 'head', current: true, preventDefaultContextMenuItems: true }), ctxOf('HEAD'));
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
    document.getElementById('lgf-user').click();
    await wait(30);
    const pick = sent('logPick').at(-1);
    reply({ type: 'logPicked', kind: 'user', filter: { user: 'Other Dev' } });
    await wait(80);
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
  check('log: User button asks for the user picker', r.pick?.kind === 'user', r.pick);
  check('log: picked user shows on the button and filters', r.userBtn === 'User: Other Dev' && r.user.filter.user === 'Other Dev', r);
  check('log: × clears the filter', r.cleared.filter.user === undefined, r.cleared.filter);
  check('log: lines come back without filters', r.linesBack > 20, r.linesBack);

  r = await evaluate(`(async () => {
    const branchRow = (name, nth = 0) => [...document.querySelectorAll('#lgBranchTree .branch-row')].filter((row) => row.querySelector('.name').textContent === name)[nth];
    branchRow('master').click();
    await wait(200);
    const revealed = sent('logSelect').at(-1).hash;
    branchRow('master').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await wait(80);
    const filtered = sent('logLoad').at(-1).filter.branch;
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
  check('log: double-clicking a branch filters by it', r.filtered === 'master' && r.branchBtn === 'Branch: master', r);
  check('log: branch search keeps matching branches and their folders', JSON.stringify(r.found) === JSON.stringify(['Local', 'feature', 'log', 'Remote', 'origin', 'feature', 'log']), r.found);
  check('log: logChanged reloads refs and commits', r.refs === 1 && r.loads === 1, r);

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
    return { files, selected, requested, prefs, cancel: sent('cancel').length, groups: document.querySelectorAll('#dwTree .row.dir').length };
  })()`);
  check('diff window: commit files, the asked one selected and shown', r.files === 6 && r.selected === 'distribute_cameras.py' && r.requested === 'packaging/distribute_cameras.py', r);
  check('diff window: grouping toggles and is remembered', r.groups === 0 && r.prefs?.groupByDir === false, r);
  check('diff window: Esc closes it', r.cancel === 1, r.cancel);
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
