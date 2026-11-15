// Interactive Rebase dialog (a modal window above VS Code), like the JetBrains one: the commits from
// the selected one up to HEAD, newest first like the Log; what to do with each (pick, edit, reword, squash,
// fixup, drop) and their order; below, the message of a reworded or squashed commit; Start Rebasing.
// Squash and fixup go into the nearest older commit that is kept (the row below). Edit stops the rebase
// after its commit, to change it.
import { squashMessage } from '../src/shared/messages';
import type { RebaseAction, RebaseCommit, RebaseStep, ToWebview } from '../src/shared/protocol';
import { $, attr, dateTime, esc, icon, post, primaryMod, tb } from './dom';
import { MessageHints } from './messageHints';

interface Item {
  commit: RebaseCommit;
  action: RebaseAction;
  /** Reword: the new message. */
  message?: string;
  /** On a commit others are squashed into: the edited message, for this set of squashed commits. */
  squash?: { key: string; text: string };
}

const ACTIONS: Array<{ action: RebaseAction; icon: string; label: string; key: string; title?: string }> = [
  { action: 'pick', icon: 'check', label: 'Pick', key: 'P' },
  { action: 'edit', icon: 'debug-pause', label: 'Edit', key: 'E', title: 'Stop to Edit (E): the rebase stops after this commit to change it' },
  { action: 'reword', icon: 'edit', label: 'Reword', key: 'R' },
  { action: 'squash', icon: 'combine', label: 'Squash', key: 'S' },
  { action: 'fixup', icon: 'merge-into', label: 'Fixup', key: 'F' },
  { action: 'drop', icon: 'trash', label: 'Drop', key: 'D' },
];

