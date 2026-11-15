// Commit message hints, shown the way JetBrains shows its commit message inspections: a wavy underline under
// the part of a line beyond its limit and under a body that starts right below the subject (the reason on
// hover), and the right margin. The textarea stays as it is: the underlines belong to a transparent copy of
// its text laid over it, the margin is its own background.
import { DEFAULT_MESSAGE_RULES, messageProblems, messageRules, type MessageRules } from '../src/shared/messages';
import { esc } from './dom';

/** Box and text metrics the copy takes from the textarea, so that its lines wrap at the same places. */
const COPIED = [
  'box-sizing', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'font-feature-settings',
  'font-variant-ligatures', 'font-kerning', 'letter-spacing', 'word-spacing', 'line-height', 'tab-size', 'text-indent',
  'text-transform', 'direction', 'white-space', 'overflow-wrap', 'word-break', 'padding-top', 'padding-left',
  'padding-bottom', 'border-top-width', 'border-left-width', 'border-bottom-width', 'border-right-width',
];

/** From <body data-message-rules>, which the extension fills from the settings. */
function initialRules(): MessageRules {
  try {
    return messageRules(JSON.parse(document.body.dataset.messageRules ?? 'null'));
  } catch {
    return DEFAULT_MESSAGE_RULES;
  }
}

let rules = initialRules();
const all = new Set<MessageHints>();

// Settings changed while the view is open.
window.addEventListener('message', (e: MessageEvent<{ type?: string; rules?: unknown }>) => {
  if (e.data?.type !== 'messageRules') return;
  rules = messageRules(e.data.rules);
  for (const h of all) h.update(true);
});

export class MessageHints {
  private readonly layer: HTMLDivElement;
  private text: string | null = null;
  private box = '';

  constructor(private readonly ta: HTMLTextAreaElement) {
    const layer = document.createElement('div');
    layer.className = 'msg-hints';
    layer.setAttribute('aria-hidden', 'true');
    ta.after(layer);
    this.layer = layer;
    const parent = ta.parentElement;
    if (parent && getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    ta.addEventListener('input', () => this.update());
    ta.addEventListener('scroll', () => {
      layer.scrollTop = ta.scrollTop;
    });
    ta.addEventListener('mousemove', (e) => this.hover(e));
    new ResizeObserver(() => this.update(true)).observe(ta);
    // The text is also set from code (draft, history, Amend), which fires no event.
    window.setInterval(() => this.update(), 300);
    all.add(this);
    this.update(true);
  }

  /** Draws the hints again when the text or the textarea's box changed (or always, when forced). */
  update(force = false): void {
    const ta = this.ta;
    const margin = rules.body || rules.subject;
    ta.classList.toggle('with-margin', margin > 0);
    ta.style.setProperty('--margin-col', String(margin));
    if (!ta.offsetParent) return; // hidden: nothing to lay out
    const box = [ta.offsetLeft, ta.offsetTop, ta.offsetWidth, ta.offsetHeight, ta.clientWidth, ta.readOnly].join();
    if (!force && ta.value === this.text && box === this.box) return;
    this.text = ta.value;
    this.box = box;
    this.place();
    this.layer.innerHTML = this.html(ta.value);
    this.layer.scrollTop = ta.scrollTop;
  }

  /** The copy goes exactly over the textarea, its text area as wide as the textarea's (a scrollbar narrows it). */
  private place(): void {
    const ta = this.ta;
    const cs = getComputedStyle(ta);
    const s = this.layer.style;
    s.left = `${ta.offsetLeft}px`;
    s.top = `${ta.offsetTop}px`;
    s.width = `${ta.offsetWidth}px`;
    s.height = `${ta.offsetHeight}px`;
    for (const p of COPIED) s.setProperty(p, cs.getPropertyValue(p));
    const borders = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
    const scrollbar = Math.max(0, ta.offsetWidth - ta.clientWidth - borders);
    s.paddingRight = `${(parseFloat(cs.paddingRight) || 0) + scrollbar}px`;
  }

  private html(text: string): string {
    // A message only shown (a picked commit in Interactive Rebase) isn't being written: nothing to hint.
    const problems = this.ta.readOnly ? [] : messageProblems(text, rules);
    if (!problems.length) return `${esc(text)}\u200b`;
    const cuts = [...new Set([0, text.length, ...problems.flatMap((p) => [p.from, p.to])])].sort((a, b) => a - b);
    let out = '';
    for (let i = 0; i + 1 < cuts.length; i++) {
      const [a, b] = [cuts[i], cuts[i + 1]];
      const part = esc(text.slice(a, b));
      const why = problems.filter((p) => p.from <= a && p.to >= b).map((p) => p.message);
      out += why.length ? `<span class="msg-warn" data-msg="${esc([...new Set(why)].join('\n'))}">${part}</span>` : part;
    }
    // A last empty line (text ending in a line break) keeps its height, as in the textarea.
    return `${out}\u200b`;
  }

  /** The reason of the underline under the mouse, as the textarea's tooltip. */
  private hover(e: MouseEvent): void {
    let why = '';
    for (const span of this.layer.querySelectorAll<HTMLElement>('.msg-warn')) {
      for (const r of span.getClientRects()) {
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom + 2) why = span.dataset.msg ?? '';
      }
    }
    if (why) this.ta.title = why;
    else this.ta.removeAttribute('title');
  }
}
