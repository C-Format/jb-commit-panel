// Smoke test of the built extension inside a real VS Code with a throwaway profile: the user's own
// settings, extensions and windows are not touched, but a VS Code window shows up for a few seconds.
// Run: npm run test:vscode   (macOS, VS Code in /Applications)
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const CODE = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
// Short base path: VS Code puts an IPC socket into --user-data-dir and sockets are limited to ~103 chars.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jbcp-')));

/**
 * A repository with a modified file, unversioned ones, a branch "feat" one commit ahead, and a
 * remote "origin" (a bare repository next to it) that main is pushed to.
 */
function makeWorkspace(dir) {
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  execFileSync('git', ['init', '-q', '--bare', `${dir}-remote.git`]);
  git('remote', 'add', 'origin', `${dir}-remote.git`);
  git('push', '-q', '-u', 'origin', 'main');
  git('checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'feat.txt'), 'feat\n');
  git('add', 'feat.txt');
  git('commit', '-qm', 'feat work');
  git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\nb\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
  fs.writeFileSync(path.join(dir, 'junk.log'), 'junk\n');
  fs.writeFileSync(path.join(dir, 'm1.txt'), 'm1\n');
  fs.writeFileSync(path.join(dir, 'm2.txt'), 'm2\n');
  return dir;
}

// Started from a VS Code terminal or extension these would make Code run as plain Node / talk to that VS Code.
const env = { ...process.env };
for (const k of Object.keys(env)) if (k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('VSCODE_')) delete env[k];

let failures = 0;
try {
  for (const [mode, settings] of [['modal', {}], ['tab', { 'workbench.editor.useModal': 'off' }]]) {
    const userData = path.join(tmp, mode);
    fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify(settings));
    const out = path.join(tmp, `${mode}.json`);
    const ws = makeWorkspace(path.join(tmp, `ws-${mode}`));
    const r = spawnSync(CODE, [
      `--user-data-dir=${userData}`, `--extensions-dir=${path.join(tmp, 'extensions')}`,
      `--extensionDevelopmentPath=${root}`, `--extensionTestsPath=${path.join(root, 'test', 'vscode.itest.cjs')}`,
      '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', ws,
    ], { env: { ...env, JBCP_ITEST_MODE: mode, JBCP_ITEST_OUT: out }, stdio: 'ignore', timeout: 120_000 });
    console.log(`\n[${mode === 'modal' ? 'useModal default: modal dialog' : 'useModal off: dialog as a tab'}]`);
    if (!fs.existsSync(out)) {
      console.log(`FAIL VS Code finished without results (exit ${r.status}${r.error ? `, ${r.error.message}` : ''})`);
      failures++;
      continue;
    }
    for (const c of JSON.parse(fs.readFileSync(out, 'utf8'))) {
      console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : `  → ${JSON.stringify(c.detail)}`}`);
      if (!c.ok) failures++;
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
