// History tab of the Git panel (Show History), like the JetBrains one: the commits that changed a file,
// newest first and following renames, and the file's diff in the selected commit; under the list the
// commit's message. History up to Here starts at a commit; Show History for Selection lists the commits
// that changed some of its lines. Right-click a commit for the files menu of the Log (Compare with Local,
// Revert / Cherry-Pick Selected Changes, Get from Revision, …).
import type {
  CommitDetails, DiffMessage, DiffMode, HistoryAction, HistoryCommit, HistoryTarget, SyntaxPalette, ToWebview,
} from '../src/shared/protocol';
import { DiffPane } from './diffPane';
import { $, attr, dateTime, dragHandle, esc, post, primaryMod, tb } from './dom';

export interface HistoryUiState {
  leftWidth: number;
  mode: DiffMode;
  collapse: boolean;
  /** What the tab shows; none: the tab is closed. */
  target?: HistoryTarget;
}

export const defaultHistoryUi = (): HistoryUiState => ({ leftWidth: 520, mode: 'unified', collapse: true });

/** "History: cameras.py", "History: cameras.py:20-24". */
export function historyTitle(t: HistoryTarget): string {
  const name = t.path.slice(t.path.lastIndexOf('/') + 1);
  const lines = t.lines ? `:${t.lines[0]}${t.lines[1] !== t.lines[0] ? `-${t.lines[1]}` : ''}` : '';
  return `History: ${name}${lines}`;
}

export class HistoryView {
  private commits: HistoryCommit[] | null = null;
  private error?: string;
  private more = false;
  private selected?: string;
  private details?: { hash: string; details: CommitDetails };
  /** The target the list is for (JSON). */
  private loadedKey?: string;
  private readonly list: HTMLElement;
  private readonly diff: DiffPane;

  constructor(host: HTMLElement, private readonly ui: HistoryUiState, private readonly persist: () => void) {
    host.innerHTML = `
<div class="layout history-layout" id="hsLayout">
  <div class="left">
    <div class="vtoolbar">
      ${tb('hsRefresh', 'refresh', 'Refresh')}
      ${tb('hsShowDiff', 'diff', 'Show Diff (⌘D)')}
      ${tb('hsCompare', 'compare-changes', 'Compare with Local')}
      ${tb('hsOpen', 'go-to-file', 'Open Repository Version')}
      ${tb('hsGet', 'cloud-download', 'Get from Revision')}
      <div class="vsep"></div>
      ${tb('hsAffected', 'git-commit', 'Show All Affected Files')}
      ${tb('hsCopy', 'copy', 'Copy Revision Number')}
    </div>
    <div class="hist-main">
      <div class="hist-head" id="hsHead"></div>
      <div class="hist-list" id="hsList" tabindex="0" role="listbox" aria-label="Commits" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
      <div class="commit-info hist-details" id="hsDetails"></div>
    </div>
  </div>
  <div class="splitter" id="hsSplit"></div>
  <div class="right"><div id="hsDiff"></div></div>
</div>`;
    this.list = $('hsList');
    this.diff = new DiffPane($('hsDiff'), {
      prefs: ui,
      persist,
      enabled: () => true,
      files: () => {
        const file = this.current()?.file;
        return file ? [file] : [];
      },
      gotoFile: () => {},
      fetch: (path, requestId) => {
        if (this.selected) post({ type: 'fileHistoryDiff', hash: this.selected, path, requestId });
      },
    });
    this.diff.showEmpty('');
    this.bind();
    this.applyLayout();
  }

  /** Shows a history: loads it, unless it is already the one shown (the tab was switched back to). */
  open(target: HistoryTarget, reload = false): void {
    const key = JSON.stringify(target);
    this.ui.target = target;
    this.persist();
    if (!reload && key === this.loadedKey && this.commits) return;
    this.loadedKey = key;
    this.commits = null;
    this.error = undefined;
    this.selected = undefined;
    this.details = undefined;
    this.render();
    this.diff.showEmpty('Loading…');
    post({ type: 'fileHistoryLoad', target });
  }

