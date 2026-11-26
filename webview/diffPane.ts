// Diff preview used by the panel and the commit dialog: toolbar (↑ ↓ ✎ ← N/M files → ...), the
// "hash path / Current version" header and the viewer itself.
import type { Extension } from '@codemirror/state';
import type { DiffMessage, DiffMode, DiffSettings, FileEntry, SyntaxPalette } from '../src/shared/protocol';
import { DiffViewer, type InclusionHost, policyOf } from './diff';
import { attr, esc, icon, isDark, post } from './dom';
import { buildHighlight } from './highlight';
import { languageFor } from './languages';
import { type PopupItem, togglePopup } from './popup';

export interface DiffPrefs {
  mode: DiffMode;
  collapse: boolean;
  /** The ⚙ settings of this place's diff. */
  settings?: DiffSettings;
}

export interface DiffHost {
  /** Owned by the host; the pane changes it and then calls persist(). */
  readonly prefs: DiffPrefs;
  persist(): void;
  /** False while the pane is hidden: nothing is requested then. */
  enabled(): boolean;
  /** All files in tree order, for "N/M files" and the ← → buttons. */
  files(): FileEntry[];
  /** ← →: select this file in the tree (which then asks the pane to show it). */
  gotoFile(file: FileEntry): void;
  /** Asks for a diff another way than `requestDiff` of the working tree (e.g. a file of a stash). */
  fetch?(path: string, requestId: number): void;
  /** Checkboxes at the changes of a file that can be committed in part (the commit dialog). */
  inclusion?(path: string): InclusionHost | undefined;
  /** Keys the editable diff leaves to the host (⌘⏎ commits in the commit dialog instead of inserting a line). */
  passKey?(e: KeyboardEvent): boolean;
}

/** Edits of the working-tree side go to the extension after this pause in typing. */
const EDIT_DELAY = 300;
const lf = (s: string) => s.replace(/\r\n/g, '\n');

const btn = (act: string, codicon: string, title: string) =>
  `<button class="tb" data-act="${act}" title="${attr(title)}" aria-label="${attr(title)}">${icon(codicon)}</button>`;

export class DiffPane {
  private readonly viewer: DiffViewer;
  private readonly headerEl: HTMLElement;
  /** Why the changes have no checkboxes (whitespace ignored in the commit dialog). */
  private readonly noteEl: HTMLElement;
  private readonly emptyEl: HTMLElement;
  /** The sides shown, to tell "No differences" from "Only whitespace differences" (whitespace ignored). */
  private texts = { ignoring: false, original: '', modified: '' };
  private readonly countEl: HTMLElement;
  private readonly filePosEl: HTMLElement;
  /** What is currently requested/shown. */
  private current: { path: string; requestId: number; renderKey?: string; msg?: DiffMessage } | null = null;
  private seq = 0;
  private timer?: number;
  private palette: SyntaxPalette = {};
  /** An edit of the working-tree side waiting to be sent, and the last few texts sent. */
  private edit?: { path: string; content: string; timer: number };
  private sent: string[] = [];
  private dark = isDark();
  private highlight: Extension = buildHighlight({}, this.dark);

