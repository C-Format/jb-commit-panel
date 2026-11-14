// A quick hash of a text, the same in the extension and the webview (no crypto there): identifies a
// change of a file in the diff, and tells whether both ends of a partial commit see the same file.

/** cyrb53: 53 bits, as 14 hex digits. Not for security, only to tell texts apart. */
export function textHash(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0') + s.length.toString(16);
}

/** Line breaks as the diff editor has them: every \r\n and lone \r becomes \n (CodeMirror splits lines so). */
export const editorText = (s: string): string => s.replace(/\r\n?/g, '\n');
