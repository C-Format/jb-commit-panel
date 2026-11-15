// Helpers shared by the extension modules: error text, webview HTML, diff messages.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { GitError } from './git';
import { messageRules, type MessageRules } from './shared/messages';
import type { DiffMessage, ViewKind } from './shared/protocol';

export const MAX_DIFF_BYTES = 2 * 1024 * 1024;

/** A side of a diff over MAX_DIFF_BYTES. */
export class TooLarge extends Error {}

export function errorText(e: unknown): string {
  const err = e as { stderr?: unknown; message?: unknown } | undefined;
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  if (stderr) return stderr;
  return typeof err?.message === 'string' ? err.message : String(e);
}

/** The smallest replacement that turns `a` into `b`: [from, to) of `a` and the text to put there. */
export function minimalEdit(a: string, b: string): [number, number, string] {
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  return [start, endA, b.slice(start, endB)];
}

export function firstLine(s: string): string {
  return s.split('\n').find((l) => l.trim())?.trim() ?? s;
}

export function realPath(p: string): string {
  try {
    return fsSync.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Open documents of these files with unsaved edits are saved first, so they reload what git writes to disk. */
export async function saveDirty(root: string, paths: string[]): Promise<void> {
  const wanted = new Set(paths.map((p) => path.join(root, p)));
  await Promise.all(vscode.workspace.textDocuments
    .filter((d) => d.isDirty && d.uri.scheme === 'file' && wanted.has(d.uri.fsPath))
    .map((d) => d.save()));
}

/** Every open document of the repository with unsaved edits is saved (before git takes the working tree). */
export async function saveDirtyUnder(root: string): Promise<void> {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  await Promise.all(vscode.workspace.textDocuments
    .filter((d) => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath.startsWith(prefix))
    .map((d) => d.save()));
}

/** A working-tree file for a diff: the open document when it has unsaved changes, else the file on disk. */
export async function readWorkingFile(abs: string): Promise<Buffer> {
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === abs);
  if (doc?.isDirty) return Buffer.from(doc.getText(), 'utf8');
  const st = await fs.stat(abs);
  if (st.isDirectory()) throw new Error('This is a directory (submodule?)');
  if (st.size > MAX_DIFF_BYTES) throw new TooLarge();
  return fs.readFile(abs);
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/** Diff message for both sides of a file; binary, too large and failed loads become a status. */
export async function makeDiff(
  base: { requestId: number; path: string; origLabel: string; modLabel: string },
  load: () => Promise<[Buffer, Buffer]>,
): Promise<DiffMessage> {
  const msg = { type: 'diff' as const, ...base, original: '', modified: '' };
  try {
    const [orig, mod] = await load();
    const version = crypto.createHash('sha1')
      .update(base.origLabel).update(base.modLabel).update(orig).update('\0').update(mod).digest('hex');
    if (isBinary(orig) || isBinary(mod)) return { ...msg, status: 'binary', version };
    const decoder = new TextDecoder('utf-8');
    return { ...msg, status: 'text', original: decoder.decode(orig), modified: decoder.decode(mod), version };
  } catch (e) {
    if (e instanceof TooLarge || (e instanceof GitError && e.message === 'Output too large')) {
      return { ...msg, status: 'tooLarge', version: 'tooLarge' };
    }
    return { ...msg, status: 'error', message: errorText(e), version: `error:${errorText(e)}` };
  }
}

/** The commit message hints of the settings (jbCommitPanel.commitMessage.*). */
export function messageRulesSetting(): MessageRules {
  const c = vscode.workspace.getConfiguration('jbCommitPanel.commitMessage');
  return messageRules({ subject: c.get('subjectLength'), body: c.get('bodyLength'), blankLine: c.get('blankLine') });
}

/**
 * HTML of a webview: the shared bundle, told by <body data-view> which UI to start; <body data-message-rules>
 * carries the commit message hints for any message field it has.
 */
export function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, kind: ViewKind, bodyAttrs = ''): string {
  const media = vscode.Uri.joinPath(extensionUri, 'media');
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'webview.js'));
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'webview.css'));
  const nonce = crypto.randomBytes(16).toString('base64');
  const csp = [
    `default-src 'none'`,
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body data-view="${kind}" data-message-rules="${JSON.stringify(messageRulesSetting()).replace(/"/g, '&quot;')}"${bodyAttrs}><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body>
</html>`;
}