  constructor(readonly el: HTMLElement, private readonly host: DiffHost) {
    el.classList.add('diff-pane');
    el.innerHTML = `
<div class="diff-toolbar">
  ${btn('prev', 'arrow-up', 'Previous Difference (⇧F7)')}
  ${btn('next', 'arrow-down', 'Next Difference (F7)')}
  ${btn('edit', 'edit', 'Jump to Source (F4)')}
  <div class="hsep"></div>
  ${btn('prevFile', 'arrow-left', 'Previous File')}
  <span class="file-pos"></span>
  ${btn('nextFile', 'arrow-right', 'Next File')}
  <div class="hsep"></div>
  ${btn('collapse', 'fold', 'Collapse Unchanged Fragments')}
  <span class="spacer"></span>
  <span class="diff-count"></span>
  <span class="seg">
    ${btn('split', 'split-horizontal', 'Side-by-side viewer')}
    ${btn('unified', 'screen-normal', 'Unified viewer')}
  </span>
  ${btn('settings', 'settings-gear', 'Settings')}
</div>
<div class="diff-header"></div>
<div class="diff-note" hidden></div>
<div class="diff-body"><div class="diff-host"></div><div class="diff-empty"></div></div>`;
    const q = (sel: string) => el.querySelector<HTMLElement>(sel)!;
    this.headerEl = q('.diff-header');
    this.noteEl = q('.diff-note');
    this.emptyEl = q('.diff-empty');
    this.countEl = q('.diff-count');
    this.filePosEl = q('.file-pos');
    this.viewer = new DiffViewer(q('.diff-host'));

    q('.diff-toolbar').addEventListener('click', (e) => {
      const button = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
      const act = button?.getAttribute('data-act');
      switch (act) {
        case 'settings': return this.openSettings(button!);
        case 'prev': return this.viewer.prev();
        case 'next': return this.viewer.next();
        case 'edit': return this.openSource();
        case 'prevFile': return this.gotoFile(-1);
        case 'nextFile': return this.gotoFile(1);
        case 'collapse':
          this.host.prefs.collapse = !this.host.prefs.collapse;
          return this.prefsChanged();
        case 'split':
        case 'unified':
          if (this.host.prefs.mode === act) return;
          this.host.prefs.mode = act;
          return this.prefsChanged();
      }
    });

    // Light/dark theme switches change the body class; other classes (e.g. "busy") don't matter here.
    new MutationObserver(() => {
      if (isDark() === this.dark) return;
      this.dark = isDark();
      this.highlight = buildHighlight(this.palette, this.dark);
      this.rerender();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

    this.syncButtons();
  }

  /** Path of the file shown (or being loaded). */
  get path(): string | undefined {
    return this.current?.path;
  }

  /** Asks the extension for the diff of a file; repeated calls for the same file refresh it. */
  request(path: string): void {
    if (!this.host.enabled()) return;
    if (this.current?.path !== path) {
      this.flushEdit();
      this.current = { path, requestId: 0 };
    }
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      const requestId = ++this.seq;
      if (this.current?.path === path) this.current.requestId = requestId;
      if (this.host.fetch) this.host.fetch(path, requestId);
      else post({ type: 'requestDiff', requestId, path });
    }, 30);
  }

  onDiff(m: DiffMessage): void {
    const cur = this.current;
    if (!cur || m.path !== cur.path || m.requestId < cur.requestId) return;
    if (this.keepsEdits(m)) {
      cur.msg = m;
      cur.renderKey = this.renderKey(m);
      return;
    }
    const renderKey = this.renderKey(m);
    const samePath = cur.msg?.path === m.path;
    cur.msg = m;
    if (cur.renderKey === renderKey) return;
    cur.renderKey = renderKey;
    this.render(m, samePath);
  }

  showEmpty(text: string): void {
    clearTimeout(this.timer);
    this.flushEdit();
    this.viewer.destroy();
    this.current = null;
    this.emptyEl.textContent = text;
    this.emptyEl.hidden = false;
    this.headerEl.innerHTML = '';
    this.noteEl.hidden = true;
    this.countEl.textContent = '';
    this.updateFilePos();
  }

  setPalette(palette: SyntaxPalette): void {
    this.palette = palette;
    this.highlight = buildHighlight(palette, this.dark);
    this.rerender();
  }

  next(): void {
    this.viewer.next();
  }

  prev(): void {
    this.viewer.prev();
  }

  openSource(): void {
    if (this.current) post({ type: 'open', path: this.current.path });
  }

  /** The checkboxes at the changes as the host has them now (it checked or unchecked the whole file). */
  syncInclusion(): void {
    this.viewer.syncInclusion();
  }

