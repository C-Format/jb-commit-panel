// Real clicks and keys in a real VS Code: an isolated instance (its own profile and extensions, the
// extension under development) on a throwaway repository, driven over the Chrome DevTools Protocol.
// Mouse and keyboard events go to the workbench page the way the OS sends them, so they cross into
// webviews and into VS Code's own menus and dialogs as a person's input does; that is what the stand and
// the smoke test can't show (it found a dialog that ignored the mouse). macOS, VS Code in /Applications.
// A VS Code window shows up while a scenario runs. Scenarios: test/clicks/*.mjs, e.g.
//   npm run build && node test/clicks/filesmenu.mjs
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const CODE = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '..', '..');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** CDP modifier bits. */
export const ALT = 1, CTRL = 2, META = 4, SHIFT = 8;

async function connect(url) {
  const sock = new WebSocket(url);
  await new Promise((resolve, reject) => {
    sock.addEventListener('open', resolve);
    sock.addEventListener('error', reject);
  });
  let id = 0;
  const pending = new Map();
  sock.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id;
    pending.set(i, resolve);
    sock.send(JSON.stringify({ id: i, method, params }));
  });
  return { send, close: () => sock.close() };
}

/**
 * Starts VS Code on a new repository: `setup({ ws, git, write })` makes its commits and files (a.txt
 * exists already and stays open in the editor). `settings` go into the profile; menus and dialogs are
 * drawn by VS Code itself (custom style), so they can be read and clicked.
 */
