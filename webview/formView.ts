// A small form dialog (a modal window above VS Code), like JetBrains' Stash, Unstash Changes and Edit Remote
// dialogs: a hint, lines of text and checkboxes, Cancel and OK. The extension does the rest with the values.
import type { FormField, FormValues, ToWebview } from '../src/shared/protocol';
import { $, attr, esc, post, primaryMod } from './dom';

export function startFormDialog(): void {
  document.getElementById('app')!.innerHTML = `
<div class="formdlg">
  <div class="msg-hint" id="fHint"></div>
  <div class="form-fields" id="fFields"></div>
  <span class="spacer"></span>
  <div class="push-foot">
    <span class="commit-status error" id="fStatus"></span>
    <span class="spacer"></span>
    <button class="btn secondary" id="fCancel" title="Cancel (Esc)">Cancel</button>
    <button class="btn primary" id="fOk"></button>
  </div>
</div>`;

  let fields: FormField[] = [];
  const textOf = (id: string) => document.querySelector<HTMLInputElement>(`#fFields input[data-id="${id}"]`);
  const checkOf = (id: string) => document.querySelector<HTMLElement>(`#fFields .opt[data-id="${id}"]`);
  const status = (text: string) => {
    $('fStatus').textContent = text;
    $('fStatus').title = text;
  };

  function render(m: Extract<ToWebview, { type: 'formInit' }>): void {
    fields = m.fields;
    $('fHint').textContent = m.hint ?? '';
    $('fHint').hidden = !m.hint;
    $('fFields').innerHTML = fields.map((f) => (f.kind === 'text'
      ? `<label class="form-label" for="f-${attr(f.id)}">${esc(f.label)}</label>`
        + `<input class="form-input" id="f-${attr(f.id)}" data-id="${attr(f.id)}" type="text" spellcheck="false" autocomplete="off"`
        + ` value="${attr(f.value ?? '')}" placeholder="${attr(f.placeholder ?? '')}">`
      : `<span class="opt form-check${f.checked ? ' on' : ''}" data-id="${attr(f.id)}" tabindex="0" role="checkbox" aria-checked="${!!f.checked}"`
        + `${f.title ? ` title="${attr(f.title)}"` : ''}><span class="check ${f.checked ? 'on' : 'off'}"></span>${esc(f.label)}</span>`)).join('');
    $('fOk').textContent = m.ok;
    status(m.error ?? '');
    for (const el of document.querySelectorAll<HTMLElement>('#fFields .opt')) {
      el.addEventListener('click', () => toggle(el));
    }
    for (const el of document.querySelectorAll<HTMLInputElement>('#fFields input')) {
      el.addEventListener('input', () => {
        status('');
        sync();
      });
    }
    sync();
    const first = document.querySelector<HTMLElement>('#fFields input, #fFields .opt');
    first?.focus();
    if (first instanceof HTMLInputElement) first.select();
  }

  function toggle(el: HTMLElement): void {
    if (el.classList.contains('disabled')) return;
    const on = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(on));
    el.querySelector('.check')!.className = `check ${on ? 'on' : 'off'}`;
  }

  /** Checkboxes that don't apply while a text field has text (Unstash: a new branch pops and reinstates by itself). */
  function sync(): void {
    for (const f of fields) {
      if (f.kind !== 'text' || !f.disables?.length) continue;
      const off = !!textOf(f.id)?.value.trim();
      for (const id of f.disables) checkOf(id)?.classList.toggle('disabled', off);
    }
  }

  function ok(): void {
    const values: FormValues = {};
    for (const f of fields) {
      if (f.kind === 'text') {
        const input = textOf(f.id)!;
        values[f.id] = input.value.trim();
        if (f.required && !values[f.id]) {
          status(f.required);
          input.focus();
          return;
        }
      } else {
        const el = checkOf(f.id)!;
        values[f.id] = !el.classList.contains('disabled') && el.getAttribute('aria-checked') === 'true';
      }
    }
    post({ type: 'formOk', values });
  }

  $('fOk').addEventListener('click', ok);
  $('fCancel').addEventListener('click', () => post({ type: 'cancel' }));
  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const target = e.target as HTMLElement;
    if (e.key === 'Escape') {
      e.preventDefault();
      post({ type: 'cancel' });
    } else if (e.key === 'Enter' && (primaryMod(e) || !(target instanceof HTMLButtonElement))) {
      // As in a JetBrains dialog: Enter is OK wherever the focus is, but on a button, which presses that one.
      e.preventDefault();
      ok();
    } else if (e.key === ' ' && target.classList.contains('opt')) {
      e.preventDefault();
      toggle(target);
    }
  });

  const openedAt = Date.now();
  let sizeTimer: number | undefined;
  window.addEventListener('resize', () => {
    if (Date.now() - openedAt < 1500) return;
    clearTimeout(sizeTimer);
    sizeTimer = window.setTimeout(() => {
      const nearlyScreen = innerWidth >= screen.availWidth - 80 && innerHeight >= screen.availHeight - 160;
      if (!nearlyScreen) post({ type: 'dialogSize', width: innerWidth, height: innerHeight });
    }, 500);
  });

  window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
    if (e.data.type === 'formInit') render(e.data);
  });

  post({ type: 'ready' });
}
