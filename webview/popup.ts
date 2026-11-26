// Drop-down popups like JB's: the ⚙ of the diff, the Log's filters (Branch, User, Date, Paths) and its
// Graph Options. Items under a button, with group headers and separators, check marks, and on request a
// search field on top that filters them as you type (JB's speed search). ↑ ↓ Enter and Esc work, a click
// outside or leaving the window closes it; one popup at a time.
import { attr, esc, icon } from './dom';

export interface PopupItem {
  kind?: 'item' | 'header' | 'separator';
  label?: string;
  /** Dimmed text after the label. */
  hint?: string;
  /** Tooltip. */
  title?: string;
  /** A codicon before the label. */
  icon?: string;
  /** A column of check marks (choices and toggles): ✓ when true. */
  checked?: boolean;
  disabled?: boolean;
  /** What the search field matches (the label by default). */
  search?: string;
  run?: () => void;
}

export interface PopupOptions {
  /** id of the popup element. */
  id?: string;
  /** A search field on top: its placeholder. */
  search?: string;
  /** Shown when no item matches the search. */
  empty?: string;
}

let current: Popup | null = null;

/** Opens a popup under the button; clicking the button again closes it. */
export function togglePopup(anchor: HTMLElement, items: PopupItem[], options: PopupOptions = {}): Popup | null {
  if (current?.anchor === anchor) {
    current.close(true);
    return null;
  }
  current?.close(false);
  current = new Popup(anchor, items, options);
  return current;
}

/** The popup open now, if any. */
export const openPopup = (): Popup | null => current;

export class Popup {
  readonly el: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly input?: HTMLInputElement;
  /** Focused before the popup opened: it gets the focus back. */
  private readonly before: Element | null;
  /** Indices of the items that can be chosen, in the order shown. */
  private shown: number[] = [];
  private active = -1;
  private closed = false;

  constructor(readonly anchor: HTMLElement, private items: PopupItem[], private readonly o: PopupOptions) {
    this.before = document.activeElement;
    const el = document.createElement('div');
    el.className = 'menu popup';
    if (o.id) el.id = o.id;
    el.setAttribute('role', 'menu');
    el.tabIndex = -1;
    el.innerHTML = (o.search !== undefined
      ? `<div class="popup-search">${icon('search')}<input spellcheck="false" placeholder="${attr(o.search)}" aria-label="${attr(o.search || 'Search')}"></div>`
      : '') + '<div class="popup-list"></div>';
    document.body.appendChild(el);
    this.el = el;
    this.listEl = el.querySelector<HTMLElement>('.popup-list')!;
    this.input = el.querySelector('input') ?? undefined;
    anchor.setAttribute('aria-expanded', 'true');
    this.render();
    this.place(true);
    (this.input ?? el).focus();

    this.input?.addEventListener('input', () => {
      this.active = -1;
      this.render();
      this.place(false);
    });
    el.addEventListener('keydown', this.onKey);
    el.addEventListener('mousemove', (e) => {
      const i = this.rowAt(e.target);
      if (i >= 0 && i !== this.active) {
        this.active = i;
        this.markActive(false);
      }
    });
    // The focus stays in the search field (or the popup) while clicking the items.
    el.addEventListener('mousedown', (e) => {
      if (e.target !== this.input) e.preventDefault();
    });
    el.addEventListener('click', (e) => {
      const i = this.rowAt(e.target);
      if (i >= 0) this.choose(i);
    });
    document.addEventListener('mousedown', this.onOutside, true);
    window.addEventListener('blur', this.onLeave);
    window.addEventListener('resize', this.onResize);
  }

  /** Other items (e.g. the users once they came); the search text stays. */
  update(items: PopupItem[]): void {
    if (this.closed) return;
    this.items = items;
    this.render();
    this.place(true);
  }

  /** `refocus`: the focus goes back where it was (Esc, a choice), not where a click outside put it. */
  close(refocus = true): void {
    if (this.closed) return;
    this.closed = true;
    if (current === this) current = null;
    document.removeEventListener('mousedown', this.onOutside, true);
    window.removeEventListener('blur', this.onLeave);
    window.removeEventListener('resize', this.onResize);
    this.anchor.setAttribute('aria-expanded', 'false');
    const hadFocus = this.el.contains(document.activeElement);
    this.el.remove();
    if (refocus && hadFocus) {
      const back = this.before instanceof HTMLElement && this.before.isConnected && this.before !== document.body ? this.before : this.anchor;
      back.focus();
    }
  }

  private readonly onOutside = (e: MouseEvent): void => {
    const t = e.target as Node;
    if (!this.el.contains(t) && !this.anchor.contains(t)) this.close(false);
  };

  private readonly onLeave = (): void => this.close(false);

