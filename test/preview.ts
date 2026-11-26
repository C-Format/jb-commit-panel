// Renders the webview outside VS Code for visual checks: writes HTML pages that load media/webview.*
// with the user's real theme colors, syntax palette and file icons, plus mock git data.
// Run: npm run preview -- <outDir>   then open/screenshot <outDir>/preview-*.html
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from 'jsonc-parser';
import * as vscode from 'vscode';
import { IconResolver } from '../src/icons';
import type { FileEntry } from '../src/shared/protocol';
import { loadSyntaxPalette } from '../src/theme';

const ORIGINAL = `"""Распределение камер по серверам.

Правила:
  - серверы забиваются ПЛОТНО до --limit (используем минимум серверов);
  - лица и транспорт СМЕШИВАЮТСЯ на одном сервере (подсеть остаётся целой);
  - камеры со схожим описанием стараемся класть рядом (МЯГКО, вторичный критерий).

Ничего в API НЕ пишет — только предлагает раскладку в CSV. Проверяешь глазами и
применяешь сам. Итог в API/конфиги раскатывает уже другой процесс.

Колонки CSV: id, ip, description, address, event_type, server_id_old, server_id_new
"""
import argparse
import csv
from dataclasses import dataclass

LIMIT = 48  # камер на сервер


@dataclass
class Camera:
    id: int
    ip: str
    description: str
    server_id: int | None = None


def load(path: str) -> list[Camera]:
    with open(path, encoding="utf-8") as f:
        return [Camera(int(r["id"]), r["ip"], r["description"]) for r in csv.DictReader(f)]


def pack(cameras: list[Camera], limit: int = LIMIT) -> dict[int, list[Camera]]:
    servers: dict[int, list[Camera]] = {}
    for cam in sorted(cameras, key=lambda c: c.ip):
        sid = len(servers) if not servers or len(servers[len(servers) - 1]) >= limit else len(servers) - 1
        servers.setdefault(sid, []).append(cam)
    return servers


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("csv")
    parser.add_argument("--limit", type=int, default=LIMIT)
    args = parser.parse_args()
    print(pack(load(args.csv), args.limit))
`;

const MODIFIED = ORIGINAL
  .replace(
    `Ничего в API НЕ пишет — только предлагает раскладку в CSV. Проверяешь глазами и
применяешь сам. Итог в API/конфиги раскатывает уже другой процесс.`,
    `Без --apply ничего в API НЕ пишет — только предлагает раскладку в CSV. С --apply переносит
в API камеры, у которых сервер в плане отличается от текущего (весь парк или один --target).
Итог в конфиги раскатывает уже другой процесс.`)
  .replace('server_id_old, server_id_new', 'server_id_old, server_id_new, server_name_new')
  .replace(`from dataclasses import dataclass
`, `from dataclasses import dataclass

import requests
`)
  .replace(`    parser.add_argument("--limit", type=int, default=LIMIT)
`, `    parser.add_argument("--limit", type=int, default=LIMIT)
    parser.add_argument("--apply", action="store_true", help="записать план в API")
`)
  .replace(`    server_id: int | None = None
`, '');