  /** Asks for the shown file again and draws what comes back even if it looks the same. */
  reload(): void {
    const cur = this.current;
    if (!cur) return;
    cur.msg = undefined;
    cur.renderKey = undefined;
    this.request(cur.path);
  }

  updateFilePos(): void {
    const all = this.host.files();
    const i = this.current ? all.findIndex((f) => f.path === this.current!.path) : -1;
    this.filePosEl.textContent = i >= 0 ? `${i + 1}/${all.length} files` : all.length ? `${all.length} files` : '';
  }

  /** Redraws the shown diff (after a mode, collapse or color change), keeping the scroll position. */
  rerender(): void {
    const m = this.current?.msg;
    if (!m || !this.current) return;
    this.current.renderKey = this.renderKey(m);
    // Edits the extension hasn't sent back yet stay in the redrawn editor.
    const edited = m.editable ? this.viewer.editedText() : undefined;
    this.render(edited === undefined ? m : { ...m, modified: edited }, true);
  }

  // ---------------------------------------------------------------- internals

  /**
   * A diff of the file being edited that the editor already has, or that its own newer edits (sent or
   * waiting) will replace: redrawing would only move the cursor and drop keystrokes.
   */
  private keepsEdits(m: DiffMessage): boolean {
    const prev = this.current?.msg;
    const text = this.viewer.editedText();
    if (!m.editable || !prev?.editable || prev.path !== m.path || text === undefined) return false;
    if (lf(prev.original) !== lf(m.original)) return false;
    const incoming = lf(m.modified);
    return incoming === text || this.edit?.path === m.path || this.sent.includes(incoming);
  }

  private onEdit(path: string, change: { content?: string; count: number }): void {
    if (change.content !== undefined) this.texts.modified = change.content;
    this.setCount(change.count);
    if (change.content === undefined) return;
    if (this.edit && this.edit.path !== path) this.flushEdit();
    if (this.edit) clearTimeout(this.edit.timer);
    this.edit = { path, content: change.content, timer: window.setTimeout(() => this.flushEdit(), EDIT_DELAY) };
  }

  /** Sends the waiting edit now (another file is about to be shown, the pause is over, or a commit starts). */
  flushEdit(): void {
    const e = this.edit;
    if (!e) return;
    clearTimeout(e.timer);
    this.edit = undefined;
    this.sent = [...this.sent.slice(-4), e.content];
    post({ type: 'editWorkingFile', path: e.path, content: e.content });
  }

  private setCount(count: number): void {
    const t = this.texts;
    this.countEl.textContent = count > 0 ? `${count} difference${count === 1 ? '' : 's'}`
      : t.ignoring && lf(t.original) !== lf(t.modified) ? 'Only whitespace differences' : 'No differences';
  }

  private renderKey(m: DiffMessage): string {
    const p = this.host.prefs;
    return `${m.version}|${p.mode}|${p.collapse}|${JSON.stringify(p.settings ?? {})}`;
  }