  /** The panel was resized: the popup stays under its button. */
  private readonly onResize = (): void => this.place(false);

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.isComposing) return;
    let handled = true;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') this.move(e.key === 'ArrowDown' ? 1 : -1);
    else if (e.key === 'Enter') {
      if (this.active >= 0) this.choose(this.active);
    } else if (e.key === 'Escape') this.close(true);
    else if (e.key === 'Tab') this.close(true);
    else handled = false;
    if (handled) {
      e.preventDefault();
      // Esc must not cancel the dialog under the popup, Enter not run its default button.
      e.stopPropagation();
    }
  };

  private move(delta: number): void {
    if (!this.shown.length) return;
    const at = this.shown.indexOf(this.active);
    const next = at < 0 ? (delta > 0 ? 0 : this.shown.length - 1) : (at + delta + this.shown.length) % this.shown.length;
    this.active = this.shown[next];
    this.markActive(true);
  }

  private choose(i: number): void {
    const item = this.items[i];
    if (!item || item.disabled || (item.kind ?? 'item') !== 'item') return;
    this.close(true);
    item.run?.();
  }

  private rowAt(target: EventTarget | null): number {
    const row = (target as HTMLElement | null)?.closest<HTMLElement>('.item[data-i]');
    return row && !row.classList.contains('disabled') ? Number(row.dataset.i) : -1;
  }

  private render(): void {
    const q = this.input?.value.trim().toLowerCase() ?? '';
    const matches = (it: PopupItem) => !q || (it.search ?? it.label ?? '').toLowerCase().includes(q);
    // A header or a separator stays only with a matching item after it.
    const visible: number[] = [];
    let header = -1;
    let separator = -1;
    this.items.forEach((it, i) => {
      const kind = it.kind ?? 'item';
      if (kind === 'header') {
        header = i;
        return;
      }
      if (kind === 'separator') {
        separator = i;
        header = -1;
        return;
      }
      if (!matches(it)) return;
      if (separator >= 0 && visible.length) visible.push(separator);
      separator = -1;
      if (header >= 0) visible.push(header);
      header = -1;
      visible.push(i);
    });
    const checks = this.items.some((it) => it.checked !== undefined);
    this.listEl.innerHTML = visible.map((i) => {
      const it = this.items[i];
      if (it.kind === 'separator') return '<div class="popup-sep" role="separator"></div>';
      if (it.kind === 'header') return `<div class="popup-header">${esc(it.label ?? '')}</div>`;
      const check = checks ? `<span class="popup-check">${it.checked ? icon('check') : ''}</span>` : '';
      const ic = it.icon ? `<span class="popup-icon">${icon(it.icon)}</span>` : '';
      const hint = it.hint ? `<span class="popup-hint">${esc(it.hint)}</span>` : '';
      const role = it.checked === undefined ? 'menuitem' : 'menuitemcheckbox';
      const checked = it.checked === undefined ? '' : ` aria-checked="${it.checked}"`;
      const title = it.title ? ` title="${attr(it.title)}"` : '';
      return `<div class="item${it.disabled ? ' disabled' : ''}" data-i="${i}" role="${role}"${checked}${title}>`
        + `${check}${ic}<span class="popup-label">${esc(it.label ?? '')}</span>${hint}</div>`;
    }).join('') || `<div class="popup-empty">${esc(this.o.empty ?? 'Nothing found')}</div>`;
    this.shown = visible.filter((i) => (this.items[i].kind ?? 'item') === 'item' && !this.items[i].disabled);
    if (!this.shown.includes(this.active)) {
      // Searching: the first match; otherwise the item checked now, else the first one.
      this.active = (q ? undefined : this.shown.find((i) => this.items[i].checked)) ?? this.shown[0] ?? -1;
    }
    this.markActive(true);
  }

  private markActive(scroll: boolean): void {
    for (const row of this.listEl.querySelectorAll<HTMLElement>('.item[data-i]')) {
      const on = Number(row.dataset.i) === this.active;
      row.classList.toggle('active', on);
      if (on && scroll) row.scrollIntoView({ block: 'nearest' });
    }
  }

  /** Under the button (above it when there is more room there), inside the window. */
  private place(resize: boolean): void {
    const el = this.el;
    const r = this.anchor.getBoundingClientRect();
    if (resize) el.style.width = '';
    el.style.maxHeight = '';
    el.style.left = '0px';
    el.style.top = '0px';
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    if (resize) el.style.width = `${width}px`;
    const below = window.innerHeight - r.bottom - 6;
    const above = r.top - 6;
    if (height <= below || below >= above) {
      el.style.top = `${r.bottom + 2}px`;
      el.style.maxHeight = `${Math.max(60, below)}px`;
    } else {
      el.style.maxHeight = `${Math.max(60, above)}px`;
      el.style.top = `${Math.max(4, r.top - 2 - Math.min(height, above))}px`;
    }
    el.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - 4 - width))}px`;
  }
}