  focus(): void {
    this.list.focus();
  }

  setPalette(palette: SyntaxPalette): void {
    this.diff.setPalette(palette);
  }

  onDiff(m: DiffMessage): void {
    this.diff.onDiff(m);
  }

  /** Handles the History tab's messages; false for anything else. */
  onMessage(m: ToWebview): boolean {
    if (m.type === 'fileHistory') {
      if (JSON.stringify(m.target) !== this.loadedKey) return true;
      this.commits = m.commits;
      this.more = m.more;
      this.error = m.error;
      this.render();
      if (m.commits.length) this.select(m.commits[0].hash);
      else this.diff.showEmpty(m.error ? '' : 'No changes');
      return true;
    }
    if (m.type === 'fileHistoryDetails') {
      if (m.hash === this.selected) {
        this.details = { hash: m.hash, details: m.details };
        this.renderDetails();
      }
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- rendering

  private current(): HistoryCommit | undefined {
    return this.commits?.find((c) => c.hash === this.selected);
  }

  private render(): void {
    const t = this.ui.target;
    const where = t ? `${t.path}${t.lines ? `, lines ${t.lines[0]}–${t.lines[1]}` : ''}${t.rev ? `, up to ${t.rev.slice(0, 8)}` : ''}` : '';
    $('hsHead').textContent = where;
    $('hsHead').title = where;
    if (!this.commits) {
      this.list.innerHTML = '<div class="placeholder">Loading…</div>';
    } else if (this.error) {
      this.list.innerHTML = `<div class="placeholder error">${esc(this.error)}</div>`;
    } else if (!this.commits.length) {
      this.list.innerHTML = '<div class="placeholder">No commits changed it</div>';
    } else {
      this.list.innerHTML = this.commits.map((c) => this.rowHtml(c)).join('')
        + (this.more ? `<div class="placeholder hist-more">Only the latest ${this.commits.length} commits are listed</div>` : '');
    }
    this.renderDetails();
  }

  private rowHtml(c: HistoryCommit): string {
    const t = this.ui.target!;
    const file = c.file;
    const sel = c.hash === this.selected ? ' selected' : '';
    // The files menu of the Log, for this file in this commit (History up to Here makes no sense here).
    const ctx = JSON.stringify({
      webviewSection: 'logFile', key: c.hash, paths: [file?.path ?? t.path], history: true,
      deleted: file?.kind === 'deleted', added: file?.kind === 'added', noParent: c.parents.length === 0,
      preventDefaultContextMenuItems: true,
    });
    const at = file && file.path !== t.path
      ? `<span class="hist-at" title="${attr(`The file was ${file.path} then`)}">${esc(file.path.slice(file.path.lastIndexOf('/') + 1))}</span>` : '';
    return `<div class="hist-row kind-${file?.kind ?? 'modified'}${sel}" data-hash="${attr(c.hash)}" role="option" aria-selected="${!!sel}" `
      + `data-vscode-context="${attr(ctx)}" title="${attr(`${c.hash.slice(0, 8)}  ${c.author}  ${dateTime(c.time)}\n${c.subject}`)}">`
      + `<span class="hist-subject">${esc(c.subject)}</span>${at}`
      + `<span class="hist-author">${esc(c.author)}</span><span class="hist-date">${dateTime(c.time)}</span></div>`;
  }

  private renderDetails(): void {
    const el = $('hsDetails');
    const c = this.current();
    if (!c) {
      el.innerHTML = '';
      return;
    }
    const d = this.details?.hash === c.hash ? this.details.details : undefined;
    const message = d?.message ?? c.subject;
    const nl = message.indexOf('\n');
    const subject = nl < 0 ? message : message.slice(0, nl);
    const body = nl < 0 ? '' : message.slice(nl + 1).trim();
    el.innerHTML = `<div class="ci-subject">${esc(subject)}</div>${body ? `<div class="ci-body">${esc(body)}</div>` : ''}`
      + `<div class="ci-meta"><span class="ci-hash">${esc(c.hash.slice(0, 8))}</span> ${esc(c.author)}${c.email ? ` &lt;${esc(c.email)}&gt;` : ''} on ${dateTime(c.time)}</div>`
      + (c.file?.kind === 'renamed' && c.file.origPath ? `<div class="ci-meta">Moved from ${esc(c.file.origPath)}</div>` : '');
  }

  // ---------------------------------------------------------------- selection and actions

  private select(hash: string): void {
    this.selected = hash;
    for (const el of this.list.querySelectorAll<HTMLElement>('.hist-row')) {
      const on = el.dataset.hash === hash;
      el.classList.toggle('selected', on);
      el.setAttribute('aria-selected', String(on));
    }
    this.list.querySelector('.hist-row.selected')?.scrollIntoView({ block: 'nearest' });
    this.renderDetails();
    const c = this.current();
    if (c?.file) this.diff.request(c.file.path);
    else this.diff.showEmpty('A merge commit: select one of its parents');
    post({ type: 'fileHistorySelect', hash });
  }

  private move(delta: number): void {
    const commits = this.commits ?? [];
    if (!commits.length) return;
    const i = commits.findIndex((c) => c.hash === this.selected);
    this.select(commits[Math.max(0, Math.min(commits.length - 1, (i < 0 ? 0 : i) + delta))].hash);
  }

  private act(action: HistoryAction): void {
    const c = this.current();
    const t = this.ui.target;
    if (c && t) post({ type: 'fileHistoryAction', action, hash: c.hash, path: c.file?.path ?? t.path });
  }

  private bind(): void {
    const list = this.list;
    list.addEventListener('mousedown', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('.hist-row');
      if (row && (e.button === 0 || e.button === 2)) this.select(row.dataset.hash!);
    });
    list.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).closest('.hist-row')) this.act('showDiff');
    });
    list.addEventListener('keydown', (e) => {
      const page = Math.max(1, Math.floor(list.clientHeight / 24) - 1);
      if (e.key === 'ArrowDown') this.move(1);
      else if (e.key === 'ArrowUp') this.move(-1);
      else if (e.key === 'PageDown') this.move(page);
      else if (e.key === 'PageUp') this.move(-page);
      else if (e.key === 'Home') this.move(-Infinity);
      else if (e.key === 'End') this.move(Infinity);
      else if (e.key === 'Enter' || (primaryMod(e) && e.code === 'KeyD')) {
        e.stopPropagation();
        this.act('showDiff');
      } else if (e.key === 'F4') {
        // Jump to Source: the file as it is now.
        if (this.ui.target) post({ type: 'open', path: this.ui.target.path });
      } else return;
      e.preventDefault();
    });
    // ⌘C copies the selected commit's hash, as in the Log.
    document.addEventListener('copy', (e) => {
      if (document.activeElement !== list || !this.selected) return;
      e.clipboardData?.setData('text/plain', this.selected);
      e.preventDefault();
    });
    $('hsLayout').addEventListener('keydown', (e) => {
      if (e.key !== 'F7') return;
      e.preventDefault();
      if (e.shiftKey) this.diff.prev();
      else this.diff.next();
    });

    $('hsRefresh').addEventListener('click', () => this.ui.target && this.open(this.ui.target, true));
    $('hsShowDiff').addEventListener('click', () => this.act('showDiff'));
    $('hsCompare').addEventListener('click', () => this.act('compareLocal'));
    $('hsOpen').addEventListener('click', () => this.act('openRevision'));
    $('hsGet').addEventListener('click', () => this.act('getRevision'));
    $('hsAffected').addEventListener('click', () => this.act('affected'));
    $('hsCopy').addEventListener('click', () => this.act('copy'));

    let start = 0;
    dragHandle($('hsSplit'), () => {
      start = this.ui.leftWidth;
    }, (dx) => {
      this.ui.leftWidth = Math.max(280, Math.min(window.innerWidth - 260, start + dx));
      this.applyLayout();
    }, this.persist);
  }

  private applyLayout(): void {
    $('hsLayout').style.setProperty('--left-width', `${this.ui.leftWidth}px`);
  }
}