export function startRebaseDialog(): void {
  /** Newest first. */
  let items: Item[] = [];
  let initial: RebaseCommit[] = [];
  let selection = new Set<string>();
  let lead: string | undefined;
  let anchor: string | undefined;
  /** What the message box edits now. */
  let editing: { item: Item; kind: 'reword' | 'squash'; key: string } | null = null;

  document.getElementById('app')!.innerHTML = `
<div class="rb" id="rb">
  <div class="rb-toolbar">
    ${ACTIONS.map((a) => `<button class="tb tbtext" data-action="${a.action}" title="${attr(a.title ?? `${a.label} (${a.key})`)}">${icon(a.icon)}<span>${a.label}</span></button>`).join('')}
    <div class="hsep"></div>
    ${tb('rbUp', 'arrow-up', 'Move Up (⌥↑)')}
    ${tb('rbDown', 'arrow-down', 'Move Down (⌥↓)')}
    <div class="hsep"></div>
    ${tb('rbReset', 'discard', 'Reset: pick everything in the original order')}
  </div>
  <div class="rb-list" id="rbList" tabindex="0" role="listbox" aria-multiselectable="true" aria-label="Commits" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
  <div class="titled"><span id="rbMsgTitle">Commit Message</span><span class="rule"></span></div>
  <textarea id="rbMsg" class="message rb-msg" spellcheck="true" readonly aria-label="Commit Message"></textarea>
  <div class="push-foot">
    <span class="commit-status" id="rbStatus"></span>
    <span class="spacer"></span>
    <button class="btn secondary" id="rbCancel" title="Cancel (Esc)">Cancel</button>
    <button class="btn primary" id="rbStart" title="Start Rebasing (⌘⏎)">Start Rebasing</button>
  </div>
</div>`;

  const listEl = $('rbList');
  const msgEl = $<HTMLTextAreaElement>('rbMsg');
  new MessageHints(msgEl);

  // ---------------------------------------------------------------- model

  /** Squash / fixup rows → the commit they go into (null: none); kept commits → their squash / fixup rows. */
  function groups(): { targetOf: Map<Item, Item | null>; members: Map<Item, Item[]> } {
    const targetOf = new Map<Item, Item | null>();
    const members = new Map<Item, Item[]>();
    let target: Item | null = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.action === 'squash' || it.action === 'fixup') {
        targetOf.set(it, target);
        if (target) members.get(target)!.push(it);
      } else if (it.action !== 'drop') {
        target = it;
        members.set(it, []);
      }
    }
    return { targetOf, members };
  }

  const squashKey = (group: Item[]) => group.filter((m) => m.action === 'squash').map((m) => m.commit.hash).join(' ');

  /** The message a kept commit ends up with, and whether it differs from its own. */
  function result(target: Item, group: Item[]): { message: string; changed: boolean } {
    const own = target.action === 'reword' ? target.message ?? target.commit.message : target.commit.message;
    const squashed = group.filter((m) => m.action === 'squash');
    if (squashed.length) {
      const key = squashKey(group);
      const text = target.squash?.key === key ? target.squash.text : squashMessage([own, ...squashed.map((m) => m.commit.message)]);
      return { message: text, changed: true };
    }
    return { message: own, changed: own !== target.commit.message };
  }

  /** The todo, oldest first, or why it can't start. */
  function steps(): RebaseStep[] | string {
    const { targetOf, members } = groups();
    const out: RebaseStep[] = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      const step: RebaseStep = { hash: it.commit.hash, action: it.action };
      if ((it.action === 'squash' || it.action === 'fixup') && !targetOf.get(it)) {
        return `"${it.commit.subject}" has no kept commit below it to ${it.action} into`;
      }
      if (it.action === 'pick' || it.action === 'reword' || it.action === 'edit') {
        const r = result(it, members.get(it) ?? []);
        if (!r.message.trim()) return `The message of "${it.commit.subject}" is empty`;
        if (r.changed) step.message = r.message;
      }
      out.push(step);
    }
    return out;
  }

  const firstLine = (s: string) => s.split('\n')[0];
  const byHash = (hash: string | undefined) => items.find((it) => it.commit.hash === hash);
  const selectedItems = () => items.filter((it) => selection.has(it.commit.hash));

  // ---------------------------------------------------------------- rendering

  function render(): void {
    const { members } = groups();
    listEl.innerHTML = items.map((it) => {
      const c = it.commit;
      const a = ACTIONS.find((x) => x.action === it.action)!;
      const group = members.get(it);
      const subject = group ? firstLine(result(it, group).message) : c.subject;
      const changed = subject !== c.subject;
      const sel = selection.has(c.hash) ? ' selected' : '';
      const lead_ = c.hash === lead ? ' lead' : '';
      const tip = `${c.hash.slice(0, 8)}  ${c.author}  ${dateTime(c.time)}${c.pushed ? '  (pushed)' : ''}\n\n${c.message}`;
      return `<div class="rb-row act-${it.action}${sel}${lead_}" data-hash="${attr(c.hash)}" role="option" aria-selected="${!!sel}" title="${attr(tip)}">`
        + `<span class="rb-action">${icon(a.icon)}<span>${a.label.toLowerCase()}</span></span>`
        + `<span class="rb-subject${changed ? ' changed' : ''}">${esc(subject)}</span>`
        + `<span class="rb-author">${esc(c.author)}</span>`
        + `<span class="rb-date">${dateTime(c.time)}</span></div>`;
    }).join('');
    listEl.querySelector('.rb-row.lead')?.scrollIntoView({ block: 'nearest' });
    validate();
  }

  function renderMessage(): void {
    editing = null;
    const it = byHash(lead);
    msgEl.readOnly = true;
    if (!it) {
      $('rbMsgTitle').textContent = 'Commit Message';
      msgEl.value = '';
      return;
    }
    const { targetOf, members } = groups();
    const target = it.action === 'squash' || it.action === 'fixup' ? targetOf.get(it) ?? null : it.action === 'drop' ? null : it;
    const group = target ? members.get(target) ?? [] : [];
    const squashing = group.some((m) => m.action === 'squash');
    if (target && squashing) {
      $('rbMsgTitle').textContent = `Message of the squashed commit (${group.length + 1} commits)`;
      msgEl.value = result(target, group).message;
      msgEl.readOnly = false;
      editing = { item: target, kind: 'squash', key: squashKey(group) };
    } else if (target && target === it && it.action === 'reword') {
      $('rbMsgTitle').textContent = 'New Commit Message';
      msgEl.value = it.message ?? it.commit.message;
      msgEl.readOnly = false;
      editing = { item: it, kind: 'reword', key: '' };
    } else {
      $('rbMsgTitle').textContent = it.action === 'drop' ? 'Dropped Commit'
        : (it.action === 'fixup' || it.action === 'squash') && target ? `${it.action === 'fixup' ? 'Fixed up' : 'Squashed'} into: ${target.commit.subject}`
          : it.action === 'fixup' || it.action === 'squash' ? 'Nothing to squash into'
            : it.action === 'edit' ? 'Commit Message (the rebase stops after this commit to edit it)' : 'Commit Message';
      msgEl.value = it.commit.message;
    }
  }

  function validate(): void {
    const s = steps();
    const pushed = items.filter((it) => it.commit.pushed).length;
    const error = typeof s === 'string';
    $('rbStatus').textContent = error ? s : pushed
      ? `${pushed} of these commits ${pushed === 1 ? 'is' : 'are'} already pushed: the branch will need a force push`
      : '';
    $('rbStatus').classList.toggle('error', error);
    $<HTMLButtonElement>('rbStart').disabled = error;
  }

  // ---------------------------------------------------------------- selection

  function select(hash: string, mode: 'only' | 'range' | 'toggle' = 'only'): void {
    if (mode === 'range' && anchor) {
      const a = items.findIndex((it) => it.commit.hash === anchor);
      const b = items.findIndex((it) => it.commit.hash === hash);
      selection = new Set(items.slice(Math.min(a, b), Math.max(a, b) + 1).map((it) => it.commit.hash));
    } else if (mode === 'toggle') {
      if (selection.has(hash) && selection.size > 1) selection.delete(hash);
      else selection.add(hash);
      anchor = hash;
    } else {
      selection = new Set([hash]);
      anchor = hash;
    }
    lead = selection.has(hash) ? hash : [...selection][0];
    render();
    renderMessage();
  }

  function moveLead(delta: number, extend: boolean): void {
    if (!items.length) return;
    const i = Math.max(0, items.findIndex((it) => it.commit.hash === lead));
    const next = items[Math.max(0, Math.min(items.length - 1, i + delta))].commit.hash;
    select(next, extend ? 'range' : 'only');
  }

  // ---------------------------------------------------------------- actions

  function setAction(action: RebaseAction): void {
    const sel = selectedItems();
    if (!sel.length) return;
    if ((action === 'squash' || action === 'fixup') && sel.length > 1) {
      // Like JetBrains: several selected commits are squashed into the oldest of them.
      const oldest = sel[sel.length - 1];
      for (const it of sel) if (it !== oldest) it.action = action;
      if (oldest.action !== 'pick' && oldest.action !== 'reword' && oldest.action !== 'edit') oldest.action = 'pick';
    } else {
      for (const it of sel) {
        it.action = action;
        if (action === 'reword' && it.message === undefined) it.message = it.commit.message;
      }
    }
    render();
    renderMessage();
    if (!msgEl.readOnly && (action === 'reword' || action === 'squash')) {
      msgEl.focus();
      msgEl.setSelectionRange(0, 0);
    }
  }

  /** Moves the selected commits one row up (newer) or down (older). */
  function move(delta: -1 | 1): void {
    const order = delta < 0 ? items.map((_, i) => i) : items.map((_, i) => items.length - 1 - i);
    for (const i of order) {
      const j = i + delta;
      if (j < 0 || j >= items.length) continue;
      if (selection.has(items[i].commit.hash) && !selection.has(items[j].commit.hash)) {
        [items[i], items[j]] = [items[j], items[i]];
      }
    }
    render();
    renderMessage();
  }

  function reset(): void {
    items = initial.map((commit) => ({ commit, action: 'pick' }));
    render();
    renderMessage();
  }

  function start(): void {
    const s = steps();
    if (typeof s === 'string') return;
    post({ type: 'rebaseStart', steps: s });
  }

  for (const b of document.querySelectorAll<HTMLElement>('.rb-toolbar [data-action]')) {
    b.addEventListener('click', () => setAction(b.dataset.action as RebaseAction));
  }
  $('rbUp').addEventListener('click', () => move(-1));
  $('rbDown').addEventListener('click', () => move(1));
  $('rbReset').addEventListener('click', reset);
  $('rbStart').addEventListener('click', start);
  $('rbCancel').addEventListener('click', () => post({ type: 'cancel' }));

  msgEl.addEventListener('input', () => {
    if (!editing) return;
    if (editing.kind === 'reword') editing.item.message = msgEl.value;
    else editing.item.squash = { key: editing.key, text: msgEl.value };
    const row = listEl.querySelector<HTMLElement>(`.rb-row[data-hash="${CSS.escape(editing.item.commit.hash)}"] .rb-subject`);
    if (row) {
      row.textContent = firstLine(msgEl.value);
      row.classList.toggle('changed', firstLine(msgEl.value) !== editing.item.commit.subject);
    }
    validate();
  });

  listEl.addEventListener('mousedown', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.rb-row');
    if (!row || e.button !== 0) return;
    select(row.dataset.hash!, e.shiftKey ? 'range' : primaryMod(e) ? 'toggle' : 'only');
  });
  listEl.addEventListener('dblclick', (e) => {
    if ((e.target as HTMLElement).closest('.rb-row')) setAction('reword');
  });
  listEl.addEventListener('keydown', (e) => {
    const letter = !primaryMod(e) && !e.shiftKey ? ACTIONS.find((a) => e.code === `Key${a.key}`) : undefined;
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) move(e.key === 'ArrowUp' ? -1 : 1);
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') moveLead(e.key === 'ArrowUp' ? -1 : 1, e.shiftKey);
    else if (e.key === 'Home' || e.key === 'End') moveLead(e.key === 'Home' ? -items.length : items.length, e.shiftKey);
    else if (primaryMod(e) && e.code === 'KeyA') {
      selection = new Set(items.map((it) => it.commit.hash));
      render();
    } else if (letter) setAction(letter.action);
    else if (e.key === 'Delete' || e.key === 'Backspace') setAction('drop');
    else if (e.key === 'F2') setAction('reword');
    else return;
    e.preventDefault();
  });

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      post({ type: 'cancel' });
    } else if (primaryMod(e) && e.key === 'Enter') {
      e.preventDefault();
      start();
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
    if (m.type !== 'rebaseInit') return;
    initial = m.commits;
    items = itemsFrom(initial, m.steps);
    const from = items.find((it) => it.commit.hash === m.from) ?? items[items.length - 1];
    selection = new Set(from ? [from.commit.hash] : []);
    lead = anchor = from?.commit.hash;
    render();
    renderMessage();
    listEl.focus();
  });

  post({ type: 'ready' });
}

/** Rows newest first: everything picked, or in the order and with the actions of a plan (oldest first). */
function itemsFrom(commits: RebaseCommit[], steps: RebaseStep[] | undefined): Item[] {
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const planned = steps?.map((s) => ({ commit: byHash.get(s.hash)!, action: s.action })) ?? [];
  const complete = planned.length === commits.length && planned.every((it) => it.commit)
    && new Set(planned.map((it) => it.commit.hash)).size === commits.length;
  return complete ? planned.reverse() : commits.map((commit) => ({ commit, action: 'pick' as RebaseAction }));
}
