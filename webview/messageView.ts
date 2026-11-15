// Edit Commit Message dialog (a modal window above VS Code), like the JetBrains one: the commit's
// message in a text area, Cancel and OK.
import type { ToWebview } from '../src/shared/protocol';
import { $, post, primaryMod } from './dom';
import { MessageHints } from './messageHints';

export function startMessageDialog(): void {
  document.getElementById('app')!.innerHTML = `
<div class="msgdlg">
  <div class="msg-hint" id="mHint"></div>
  <textarea id="mText" class="message" spellcheck="true" aria-label="Commit Message"></textarea>
  <div class="push-foot">
    <span class="commit-status error" id="mStatus"></span>
    <span class="spacer"></span>
    <button class="btn secondary" id="mCancel" title="Cancel (Esc)">Cancel</button>
    <button class="btn primary" id="mOk" title="OK (⌘⏎)">OK</button>
  </div>
</div>`;

  const text = $<HTMLTextAreaElement>('mText');
  new MessageHints(text);

  function ok(): void {
    if (!text.value.trim()) {
      $('mStatus').textContent = 'Specify commit message';
      text.focus();
      return;
    }
    post({ type: 'messageOk', message: text.value });
  }

  $('mOk').addEventListener('click', ok);
  $('mCancel').addEventListener('click', () => post({ type: 'cancel' }));
  text.addEventListener('input', () => {
    $('mStatus').textContent = '';
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      post({ type: 'cancel' });
    } else if (primaryMod(e) && e.key === 'Enter') {
      e.preventDefault();
      ok();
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
    const m = e.data;
    if (m.type !== 'messageInit') return;
    $('mHint').textContent = m.hint;
    text.value = m.message;
    $('mStatus').textContent = '';
    text.focus();
    text.setSelectionRange(text.value.length, text.value.length);
  });

  post({ type: 'ready' });
}
