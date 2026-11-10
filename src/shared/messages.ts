// Commit messages shared by the extension and the webviews: autosquash subjects and squashed messages.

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
