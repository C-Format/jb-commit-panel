// Commit and Push… with real input: ⌘K in the Git panel → the commit dialog → a message → ⌥⌘K commits and
// opens the Push dialog by itself → the first click on Push must push. A modal opened by itself right
// after a git operation is where clicks got lost with VS Code's frosted-glass modal background.
// Run: npm run build && node test/clicks/commitpush.mjs
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ALT, launch, META, sleep } from './harness.mjs';

let remote;
const t = await launch({
  setup: ({ ws, git, write }) => {
    remote = path.join(ws, '..', 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git('add', '-A');
    git('commit', '-qm', 'init');
    git('remote', 'add', 'origin', remote);
    git('push', '-q', '-u', 'origin', 'main');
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
  await dialog.click(await dialog.where('#cmsg'));
  await sleep(300);
  await t.type('pushed by a click');
  await sleep(300);
  await t.key('k', 'KeyK', 75, META | ALT); // Commit and Push…
  await sleep(3500);
  const push = await t.webview('#pList');
  await sleep(1200);
  await push.click(await push.where('#pPush'));
  let pushed = '';
  for (let i = 0; i < 20 && !pushed.includes('pushed by a click'); i++) {
    await sleep(500);
    pushed = execFileSync('git', ['log', '-1', '--format=%s', 'main'], { cwd: remote, encoding: 'utf8' });
  }
  t.check('Commit and Push…: the first click on Push in the dialog that opened by itself pushes', pushed.trim() === 'pushed by a click', pushed.trim());
  await t.finish();
} catch (e) {
  await t.finish(e);
}