export async function launch({ setup = () => {}, settings = {}, maximize = true } = {}) {
  // Short base path: VS Code puts an IPC socket into --user-data-dir and sockets are limited to ~103 chars.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbc-')));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws);
  const git = (...args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws, rel), text);
  };
  const read = (rel) => (fs.existsSync(path.join(ws, rel)) ? fs.readFileSync(path.join(ws, rel), 'utf8') : null);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  write('a.txt', 'a\n');
  await setup({ ws, git, write });

  fs.mkdirSync(path.join(tmp, 'ud', 'User'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'ud', 'User', 'settings.json'),
    JSON.stringify({ 'window.menuStyle': 'custom', 'window.dialogStyle': 'custom', ...settings }));
  const env = { ...process.env, CLICKS_DIR: tmp, ...(maximize ? { CLICKS_MAXIMIZE: '1' } : {}) };
  // Started from a VS Code terminal these would make Code run as plain Node or talk to that VS Code.
  for (const k of Object.keys(env)) if (k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('VSCODE_')) delete env[k];
  const port = 9300 + Math.floor(Math.random() * 600);
  const code = spawn(CODE, [
    `--user-data-dir=${path.join(tmp, 'ud')}`, `--extensions-dir=${path.join(tmp, 'exts')}`,
    `--extensionDevelopmentPath=${root}`, `--extensionDevelopmentPath=${path.join(here, 'holder')}`,
    `--remote-debugging-port=${port}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', ws,
  ], { env, stdio: 'ignore' });

  const results = [];
  let failures = 0;
  const check = (label, ok, detail) => {
    if (!ok) failures++;
    results.push(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `  → ${JSON.stringify(detail)}`}`);
    console.log(results.at(-1));
  };
  const info = (label, value) => console.log(`info ${label}: ${JSON.stringify(value)}`);

  for (let i = 0; i < 120 && !fs.existsSync(path.join(tmp, 'ready')); i++) await sleep(500);
  if (!fs.existsSync(path.join(tmp, 'ready'))) throw new Error('VS Code did not get ready');
  await sleep(1500);
  const targets = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = (await targets()).find((t) => t.type === 'page' && /workbench/.test(t.url));
  const page = await connect(pageTarget.webSocketDebuggerUrl);

  /** Evaluates an expression in the workbench page. */
  const workbench = async (expr) => (await page.send('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression: expr })).result.result?.value;

  /** A pointer like a hand's: it moves there first, then presses. */
  const mouse = async (x, y, { button = 'left', modifiers = 0, clickCount = 1 } = {}) => {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 5, y: y - 3, button: 'none', modifiers });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', modifiers });
    await sleep(200);
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button, modifiers, clickCount });
  };

  const key = async (k, codeName, vk, modifiers = 0) => {
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: codeName, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: codeName, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  };

  /** Types text where the focus is (as an input method would insert it). */
  const type = (text) => page.send('Input.insertText', { text });

  /**
   * The webview whose page has `selector` (the panel: '#diffPane', the commit dialog: '#cmsg', …):
   * run(expr) evaluates with `doc` = its document; where(selector, text) is the middle-left of an element
   * there (waitFor: once it is there); click(at, opts) clicks it for real.
   */
  const webview = async (selector) => {
    for (let attempt = 0; attempt < 20; attempt++) {
      for (const t of (await targets()).filter((x) => x.type === 'iframe' && /vscode-webview/.test(x.url))) {
        const s = await connect(t.webSocketDebuggerUrl);
        const has = (await s.send('Runtime.evaluate', {
          returnByValue: true,
          expression: `!!document.querySelector('iframe#active-frame')?.contentDocument?.querySelector(${JSON.stringify(selector)})`,
        })).result.result?.value;
        if (!has) {
          s.close();
          continue;
        }
        const run = async (expr) => (await s.send('Runtime.evaluate', {
          returnByValue: true, awaitPromise: true,
          expression: `(async () => { const doc = document.querySelector('iframe#active-frame').contentDocument; const ir = document.querySelector('iframe#active-frame').getBoundingClientRect(); return (${expr}); })()`,
        })).result.result?.value;
        const box = async () => {
          const frames = await workbench(`[...document.querySelectorAll('iframe.webview')].map((f) => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })`);
          const size = await run('({ w: innerWidth, h: innerHeight })');
          return frames.find((f) => Math.abs(f.w - size.w) < 4 && Math.abs(f.h - size.h) < 4);
        };
        const where = (sel, text = '') => run(`(() => {
          const el = [...doc.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.textContent.includes(${JSON.stringify(text)}) && e.getBoundingClientRect().height > 0);
          if (!el) return null;
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const b = el.getBoundingClientRect();
          return { x: ir.x + b.x + Math.min(40, b.width / 2), y: ir.y + b.y + b.height / 2 };
        })()`);
        /** where(), once the element is there (up to 10 s). */
        const waitFor = async (sel, text = '') => {
          for (let i = 0; i < 40; i++) {
            const at = await where(sel, text);
            if (at) return at;
            await sleep(250);
          }
          throw new Error(`no ${sel} "${text}" in the webview with ${selector}`);
        };
        const click = async (at, opts = {}) => {
          if (!at) throw new Error(`nothing to click in the webview with ${selector}`);
          const b = await box();
          await mouse(b.x + at.x, b.y + at.y, opts);
        };
        return { run, where, waitFor, click };
      }
      await sleep(500);
    }
    throw new Error(`no webview with ${selector}`);
  };

  /** Items of an open VS Code menu (custom style), enabled ones, with their middles. */
  const menu = () => workbench(`(() => {
    const roots = [document, ...[...document.querySelectorAll('*')].filter((e) => e.shadowRoot).map((e) => e.shadowRoot)];
    return roots.flatMap((r) => [...r.querySelectorAll('.monaco-menu .action-item:not(.disabled) .action-label')])
      .filter((e) => e.getBoundingClientRect().height > 0)
      .map((e) => { const b = e.getBoundingClientRect(); return { text: e.textContent.trim(), x: b.x + b.width / 2, y: b.y + b.height / 2 }; })
      .filter((i) => i.text);
  })()`);

  const pickMenu = async (text) => {
    const items = await menu();
    const item = items.find((i) => i.text === text);
    if (!item) throw new Error(`no menu item "${text}" in ${JSON.stringify(items.map((i) => i.text))}`);
    await mouse(item.x, item.y);
  };

  /** VS Code's dialog (custom style): its message, and a click on one of its buttons. */
  const dialog = () => workbench(`(() => {
    const box = document.querySelector('.monaco-dialog-box');
    if (!box) return null;
    const buttons = [...box.querySelectorAll('.monaco-button')].map((b) => { const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    return { message: box.querySelector('.dialog-message-text')?.textContent ?? '', buttons };
  })()`);
  const pressDialog = async (text) => {
    const d = await dialog();
    const b = d?.buttons.find((x) => x.text === text);
    if (!b) throw new Error(`no dialog button "${text}" in ${JSON.stringify(d)}`);
    await mouse(b.x, b.y);
  };

  /**
   * A VS Code command run by the holder inside VS Code (setup steps, not what is being checked);
   * "open:<path>" opens a workspace file, "config:<key>" reads a setting.
   */
  const command = async (name, ...args) => {
    const out = path.join(tmp, 'cmd.out.json');
    fs.rmSync(out, { force: true });
    const request = name.startsWith('config:') ? { config: name.slice(7) } : name.startsWith('status:') ? { status: name.slice(7) }
      : name.startsWith('open:') ? { open: name.slice(5) } : { command: name, args };
    fs.writeFileSync(path.join(tmp, 'cmd.json'), JSON.stringify(request));
    for (let i = 0; i < 100 && !fs.existsSync(out); i++) await sleep(100);
    const r = JSON.parse(fs.readFileSync(out, 'utf8'));
    if (r.error) throw new Error(r.error);
    return r.value;
  };

  const finish = async (error) => {
    if (error) check(`no exceptions: ${error?.stack ?? error}`, false);
    fs.writeFileSync(path.join(tmp, 'done'), '1');
    await sleep(1500);
    code.kill();
    page.close();
    await sleep(800);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
  };

  return { ws, git, write, read, workbench, mouse, key, type, webview, menu, pickMenu, dialog, pressDialog, command, check, info, finish };
}
