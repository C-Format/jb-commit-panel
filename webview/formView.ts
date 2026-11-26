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
  const selectOf = (id: string) => document.querySelector<HTMLSelectElement>(`#fFields select[data-id="${id}"]`);
  const checkOf = (id: string) => document.querySelector<HTMLElement>(`#fFields .form-check[data-id="${id}"]`);
  const radiosOf = (id: string) => [...document.querySelectorAll<HTMLElement>(`#fFields .form-radio[data-id="${id}"]`)];
  const status = (text: string) => {
    $('fStatus').textContent = text;
    $('fStatus').title = text;
  };

  function fieldHtml(f: FormField): string {
    switch (f.kind) {
      case 'text':
        return `<label class="form-label" for="f-${attr(f.id)}">${esc(f.label)}</label>`
          + `<input class="form-input" id="f-${attr(f.id)}" data-id="${attr(f.id)}" type="text" spellcheck="false" autocomplete="off"`
          + ` value="${attr(f.value ?? '')}" placeholder="${attr(f.placeholder ?? '')}">`;
      case 'date':
        return `<label class="form-label" for="f-${attr(f.id)}">${esc(f.label)}</label>`
          + `<input class="form-input form-date" id="f-${attr(f.id)}" data-id="${attr(f.id)}" type="date" value="${attr(f.value ?? '')}">`;
      case 'select':
        return `<label class="form-label" for="f-${attr(f.id)}">${esc(f.label)}</label>`
          + `<select class="form-input" id="f-${attr(f.id)}" data-id="${attr(f.id)}">`
          + f.options.map((o) => `<option value="${attr(o.value)}"${o.value === f.value ? ' selected' : ''}>${esc(o.label)}</option>`).join('')
          + '</select>';
      case 'choice':
        return (f.label ? `<div class="form-group">${esc(f.label)}</div>` : '')
          + f.options.map((o) => `<span class="opt form-radio" data-id="${attr(f.id)}" data-value="${attr(o.value)}" tabindex="0" role="radio"`
            + ` aria-checked="${o.value === f.value}"><span class="radio ${o.value === f.value ? 'on' : 'off'}"></span>${esc(o.label)}</span>`).join('');
      default:
        return `<span class="opt form-check" data-id="${attr(f.id)}" tabindex="0" role="checkbox" aria-checked="${!!f.checked}"`
          + `${f.title ? ` title="${attr(f.title)}"` : ''}><span class="check ${f.checked ? 'on' : 'off'}"></span>${esc(f.label)}</span>`;
    }
  }

  function render(m: Extract<ToWebview, { type: 'formInit' }>): void {
    fields = m.fields;
    $('fHint').textContent = m.hint ?? '';
    $('fHint').hidden = !m.hint;
    $('fFields').innerHTML = fields.map(fieldHtml).join('');
    $('fOk').textContent = m.ok;
    status(m.error ?? '');
    for (const el of document.querySelectorAll<HTMLElement>('#fFields .opt')) {
      el.addEventListener('click', () => toggle(el));
    }
    for (const el of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('#fFields input, #fFields select')) {
      el.addEventListener(el instanceof HTMLSelectElement ? 'change' : 'input', () => {
        status('');
        sync();
      });
    }
    sync();
    const first = document.querySelector<HTMLElement>('#fFields input, #fFields select, #fFields .form-radio[aria-checked="true"], #fFields .opt');
    first?.focus();
    if (first instanceof HTMLInputElement && first.type === 'text') first.select();
  }

  /** A click or Space: a checkbox flips, a radio button is chosen. */
  function toggle(el: HTMLElement): void {
    if (el.classList.contains('disabled')) return;
    if (el.classList.contains('form-radio')) {
      for (const r of radiosOf(el.dataset.id!)) setOn(r, r === el);
    } else {
      setOn(el, el.getAttribute('aria-checked') !== 'true');
    }
    sync();
  }

  function setOn(el: HTMLElement, on: boolean): void {
    el.setAttribute('aria-checked', String(on));
    const mark = el.querySelector('.check, .radio')!;
    mark.className = `${mark.classList.contains('radio') ? 'radio' : 'check'} ${on ? 'on' : 'off'}`;
  }

  /**
   * Checkboxes that don't apply now are off: while a text field has text (Unstash: a new branch pops and
   * reinstates by itself), or while an option they don't go with is checked (Pull: --rebase and --no-ff).
   */
  function sync(): void {
    const off = new Set<string>();
    for (const f of fields) {
      if (f.kind === 'text' && f.disables?.length && textOf(f.id)?.value.trim()) f.disables.forEach((id) => off.add(id));
      if (f.kind === 'check' && f.conflicts?.length && checkOf(f.id)?.getAttribute('aria-checked') === 'true') {
        f.conflicts.forEach((id) => off.add(id));
      }
    }
    for (const f of fields) {
      if (f.kind !== 'check') continue;
      const el = checkOf(f.id);
      if (!el) continue;
      el.classList.toggle('disabled', off.has(f.id));
      if (off.has(f.id) && f.conflicts?.length && el.getAttribute('aria-checked') === 'true') setOn(el, false);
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
      } else if (f.kind === 'date') {
        values[f.id] = textOf(f.id)?.value ?? '';
      } else if (f.kind === 'select') {
        values[f.id] = selectOf(f.id)?.value ?? '';
      } else if (f.kind === 'choice') {
        values[f.id] = radiosOf(f.id).find((r) => r.getAttribute('aria-checked') === 'true')?.dataset.value ?? f.value;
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
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && target.classList.contains('form-radio')) {
      // Radio buttons: the arrows choose the next one, as in a JetBrains dialog.
      e.preventDefault();
      const group = radiosOf(target.dataset.id!);
      const next = group[(group.indexOf(target) + (e.key === 'ArrowDown' ? 1 : group.length - 1)) % group.length];
      toggle(next);
      next.focus();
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
