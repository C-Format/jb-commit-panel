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
  const themeFile = path.join(os.homedir(), '.vscode/extensions/drformat.pycharm-dark-theme-0.0.4/themes/pycharm-dark-theme.json');
  const theme = fs.existsSync(themeFile) ? parse(fs.readFileSync(themeFile, 'utf8'), [], { allowTrailingComma: true }) : { colors: {} };
  const vars = Object.entries<string>(theme.colors ?? {})
    .map(([k, v]) => `--vscode-${k.replace(/\./g, '-')}: ${v};`).join('\n');

  interface PageOptions {
    view?: 'panel' | 'dialog';
    /** Panel: JetBrains' non-modal commit interface (form and checkboxes in the panel). */
    nonModal?: boolean;
    /** Panel: persisted webview state. */
    ui?: object;
    /** Dialog: the dialogInit message. */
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
const STATE = ${JSON.stringify(state)};
const PALETTE = ${JSON.stringify(palette)};
const UI = ${JSON.stringify(o.ui ?? {})};
const INIT = ${JSON.stringify(o.init ?? null)};
const DIFF = ${JSON.stringify(diff(0, ''))};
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
    if (m.type === 'requestDiff') window.postMessage({ ...DIFF, requestId: m.requestId, path: m.path, origLabel: '3e4bc481  ' + m.path }, '*');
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
  };
  page('dialog', { view: 'dialog', init });
  page('dialog-menu', {
    view: 'dialog',
    init: { ...init, included: null, message: 'Распределение камер: режим --apply' },
    script: `document.getElementById('commitMore').click();`,
  });
  console.log(JSON.stringify({ outDir, palette, sampleIcon: files[2].icon, folder }, null, 1));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
