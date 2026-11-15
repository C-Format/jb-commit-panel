// Commit messages shared by the extension and the webviews: autosquash subjects, squashed messages and the
// hints shown in a commit message (JetBrains' commit message inspections).

/** Commit message inspections, as in JetBrains (Settings | Version Control | Commit); a length of 0 is off. */
export interface MessageRules {
  /** "Limit subject line": the first line. */
  subject: number;
  /** "Limit body line": every line after the first; the right margin is drawn there too. */
  body: number;
  /** "Blank line between subject and body". */
  blankLine: boolean;
}

export const DEFAULT_MESSAGE_RULES: MessageRules = { subject: 72, body: 72, blankLine: true };

/** A part of the message to underline (UTF-16 offsets into it) and why. */
export interface MessageProblem {
  from: number;
  to: number;
  message: string;
}

/** The rules from anything (settings, a data attribute): numbers that aren't whole and ≥ 0 fall back to the defaults. */
export function messageRules(raw: unknown): MessageRules {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const len = (v: unknown, d: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : d);
  return {
    subject: len(r.subject, DEFAULT_MESSAGE_RULES.subject),
    body: len(r.body, DEFAULT_MESSAGE_RULES.body),
    blankLine: typeof r.blankLine === 'boolean' ? r.blankLine : DEFAULT_MESSAGE_RULES.blankLine,
  };
}

/** Offset of the n-th character (code point) of a line, in UTF-16 units: emoji count as one character. */
function offsetOfChar(line: string, n: number): number {
  let i = 0;
  for (let c = 0; c < n && i < line.length; c++) i += (line.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
  return i;
}

/**
 * What the commit message inspections find in a message: the part of the subject and of each body line
 * beyond its limit, and a body that starts right under the subject (the whole second line).
 */
export function messageProblems(text: string, rules: MessageRules): MessageProblem[] {
  const out: MessageProblem[] = [];
  const lines = text.split('\n');
  let pos = 0;
  lines.forEach((line, i) => {
    const limit = i === 0 ? rules.subject : rules.body;
    if (limit > 0 && [...line].length > limit) {
      out.push({
        from: pos + offsetOfChar(line, limit),
        to: pos + line.length,
        message: i === 0 ? `Subject line is longer than ${limit} characters` : `Body line is longer than ${limit} characters`,
      });
    }
    if (i === 1 && rules.blankLine && line.trim()) {
      out.push({ from: pos, to: pos + line.length, message: 'Missing blank line between subject and body' });
    }
    pos += line.length + 1;
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** "fixup! " / "squash! " at the start of a subject (git rebase --autosquash). */
export const AUTOSQUASH_PREFIX = /^(fixup|squash)! /;

/** The message of a commit made by Fixup… or Squash Into… for the commit with this subject. */
export function autosquashMessage(kind: 'fixup' | 'squash', subject: string): string {
  return `${kind}! ${subject}`;
}

/**
 * The message of commits squashed together, oldest first, like JetBrains joins them: the messages one
 * after another, a "fixup! …" / "squash! …" subject left out (its body stays), repeats once.
 */
export function squashMessage(messages: string[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    const [subject, ...body] = message.split('\n');
    const text = (AUTOSQUASH_PREFIX.test(subject) ? body.join('\n') : message).trim();
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.join('\n\n');
}
