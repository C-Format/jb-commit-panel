// Helpers shared by the extension modules: error text, webview HTML, diff messages.
import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { GitError } from './git';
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

/** HTML of a webview: the shared bundle, told by <body data-view> which UI to start. */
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
<body data-view="${kind}"${bodyAttrs}><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body>
</html>`;
}
