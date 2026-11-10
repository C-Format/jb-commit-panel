// Small helpers shared by the Local Changes panel and the Commit Changes dialog.
import type { FromWebview, IconRef } from '../src/shared/protocol';

export const vscodeApi = acquireVsCodeApi();
export const post = (m: FromWebview) => vscodeApi.postMessage(m);

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
export const attr = esc;

export function isDark(): boolean {
  const c = document.body.classList;
  return c.contains('vscode-dark') || (c.contains('vscode-high-contrast') && !c.contains('vscode-high-contrast-light'));
}

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** ⌘ on macOS, Ctrl elsewhere. */
export function primaryMod(e: KeyboardEvent | MouseEvent): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}

export const dateFmt = new Intl.DateTimeFormat(undefined, { day: '2-digit', month: '2-digit', year: 'numeric' });
export const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
/** "04.11.2026, 10:38" (in the user's locale) from seconds since the epoch, like the JetBrains Log. */
export const dateTime = (t: number) => `${dateFmt.format(t * 1000)}, ${timeFmt.format(t * 1000)}`;

export const icon = (name: string) => `<span class="codicon codicon-${name}"></span>`;

/** Toolbar button. */
export const tb = (id: string, codicon: string, title: string) =>
  `<button class="tb" id="${id}" title="${attr(title)}" aria-label="${attr(title)}">${icon(codicon)}</button>`;

export function iconHtml(ref: IconRef | undefined, fallback: string): string {
  if (!ref) return `<span class="icon codicon codicon-${fallback}"></span>`;
  if ('src' in ref) return `<img class="icon" src="${attr(ref.src)}" alt="">`;
  return `<span class="icon font-icon ${attr(ref.cls)}"></span>`;
}

/** Makes `el` a drag handle; `onMove` gets the pointer offset from where the drag started. */
export function dragHandle(el: HTMLElement, onStart: () => void, onMove: (dx: number, dy: number) => void, onEnd: () => void): void {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startY = e.clientY;
    onStart();
    const move = (ev: PointerEvent) => onMove(ev.clientX - startX, ev.clientY - startY);
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      onEnd();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
}