  /** ⚙: what differences count and how they are marked, whitespace, line numbers, soft wraps (JB style). */
  private openSettings(anchor: HTMLElement): void {
    const s = this.host.prefs.settings ?? {};
    const p = policyOf(s);
    const set = (change: DiffSettings) => {
      this.host.prefs.settings = { ...s, ...change };
      this.prefsChanged();
    };
    const choice = (label: string, on: boolean, change: DiffSettings, title: string): PopupItem =>
      ({ label, checked: on, title, run: () => set(change) });
    togglePopup(anchor, [
      { kind: 'header', label: 'Ignore' },
      choice('Do Not Ignore', p.ignore === 'none', { ignore: 'none' }, 'Every difference counts'),
      choice('Trim Whitespaces', p.ignore === 'trim', { ignore: 'trim' }, 'Whitespace at the start and the end of lines doesn’t count'),
      choice('Ignore Whitespaces', p.ignore === 'whitespace', { ignore: 'whitespace' }, 'Whitespace doesn’t count anywhere in a line'),
      choice('Ignore Whitespaces and Empty Lines', p.ignore === 'emptyLines', { ignore: 'emptyLines' },
        'Whitespace, blank lines added or removed and lines broken differently don’t count'),
      { kind: 'header', label: 'Highlighting' },
      choice('Highlight Words', p.highlight === 'words', { highlight: 'words' }, 'The changed words of changed lines are marked'),
      choice('Highlight Lines', p.highlight === 'lines', { highlight: 'lines' }, 'Changed lines are marked as a whole'),
      { kind: 'separator' },
      { label: 'Show Whitespaces', checked: !!s.whitespace, run: () => set({ whitespace: !s.whitespace }) },
      { label: 'Show Line Numbers', checked: s.lineNumbers !== false, run: () => set({ lineNumbers: s.lineNumbers === false }) },
      { label: 'Use Soft Wraps', checked: !!s.wrap, run: () => set({ wrap: !s.wrap }) },
    ], { id: 'diffSettings' });
  }

  private prefsChanged(): void {
    this.host.persist();
    this.syncButtons();
    this.rerender();
  }

  /** Updates the toggle buttons after the host changed `prefs`. */
  syncButtons(): void {
    const { mode, collapse } = this.host.prefs;
    const b = (act: string) => this.el.querySelector(`[data-act="${act}"]`)!;
    b('collapse').classList.toggle('on', collapse);
    b('split').classList.toggle('on', mode === 'split');
    b('unified').classList.toggle('on', mode === 'unified');
    b('settings').setAttribute('aria-haspopup', 'menu');
  }

  private gotoFile(delta: number): void {
    const all = this.host.files();
    if (!all.length) return;
    const i = this.current ? all.findIndex((f) => f.path === this.current!.path) : -1;
    this.host.gotoFile(all[(i + delta + all.length) % all.length]);
  }

  private render(m: DiffMessage, keepScroll: boolean): void {
    const mode = this.host.prefs.mode;
    this.headerEl.className = `diff-header ${mode}`;
    this.headerEl.innerHTML = mode === 'split'
      ? `<div class="side">${esc(m.origLabel)}</div><div class="side">${esc(m.modLabel)}</div>`
      : `<div class="line">${esc(m.origLabel)}</div><div class="line">${esc(m.modLabel)}</div>`;
    this.updateFilePos();

    if (m.status !== 'text') {
      this.viewer.destroy();
      this.countEl.textContent = '';
      this.noteEl.hidden = true;
      this.emptyEl.hidden = false;
      this.emptyEl.textContent =
        m.status === 'binary' ? 'Binary files differ'
          : m.status === 'tooLarge' ? 'File is too large to show the difference'
            : m.message ?? 'Cannot show the difference';
      return;
    }
    this.emptyEl.hidden = true;
    const path = m.path;
    const settings = this.host.prefs.settings;
    const ignoring = policyOf(settings).ignore !== 'none';
    const inclusion = m.editable && m.partial ? this.host.inclusion?.(path) : undefined;
    // The checkboxes belong to the blocks of the full diff: ignoring whitespace makes other blocks.
    this.noteEl.hidden = !(inclusion && ignoring);
    this.noteEl.textContent = 'Whitespaces are ignored, so the changes have no checkboxes (⚙ → Do Not Ignore)';
    this.texts = { ignoring, original: m.original, modified: m.modified };
    const count = this.viewer.render({
      original: m.original,
      modified: m.modified,
      mode,
      collapse: this.host.prefs.collapse,
      settings,
      language: languageFor(m.path),
      highlight: this.highlight,
      dark: this.dark,
      scrollTop: keepScroll ? this.viewer.scrollTop : 0,
      editable: m.editable ? { onChange: (change) => this.onEdit(path, change), passKey: this.host.passKey } : undefined,
      inclusion: ignoring ? undefined : inclusion,
    });
    this.setCount(count);
  }
}