async function main() {
  const outDir = path.resolve(process.argv[2] ?? 'out/preview');
  fs.mkdirSync(outDir, { recursive: true });
  const root = path.resolve(__dirname, '..');

  const palette = await loadSyntaxPalette();
  const icons = new IconResolver();
  await icons.load();
  const toUri = (u: vscode.Uri) => u.toString();

  const files: FileEntry[] = [
    { path: 'packaging/api_camera_sync.py', kind: 'modified', group: 'changes' },
    { path: 'docs/architecture.md', kind: 'modified', group: 'changes' },
    { path: 'packaging/distribute_cameras.py', kind: 'modified', group: 'changes' },
    { path: 'packaging/reconcile_streams.py', kind: 'modified', group: 'changes' },
    { path: 'packaging/apply_plan.py', kind: 'added', group: 'changes' },
    { path: 'scripts/old_sync.sh', kind: 'deleted', group: 'changes' },
    { path: 'notes/todo.txt', kind: 'unversioned', group: 'unversioned' },
  ].map((f) => ({ ...f, icon: icons.resolve(f.path, toUri) }) as FileEntry);
  const folder = icons.folderIcons(toUri);

  const state = {
    type: 'state',
    repos: [{ root: '/work/retina', name: 'retina' }],
    root: '/work/retina',
    branch: 'backlog-fixes',
    headShort: '3e4bc481',
    merging: false,
    files,
    truncated: 0,
    folderIcon: folder.closed,
    folderOpenIcon: folder.open,
    iconCss: icons.css([...files.map((f) => f.icon), folder.closed, folder.open], toUri),
  };
  const diff = (requestId: number, p: string) => ({
    type: 'diff', requestId, path: p, status: 'text', original: ORIGINAL, modified: MODIFIED,
    origLabel: `3e4bc481  ${p}`, modLabel: 'Current version', version: 'v1',
  });

  // CSS variables the way VS Code exposes theme colors to webviews.
  // The user's theme, whichever version is installed (the newest).
  const extDir = path.join(os.homedir(), '.vscode/extensions');
  const themeDir = (fs.existsSync(extDir) ? fs.readdirSync(extDir) : [])
    .filter((d) => d.startsWith('drformat.pycharm-dark-theme-'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
  const themeFile = themeDir ? path.join(extDir, themeDir, 'themes/pycharm-dark-theme.json') : '';
  const theme = themeFile && fs.existsSync(themeFile) ? parse(fs.readFileSync(themeFile, 'utf8'), [], { allowTrailingComma: true }) : { colors: {} };
  // Colors the theme leaves to VS Code: its dark defaults, as a real webview gets them.
  const darkDefaults: Record<string, string> = {
    'foreground': '#cccccc', 'descriptionForeground': '#ccccccb3', 'errorForeground': '#f48771', 'icon.foreground': '#c5c5c5',
    'textLink.foreground': '#3794ff', 'textLink.activeForeground': '#3794ff', 'focusBorder': '#007fd4', 'sash.hoverBorder': '#007fd4',
    'button.secondaryBackground': '#3a3d41', 'button.secondaryForeground': '#cccccc', 'button.secondaryHoverBackground': '#45494e',
    'button.separator': '#ffffff66', 'checkbox.background': '#3c3c3c', 'checkbox.border': '#6b6b6b',
    'charts.green': '#89d185', 'charts.purple': '#b180d7', 'charts.yellow': '#cca700',
    'editorWarning.foreground': '#cca700', 'notificationsWarningIcon.foreground': '#cca700', 'input.placeholderForeground': '#a6a6a6',
    'inputOption.activeBackground': '#007fd466', 'inputOption.activeBorder': '#007acc', 'inputOption.activeForeground': '#ffffff',
    'menu.selectionBackground': '#04395e', 'menu.selectionForeground': '#ffffff',
    'toolbar.hoverBackground': '#5a5d5e50', 'toolbar.activeBackground': '#63666750',
    'scmGraph.foreground1': '#ffb000', 'scmGraph.foreground2': '#dc267f', 'scmGraph.foreground3': '#994f00',
    'scmGraph.foreground4': '#40b0a6', 'scmGraph.foreground5': '#b66dff',
  };
  const vars = Object.entries<string>({ ...darkDefaults, ...theme.colors })
    .map(([k, v]) => `--vscode-${k.replace(/\./g, '-')}: ${v};`).join('\n');

  // A history with an unmerged branch, a merged one, a tag and remote branches.
  const subjects = [
    'Вход приложения тенанта на странице ТП (forgevis/tenantapp#12)',
    'Ключи доступа в приложении тенанта (authkit#2): AuthKit 0.5.0 и настройки приложения',
    "Merge branch 'feature/ref' into master",
    'Фильтры камер, счётчик объектов, переадресации узлов и выключенная камера',
    'Доступ тенанта (backend#26, #32): нет строк объектов — нет объектов, как правило',
    'Вопросы об узлах, мёртвый код и копии (backend#29, #30, #33, #34)',
    'Длительность сегмента — из ответа узла (forgevis/forgevis#237): ARCHIVE_SEGMENT',
    'Люди тенанта в журнале действий (backend#25): приглашение и изменение роли',
    'forgevis-authkit 0.4.0: ключи входа у нескольких видов аккаунтов',
    'Камеры объекта и кадр из RTSP — в объект добавляются камеры, которые уже есть',
    'История авторизаций, сессии пользователей и лимит сессий (authkit#1)',
    'Живое видео узла ForgeVis 0.5.2 и новее — по адресу LL-HLS media_0.ll.m3u8',
  ];
  const t0 = Date.parse('2026-11-04T10:38:00+04:00') / 1000;
  const mk = (hash: string, parents: string[], subject: string, i: number, refs: string[] = [], author = 'Borodachev') =>
    ({ hash: hash.padEnd(40, '0'), parents: parents.map((p) => p.padEnd(40, '0')), author, email: 'dev@example.com', time: t0 - i * 61000, refs, subject });
  const commits = [
    mk('a1', ['b2'], 'Лог: граф коммитов и ветки во вкладке Log', 0, ['feature/log', 'origin/feature/log']),
    mk('b1', ['b2'], subjects[0], 1, ['HEAD -> master', 'origin/master']),
    mk('b2', ['m1'], subjects[1], 2),
    mk('m1', ['c1', 'f2'], subjects[2], 3),
    mk('f2', ['f1'], subjects[3], 4, [], 'Other Dev'),
    mk('f1', ['c1'], subjects[4], 5, [], 'Other Dev'),
    mk('c1', ['c2'], subjects[5], 6, ['tag: v0.3.0']),
    ...subjects.slice(6).map((s, k) => mk(`c${k + 2}`, [`c${k + 3}`], s, 7 + k)),
    ...Array.from({ length: 30 }, (_, k) => mk(`d${k}`, k === 29 ? [] : [`d${k + 1}`], `Старый коммит №${30 - k}`, 20 + k)),
  ];
  // link the c-chain to the d-chain
  commits[commits.length - 31].parents = ['d0'.padEnd(40, '0')];
  const log = {
    refs: {
      head: { branch: 'master', hash: commits[1].hash },
      local: [{ name: 'master', hash: commits[1].hash }, { name: 'feature/log', hash: commits[0].hash }],
      remote: [{ name: 'origin/master', hash: commits[1].hash }, { name: 'origin/feature/log', hash: commits[0].hash }],
      tags: [{ name: 'v0.3.0', hash: commits[6].hash }, { name: 'v0.10.0', hash: commits[3].hash }],
      favorites: ['master', 'origin/master'],
      remotes: ['origin', 'upstream'],
    },
    commits,
    featureLog: commits.filter((c) => c.hash !== commits[1].hash).map((c) => c.hash),
    files: files.filter((f) => f.group === 'changes'),
  };

  const stashes = [
    { ref: 'stash@{0}', hash: 's0'.padEnd(40, '0'), parents: ['b1'.padEnd(40, '0'), 'i0'.padEnd(40, '0')], time: t0 - 3600, message: 'On master: черновик фильтров камер' },
    { ref: 'stash@{1}', hash: 's1'.padEnd(40, '0'), parents: ['a1'.padEnd(40, '0'), 'i1'.padEnd(40, '0'), 'u1'.padEnd(40, '0')], time: t0 - 86400 * 2, message: 'WIP on feature/log: a1000000 Лог: граф коммитов и ветки во вкладке Log' },
  ];

  // Push Commits dialog: a branch with three commits (one a merge) and files under nested folders.
  const pushCommits = [
    mk('p3', ['p2'], 'frontend2: сборка и раздача Django на /spa2/', 0),
    mk('p2', ['p1', 'r1'], "Merge remote-tracking branch 'origin/feature/spa-parallel' into feature/spa-parallel", 1),
    mk('p1', ['r0'], 'frontend2: прототип нового интерфейса рядом с frontend', 2),
  ];
  const pushFiles = [
    'frontend2/scripts/check-chunks.mjs', 'frontend2/src/api/cameras/actions.ts', 'frontend2/src/api/cameras/cameras.test.ts',
    'frontend2/src/api/cameras/index.ts', 'frontend2/src/api/cameras/info.ts', 'frontend2/src/api/archive.test.ts',
    'frontend2/src/api/archive.ts', 'frontend2/package.json', 'backend/spa2/views.py', 'backend/urls.py',
  ].map((p) => ({ path: p, kind: p.startsWith('backend') ? 'modified' : 'added', group: 'changes', icon: icons.resolve(p, toUri) }) as FileEntry);
  const push = {
    all: pushFiles,
    byCommit: { [pushCommits[0].hash]: pushFiles.slice(8), [pushCommits[1].hash]: [], [pushCommits[2].hash]: pushFiles.slice(0, 8) },
    iconCss: icons.css([...pushFiles.map((f) => f.icon), folder.closed, folder.open], toUri),
  };
  const pushInfo = {
    repoName: 'submarine', branch: 'feature/spa-parallel', remotes: ['origin'], remote: 'origin', target: 'feature/spa-parallel',
    isNew: false, commits: pushCommits, more: false, remoteBranches: ['main', 'feature/spa-parallel', 'feature/log'],
  };

  // Interactive Rebase: the five newest commits of the history above, newest first, two of them pushed.
  const rebaseCommits = commits.slice(2, 7).map((c, i) => ({
    ...c, message: i === 1 ? `${c.subject}\n\nТело сообщения: подробности изменения.` : c.subject, pushed: i >= 3,
  }));

  // Show History of a file renamed on the way: its commits, newest first, each with its path then.
  const histCommit = (n: number, subject: string, file: object) => ({
    hash: `h${n}`.padEnd(40, String(n)), parents: n === 1 ? [] : [`h${n - 1}`.padEnd(40, String(n - 1))],
    author: n % 2 ? 'Анастасия' : 'Other Dev', email: 'dev@example.com', time: 1762500000 + n * 3600, refs: [], subject, file,
  });
  const history = [
    histCommit(4, 'Камеры: сервер по умолчанию из плана', { path: 'backend/api/cameras.py', kind: 'modified', group: 'changes' }),
    histCommit(3, 'Переименование модуля камер', { path: 'backend/api/cameras.py', origPath: 'backend/api/old_cameras.py', kind: 'renamed', group: 'changes' }),
    histCommit(2, 'Фильтр по tenant_id', { path: 'backend/api/old_cameras.py', kind: 'modified', group: 'changes' }),
    histCommit(1, 'API камер', { path: 'backend/api/old_cameras.py', kind: 'added', group: 'changes' }),
  ];

  interface PageOptions {
    view?: 'panel' | 'dialog' | 'diff' | 'push' | 'message' | 'rebase' | 'conflicts' | 'form';
    /** Panel: fields of the state message to change. */
    state?: object;
    /** Panel: JetBrains' non-modal commit interface (form and checkboxes in the panel). */
    nonModal?: boolean;
    /** Panel: persisted webview state. */
    ui?: object;
    /** Dialog / diff window: the dialogInit / diffInit message. */
    init?: object;
    /** Runs 400 ms after the page loaded, e.g. to open a menu before the screenshot. */
    script?: string;
  }

  const page = (name: string, o: PageOptions) => {
    const view = o.view ?? 'panel';
    const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<link rel="stylesheet" href="file://${root}/media/webview.css">
<style>:root{${vars}
--vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; --vscode-font-size: 13px;
--vscode-editor-font-family: "JetBrains Mono", Menlo, monospace; --vscode-editor-font-size: 13px; --vscode-editor-font-weight: normal;}</style>
</head><body class="vscode-dark" data-view="${view}"${o.nonModal ? ' data-non-modal' : ''}><div id="app"></div>
<script>
const STATE = ${JSON.stringify({ ...state, operation: null, ...o.state })};
const PALETTE = ${JSON.stringify(palette)};
const UI = ${JSON.stringify(o.ui ?? {})};
const INIT = ${JSON.stringify(o.init ?? null)};
const DIFF = ${JSON.stringify(diff(0, ''))};
const LOG = ${JSON.stringify(log)};
const STASHES = ${JSON.stringify(stashes)};
const PUSH = ${JSON.stringify(push)};
const HISTORY = ${JSON.stringify(history)};
const VIEW = ${JSON.stringify(view)};
window.__sent = [];
window.acquireVsCodeApi = () => ({
  getState: () => UI,
  setState: () => {},
  postMessage: (m) => {
    window.__sent.push(m);
    if (m.type === 'ready') {
      if (INIT) window.postMessage(INIT, '*');
      else window.postMessage({ type: 'config', nonModalCommit: ${!!o.nonModal} }, '*');
      window.postMessage({ type: 'palette', palette: PALETTE }, '*');
      window.postMessage(STATE, '*');
    }
    // Working-tree diffs are editable; an edit comes back as the next diff, like after a refresh. In the
    // commit dialog a modified file can be committed in part (checkboxes at its changes).
    const partial = (p) => VIEW === 'dialog' && STATE.files.find((f) => f.path === p)?.kind === 'modified';
    if (m.type === 'requestDiff') window.postMessage({ ...DIFF, editable: VIEW === 'panel' || VIEW === 'dialog', partial: partial(m.path), requestId: m.requestId, path: m.path, origLabel: '3e4bc481  ' + m.path, modified: window.__working?.[m.path] ?? DIFF.modified, version: DIFF.version + (window.__working?.[m.path]?.length ?? '') }, '*');
    if (m.type === 'editWorkingFile') {
      (window.__working ??= {})[m.path] = m.content;
      setTimeout(() => window.postMessage({ ...DIFF, editable: true, partial: partial(m.path), requestId: 999, path: m.path, origLabel: '3e4bc481  ' + m.path, modified: m.content, version: 'edit' + m.content.length }, '*'), 60);
    }
    if (m.type === 'logRefsRequest') window.postMessage({ type: 'logRefs', refs: LOG.refs }, '*');
    if (m.type === 'fileHistoryLoad') setTimeout(() => window.postMessage({ type: 'fileHistory', target: m.target, commits: HISTORY, more: false }, '*'), 10);
    if (m.type === 'fileHistorySelect') {
      const c = HISTORY.find((x) => x.hash === m.hash);
      window.postMessage({ type: 'fileHistoryDetails', hash: m.hash, details: { hash: c.hash, parents: c.parents, author: c.author, email: c.email, time: c.time,
        committer: c.author, committerEmail: c.email, committerTime: c.time, message: c.subject + '\\n\\nПодробности изменения.' } }, '*');
    }
    if (m.type === 'fileHistoryDiff') window.postMessage({ ...DIFF, pane: 'history', requestId: m.requestId, path: m.path, origLabel: 'h1000000  ' + m.path, modLabel: m.hash.slice(0, 8) + '  ' + m.path }, '*');
    if (m.type === 'stashList') window.postMessage({ type: 'stashes', stashes: STASHES }, '*');
    if (m.type === 'stashFilesRequest') window.postMessage({ type: 'stashFiles', hash: m.hash, files: m.hash === STASHES[0].hash ? LOG.files.slice(0, 3) : LOG.files.slice(3), iconCss: '' }, '*');
    if (m.type === 'stashDiff') window.postMessage({ ...DIFF, pane: 'stash', requestId: m.requestId, path: m.path, origLabel: '3e4bc481  ' + m.path, modLabel: 'stash@{0}  ' + m.path }, '*');
    if (m.type === 'pushSelect') setTimeout(() => window.postMessage({ type: 'pushFiles', key: m.key, files: m.key === 'all' ? PUSH.all : PUSH.byCommit[m.key] ?? [],
      iconCss: PUSH.iconCss, folderIcon: STATE.folderIcon, folderOpenIcon: STATE.folderOpenIcon }, '*'), 10);
    if (m.type === 'pushDiff') window.postMessage({ ...DIFF, requestId: m.requestId, path: m.path, origLabel: 'r1000000  ' + m.path, modLabel: 'p3000000  ' + m.path }, '*');
    // window.__holdLog: the test answers the pages itself (a long log, loading up to a commit).
    if (m.type === 'logLoad' && !window.__holdLog) {
      const all = m.filter.branches?.includes('feature/log') ? LOG.commits.filter((c) => LOG.featureLog.includes(c.hash)) : LOG.commits;
      const commits = all.slice(m.skip, m.skip + m.count);
      window.postMessage({ type: 'logCommits', requestId: m.requestId, skip: m.skip, commits, hasMore: m.skip + m.count < all.length }, '*');
    }
    if (m.type === 'logSelect') {
      const details = (c, body) => ({ hash: c.hash, parents: c.parents, author: c.author, email: c.email, time: c.time, committer: c.author, committerEmail: c.email, committerTime: c.time,
        message: c.subject + (body ? '\\n\\nОбъекты тенанта видны только в его приложении: фильтр по tenant_id\\nв API и в выдаче камер.' : '') });
      if (m.hashes) {
        // Several commits: their details and their changes together.
        const commits = m.hashes.slice(0, 50).map((h) => details(LOG.commits.find((x) => x.hash === h), false));
        window.postMessage({ type: 'logDetails', hash: m.hashes.join(','), commits, total: m.hashes.length, files: LOG.files.slice(0, 3), iconCss: '',
          folderIcon: STATE.folderIcon, folderOpenIcon: STATE.folderOpenIcon }, '*');
        return;
      }
      const c = LOG.commits.find((x) => x.hash === m.hash);
      window.postMessage({ type: 'logDetails', hash: m.hash, files: LOG.files, iconCss: '', folderIcon: STATE.folderIcon, folderOpenIcon: STATE.folderOpenIcon,
        details: details(c, true) }, '*');
      setTimeout(() => window.postMessage({ type: 'logContains', hash: m.hash, branches: ['master', 'origin/master'] }, '*'), 50);
    }
  },
});
${o.script ? `window.addEventListener('load', () => setTimeout(() => { ${o.script} }, 400));` : ''}
</script>
<script src="file://${root}/media/webview.js"></script>
</body></html>`;
    fs.writeFileSync(path.join(outDir, `preview-${name}.html`), html);
  };

  const base = { leftWidth: 520, selected: 'f:packaging/distribute_cameras.py', collapse: true };
  page('unified', { ui: { ...base, mode: 'unified' } });
  page('split', { ui: { ...base, mode: 'split' } });
  page('tree', { ui: { ...base, mode: 'unified', groupByDir: true, collapse: false } });
  page('nonmodal', { nonModal: true, ui: { ...base, mode: 'unified', message: 'Распределение камер: режим --apply' } });

  const init = {
    type: 'dialogInit', included: ['packaging/api_camera_sync.py'], push: false,
    message: '', author: '', prefs: {},
    checks: { reformat: true, optimizeImports: false, cleanup: false, analyze: true, todo: true },
  };
  page('dialog', { view: 'dialog', init });
  // Commit message hints: a subject over 72 characters, a body right below it with a line over 72 too.
  page('dialog-hints', {
    view: 'dialog',
    init: {
      ...init,
      message: 'Распределение камер по серверам: режим --apply пишет назначения в базу данных\n'
        + 'Тело сразу под темой, без пустой строки, и эта строка тоже длиннее семидесяти двух символов.',
    },
  });
  // Partial commit: the second change of the file unchecked (the file then checked "in part").
  const uncheckSecond = `document.querySelectorAll('.jb-include')[2].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));`;
  page('dialog-partial', { view: 'dialog', init, script: uncheckSecond });
  page('dialog-partial-unified', { view: 'dialog', init: { ...init, prefs: { mode: 'unified' } }, script: uncheckSecond });
  page('dialog-menu', {
    view: 'dialog',
    init: { ...init, included: null, message: 'Распределение камер: режим --apply' },
    script: `document.getElementById('commitMore').click();`,
  });
  const logUi = { tab: 'log', log: { branchesVisible: true, branchesWidth: 230, detailsWidth: 380, filesShare: 0.5, filesGroupByDir: true, branchesCollapsed: [], filter: { text: '', regex: false, matchCase: false } } };
  page('log', { ui: { ...base, ...logUi } });
  // The drop-downs: Branch ∨ of the Log, Graph Options, ⚙ of the diff.
  page('log-branch', { ui: { ...base, ...logUi }, script: `document.getElementById('lgf-branch').click();` });
  page('log-graph', { ui: { ...base, ...logUi }, script: `document.getElementById('lgGraphOptions').click();` });
  page('unified-gear', { ui: { ...base, mode: 'unified' }, script: `document.querySelector('#diffPane [data-act="settings"]').click();` });
  page('stash', { ui: { ...base, tab: 'stash', stash: { leftWidth: 520, mode: 'unified', collapse: true, expanded: ['s0'.padEnd(40, '0')] } } });
  page('log-compare', { ui: { ...base, ...logUi }, script: `window.postMessage({ type: 'logCompare', base: 'master', head: 'feature/log' }, '*');` });
  page('log-selected', { ui: { ...base, ...logUi }, script: `document.querySelector('.commit-row[data-i="3"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));` });
  page('log-multi', {
    ui: { ...base, ...logUi },
    script: `document.querySelector('.commit-row[data-i="2"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      document.querySelector('.commit-row[data-i="5"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, shiftKey: true }));
      document.getElementById('lgList').focus();`,
  });
  page('diffwin', {
    view: 'diff',
    init: {
      type: 'diffInit', title: 'a1000000  Лог: граф', files: files.filter((f) => f.group === 'changes'),
      selected: 'packaging/distribute_cameras.py', prefs: {}, iconCss: state.iconCss, folderIcon: folder.closed, folderOpenIcon: folder.open,
    },
  });
  page('push', { view: 'push', init: { type: 'pushInit', info: pushInfo, prefs: { pushTags: true, tagsMode: 'all' } } });
  page('push-preview', {
    view: 'push',
    init: { type: 'pushInit', info: pushInfo, prefs: { pushTags: true, tagsMode: 'all', preview: true, mode: 'unified' } },
    script: `document.querySelector('#pList .pcommit:last-child').click();`,
  });
  page('history', {
    ui: { ...base, tab: 'history', history: { leftWidth: 560, mode: 'unified', collapse: true, target: { path: 'backend/api/cameras.py' } } },
  });
  page('rebasing', {
    ui: { ...base, mode: 'unified' },
    state: {
      operation: { kind: 'rebase', branch: 'feature/log', target: 'master', step: 2, total: 5 },
      files: [{ ...files[1], kind: 'conflict', group: 'conflicts' }, ...files.slice(2)],
    },
  });
  page('message', {
    view: 'message',
    init: { type: 'messageInit', hint: `${commits[2].hash.slice(0, 8)}  ${commits[2].subject}`, message: `${commits[2].subject}\n\nТело сообщения.` },
  });
  page('rebase', { view: 'rebase', init: { type: 'rebaseInit', commits: rebaseCommits, from: rebaseCommits[4].hash } });
  // Update Project: Merge or Rebase (radio buttons).
  page('form-update', {
    view: 'form',
    init: {
      type: 'formInit', hint: 'master ← origin/master', ok: 'Update',
      fields: [{
        kind: 'choice', id: 'mode', label: 'Update Type', value: 'merge',
        options: [
          { value: 'merge', label: 'Merge incoming changes into the current branch' },
          { value: 'rebase', label: 'Rebase the current branch on top of incoming changes' },
        ],
      }],
    },
  });
  // Pull: a remote branch to pull from and git pull's options, some of which don't go together.
  page('form-pull', {
    view: 'form',
    init: {
      type: 'formInit', ok: 'Pull',
      fields: [
        { kind: 'select', id: 'from', label: 'Pull from:', value: 'origin/master', options: ['origin/feature/log', 'origin/master'].map((v) => ({ value: v, label: v })) },
        { kind: 'check', id: 'rebase', label: 'Rebase incoming changes on top of the current branch (--rebase)', conflicts: ['ffOnly', 'noFf', 'squash', 'noCommit'] },
        { kind: 'check', id: 'ffOnly', label: 'Fast-forward only (--ff-only)', conflicts: ['rebase', 'noFf', 'squash'] },
        { kind: 'check', id: 'noFf', label: 'Create a merge commit even if a fast-forward is possible (--no-ff)', conflicts: ['rebase', 'ffOnly', 'squash'] },
        { kind: 'check', id: 'squash', label: 'Create a single commit instead of doing a merge (--squash)', conflicts: ['rebase', 'ffOnly', 'noFf'] },
        { kind: 'check', id: 'noCommit', label: 'Do not commit the merge (--no-commit)', conflicts: ['rebase'] },
      ],
    },
  });
  // A small form dialog: Unstash Changes (a new branch name turns Pop stash and Reinstate index off).
  page('form', {
    view: 'form',
    init: {
      type: 'formInit', hint: 'stash@{0}  On master: черновик фильтров камер', ok: 'Unstash',
      fields: [
        { kind: 'text', id: 'branch', label: 'As new branch:', placeholder: 'Optional', disables: ['pop', 'index'] },
        { kind: 'check', id: 'pop', label: 'Pop stash', title: 'Drop the stash once it is applied' },
        { kind: 'check', id: 'index', label: 'Reinstate index', checked: true },
      ],
    },
  });
  // Commit and Rebase… after Fixup…: a fixup! and a squash! commit on top, the plan puts them in place.
  const [rb2, rm1, rf2, rf1, rc1] = rebaseCommits;
  const fixupCommit = { ...mk('x1', [rb2.hash.slice(0, 2)], `fixup! ${rf2.subject}`, 0), message: `fixup! ${rf2.subject}`, pushed: false };
  const squashCommit = { ...mk('y1', ['x1'], `squash! ${rc1.subject}`, 0), message: `squash! ${rc1.subject}\n\nДобавка к сообщению.`, pushed: false };
  page('rebase-plan', {
    view: 'rebase',
    init: {
      type: 'rebaseInit', commits: [squashCommit, fixupCommit, ...rebaseCommits], from: fixupCommit.hash,
      steps: [
        { hash: rc1.hash, action: 'pick' }, { hash: squashCommit.hash, action: 'squash' }, { hash: rf1.hash, action: 'pick' },
        { hash: rf2.hash, action: 'pick' }, { hash: fixupCommit.hash, action: 'fixup' }, { hash: rm1.hash, action: 'pick' },
        { hash: rb2.hash, action: 'pick' },
      ],
    },
  });
  page('dialog-fixup', {
    view: 'dialog',
    init: {
      type: 'dialogInit', included: null, push: false, message: `fixup! ${commits[2].subject}`, author: '', prefs: {},
      fixup: { kind: 'fixup', hash: commits[2].hash, subject: commits[2].subject },
    },
    script: `document.getElementById('commitMore').click();`,
  });
  // Conflicts dialog of a merge: both sides changed, one side deleted, a binary file, added on both sides.
  const conflictRows = ([
    ['backend/api/cameras.py', 'modified', 'modified'],
    ['backend/settings.py', 'deleted', 'modified', 'Deleted on one side: accept the side you want'],
    ['docs/logo.png', 'modified', 'modified', 'A binary file: accept the side you want'],
    ['packaging/plan.py', 'added', 'added'],
    ['README.md', 'modified', 'deleted', 'Deleted on one side: accept the side you want'],
  ] as const).map(([p, yours, theirs, noMerge]) => ({ path: p, icon: icons.resolve(p, toUri), yours, theirs, noMerge }));
  page('conflicts', {
    view: 'conflicts',
    init: {
      type: 'conflictsInit', description: 'Merging feature/log into master', yours: 'Yours (master)', theirs: 'Theirs (feature/log)',
      files: conflictRows, iconCss: icons.css(conflictRows.map((r) => r.icon), toUri),
    },
  });
  console.log(JSON.stringify({ outDir, palette, sampleIcon: files[2].icon, folder }, null, 1));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
